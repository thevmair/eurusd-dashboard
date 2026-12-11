/* ==========================================================================
   EUR/USD Live Macro & Currency Strength Web App — Client Logic
   ========================================================================== */

let liveSnapshot = null;
let state = null;
let scenarioMode = false;
let filterCcy = "ALL";
let filterSig = "ALL";
let refreshSecondsLeft = 600;
let countdownTimer = null;

// ============================================================================
// SCORING ENGINE
// ============================================================================
function scoreIndicator(ind) {
  const a = Number(ind.actual);
  const f = Number(ind.forecast);
  const p = Number(ind.previous);
  const b = Number(ind.benchmark);
  let score = 0;

  if (ind.direction === "prob_hike") {
    score = (a - 50) / 25;
  } else if (ind.direction === "lower_strong") {
    score = (f - a) * 3.0 + (p - a) * 1.5 + (b - a) * 1.2;
  } else {
    let scale = 1.0;
    if (ind.unit === "K") scale = 1 / 40;
    else if (ind.id === "eur_gdp") scale = 2.0;
    else if (ind.id === "usd_cpi") scale = 4.0;
    else if (ind.id === "eur_ppi") scale = 1.2;
    else if (ind.id.includes("rate")) scale = 1.2;
    score = (a - f) * scale * 1.8 + (a - p) * scale * 0.9 + (a - b) * scale * 0.85;
  }
  return Number(Math.max(-2, Math.min(2, score)).toFixed(2));
}

function classifyIndicator(score) {
  if (score >= 1.1) return { label: "Sehr Stark", bucket: "STRONG", cls: "strong" };
  if (score >= 0.35) return { label: "Stark", bucket: "STRONG", cls: "strong" };
  if (score > -0.35) return { label: "Neutral", bucket: "NEUTRAL", cls: "neutral" };
  if (score > -1.1) return { label: "Schwach", bucket: "WEAK", cls: "weak" };
  return { label: "Sehr Schwach", bucket: "WEAK", cls: "weak" };
}

function classifyCurrency(score100) {
  if (score100 >= 75) return { label: "Sehr Stark", color: "var(--strong)" };
  if (score100 >= 58) return { label: "Stark", color: "var(--strong)" };
  if (score100 >= 43) return { label: "Neutral", color: "var(--neutral)" };
  if (score100 >= 28) return { label: "Schwach", color: "var(--weak)" };
  return { label: "Sehr Schwach", color: "var(--weak)" };
}

function computeCurrency(ccy) {
  const items = state.indicators.filter(i => i.ccy === ccy);
  const cats = ["rates", "inflation", "labor", "growth"];
  const catScores = {};

  cats.forEach(cat => {
    const sub = items.filter(i => i.category === cat);
    catScores[cat] = sub.length ? sub.reduce((acc, it) => acc + scoreIndicator(it), 0) / sub.length : 0;
  });

  const spread = state.centralBanks.EUR.depositRate - state.centralBanks.USD.midRate;
  const carryAdj = Math.max(-0.8, Math.min(0.8, (ccy === "EUR" ? spread : -spread) * 0.45));
  catScores.rates = Math.max(-2, Math.min(2, catScores.rates + carryAdj));

  const totalW = Object.values(state.weights).reduce((a, b) => a + b, 0) || 100;
  const weighted = cats.reduce((acc, c) => acc + catScores[c] * (state.weights[c] / totalW), 0);
  const score100 = Math.round(Math.max(0, Math.min(100, ((weighted + 2) / 4) * 100)));
  return { score100, catScores };
}

function fmtVal(val, unit) {
  const n = Number(val);
  if (unit === "K") return (n >= 0 ? "+" : "") + Math.round(n) + "K";
  const decimals = Math.abs(n) >= 10 ? 1 : 2;
  return n.toFixed(decimals).replace(/\.00$/, ".0").replace(/(\.\d)0$/, "$1") + unit;
}

// ============================================================================
// RENDERING
// ============================================================================
function renderProbBars(containerId, ccy) {
  const el = document.getElementById(containerId);
  const probs = state.centralBanks[ccy].probabilities;
  const rows = [
    { key: "hike", label: "Leitzins-Erhöhung (+25 bps)", val: probs.hike, color: "var(--strong)" },
    { key: "hold", label: "Unverändert (Hold)", val: probs.hold, color: "var(--neutral)" },
    { key: "cut", label: "Leitzins-Senkung (-25 bps)", val: probs.cut, color: "var(--weak)" }
  ];

  el.innerHTML = rows.map(r => `
    <div class="prob-item">
      <div class="prob-label-row">
        <span>${r.label}</span>
        <strong class="mono">${Number(r.val).toFixed(1)}%</strong>
      </div>
      <div class="bar-track">
        <div class="bar-fill" style="width:${Math.max(0, Math.min(100, r.val))}%; background:${r.color};"></div>
      </div>
      ${scenarioMode ? `
        <input type="range" min="0" max="100" step="0.5" value="${r.val}"
          data-p-ccy="${ccy}" data-p-key="${r.key}" class="prob-range" />
      ` : ""}
    </div>
  `).join("");

  if (scenarioMode) {
    el.querySelectorAll(".prob-range").forEach(slider => {
      slider.addEventListener("input", (e) => {
        const c = e.target.dataset.pCcy;
        const k = e.target.dataset.pKey;
        const nv = parseFloat(e.target.value);
        const p = state.centralBanks[c].probabilities;
        p[k] = nv;
        const others = ["hike", "hold", "cut"].filter(x => x !== k);
        const rem = Math.max(0, 100 - nv);
        const sumOthers = p[others[0]] + p[others[1]];
        if (sumOthers > 0) {
          p[others[0]] = Number((rem * (p[others[0]] / sumOthers)).toFixed(1));
          p[others[1]] = Number((rem - p[others[0]]).toFixed(1));
        } else {
          p[others[0]] = Number((rem / 2).toFixed(1));
          p[others[1]] = Number((rem - p[others[0]]).toFixed(1));
        }
        const ind = state.indicators.find(i => i.id === (c === "EUR" ? "eur_hike_prob" : "usd_hike_prob"));
        if (ind) {
          ind.actual = p.hike >= p.cut ? Number(p.hike.toFixed(1)) : Number((100 - p.cut).toFixed(1));
        }
        renderAll();
      });
    });
  }
}

function renderMeetingSchedule(containerId, ccy) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const cb = state.centralBanks[ccy];
  const sched = Array.isArray(cb && cb.schedule) ? cb.schedule : [];
  if (!sched.length) {
    el.innerHTML = "";
    return;
  }
  const baseRate = ccy === "EUR" ? Number(cb.depositRate || 0) : Number(cb.midRate || 0);
  const peakRate = Math.max(baseRate, ...sched.map(s => Number(s.impliedRate || 0)));
  const totalPricedBps = Math.round((peakRate - baseRate) * 100);
  const steps25 = (totalPricedBps / 25).toFixed(1);

  el.innerHTML = `
    <div class="cb-sched-head">
      <strong>Alle ${sched.length} geplanten Termine (Schritt-Wahrscheinlichkeit)</strong>
      <span class="mono" style="color:${totalPricedBps > 0 ? "var(--strong)" : totalPricedBps < 0 ? "var(--weak)" : "var(--text-muted)"}; font-weight:700;">Peak ${totalPricedBps >= 0 ? "+" : ""}${totalPricedBps} bp (~${steps25}×)</span>
    </div>
    <div class="cb-sched-list mono">
      ${sched.map((m, idx) => {
        const prob = Number(m.stepProb || 0);
        const bps = Number(m.stepBps || 0);
        const isCut = m.direction === "cut" || bps < 0;
        const isHighProb = prob >= 15;
        const stepCls = isCut ? (isHighProb ? "cut" : "hike-low") : (isHighProb ? "hike" : "hike-low");
        const stepTxt = isCut ? "−25bp" : "+25bp";
        const barCol = isCut
          ? (isHighProb ? "var(--weak)" : "var(--text-muted)")
          : (isHighProb ? "var(--strong)" : "var(--text-muted)");
        const pctStyle = isHighProb
          ? (isCut ? "color:var(--weak);" : "color:var(--strong);")
          : "color:var(--text-muted); font-weight:500;";
        const cumInfo = (typeof m.higherPct === "number" && typeof m.samePct === "number")
          ? ` · Kumulativ vs. heute: Höher ${m.higherPct.toFixed(1)}% · Gleich ${m.samePct.toFixed(1)}% · Tiefer ${Number(m.lowerPct || 0).toFixed(1)}%`
          : "";
        const tip = `${m.rawDate || m.dateLabel} · Schritt: ${bps >= 0 ? "+" : ""}${bps.toFixed(1)} bp (${prob.toFixed(1)}% für ${stepTxt}) · Erwarteter Zins: ${Number(m.impliedRate).toFixed(2)}%${cumInfo}`;
        return `
          <div class="cb-sched-row${idx === 0 ? " is-next" : ""}" title="${escHtml(tip)}">
            <span class="cb-sched-date">${escHtml(m.dateLabel)}</span>
            <span class="cb-sched-step ${stepCls}">${stepTxt}</span>
            <span class="cb-sched-bar-wrap">
              <span class="cb-sched-track"><span class="cb-sched-fill" style="width:${Math.min(100, Math.max(2, prob))}%; background:${barCol}; opacity:${isHighProb ? 0.95 : 0.45};"></span></span>
              <span class="cb-sched-pct" style="${pctStyle}">${prob.toFixed(1)}%</span>
            </span>
            <span class="cb-sched-rate">${Number(m.impliedRate).toFixed(2)}%</span>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

function renderHero() {
  const ecb = state.centralBanks.EUR;
  const fed = state.centralBanks.USD;

  document.getElementById("spot-rate").textContent = Number(state.meta.spotRate).toFixed(4);
  document.getElementById("data-timestamp").textContent = state.meta.timestamp;

  document.getElementById("ecb-deposit").textContent = ecb.depositRate.toFixed(2) + "%";
  document.getElementById("ecb-mrr").textContent = ecb.mainRefiRate.toFixed(2) + "%";
  document.getElementById("ecb-mlfr").textContent = ecb.marginalRate.toFixed(2) + "%";
  document.getElementById("ecb-meeting").textContent = ecb.nextMeeting;
  document.getElementById("input-ecb-rate").value = ecb.depositRate.toFixed(2);

  const fLow = (fed.midRate - 0.125).toFixed(2);
  const fHigh = (fed.midRate + 0.125).toFixed(2);
  document.getElementById("fed-range").textContent = `${fLow}–${fHigh}%`;
  document.getElementById("fed-eff").textContent = Number(fed.effectiveRate).toFixed(2) + "%";
  document.getElementById("fed-mid").textContent = Number(fed.midRate).toFixed(2) + "%";
  document.getElementById("fed-meeting").textContent = fed.nextMeeting;
  document.getElementById("input-fed-rate").value = Number(fed.midRate).toFixed(3);

  const stance = (pr) => {
    if (pr.hike >= 75) return "Stark Hawkish";
    if (pr.hike >= 45) return "Hawkish";
    if (pr.cut >= 75) return "Stark Dovish";
    if (pr.cut >= 45) return "Dovish";
    return "Neutral";
  };
  document.getElementById("ecb-stance").textContent = stance(ecb.probabilities);
  document.getElementById("fed-stance").textContent = stance(fed.probabilities);

  renderProbBars("ecb-probs", "EUR");
  renderProbBars("fed-probs", "USD");
  renderMeetingSchedule("ecb-schedule", "EUR");
  renderMeetingSchedule("fed-schedule", "USD");

  const fomcBox = document.getElementById("fed-fomc-official");
  const fo = state.fomcOfficial;
  if (fomcBox) {
    if (fo && fo.statementUrl) {
      const pillCls = fo.eurUsdDir === "BULL" ? "strong" : fo.eurUsdDir === "BEAR" ? "weak" : "neutral";
      const voteTxt = fo.vote ? ` · Vote ${escHtml(fo.vote)}` : "";
      const rngTxt = fo.rangeText ? ` → ${escHtml(fo.rangeText)}` : "";
      const links = [
        `<a href="${escHtml(fo.statementUrl)}" target="_blank" rel="noopener">FOMC Statement (federalreserve.gov) ↗</a>`
      ];
      if (fo.projectionsUrl) {
        links.push(`<a href="${escHtml(fo.projectionsUrl)}" target="_blank" rel="noopener">Economic Projections / Dot-Plot ↗</a>`);
      }
      if (fo.calendarUrl) {
        links.push(`<a href="${escHtml(fo.calendarUrl)}" target="_blank" rel="noopener">FOMC Kalender ↗</a>`);
      }
      fomcBox.innerHTML = `
        <div class="fomc-official-head">
          <span class="mono" style="font-size:10.5px; color:var(--text-muted); font-weight:700;">FEDERALRESERVE.GOV · ${escHtml(fo.dateLabel || "")} ${escHtml(fo.timeMez || "")}</span>
          <span class="status-pill ${pillCls}" style="font-size:10px; padding:2px 7px;">${escHtml(fo.tone || "FOMC")} · ${escHtml(fo.eurUsdLabel || "")}</span>
        </div>
        <div class="fomc-official-meta mono">${escHtml(fo.actionLabel || "")}${rngTxt}${voteTxt}</div>
        <div class="fomc-official-quote">${escHtml(fo.summaryText || fo.decisionText || "")}</div>
        <div class="fomc-official-links">${links.join("")}</div>
      `;
      fomcBox.classList.remove("hidden");
    } else {
      fomcBox.classList.add("hidden");
    }
  }

  const eur = computeCurrency("EUR");
  const usd = computeCurrency("USD");
  const eurCls = classifyCurrency(eur.score100);
  const usdCls = classifyCurrency(usd.score100);

  document.getElementById("eur-score").textContent = eur.score100;
  document.getElementById("eur-label").textContent = eurCls.label;
  document.getElementById("eur-label").style.color = eurCls.color;
  document.getElementById("eur-bar").style.width = eur.score100 + "%";
  document.getElementById("eur-bar").style.background = eurCls.color;

  document.getElementById("usd-score").textContent = usd.score100;
  document.getElementById("usd-label").textContent = usdCls.label;
  document.getElementById("usd-label").style.color = usdCls.color;
  document.getElementById("usd-bar").style.width = usd.score100 + "%";
  document.getElementById("usd-bar").style.background = usdCls.color;

  document.getElementById("eur-table-badge").textContent = `${eur.score100}/100 · ${eurCls.label}`;
  document.getElementById("eur-table-badge").style.color = eurCls.color;
  document.getElementById("usd-table-badge").textContent = `${usd.score100}/100 · ${usdCls.label}`;
  document.getElementById("usd-table-badge").style.color = usdCls.color;

  const spreadBps = Math.round((ecb.depositRate - fed.midRate) * 100);
  document.getElementById("rate-spread").textContent =
    spreadBps < 0 ? `${spreadBps} bps (USD Vorteil)` :
    spreadBps > 0 ? `+${spreadBps} bps (EUR Vorteil)` : "0 bps (Parität)";

  const diff = eur.score100 - usd.score100;
  document.getElementById("score-spread").textContent = `${diff > 0 ? "+" : ""}${diff} Pkt.`;

  const badge = document.getElementById("pair-bias-badge");
  const tug = document.getElementById("tug-fill");
  const summary = document.getElementById("signal-summary");
  const halfW = Math.min(50, Math.abs(diff) * 0.9);

  if (diff <= -10) {
    badge.className = "signal-badge bearish";
    badge.textContent = diff <= -22 ? "EUR/USD Stark Bearish" : "EUR/USD Bearish";
    tug.style.left = (50 - halfW) + "%";
    tug.style.width = halfW + "%";
    tug.style.background = "var(--weak)";
    summary.textContent = `USD ist fundamental überlegen (+${Math.abs(diff)} Pkt.). Der US-Zinsvorteil (${Math.abs(spreadBps)} bps) sowie stärkere US-Makrodaten sprechen tendenziell für fallende EUR/USD-Kurse.`;
  } else if (diff >= 10) {
    badge.className = "signal-badge bullish";
    badge.textContent = diff >= 22 ? "EUR/USD Stark Bullish" : "EUR/USD Bullish";
    tug.style.left = "50%";
    tug.style.width = halfW + "%";
    tug.style.background = "var(--strong)";
    summary.textContent = `EUR ist fundamental überlegen (+${diff} Pkt.). Stärkere Eurozonen-Kennzahlen oder straffere EZB-Erwartungen sprechen tendenziell für steigende EUR/USD-Kurse.`;
  } else {
    badge.className = "signal-badge neutral";
    badge.textContent = "EUR/USD Neutral";
    tug.style.left = diff < 0 ? (50 - halfW) + "%" : "50%";
    tug.style.width = Math.max(3, halfW) + "%";
    tug.style.background = "var(--neutral)";
    summary.textContent = `EUR (${eur.score100}) und USD (${usd.score100}) halten sich aktuell die Waage. Seitwärtsphase oder Richtungsentscheidung durch die nächsten High-Impact-Releases wahrscheinlich.`;
  }

  renderCategoryGrid(eur.catScores, usd.catScores);
}

function renderTables() {
  const grid = document.getElementById("dual-tables");
  document.getElementById("eur-table-card").classList.toggle("hidden", filterCcy === "USD");
  document.getElementById("usd-table-card").classList.toggle("hidden", filterCcy === "EUR");
  grid.classList.toggle("single-col", filterCcy !== "ALL");

  [["EUR", "eur-tbody"], ["USD", "usd-tbody"]].forEach(([ccy, tbodyId]) => {
    const tbody = document.getElementById(tbodyId);
    const rows = state.indicators
      .filter(i => i.ccy === ccy)
      .map(i => ({ ...i, _score: scoreIndicator(i) }))
      .filter(i => filterSig === "ALL" || classifyIndicator(i._score).bucket === filterSig);

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding:22px; color:var(--text-muted);">Keine Kennzahlen für den gewählten Filter.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map(ind => {
      const cls = classifyIndicator(ind._score);
      const step = ind.unit === "K" ? "5" : "0.1";
      return `
        <tr>
          <td>
            <div class="ind-name">${ind.name}</div>
            <div class="ind-meta">${ind.period} · ${ind.note}</div>
          </td>
          <td class="num mono" style="font-weight:700;">
            ${scenarioMode ? `<input type="number" step="${step}" value="${ind.actual}" data-id="${ind.id}" data-f="actual" class="edit-input ind-input" />` : fmtVal(ind.actual, ind.unit)}
          </td>
          <td class="num mono" style="color:var(--text-secondary);">
            ${scenarioMode ? `<input type="number" step="${step}" value="${ind.forecast}" data-id="${ind.id}" data-f="forecast" class="edit-input ind-input" />` : fmtVal(ind.forecast, ind.unit)}
          </td>
          <td class="num mono" style="color:var(--text-muted);">${fmtVal(ind.previous, ind.unit)}</td>
          <td class="num">
            <span class="status-pill ${cls.cls}"><span class="status-dot"></span>${cls.label}</span>
            <div class="score-sub mono">${ind._score > 0 ? "+" : ""}${ind._score.toFixed(1)}</div>
          </td>
        </tr>
      `;
    }).join("");
  });

  if (scenarioMode) {
    document.querySelectorAll(".ind-input").forEach(inp => {
      inp.addEventListener("change", (e) => {
        const val = parseFloat(e.target.value);
        if (Number.isNaN(val)) return;
        const target = state.indicators.find(i => i.id === e.target.dataset.id);
        if (!target) return;
        target[e.target.dataset.f] = val;
        if (target.id === "eur_rate" && e.target.dataset.f === "actual") state.centralBanks.EUR.depositRate = val;
        if (target.id === "usd_rate" && e.target.dataset.f === "actual") state.centralBanks.USD.midRate = val;
        renderAll();
      });
    });
  }
}

function renderCategoryGrid(eurCats, usdCats) {
  const defs = [
    { key: "rates", label: "Zinsen & Ausblick", sub: "Leitzins + FedWatch/ECB" },
    { key: "inflation", label: "Inflation", sub: "CPI, Core CPI, PCE/PPI" },
    { key: "labor", label: "Arbeitsmarkt", sub: "NFP & Arbeitslosenrate" },
    { key: "growth", label: "Wachstum", sub: "GDP / BIP Dynamik" }
  ];

  document.getElementById("category-grid").innerHTML = defs.map(d => {
    const ep = Math.round(((eurCats[d.key] + 2) / 4) * 100);
    const up = Math.round(((usdCats[d.key] + 2) / 4) * 100);
    const win = ep > up + 3 ? "EUR stärker" : up > ep + 3 ? "USD stärker" : "Ausgeglichen";
    const winColor = win.startsWith("EUR") ? "var(--strong)" : win.startsWith("USD") ? "var(--weak)" : "var(--neutral)";
    return `
      <div class="cat-card">
        <div class="cat-top">
          <strong>${d.label}</strong>
          <span class="mono" style="font-size:11px; font-weight:600; color:${winColor};">${win}</span>
        </div>
        <div class="cat-bar-row mono">
          <span class="lbl">EUR</span>
          <div class="bar-track" style="flex:1;"><div class="bar-fill" style="width:${ep}%; background:var(--eur);"></div></div>
          <span class="val">${ep}</span>
        </div>
        <div class="cat-bar-row mono">
          <span class="lbl">USD</span>
          <div class="bar-track" style="flex:1;"><div class="bar-fill" style="width:${up}%; background:var(--usd);"></div></div>
          <span class="val">${up}</span>
        </div>
        <div style="font-size:11px; color:var(--text-muted);">${d.sub} · Gewichtung ${state.weights[d.key]}%</div>
      </div>
    `;
  }).join("");
}

function renderCalendar() {
  const ccy = document.getElementById("cal-ccy").value;
  const imp = document.getElementById("cal-impact").value;
  const timeFilter = document.getElementById("cal-time-filter")?.value || "ALL";
  const tbody = document.getElementById("cal-tbody");
  const cntEl = document.getElementById("cal-status-count");
  const nowMs = Date.now();

  const baseItems = (state.calendar || []).filter(ev => {
    if (ccy !== "ALL" && ev.ccy !== ccy) return false;
    if (imp === "High" && ev.impact !== "High") return false;
    if (imp === "Medium" && ev.impact !== "High" && ev.impact !== "Medium") return false;
    return true;
  }).map(ev => {
    const ms = ev.sortKey ? Date.parse(ev.sortKey) : NaN;
    const isPast = Number.isFinite(ms) ? (ms < nowMs) : false;
    return { ...ev, _ms: ms, _isPast: isPast };
  });

  const pastCount = baseItems.filter(x => x._isPast).length;
  const upcomingCount = baseItems.length - pastCount;
  if (cntEl) {
    cntEl.textContent = `${pastCount} vergangen · ${upcomingCount} offen`;
  }

  // Identify the very next upcoming event in the filtered list
  const nextUpcoming = baseItems.find(x => !x._isPast);
  const nextKey = nextUpcoming ? `${nextUpcoming.sortKey}_${nextUpcoming.title}` : "";

  const items = baseItems.filter(ev => {
    if (timeFilter === "UPCOMING") return !ev._isPast;
    if (timeFilter === "PAST") return ev._isPast;
    return true;
  });

  if (!items.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:24px; color:var(--text-muted);">Keine ForexFactory-Events für diesen Filter gefunden.</td></tr>`;
    return;
  }

  tbody.innerHTML = items.map(ev => {
    const icls = ev.impact === "High" ? "high" : ev.impact === "Medium" ? "medium" : "low";
    const ilbl = ev.impact === "High" ? "Hoch" : ev.impact === "Medium" ? "Mittel" : "Niedrig";
    const isNext = !ev._isPast && (`${ev.sortKey}_${ev.title}` === nextKey);
    const rowCls = ev._isPast ? "cal-past" : isNext ? "cal-next" : "";
    const statusBadge = ev._isPast
      ? `<span class="cal-past-badge">Vergangen</span>`
      : isNext
        ? `<span class="cal-next-badge">Nächstes</span>`
        : "";
    const hasActual = ev.actual && ev.actual !== "Offen" && ev.actual !== "—" && ev.actual !== "Vergangen";
    const se = (ev._isPast && ev.speechEval && typeof ev.speechEval === "object") ? ev.speechEval : null;
    let actColor = "var(--text)";
    let actTitle = "";
    if (hasActual && typeof _evalCalendarEventImpact === "function") {
      const impEv = _evalCalendarEventImpact(ev, true);
      if (impEv.cls === "bull") actColor = "var(--strong)";
      else if (impEv.cls === "bear") actColor = "var(--weak)";
      actTitle = impEv.note || "";
    }
    let actualDisplay;
    if (hasActual) {
      actualDisplay = `<span title="${escHtml(actTitle)}" style="font-weight:700; color:${actColor};">${escHtml(ev.actual)}</span>`;
    } else if (se) {
      const sePill = se.dir === "BULL" ? "strong" : se.dir === "BEAR" ? "weak" : "neutral";
      const seShort = se.dir === "BULL" ? "EUR/USD ↑" : se.dir === "BEAR" ? "EUR/USD ↓" : "Neutral →";
      const seTip = `${se.tone || ""}${se.reactionText ? " · " + se.reactionText : ""} — ${se.summary || ""}`;
      actualDisplay = `<span class="status-pill ${sePill}" title="${escHtml(seTip)}" style="padding:1px 6px; font-size:10px; white-space:nowrap;"><span class="status-dot"></span>${escHtml(seShort)}</span>`;
    } else {
      actualDisplay = ev._isPast
        ? `<span style="color:var(--text-muted); font-style:italic;">${ev.actual === "—" ? "—" : "Vergangen"}</span>`
        : `<span style="color:var(--text-muted);">Offen</span>`;
    }

    let speechSubHtml = "";
    if (se) {
      const safeUrl = se.url && /^https?:\/\//i.test(se.url) ? se.url : "";
      const sumTxt = se.summary ? escHtml(se.summary) : "";
      const srcLink = safeUrl
        ? `<a href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent); text-decoration:none; white-space:nowrap;">${escHtml(se.source || "Quelle")} &#8599;</a>`
        : `<span style="color:var(--text-muted);">${escHtml(se.source || "")}</span>`;
      const reactHtml = se.reactionText ? ` <span class="mono" style="color:var(--text-secondary);">· ${escHtml(se.reactionText)}</span>` : "";
      speechSubHtml = `<div style="font-size:10.5px; color:var(--text-secondary); margin-top:2px; line-height:1.35;"><strong>${escHtml(se.tone || "")}</strong>${reactHtml}${sumTxt ? ` — „${sumTxt}“` : ""} ${srcLink}</div>`;
    }

    return `
      <tr class="${rowCls}">
        <td class="mono" style="white-space:nowrap; color:var(--text-secondary);">${escHtml(ev.date)} <strong style="color:var(--text);">${escHtml(ev.time)}</strong>${statusBadge}</td>
        <td><span class="ccy-tag mono">${escHtml(ev.ccy)}</span></td>
        <td><span class="impact-badge ${icls}">${ilbl}</span></td>
        <td style="font-weight:${ev._isPast ? "400" : "500"};">${escHtml(ev.title)}${speechSubHtml}</td>
        <td class="num mono">${actualDisplay}</td>
        <td class="num mono" style="color:var(--text-secondary);">${escHtml(ev.forecast)}</td>
        <td class="num mono" style="color:var(--text-muted);">${escHtml(ev.previous)}</td>
      </tr>
    `;
  }).join("");
}

function renderNews() {
  const el = document.getElementById("news-list");
  const news = state.news || [];
  if (!news.length) {
    el.innerHTML = `<div style="padding:20px; font-size:12px; color:var(--text-muted);">Noch keine Live-RSS-Meldungen geladen…</div>`;
    return;
  }
  el.innerHTML = news.map(n => {
    const toneColor = n.tone === "Hawkish" ? "var(--strong)" : n.tone === "Dovish" ? "var(--weak)" : "var(--neutral)";
    const titleHtml = n.url
      ? `<a class="news-title" href="${n.url}" target="_blank" rel="noopener noreferrer">${n.title}</a>`
      : `<div class="news-title">${n.title}</div>`;
    return `
      <div class="news-item">
        <div class="news-meta">
          <div style="display:flex; align-items:center; gap:6px;">
            <span class="ccy-tag mono">${n.ccy}</span>
            <span style="font-weight:600; color:${toneColor};">${n.tone}</span>
            <span>· ${n.source || ""}</span>
          </div>
          <span class="mono">${n.date}</span>
        </div>
        ${titleHtml}
        <p class="news-detail">${n.detail}</p>
      </div>
    `;
  }).join("");
}

function renderWeightsAndSources() {
  const labels = {
    rates: "Zinsen & Zinswahrscheinlichkeit (EZB / Fed / FedWatch)",
    inflation: "Inflation (CPI, Core CPI, PCE/PCI, PPI)",
    labor: "Arbeitsmarkt (NFP & Arbeitslosenrate)",
    growth: "Wirtschaftswachstum (GDP / BIP)"
  };
  const sum = Object.values(state.weights).reduce((a, b) => a + b, 0);
  document.getElementById("weight-sum").textContent = `Summe: ${sum}%`;
  const wEl = document.getElementById("weight-controls");
  wEl.innerHTML = Object.keys(labels).map(k => `
    <div class="weight-row">
      <div class="weight-row-top">
        <span>${labels[k]}</span>
        <strong class="mono">${state.weights[k]}%</strong>
      </div>
      <input type="range" min="0" max="60" step="5" value="${state.weights[k]}" data-wk="${k}" class="prob-range w-slider" />
    </div>
  `).join("");

  wEl.querySelectorAll(".w-slider").forEach(sl => {
    sl.addEventListener("input", (e) => {
      state.weights[e.target.dataset.wk] = Number(e.target.value);
      renderWeightsAndSources();
      renderHero();
    });
  });

  const sources = state.sources || [];
  const okCount = sources.filter(s => s.status === "ok").length;
  document.getElementById("sources-summary-count").textContent = `${okCount}/${sources.length} Live-Quellen aktiv`;
  document.getElementById("sources-list").innerHTML = sources.map(s => `
    <span class="source-pill ${s.status}">
      <span class="status-dot"></span>
      <span>${s.label}</span>
    </span>
  `).join("");
}

// ============================================================================
// 6-MONTH HISTORICAL SVG CHARTS (CPI · NFP · GDP)
// ============================================================================
let cpiChartMode = "yoy";  // 'yoy' | 'mom'
let nfpChartMode = "nfp";  // 'nfp' | 'unemp'

function buildLineChartSvg(labels, seriesList, unit, refLine) {
  const W = 400, H = 185;
  const padL = 36, padR = 16, padT = 22, padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const allVals = seriesList.flatMap(s => s.values.filter(isNum));
  if (refLine !== null && refLine !== undefined) allVals.push(refLine);
  let minV = allVals.length ? Math.min(...allVals) : 0;
  let maxV = allVals.length ? Math.max(...allVals) : 1;
  const span = Math.max(0.5, maxV - minV);
  minV = minV - span * 0.18;
  maxV = maxV + span * 0.22;

  const xPos = (i) => padL + (labels.length > 1 ? (i / (labels.length - 1)) * plotW : plotW / 2);
  const yPos = (v) => padT + plotH - ((v - minV) / (maxV - minV)) * plotH;

  // Horizontal grid lines (3 ticks)
  const ticks = [minV, (minV + maxV) / 2, maxV];
  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;
  ticks.forEach(t => {
    const y = yPos(t).toFixed(1);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-width="1" />`;
    svg += `<text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" font-size="10" font-family="var(--font-mono)" fill="var(--text-muted)">${t.toFixed(1)}</text>`;
  });

  if (refLine !== null && refLine !== undefined) {
    const ry = yPos(refLine).toFixed(1);
    svg += `<line x1="${padL}" y1="${ry}" x2="${W - padR}" y2="${ry}" stroke="var(--neutral)" stroke-width="1" stroke-dasharray="4 3" opacity="0.75" />`;
    svg += `<text x="${W - padR}" y="${Number(ry) - 4}" text-anchor="end" font-size="9.5" font-family="var(--font-mono)" fill="var(--neutral)">Ziel ${refLine.toFixed(1)}${unit}</text>`;
  }

  // X-axis labels
  labels.forEach((lbl, i) => {
    svg += `<text x="${xPos(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="10" font-family="var(--font-mono)" fill="var(--text-muted)">${lbl}</text>`;
  });

  // Lines & points (cleanly skipping null/unpublished months)
  seriesList.forEach((ser, sIdx) => {
    const segPts = [];
    ser.values.forEach((v, i) => {
      if (isNum(v)) segPts.push(`${xPos(i).toFixed(1)},${yPos(v).toFixed(1)}`);
    });
    if (segPts.length >= 2) {
      svg += `<polyline fill="none" stroke="${ser.color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${segPts.join(" ")}" />`;
    }

    ser.values.forEach((v, i) => {
      if (!isNum(v)) return;
      const cx = xPos(i).toFixed(1);
      const cy = yPos(v).toFixed(1);
      const dy = sIdx === 0 ? -9 : 14;
      svg += `<circle cx="${cx}" cy="${cy}" r="3.4" fill="var(--bg-elevated)" stroke="${ser.color}" stroke-width="2"><title>${ser.name} (${labels[i]}): ${v.toFixed(1)}${unit}</title></circle>`;
      svg += `<text x="${cx}" y="${Number(cy) + dy}" text-anchor="middle" font-size="9.5" font-weight="600" font-family="var(--font-mono)" fill="${ser.color}">${v.toFixed(1)}</text>`;
    });
  });

  svg += `</svg>`;
  return svg;
}

function buildBarChartSvg(labels, values, unit, colorFn, refLine) {
  const W = 400, H = 185;
  const padL = 36, padR = 14, padT = 22, padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const allVals = [...values.filter(isNum), 0];
  if (refLine !== null && refLine !== undefined) allVals.push(refLine);
  let minV = Math.min(...allVals);
  let maxV = Math.max(...allVals);
  const span = Math.max(1, maxV - minV);
  if (minV < 0) minV -= span * 0.22;
  maxV += span * 0.22;

  const yPos = (v) => padT + plotH - ((v - minV) / (maxV - minV)) * plotH;
  const yZero = yPos(0);
  const slot = plotW / labels.length;
  const barW = Math.min(34, slot * 0.56);

  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;
  [minV, (minV + maxV) / 2, maxV].forEach(t => {
    const y = yPos(t).toFixed(1);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-width="1" />`;
    const lbl = unit === "K" ? Math.round(t) : t.toFixed(1);
    svg += `<text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" font-size="10" font-family="var(--font-mono)" fill="var(--text-muted)">${lbl}</text>`;
  });
  svg += `<line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${W - padR}" y2="${yZero.toFixed(1)}" stroke="var(--border)" stroke-width="1.1" />`;

  if (refLine !== null && refLine !== undefined) {
    const ry = yPos(refLine).toFixed(1);
    svg += `<line x1="${padL}" y1="${ry}" x2="${W - padR}" y2="${ry}" stroke="var(--neutral)" stroke-width="1" stroke-dasharray="4 3" opacity="0.7" />`;
  }

  values.forEach((v, i) => {
    const cx = padL + slot * i + slot / 2;
    svg += `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="10" font-family="var(--font-mono)" fill="var(--text-muted)">${labels[i]}</text>`;
    if (!isNum(v)) return;
    const x = cx - barW / 2;
    const yV = yPos(v);
    const yTop = Math.min(yV, yZero);
    const h = Math.max(2, Math.abs(yZero - yV));
    const fill = colorFn(v);
    const txt = unit === "K" ? `${v >= 0 ? "+" : ""}${Math.round(v)}K` : `${v >= 0 ? "+" : ""}${v.toFixed(1)}${unit}`;
    const lblY = v >= 0 ? (yTop - 5) : Math.min(H - 17, yTop + h + 11);

    svg += `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3.5" fill="${fill}" opacity="0.88"><title>${labels[i]}: ${txt}</title></rect>`;
    svg += `<text x="${cx.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="600" font-family="var(--font-mono)" fill="${v < 0 ? "var(--weak)" : "var(--text)"}">${txt}</text>`;
  });

  svg += `</svg>`;
  return svg;
}

function buildGroupedBarSvg(labels, eurVals, usdVals, unit) {
  const W = 400, H = 185;
  const padL = 34, padR = 12, padT = 22, padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const allVals = [...eurVals, ...usdVals, 0];
  let minV = Math.min(...allVals);
  let maxV = Math.max(...allVals);
  const span = Math.max(1, maxV - minV);
  if (minV < 0) minV -= span * 0.15;
  maxV += span * 0.24;

  const yPos = (v) => padT + plotH - ((v - minV) / (maxV - minV)) * plotH;
  const yZero = yPos(0);
  const slot = plotW / labels.length;
  const barW = Math.min(18, slot * 0.34);

  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;
  [minV, (minV + maxV) / 2, maxV].forEach(t => {
    const y = yPos(t).toFixed(1);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-width="1" />`;
    svg += `<text x="${padL - 5}" y="${Number(y) + 3.5}" text-anchor="end" font-size="10" font-family="var(--font-mono)" fill="var(--text-muted)">${t.toFixed(1)}</text>`;
  });
  svg += `<line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${W - padR}" y2="${yZero.toFixed(1)}" stroke="var(--border)" stroke-width="1.2" />`;

  labels.forEach((lbl, i) => {
    const cx = padL + slot * i + slot / 2;
    const drawOne = (v, xLeft, color, tag) => {
      const yV = yPos(v);
      const yTop = Math.min(yV, yZero);
      const h = Math.max(2, Math.abs(yZero - yV));
      svg += `<rect x="${xLeft.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2.5" fill="${color}" opacity="0.9"><title>${tag} (${lbl}): ${v.toFixed(1)}${unit}</title></rect>`;
      svg += `<text x="${(xLeft + barW / 2).toFixed(1)}" y="${(yTop - 4).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="600" font-family="var(--font-mono)" fill="${color}">${v.toFixed(1)}</text>`;
    };

    drawOne(eurVals[i], cx - barW - 1.5, "var(--eur)", "EUR GDP QoQ");
    drawOne(usdVals[i], cx + 1.5, "var(--strong)", "USD GDP ann.");
    svg += `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="10" font-family="var(--font-mono)" fill="var(--text-muted)">${lbl}</text>`;
  });

  svg += `</svg>`;
  return svg;
}

function renderHistoryCharts() {
  const h = state.history;
  if (!h) return;

  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const firstLast = (arr, labels) => {
    let first = null, last = null, lastLbl = "";
    (arr || []).forEach((v, i) => {
      if (isNum(v)) {
        if (first === null) first = v;
        last = v;
        lastLbl = (labels && labels[i]) ? labels[i] : "";
      }
    });
    return { first, last, lastLbl };
  };

  // 1. CPI Chart
  const cpi = h.cpi;
  const cpiSub = document.getElementById("cpi-chart-sub");
  const cpiLeg = document.getElementById("cpi-legend");
  const cpiFoot = document.getElementById("cpi-footer");
  if (cpiChartMode === "yoy") {
    cpiSub.textContent = "EUR HVPI (YoY %) vs. USD Core PCE (YoY %)";
    cpiLeg.innerHTML = `
      <div class="legend-items">
        <span class="legend-item"><span class="legend-swatch" style="background:var(--eur);"></span>EUR CPI YoY</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--strong);"></span>USD Core PCE YoY</span>
      </div>
      <span class="mono">6M Verlauf</span>
    `;
    document.getElementById("chart-cpi").innerHTML = buildLineChartSvg(
      cpi.labels,
      [
        { name: "EUR CPI YoY", values: cpi.eur, color: "var(--eur)" },
        { name: "USD Core PCE YoY", values: cpi.usd, color: "var(--strong)" }
      ],
      "%",
      2.0
    );
    const flEur = firstLast(cpi.eur, cpi.labels);
    const flUsd = firstLast(cpi.usd, cpi.labels);
    const dEur = (flEur.last !== null && flEur.first !== null) ? (flEur.last - flEur.first).toFixed(1) : "0.0";
    const dUsd = (flUsd.last !== null && flUsd.first !== null) ? (flUsd.last - flUsd.first).toFixed(1) : "0.0";
    cpiFoot.innerHTML =
      `<span>EUR (${escHtml(flEur.lastLbl)}): <strong class="mono">${flEur.last !== null ? flEur.last.toFixed(1) + "%" : "—"}</strong> (${Number(dEur) >= 0 ? "+" : ""}${dEur} Pp)</span>` +
      `<span>USD (${escHtml(flUsd.lastLbl)}): <strong class="mono">${flUsd.last !== null ? flUsd.last.toFixed(1) + "%" : "—"}</strong> (${Number(dUsd) >= 0 ? "+" : ""}${dUsd} Pp)</span>`;
  } else {
    cpiSub.textContent = "US CPI Monatsveränderung (MoM % · BLS)";
    cpiLeg.innerHTML = `
      <div class="legend-items">
        <span class="legend-item"><span class="legend-swatch" style="background:var(--strong);"></span>US CPI MoM %</span>
      </div>
      <span class="mono">Ziel ~0.2%</span>
    `;
    const momLabels = cpi.usd_cpi_mom_labels || cpi.labels;
    const momVals = (cpi.usd_cpi_mom || []).filter(isNum);
    document.getElementById("chart-cpi").innerHTML = buildBarChartSvg(
      momLabels,
      cpi.usd_cpi_mom,
      "%",
      (v) => v >= 0.35 ? "var(--strong)" : v < 0 ? "var(--weak)" : "var(--usd)",
      0.2
    );
    const avg = momVals.length ? (momVals.reduce((a, b) => a + b, 0) / momVals.length).toFixed(2) : "0.00";
    const flMom = firstLast(cpi.usd_cpi_mom, momLabels);
    const lastM = flMom.last !== null ? `${flMom.last >= 0 ? "+" : ""}${flMom.last.toFixed(2)}%` : "—";
    cpiFoot.innerHTML = `<span>6M-Ø: <strong class="mono">${Number(avg) >= 0 ? "+" : ""}${avg}% / Monat</strong></span><span>Letzter (${escHtml(flMom.lastLbl)}): <strong class="mono">${lastM}</strong></span>`;
  }

  // 2. NFP / Labor Chart
  const nfp = h.nfp;
  const nfpSub = document.getElementById("nfp-chart-sub");
  const nfpLeg = document.getElementById("nfp-legend");
  const nfpFoot = document.getElementById("nfp-footer");
  if (nfpChartMode === "nfp") {
    nfpSub.textContent = "US Non-Farm Payrolls (monatl. Stellenaufbau in Tsd.)";
    nfpLeg.innerHTML = `
      <div class="legend-items">
        <span class="legend-item"><span class="legend-swatch" style="background:var(--strong);"></span>Stark (&ge;100K)</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--neutral);"></span>Moderat</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--weak);"></span>Negativ</span>
      </div>
      <span class="mono">USA (BLS)</span>
    `;
    document.getElementById("chart-nfp").innerHTML = buildBarChartSvg(
      nfp.labels,
      nfp.usd_nfp,
      "K",
      (v) => v >= 100 ? "var(--strong)" : v >= 0 ? "var(--neutral)" : "var(--weak)",
      100
    );
    const nfpVals = (nfp.usd_nfp || []).filter(isNum);
    const avgNfp = nfpVals.length ? Math.round(nfpVals.reduce((a, b) => a + b, 0) / nfpVals.length) : 0;
    const flNfp = firstLast(nfp.usd_nfp, nfp.labels);
    const lastNfpStr = flNfp.last !== null ? `${flNfp.last >= 0 ? "+" : ""}${Math.round(flNfp.last)}K` : "—";
    nfpFoot.innerHTML = `<span>6M-Ø NFP: <strong class="mono">${avgNfp >= 0 ? "+" : ""}${avgNfp}K</strong></span><span>Aktuell (${escHtml(flNfp.lastLbl)}): <strong class="mono">${lastNfpStr}</strong></span>`;
  } else {
    nfpSub.textContent = "Arbeitslosenrate im 6-Monats-Vergleich (EUR vs. USD)";
    nfpLeg.innerHTML = `
      <div class="legend-items">
        <span class="legend-item"><span class="legend-swatch" style="background:var(--eur);"></span>EUR Quote %</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--strong);"></span>USD Quote %</span>
      </div>
      <span class="mono">Niedriger = stärker</span>
    `;
    document.getElementById("chart-nfp").innerHTML = buildLineChartSvg(
      nfp.labels,
      [
        { name: "EUR Arbeitslosenrate", values: nfp.eur_unemp, color: "var(--eur)" },
        { name: "USD Arbeitslosenrate", values: nfp.usd_unemp, color: "var(--strong)" }
      ],
      "%",
      null
    );
    const flEurU = firstLast(nfp.eur_unemp, nfp.labels);
    const flUsdU = firstLast(nfp.usd_unemp, nfp.labels);
    nfpFoot.innerHTML =
      `<span>EUR (${escHtml(flEurU.lastLbl)}): <strong class="mono">${flEurU.last !== null ? flEurU.last.toFixed(1) + "%" : "—"}</strong></span>` +
      `<span>USD (${escHtml(flUsdU.lastLbl)}): <strong class="mono">${flUsdU.last !== null ? flUsdU.last.toFixed(1) + "%" : "—"}</strong> (Vorteil USD)</span>`;
  }

  // 3. GDP Chart
  const gdp = h.gdp;
  document.getElementById("gdp-legend").innerHTML = `
    <div class="legend-items">
      <span class="legend-item"><span class="legend-swatch" style="background:var(--eur);"></span>EUR QoQ %</span>
      <span class="legend-item"><span class="legend-swatch" style="background:var(--strong);"></span>USD QoQ ann. %</span>
    </div>
    <span class="mono">6 Quartale</span>
  `;
  document.getElementById("chart-gdp").innerHTML = buildGroupedBarSvg(gdp.labels, gdp.eur, gdp.usd, "%");
  const lastEurG = gdp.eur[gdp.eur.length - 1];
  const lastUsdG = gdp.usd[gdp.usd.length - 1];
  document.getElementById("gdp-footer").innerHTML = `<span>EUR Q3: <strong class="mono">+${lastEurG.toFixed(1)}% QoQ</strong></span><span>USD Q3: <strong class="mono">+${lastUsdG.toFixed(1)}% ann.</strong></span>`;
}

// ============================================================================
// INTERACTIVE TRANSPOSED MACRO MATRICES (EURO & DXY) + 12M EUR/USD REACTIONS
// ============================================================================
let mxMonthsCount = 6;
let mxRegionView = "both"; // "both" | "eur" | "dxy"
let mxSelectedCell = { eur: null, dxy: null }; // { rowId, monthKey }
let m1yRangeDays = 375;
let m1yCcyFilter = "ALL";
let m1yCatFilter = "ALL";
let macro1yEventsBound = false;

function bindMacro1YControlsOnce() {
  if (macro1yEventsBound) return;
  macro1yEventsBound = true;

  const infoBtn = document.getElementById("macro-cmp-info-btn");
  const infoBox = document.getElementById("macro-cmp-info-box");
  if (infoBtn && infoBox) {
    infoBtn.addEventListener("click", () => {
      const open = infoBox.hasAttribute("hidden");
      if (open) infoBox.removeAttribute("hidden");
      else infoBox.setAttribute("hidden", "");
      infoBtn.setAttribute("aria-expanded", open ? "true" : "false");
    });
  }

  const monthsBar = document.getElementById("mx-months-btns");
  if (monthsBar) {
    monthsBar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-mx-months]");
      if (!btn) return;
      mxMonthsCount = Number(btn.getAttribute("data-mx-months")) || 6;
      monthsBar.querySelectorAll("button[data-mx-months]").forEach((b) => b.classList.toggle("active", b === btn));
      renderMacroCompareTables();
    });
  }

  const regionBar = document.getElementById("mx-region-btns");
  if (regionBar) {
    regionBar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-mx-region]");
      if (!btn) return;
      mxRegionView = btn.getAttribute("data-mx-region") || "both";
      regionBar.querySelectorAll("button[data-mx-region]").forEach((b) => b.classList.toggle("active", b === btn));
      renderMacroCompareTables();
    });
  }

  const wrap = document.getElementById("macro-matrices-wrap");
  if (wrap) {
    wrap.addEventListener("click", (e) => {
      const resetBtn = e.target.closest("button[data-mx-reset]");
      if (resetBtn) {
        const reg = resetBtn.getAttribute("data-mx-reset");
        if (reg && mxSelectedCell[reg] !== undefined) {
          mxSelectedCell[reg] = null;
          renderMacroCompareTables();
        }
        return;
      }
      const td = e.target.closest("td[data-mx-region][data-mx-row][data-mx-month]");
      if (!td) return;
      const reg = td.getAttribute("data-mx-region");
      const rowId = td.getAttribute("data-mx-row");
      const monthKey = td.getAttribute("data-mx-month");
      const cur = mxSelectedCell[reg];
      if (cur && cur.rowId === rowId && cur.monthKey === monthKey) {
        mxSelectedCell[reg] = null;
      } else {
        mxSelectedCell[reg] = { rowId, monthKey };
      }
      renderMacroCompareTables();
    });
  }

  const rangeBar = document.getElementById("m1y-range-btns");
  if (rangeBar) {
    rangeBar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-m1y-range]");
      if (!btn) return;
      m1yRangeDays = Number(btn.getAttribute("data-m1y-range")) || 375;
      rangeBar.querySelectorAll("button[data-m1y-range]").forEach((b) => b.classList.toggle("active", b === btn));
      renderMacro1YImpact();
    });
  }

  const ccyBar = document.getElementById("m1y-ccy-btns");
  if (ccyBar) {
    ccyBar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-m1y-ccy]");
      if (!btn) return;
      m1yCcyFilter = btn.getAttribute("data-m1y-ccy") || "ALL";
      ccyBar.querySelectorAll("button[data-m1y-ccy]").forEach((b) => b.classList.toggle("active", b === btn));
      renderMacro1YImpact();
    });
  }

  const catBar = document.getElementById("m1y-cat-btns");
  if (catBar) {
    catBar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-m1y-cat]");
      if (!btn) return;
      m1yCatFilter = btn.getAttribute("data-m1y-cat") || "ALL";
      catBar.querySelectorAll("button[data-m1y-cat]").forEach((b) => b.classList.toggle("active", b === btn));
      renderMacro1YImpact();
    });
  }
}

function renderMacroCompareTables() {
  bindMacro1YControlsOnce();
  const wrap = document.getElementById("macro-matrices-wrap");
  const asofEl = document.getElementById("macro-cmp-asof");
  if (!wrap) return;

  const m1y = state.macroHistory1Y;
  if (asofEl) {
    asofEl.textContent = (m1y && m1y.asOf) ? `Stand ${m1y.asOf}` : "Warte auf Live-Daten";
  }

  const rm = m1y && m1y.regionMatrices;
  if (!rm || !Array.isArray(rm.months) || !rm.months.length) {
    wrap.innerHTML = `<div class="empty-state">EURO- &amp; DXY-Makro-Matrizen werden beim nächsten Live-Update geladen …</div>`;
    return;
  }

  const visibleMonths = rm.months.slice(-mxMonthsCount);

  const buildRegionCard = (regionKey, badgeText, titleText, subtitleText, rows) => {
    if (!Array.isArray(rows) || !rows.length) return "";
    const sel = mxSelectedCell[regionKey];

    // Summary balance of latest signals on EUR/USD
    let bullCnt = 0, bearCnt = 0;
    rows.forEach((r) => {
      if (r.eurUsdDir === "bull") bullCnt += 1;
      else if (r.eurUsdDir === "bear") bearCnt += 1;
    });
    let summaryTxt = `Aktuell: ${bullCnt}× EUR/USD ↑ · ${bearCnt}× EUR/USD ↓`;

    const thMonths = visibleMonths.map((m) => `<th>${escHtml(m.label)}</th>`).join("");

    const tbodyHtml = rows.map((row) => {
      const pillCls = row.eurUsdDir === "bull" ? "bull" : (row.eurUsdDir === "bear" ? "bear" : "neutral");

      const monthCells = visibleMonths.map((m) => {
        const cell = row.cells ? row.cells[m.key] : null;
        if (!cell) {
          return `<td class="mx-val-cell"><span class="mx-empty-dot">&middot;</span></td>`;
        }
        const isLatest = row.latestMonthKey === m.key;
        const isSel = sel && sel.rowId === row.id && sel.monthKey === m.key;
        const cls = ["mx-val-cell", "has-data", isLatest ? "is-latest" : "", isSel ? "is-selected" : ""].filter(Boolean).join(" ");
        const qHtml = cell.qTag ? `<span class="mx-qtag">${escHtml(cell.qTag)}</span>` : "";
        const tip = `${row.label} (${cell.period}) · Ist: ${cell.str} | Prog.: ${cell.fcstStr} | Vorher: ${cell.prevStr} — Klicken für Details`;
        return `<td class="${cls}" data-mx-region="${regionKey}" data-mx-row="${escHtml(row.id)}" data-mx-month="${escHtml(m.key)}" title="${escHtml(tip)}">${qHtml}<span class="mx-num mono">${escHtml(cell.str)}</span></td>`;
      }).join("");

      return `
        <tr>
          <td class="mx-ind-cell">
            ${escHtml(row.label)}
            <span class="mx-ind-meta">Aktuell: ${escHtml(row.latestPeriod)}</span>
          </td>
          ${monthCells}
          <td class="mx-impact-cell">
            <div class="mx-impact-top">
              <span class="mx-latest-tag mono">${escHtml(row.latestStr)}</span>
              <span class="fx-imp-pill ${pillCls}">${escHtml(row.eurUsdLabel)}</span>
            </div>
            <span class="mx-impact-reason">${escHtml(row.reason)}</span>
          </td>
        </tr>
      `;
    }).join("");

    // Interactive inspector bar at bottom of card
    let inspectorHtml = "";
    let selRow = null, selCell = null;
    if (sel) {
      selRow = rows.find((r) => r.id === sel.rowId) || null;
      selCell = (selRow && selRow.cells) ? selRow.cells[sel.monthKey] : null;
    }

    if (selRow && selCell) {
      const sCls = selCell.eurUsdDir === "bull" ? "bull" : (selCell.eurUsdDir === "bear" ? "bear" : "neutral");
      let pipsHtml = "";
      if (typeof selCell.dayPips === "number" && Number.isFinite(selCell.dayPips)) {
        const pCls = selCell.dayPips >= 6 ? "pips-pos" : (selCell.dayPips <= -6 ? "pips-neg" : "pips-flat");
        const sign = selCell.dayPips > 0 ? "+" : "";
        pipsHtml = `<span class="mx-insp-kv">EUR/USD Tag: <strong class="${pCls} mono">${sign}${selCell.dayPips.toFixed(1)}p</strong></span>`;
      }
      inspectorHtml = `
        <div class="mx-inspector">
          <div class="mx-insp-left">
            <span class="mx-insp-title">${escHtml(badgeText)} &middot; ${escHtml(selRow.label)} (${escHtml(selCell.period)})</span>
            <div class="mx-insp-metrics">
              <span class="mx-insp-kv">Ist: <strong class="mono">${escHtml(selCell.str)}</strong></span>
              <span class="mx-insp-kv">Prog.: <strong class="mono">${escHtml(selCell.fcstStr)}</strong></span>
              <span class="mx-insp-kv">Vorher: <strong class="mono">${escHtml(selCell.prevStr)}</strong></span>
              ${selCell.dateDe ? `<span class="mx-insp-kv">Release: <strong class="mono">${escHtml(selCell.dateDe)}</strong></span>` : ""}
              ${pipsHtml}
            </div>
          </div>
          <div class="mx-insp-right">
            <span class="fx-imp-pill ${sCls}">${escHtml(selCell.eurUsdLabel)}</span>
            <span class="mx-insp-hint">${escHtml(selCell.reason)}</span>
            <button type="button" class="mflt-btn" data-mx-reset="${regionKey}" style="padding:3px 8px; font-size:10.5px;">Auswahl schließen</button>
          </div>
        </div>
      `;
    } else {
      inspectorHtml = `
        <div class="mx-inspector">
          <span class="mx-insp-hint">Interaktiv: Klicke oben auf eine beliebige Monatszahl, um Prognose, Vorwert, EUR/USD-Wirkung &amp; echte Tages-Pips anzuzeigen.</span>
          <span class="mx-insp-hint">Markierte Zahl = aktuellster Stand (bestimmt die rechte Spalte).</span>
        </div>
      `;
    }

    return `
      <div class="mx-card mx-${regionKey}">
        <div class="mx-card-head">
          <div class="mx-title-row">
            <span class="mx-region-badge ${regionKey}">${escHtml(badgeText)}</span>
            <div>
              <div class="mx-card-title">${escHtml(titleText)}</div>
              <div class="mx-card-hint">${escHtml(subtitleText)}</div>
            </div>
          </div>
          <span class="mx-score-chip mono">${escHtml(summaryTxt)}</span>
        </div>
        <div class="mx-table-wrap">
          <table class="mx-table">
            <thead>
              <tr>
                <th class="mx-col-ind">Indikator</th>
                ${thMonths}
                <th class="mx-col-impact">Aktueller Einfluss EUR/USD</th>
              </tr>
            </thead>
            <tbody>${tbodyHtml}</tbody>
          </table>
        </div>
        ${inspectorHtml}
      </div>
    `;
  };

  const parts = [];
  if (mxRegionView === "both" || mxRegionView === "eur") {
    parts.push(buildRegionCard(
      "eur",
      "EURO (EUR)",
      "Eurozone Makro-Daten",
      "Starke EUR-Daten stützen EUR/USD ↑ · Schwache EUR-Daten drücken EUR/USD ↓",
      rm.eur
    ));
  }
  if (mxRegionView === "both" || mxRegionView === "dxy") {
    parts.push(buildRegionCard(
      "dxy",
      "DXY (USA / USD)",
      "US-Makro-Daten (Dollar-Index Treiber)",
      "Starke US-Daten stärken DXY → drücken EUR/USD ↓ · Schwache US-Daten stützen EUR/USD ↑",
      rm.dxy
    ));
  }

  wrap.innerHTML = parts.join("");
}

// Independent filter & pagination state for USA & Eurozone ECB archive
const ecbArcState = {
  usa: { ind: "ALL", page: 1 },
  eurozone: { ind: "ALL", page: 1 },
  bound: false,
};

function bindEcbArchiveControlsOnce() {
  if (ecbArcState.bound) return;
  ecbArcState.bound = true;

  const wire = (regionKey, selId, prevId, nextId) => {
    const sel = document.getElementById(selId);
    const prev = document.getElementById(prevId);
    const next = document.getElementById(nextId);
    if (sel) {
      sel.addEventListener("change", () => {
        ecbArcState[regionKey].ind = sel.value || "ALL";
        ecbArcState[regionKey].page = 1;
        renderMacro1YImpact();
      });
    }
    if (prev) {
      prev.addEventListener("click", () => {
        if (ecbArcState[regionKey].page > 1) {
          ecbArcState[regionKey].page -= 1;
          renderMacro1YImpact();
        }
      });
    }
    if (next) {
      next.addEventListener("click", () => {
        ecbArcState[regionKey].page += 1;
        renderMacro1YImpact();
      });
    }
  };

  wire("usa", "ecb-arc-usa-select", "ecb-arc-usa-prev", "ecb-arc-usa-next");
  wire("eurozone", "ecb-arc-eu-select", "ecb-arc-eu-prev", "ecb-arc-eu-next");
}

function renderMacro1YImpact() {
  bindMacro1YControlsOnce();
  bindEcbArchiveControlsOnce();

  const m1y = state.macroHistory1Y;
  const split = (m1y && m1y.ecbSplitArchive) ? m1y.ecbSplitArchive : null;

  const fmtDePips = (v) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return "—";
    const sgn = v > 0 ? "+" : (v < 0 ? "−" : "");
    return `${sgn}${Math.abs(v).toFixed(1).replace(".", ",")} Pips`;
  };
  const fmtDePct = (v) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return "";
    const sgn = v > 0 ? "+" : (v < 0 ? "−" : "");
    return `${sgn}${Math.abs(v).toFixed(2).replace(".", ",")} %`;
  };

  const renderColumn = (regionKey, rows, selId, bodyId, infoId, prevId, nextId) => {
    const sel = document.getElementById(selId);
    const tbody = document.getElementById(bodyId);
    const infoEl = document.getElementById(infoId);
    const prevBtn = document.getElementById(prevId);
    const nextBtn = document.getElementById(nextId);
    if (!tbody) return;

    const allRows = Array.isArray(rows) ? rows : [];
    if (!allRows.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-state">Daten werden beim nächsten Live-Update geladen …</td></tr>`;
      if (infoEl) infoEl.textContent = "Seite 1 von 1 · 0 Werte";
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = true;
      return;
    }

    // Populate indicator dropdown cleanly while keeping current selection
    if (sel) {
      const uniqInds = [];
      allRows.forEach((r) => {
        if (r.indKey && !uniqInds.includes(r.indKey)) uniqInds.push(r.indKey);
      });
      const curVal = ecbArcState[regionKey].ind || "ALL";
      const optsSig = uniqInds.join("|");
      if (sel.dataset.optsSig !== optsSig) {
        sel.dataset.optsSig = optsSig;
        sel.innerHTML = `<option value="ALL">Alle Indikatoren</option>` +
          uniqInds.map((k) => `<option value="${escHtml(k)}">${escHtml(k)}</option>`).join("");
      }
      sel.value = (curVal === "ALL" || uniqInds.includes(curVal)) ? curVal : "ALL";
      ecbArcState[regionKey].ind = sel.value;
    }

    const activeInd = ecbArcState[regionKey].ind || "ALL";
    const filtered = activeInd === "ALL" ? allRows : allRows.filter((r) => r.indKey === activeInd);

    const perPage = 10;
    const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
    if (ecbArcState[regionKey].page > totalPages) ecbArcState[regionKey].page = totalPages;
    if (ecbArcState[regionKey].page < 1) ecbArcState[regionKey].page = 1;
    const curPage = ecbArcState[regionKey].page;

    const slice = filtered.slice((curPage - 1) * perPage, curPage * perPage);

    tbody.innerHTML = slice.map((r) => {
      const pips = Number(r.pips);
      const mvCls = pips > 0 ? "pos" : (pips < 0 ? "neg" : "flat");
      const linkHtml = r.url
        ? `<a class="ecb-ind-link" href="${escHtml(r.url)}" target="_blank" rel="noopener noreferrer">${escHtml(r.label)}</a>`
        : `<span class="ecb-ind-link">${escHtml(r.label)}</span>`;
      const subHtml = r.sub ? `<span class="ecb-ind-sub">${escHtml(r.sub)}</span>` : "";

      const fcst2Html = r.val2
        ? `<span class="ecb-fcst-val2">${escHtml(r.fcst2 || "—")}</span>${r.unit2 ? `<span class="ecb-ist-unit">${escHtml(r.unit2)}</span>` : ""}`
        : "";
      const ist2Html = r.val2
        ? `<span class="ecb-ist-val2">${escHtml(r.val2)}</span>${r.unit2 ? `<span class="ecb-ist-unit">${escHtml(r.unit2)}</span>` : ""}`
        : "";

      const istCls = r.surprise === "beat" ? "ecb-ist-val is-beat" : (r.surprise === "miss" ? "ecb-ist-val is-miss" : "ecb-ist-val");
      const winExtra = r.multiInWindow ? ` ·<br/>weitere Termine` : "";

      return `
        <tr>
          <td>
            <span class="ecb-date-main">${escHtml(r.dateDe)}</span>
            <span class="ecb-date-sub">${escHtml(r.timeVienna || "")}</span>
          </td>
          <td>
            ${linkHtml}
            ${subHtml}
          </td>
          <td class="ecb-period-cell">${escHtml(r.period || "")}</td>
          <td class="num">
            <span class="ecb-fcst-val">${escHtml(r.fcst1 || "—")}</span>
            ${r.unit1 ? `<span class="ecb-ist-unit">${escHtml(r.unit1)}</span>` : ""}
            ${fcst2Html}
          </td>
          <td class="num">
            <span class="${istCls}">${escHtml(r.val1 || "—")}</span>
            ${r.unit1 ? `<span class="ecb-ist-unit">${escHtml(r.unit1)}</span>` : ""}
            ${ist2Html}
          </td>
          <td class="num">
            <span class="ecb-fx-move ${mvCls}">${escHtml(fmtDePips(pips))} &middot;<br/>${escHtml(fmtDePct(r.pct))}</span>
            <span class="ecb-fx-win">${escHtml(r.winLabel || "")}${winExtra}</span>
          </td>
        </tr>
      `;
    }).join("");

    if (infoEl) {
      infoEl.textContent = `Seite ${curPage} von ${totalPages} · ${filtered.length} Werte`;
    }
    if (prevBtn) prevBtn.disabled = curPage <= 1;
    if (nextBtn) nextBtn.disabled = curPage >= totalPages;
  };

  renderColumn("usa", split ? split.usa : [], "ecb-arc-usa-select", "ecb-arc-usa-body", "ecb-arc-usa-info", "ecb-arc-usa-prev", "ecb-arc-usa-next");
  renderColumn("eurozone", split ? split.eurozone : [], "ecb-arc-eu-select", "ecb-arc-eu-body", "ecb-arc-eu-info", "ecb-arc-eu-prev", "ecb-arc-eu-next");
}

function buildPulseCurveSvg(points, opts) {
  if (!Array.isArray(points) || points.length < 2) {
    return `<div style="font-size:11px; color:var(--text-muted); padding:6px 0;">Verlaufsdaten werden beim nächsten Live-Abruf geladen…</div>`;
  }
  const {
    idPrefix = "pc",
    valKey = "v",
    color = "var(--accent)",
    height = 76,
    unit = "",
    decimals = 0,
    refLines = [],
    tooltipFn = null
  } = opts || {};

  const W = 320;
  const H = height;
  const padL = 6, padR = 34, padT = 8, padB = 8;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = points.map(p => Number(p[valKey]));
  const refVals = refLines.map(r => r.value);
  let minV = Math.min(...vals, ...refVals);
  let maxV = Math.max(...vals, ...refVals);
  const span = Math.max(1e-4, maxV - minV);
  minV -= span * 0.12;
  maxV += span * 0.12;

  const xAt = (i) => padL + (i / (points.length - 1)) * plotW;
  const yAt = (v) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;

  const coords = points.map((p, i) => [xAt(i), yAt(Number(p[valKey]))]);
  const lineD = coords.map((pt, i) => `${i === 0 ? "M" : "L"}${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(" ");
  const areaD = `${lineD} L${coords[coords.length - 1][0].toFixed(1)},${(H - padB).toFixed(1)} L${coords[0][0].toFixed(1)},${(H - padB).toFixed(1)} Z`;

  const refsSvg = refLines.map(r => {
    const ry = yAt(r.value);
    if (ry < padT - 2 || ry > H - padB + 2) return "";
    return `
      <line x1="${padL}" y1="${ry.toFixed(1)}" x2="${(W - padR).toFixed(1)}" y2="${ry.toFixed(1)}"
        stroke="${r.color}" stroke-width="1" stroke-dasharray="3 3" opacity="0.65" />
      <text x="${(W - padR + 4).toFixed(1)}" y="${(ry + 3).toFixed(1)}" fill="${r.color}"
        font-size="9" font-family="var(--font-mono)">${r.label}</text>
    `;
  }).join("");

  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const firstV = vals[0];
  const lastV = vals[vals.length - 1];
  const delta = lastV - firstV;
  const fmtV = (v) => decimals > 0 ? v.toFixed(decimals) : `${v > 0 ? "+" : ""}${Math.round(v)}`;
  const fmtDelta = (d) => decimals > 0 ? `${d >= 0 ? "+" : ""}${d.toFixed(decimals)}` : `${d >= 0 ? "+" : ""}${Math.round(d)}`;

  const hitDots = points.map((p, i) => {
    const cx = coords[i][0].toFixed(1);
    const cy = coords[i][1].toFixed(1);
    const tip = tooltipFn ? tooltipFn(p) : `${p.d}: ${fmtV(Number(p[valKey]))}${unit}`;
    return `<circle cx="${cx}" cy="${cy}" r="4.5" fill="transparent"><title>${escHtml(tip)}</title></circle>`;
  }).join("");

  const lastPt = coords[coords.length - 1];
  const gradId = `${idPrefix}_grad`;

  return `
    <div class="pulse-curve-wrap">
      <div class="pulse-curve-head mono">
        <span>Verlauf (${points.length}T): <strong>${fmtDelta(delta)}${unit}</strong></span>
        <span>Spanne: ${fmtV(rawMin)} .. ${fmtV(rawMax)}${unit}</span>
      </div>
      <svg class="pulse-curve-svg" viewBox="0 0 ${W} ${H}" style="height:${H}px;" role="img" aria-label="Verlaufskurve">
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${color}" stop-opacity="0.28" />
            <stop offset="100%" stop-color="${color}" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        ${refsSvg}
        <path d="${areaD}" fill="url(#${gradId})" />
        <path d="${lineD}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
        <circle cx="${lastPt[0].toFixed(1)}" cy="${lastPt[1].toFixed(1)}" r="3.2" fill="${color}" stroke="var(--bg-elevated)" stroke-width="1.5" />
        <text x="${(W - padR + 4).toFixed(1)}" y="${(padT + 4).toFixed(1)}" fill="var(--text-muted)" font-size="8.5" font-family="var(--font-mono)">${fmtV(rawMax)}</text>
        <text x="${(W - padR + 4).toFixed(1)}" y="${(H - padB).toFixed(1)}" fill="var(--text-muted)" font-size="8.5" font-family="var(--font-mono)">${fmtV(rawMin)}</text>
        ${hitDots}
      </svg>
      <div class="pulse-curve-foot mono">
        <span>${escHtml(points[0].d)}</span>
        <span>${escHtml(points[Math.floor(points.length / 2)].d)}</span>
        <span>${escHtml(points[points.length - 1].d)}</span>
      </div>
    </div>
  `;
}

function renderMarketPulse() {
  const mc = state.marketContext;
  if (!mc) return;

  // 1. Yield Spreads (2Y & 10Y) with 40-day trend curves
  const y = mc.yields;
  document.getElementById("yield-asof").textContent = y.asOf || "Aktuell";
  const sp2 = Math.round((y.de2y - y.us2y) * 100);
  const sp10 = Math.round((y.de10y - y.us10y) * 100);

  const renderSpreadBox = (idKey, title, deVal, usVal, spBps, hist) => {
    const cls = spBps <= -30 ? "weak" : spBps >= 30 ? "strong" : "neutral";
    const biasLbl = spBps < 0 ? "USD Vorteil" : spBps > 0 ? "EUR Vorteil" : "Parität";
    const col = cls === "weak" ? "var(--weak)" : cls === "strong" ? "var(--strong)" : "var(--neutral)";
    const curveHtml = buildPulseCurveSvg(hist, {
      idPrefix: idKey,
      valKey: "sp",
      color: col,
      height: 68,
      unit: " bps",
      decimals: 0,
      tooltipFn: (p) => `${p.d}: ${p.sp > 0 ? "+" : ""}${p.sp} bps (DE ${p.de.toFixed(2)}% vs US ${p.us.toFixed(2)}%)`
    });
    return `
      <div class="sub-box">
        <div class="sub-box-top">
          <span>${title}</span>
          <span class="status-pill ${cls}" style="padding:2px 6px; font-size:10.5px;">${biasLbl}</span>
        </div>
        <div class="spread-big mono" style="color:${col};">${spBps > 0 ? "+" : ""}${spBps} bps</div>
        <div class="yield-pair-line mono">
          <span>EUR/DE: <strong>${Number(deVal).toFixed(2)}%</strong></span>
          <span>US: <strong>${Number(usVal).toFixed(2)}%</strong></span>
        </div>
        ${curveHtml}
      </div>
    `;
  };

  const renderSingleYieldBox = (idKey, title, curVal, prevVal, hist, valKey, lineCol, invertForEur) => {
    const validHist = Array.isArray(hist) ? hist.filter(p => typeof p[valKey] === "number" && !Number.isNaN(p[valKey])) : [];
    const lastV = validHist.length ? Number(validHist[validHist.length - 1][valKey]) : Number(curVal);
    const prevV = validHist.length >= 2 ? Number(validHist[validHist.length - 2][valKey]) : Number(prevVal ?? curVal);
    const v5 = validHist.length >= 6 ? Number(validHist[validHist.length - 6][valKey]) : (validHist.length ? Number(validHist[0][valKey]) : lastV);
    const d1Bps = Math.round((lastV - prevV) * 100);
    const d5Bps = Math.round((lastV - v5) * 100);
    const eff5 = invertForEur ? -d5Bps : d5Bps;
    const cls = eff5 > 2 ? "strong" : eff5 < -2 ? "weak" : "neutral";
    const biasLbl = eff5 > 2 ? "5T: EUR/USD ↑" : eff5 < -2 ? "5T: EUR/USD ↓" : "5T: Stabil →";
    const curveHtml = buildPulseCurveSvg(validHist, {
      idPrefix: idKey,
      valKey,
      color: lineCol,
      height: 68,
      unit: "%",
      decimals: 2,
      tooltipFn: (p) => `${p.d}: ${title.split(" (")[0]} ${Number(p[valKey]).toFixed(2)}% (2Y Spread: ${p.sp > 0 ? "+" : ""}${p.sp} bps)`
    });
    return `
      <div class="sub-box">
        <div class="sub-box-top">
          <span>${title}</span>
          <span class="status-pill ${cls}" style="padding:2px 6px; font-size:10.5px;">${biasLbl}</span>
        </div>
        <div class="spread-big mono" style="color:${lineCol};">${Number(curVal).toFixed(2)}%</div>
        <div class="yield-pair-line mono">
          <span>Vortag: <strong>${prevV.toFixed(2)}%</strong> (${d1Bps >= 0 ? "+" : ""}${d1Bps} bps)</span>
          <span>5T: <strong>${d5Bps >= 0 ? "+" : ""}${d5Bps} bps</strong></span>
        </div>
        ${curveHtml}
      </div>
    `;
  };

  document.getElementById("yield-spreads-box").innerHTML =
    renderSpreadBox("sp2y", "2Y Spread (Zinserwartung)", y.de2y, y.us2y, sp2, y.history2y) +
    renderSpreadBox("sp10y", "10Y Spread (Langfrist-Zins)", y.de10y, y.us10y, sp10, y.history10y) +
    renderSingleYieldBox("us2yc", "US 2Y Yield (US02Y)", y.us2y, y.us2yPrev, y.history2y, "us", "#f59e0b", true) +
    renderSingleYieldBox("de2yc", "DE 2Y Yield (DE02Y · Bund)", y.de2y, y.de2yPrev, y.history2y, "de", "var(--eur)", false);

  // 2. VIX Risk-Sentiment + 40-day VIX trend curve with 16/22 regime lines
  const v = mc.vix;
  const vVal = Number(v.value);
  const vDiff = Number((vVal - Number(v.previous)).toFixed(2));
  let vCls = "neutral", vTag = "Neutral", vHint = "Ausgeglichenes Risiko-Umfeld ohne klaren Safe-Haven-Impuls.";
  if (vVal < 16) {
    vCls = "strong";
    vTag = "Risk-On (EUR-freundlich)";
    vHint = "Niedrige Aktien-Volatilität begünstigt Risiko-Währungen wie den EUR.";
  } else if (vVal >= 22) {
    vCls = "weak";
    vTag = vVal >= 28 ? "Starkes Risk-Off (USD Safe Haven)" : "Risk-Off (USD-freundlich)";
    vHint = "Hohe Volatilität treibt Kapital in den US-Dollar als sicheren Hafen → Druck auf EUR/USD.";
  }
  const vPct = Math.max(2, Math.min(98, ((vVal - 10) / 30) * 100));
  const vCol = vCls === "weak" ? "var(--weak)" : vCls === "strong" ? "var(--strong)" : "var(--neutral)";
  const vixCurveHtml = buildPulseCurveSvg(v.history, {
    idPrefix: "vixc",
    valKey: "v",
    color: vCol,
    height: 86,
    unit: "",
    decimals: 2,
    refLines: [
      { value: 16, label: "16", color: "var(--strong)" },
      { value: 22, label: "22", color: "var(--weak)" }
    ],
    tooltipFn: (p) => `${p.d}: VIX ${Number(p.v).toFixed(2)}`
  });

  document.getElementById("vix-box").innerHTML = `
    <div class="sub-box-top">
      <strong style="color:var(--text); font-size:12.5px;">CBOE VIX · Risk-Sentiment</strong>
      <span class="status-pill ${vCls}"><span class="status-dot"></span>${vTag}</span>
    </div>
    <div style="display:flex; align-items:baseline; justify-content:space-between; gap:8px;">
      <div class="mono" style="font-size:22px; font-weight:700; color:var(--text);">${vVal.toFixed(2)}</div>
      <div class="mono" style="font-size:11.5px; color:var(--text-secondary);">Vortag: ${Number(v.previous).toFixed(2)} (${vDiff >= 0 ? "+" : ""}${vDiff.toFixed(2)})</div>
    </div>
    <div class="vix-scale-track">
      <div class="vix-marker" style="left:${vPct.toFixed(1)}%;"></div>
    </div>
    <div class="vix-zones mono">
      <span>10 (Risk-On)</span>
      <span>16</span>
      <span>22 (Risk-Off)</span>
      <span>40+</span>
    </div>
    ${vixCurveHtml}
    <div style="font-size:11.5px; color:var(--text-muted); margin-top:2px;">${vHint}</div>
  `;

  // 3. PMI Comparison (>50 Expansion)
  const p = mc.pmi;
  document.getElementById("pmi-period-badge").textContent = p.period || "Aktuell";
  const pmiPct = (val) => Math.max(4, Math.min(96, ((Number(val) - 40) / 20) * 100));
  const pmiGap = (Number(p.eurComposite) - Number(p.usdComposite)).toFixed(1);
  document.getElementById("pmi-box").innerHTML = `
    <div class="sub-box-top">
      <strong style="color:var(--text); font-size:12.5px;">PMI Einkaufsmanagerindizes (&gt;50 = Wachstum)</strong>
      <span class="mono" style="color:${Number(pmiGap) < 0 ? 'var(--weak)' : 'var(--strong)'}; font-weight:600;">Spread ${pmiGap > 0 ? "+" : ""}${pmiGap} Pkt.</span>
    </div>
    <div class="cat-bar-row mono" style="margin-top:2px;">
      <span class="lbl">EUR</span>
      <div class="pmi-bar-wrap">
        <div class="pmi-50-mark"></div>
        <div class="bar-fill" style="width:${pmiPct(p.eurComposite).toFixed(1)}%; background:var(--eur);"></div>
      </div>
      <strong class="val" style="width:36px;">${Number(p.eurComposite).toFixed(1)}</strong>
    </div>
    <div class="cat-bar-row mono">
      <span class="lbl">USD</span>
      <div class="pmi-bar-wrap">
        <div class="pmi-50-mark"></div>
        <div class="bar-fill" style="width:${pmiPct(p.usdComposite).toFixed(1)}%; background:var(--strong);"></div>
      </div>
      <strong class="val" style="width:36px;">${Number(p.usdComposite).toFixed(1)}</strong>
    </div>
    <div style="display:flex; justify-content:space-between; font-size:11px; color:var(--text-muted); margin-top:2px;">
      <span>EUR Industrie: <strong class="mono" style="color:var(--text-secondary);">${p.eurManufacturing}</strong></span>
      <span>US Industrie: <strong class="mono" style="color:var(--text-secondary);">${p.usdManufacturing}</strong> · Dienste: <strong class="mono" style="color:var(--text-secondary);">${p.usdServices}</strong></span>
    </div>
  `;

  // 4. US Weekly Initial Jobless Claims
  const jc = mc.joblessClaims;
  const jcStrong = Number(jc.actual) <= Number(jc.forecast);
  document.getElementById("claims-box").innerHTML = `
    <div class="sub-box-top">
      <strong style="color:var(--text); font-size:12.5px;">US Initial Jobless Claims (wöchentlich)</strong>
      <span class="status-pill ${jcStrong ? 'strong' : 'weak'}" style="padding:2px 7px; font-size:11px;">${jcStrong ? 'USD Stark' : 'USD Schwach'}</span>
    </div>
    <div style="display:flex; align-items:baseline; justify-content:space-between; gap:8px;">
      <div class="mono" style="font-size:20px; font-weight:700; color:var(--text);">${jc.actual}K</div>
      <div class="mono" style="font-size:11.5px; color:var(--text-secondary);">Prognose: ${jc.forecast}K · Vorher: ${jc.previous}K</div>
    </div>
    <div style="font-size:11px; color:var(--text-muted);">${jc.period} · Unter 200K signalisiert angespannten US-Arbeitsmarkt (weniger Erstanträge = stärkerer USD).</div>
  `;

  // 5. CFTC COT Euro FX Futures Positioning + 26-Week Net Positioning Curve
  const cot = mc.cot;
  const levTotal = (cot.levLong + cot.levShort) || 1;
  const levLongPct = Math.round((cot.levLong / levTotal) * 100);
  const levNet = cot.levLong - cot.levShort;

  const assetTotal = (cot.assetLong + cot.assetShort) || 1;
  const assetLongPct = Math.round((cot.assetLong / assetTotal) * 100);
  const assetNet = cot.assetLong - cot.assetShort;

  const buildCotCurveSvg = (hist) => {
    if (!Array.isArray(hist) || hist.length < 2) {
      return `<div style="font-size:11px; color:var(--text-muted); padding:6px 0;">COT-Verlauf wird beim nächsten Live-Abruf geladen…</div>`;
    }
    const W = 360, H = 96;
    const padL = 6, padR = 40, padT = 8, padB = 8;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const levVals = hist.map(p => Number(p.lev));
    const amVals = hist.map(p => Number(p.am));
    let minV = Math.min(0, ...levVals, ...amVals);
    let maxV = Math.max(0, ...levVals, ...amVals);
    const span = Math.max(10, maxV - minV);
    minV -= span * 0.1;
    maxV += span * 0.1;

    const xAt = (i) => padL + (i / (hist.length - 1)) * plotW;
    const yAt = (val) => padT + (1 - (val - minV) / (maxV - minV)) * plotH;
    const pathFor = (arr) => arr.map((val, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(val).toFixed(1)}`).join(" ");

    const levCol = levVals[levVals.length - 1] >= 0 ? "var(--strong)" : "var(--weak)";
    const amCol = "var(--eur)";
    const yZero = yAt(0);

    const dLev = levVals[levVals.length - 1] - levVals[0];
    const dAm = amVals[amVals.length - 1] - amVals[0];
    const fmtNetK = (val) => `${val >= 0 ? "+" : ""}${val.toFixed(1)}K`;

    const hitDots = hist.map((p, i) => {
      const cx = xAt(i).toFixed(1);
      const tip = `${p.d}: Hedgefonds ${fmtNetK(Number(p.lev))} · Asset Mgr ${fmtNetK(Number(p.am))}`;
      return `<circle cx="${cx}" cy="${yAt(Number(p.lev)).toFixed(1)}" r="4.5" fill="transparent"><title>${escHtml(tip)}</title></circle>` +
             `<circle cx="${cx}" cy="${yAt(Number(p.am)).toFixed(1)}" r="4.5" fill="transparent"><title>${escHtml(tip)}</title></circle>`;
    }).join("");

    return `
      <div class="pulse-curve-wrap">
        <div class="pulse-curve-head mono" style="flex-wrap:wrap; gap:6px;">
          <span>Verlauf (${hist.length}W):</span>
          <span><span class="legend-swatch" style="background:${levCol}; vertical-align:middle; margin-right:3px;"></span>Hedgefonds <strong>${fmtNetK(dLev)}</strong></span>
          <span><span class="legend-swatch" style="background:${amCol}; vertical-align:middle; margin-right:3px;"></span>Asset Mgr <strong>${fmtNetK(dAm)}</strong></span>
        </div>
        <svg class="pulse-curve-svg" viewBox="0 0 ${W} ${H}" style="height:${H}px;" role="img" aria-label="COT Verlaufskurve">
          <line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${(W - padR).toFixed(1)}" y2="${yZero.toFixed(1)}"
            stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="3 3" opacity="0.55" />
          <text x="${(W - padR + 4).toFixed(1)}" y="${(yZero + 3).toFixed(1)}" fill="var(--text-muted)" font-size="8.5" font-family="var(--font-mono)">0</text>
          <path d="${pathFor(amVals)}" fill="none" stroke="${amCol}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
          <path d="${pathFor(levVals)}" fill="none" stroke="${levCol}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
          <circle cx="${xAt(hist.length - 1).toFixed(1)}" cy="${yAt(amVals[amVals.length - 1]).toFixed(1)}" r="3" fill="${amCol}" stroke="var(--bg-elevated)" stroke-width="1.3" />
          <circle cx="${xAt(hist.length - 1).toFixed(1)}" cy="${yAt(levVals[levVals.length - 1]).toFixed(1)}" r="3" fill="${levCol}" stroke="var(--bg-elevated)" stroke-width="1.3" />
          <text x="${(W - padR + 4).toFixed(1)}" y="${(padT + 4).toFixed(1)}" fill="var(--text-muted)" font-size="8.5" font-family="var(--font-mono)">${Math.round(Math.max(...levVals, ...amVals))}K</text>
          <text x="${(W - padR + 4).toFixed(1)}" y="${(H - padB).toFixed(1)}" fill="var(--text-muted)" font-size="8.5" font-family="var(--font-mono)">${Math.round(Math.min(...levVals, ...amVals))}K</text>
          ${hitDots}
        </svg>
        <div class="pulse-curve-foot mono">
          <span>${escHtml(hist[0].d)}</span>
          <span>${escHtml(hist[Math.floor(hist.length / 2)].d)}</span>
          <span>${escHtml(hist[hist.length - 1].d)}</span>
        </div>
      </div>
    `;
  };

  const fmtK = (n) => `${n >= 0 ? "+" : ""}${(n / 1000).toFixed(1)}K`;

  // Extract aligned weekly changes (Δ Netto, Δ Long, Δ Short) from official CFTC tffLev & tffAsset (newest->oldest) or cot.history fallback
  const buildCotDeltaSeries = () => {
    const levArr = Array.isArray(cot.tffLev) ? cot.tffLev : [];
    const amArr = Array.isArray(cot.tffAsset) ? cot.tffAsset : [];
    if (levArr.length >= 2 && amArr.length >= 2) {
      const amByIso = new Map(amArr.map(r => [r.iso, r]));
      const aligned = [];
      for (const lr of levArr) {
        const ar = amByIso.get(lr.iso);
        if (!ar) continue;
        aligned.push({
          iso: lr.iso,
          d: lr.d,
          date: lr.date || lr.d,
          dLev: Number((Number(lr.dNet || 0) / 1000).toFixed(1)),
          dLevL: Number((Number(lr.dLong || 0) / 1000).toFixed(1)),
          dLevS: Number((Number(lr.dShort || 0) / 1000).toFixed(1)),
          dAm: Number((Number(ar.dNet || 0) / 1000).toFixed(1)),
          dAmL: Number((Number(ar.dLong || 0) / 1000).toFixed(1)),
          dAmS: Number((Number(ar.dShort || 0) / 1000).toFixed(1))
        });
      }
      return aligned.reverse(); // chronological oldest -> newest
    }
    const h = Array.isArray(cot.history) ? cot.history : [];
    const out = [];
    for (let i = 1; i < h.length; i++) {
      out.push({
        iso: h[i].iso || h[i].d,
        d: h[i].d,
        date: h[i].d,
        dLev: Number((Number(h[i].lev) - Number(h[i - 1].lev)).toFixed(1)),
        dLevL: null,
        dLevS: null,
        dAm: Number((Number(h[i].am) - Number(h[i - 1].am)).toFixed(1)),
        dAmL: null,
        dAmS: null
      });
    }
    return out;
  };

  const allDeltas = buildCotDeltaSeries();
  const latestD = allDeltas.length ? allDeltas[allDeltas.length - 1] : null;
  const wowChip = (val) => {
    if (typeof val !== "number" || Number.isNaN(val)) return "";
    const cls = val > 0.05 ? "pos" : val < -0.05 ? "neg" : "";
    return `<span class="cot-wow-chip ${cls}" title="Veränderung zur Vorwoche (1W Δ Netto)">1W ${val >= 0 ? "+" : ""}${val.toFixed(1)}K</span>`;
  };

  if (typeof window._cotPulseDeltaMode === "undefined") window._cotPulseDeltaMode = "both";
  if (typeof window._cotPulseDeltaWin === "undefined") window._cotPulseDeltaWin = 16;

  const renderCotDeltaWidget = () => {
    const host = document.getElementById("cot-delta-widget");
    if (!host) return;
    if (allDeltas.length < 2) {
      host.innerHTML = "";
      return;
    }
    const mode = window._cotPulseDeltaMode || "both";
    const win = Math.min(allDeltas.length, window._cotPulseDeltaWin || 16);
    const rows = allDeltas.slice(-win);
    const n = rows.length;

    const W = 380, H = 104;
    const padL = 6, padR = 40, padT = 10, padB = 10;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const vals = [];
    rows.forEach(r => {
      if (mode === "both" || mode === "lev") vals.push(r.dLev);
      if (mode === "both" || mode === "am") vals.push(r.dAm);
    });
    const absMax = Math.max(8, ...vals.map(v => Math.abs(v))) * 1.12;
    const minV = -absMax;
    const maxV = absMax;
    const yAt = (v) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;
    const yZero = yAt(0);
    const stepX = plotW / n;

    let barsSvg = "";
    let smaSvg = "";
    if (mode === "both") {
      const pairW = Math.max(3, Math.min(9, stepX * 0.38));
      barsSvg = rows.map((r, i) => {
        const cx = padL + stepX * (i + 0.5);
        const drawBar = (val, xPos, fill, stroke) => {
          const yTop = val >= 0 ? yAt(val) : yZero;
          const h = Math.max(1.2, Math.abs(yAt(val) - yZero));
          return `<rect x="${xPos.toFixed(1)}" y="${yTop.toFixed(1)}" width="${pairW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.2" fill="${fill}" stroke="${stroke}" stroke-width="0.6" />`;
        };
        return (
          drawBar(r.dLev, cx - pairW - 0.6, "rgba(245, 158, 11, 0.72)", "#f59e0b") +
          drawBar(r.dAm, cx + 0.6, "rgba(59, 130, 246, 0.78)", "#60a5fa")
        );
      }).join("");
    } else {
      const key = mode === "lev" ? "dLev" : "dAm";
      const barW = Math.max(4, Math.min(16, stepX * 0.64));
      barsSvg = rows.map((r, i) => {
        const v = r[key];
        const cx = padL + stepX * (i + 0.5);
        const yTop = v >= 0 ? yAt(v) : yZero;
        const h = Math.max(1.4, Math.abs(yAt(v) - yZero));
        const fill = v >= 0 ? "rgba(22, 199, 132, 0.62)" : "rgba(234, 57, 67, 0.62)";
        const stroke = v >= 0 ? "#16c784" : "#ea3943";
        return `<rect x="${(cx - barW / 2).toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${fill}" stroke="${stroke}" stroke-width="0.8" />`;
      }).join("");

      // 4W rolling average trend line on single-group view
      const smaPts = [];
      for (let i = 0; i < n; i++) {
        const from = Math.max(0, i - 3);
        let s = 0;
        for (let k = from; k <= i; k++) s += rows[k][key];
        const avg = s / (i - from + 1);
        const cx = padL + stepX * (i + 0.5);
        smaPts.push(`${i === 0 ? "M" : "L"}${cx.toFixed(1)},${yAt(avg).toFixed(1)}`);
      }
      smaSvg = `<path d="${smaPts.join(" ")}" fill="none" stroke="#f0b429" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" opacity="0.9" />`;
    }

    const hitRects = rows.map((r, i) =>
      `<rect class="cot-delta-hit" data-idx="${i}" x="${(padL + i * stepX).toFixed(1)}" y="${padT}" width="${stepX.toFixed(1)}" height="${plotH}" fill="transparent" style="cursor:crosshair;" />`
    ).join("");

    const last4 = allDeltas.slice(-4);
    const sum4Lev = last4.reduce((a, r) => a + r.dLev, 0);
    const sum4Am = last4.reduce((a, r) => a + r.dAm, 0);
    const fmtS = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}K`;
    const colS = (v) => v > 0.05 ? "var(--strong)" : v < -0.05 ? "var(--weak)" : "var(--text-secondary)";

    const legendHtml = mode === "both"
      ? `<span><span class="legend-swatch" style="background:#f59e0b; vertical-align:middle; margin-right:3px;"></span>Hedgefonds</span>
         <span><span class="legend-swatch" style="background:#3b82f6; vertical-align:middle; margin-right:3px;"></span>Asset Mgr</span>`
      : `<span><span class="legend-swatch" style="background:var(--strong); vertical-align:middle; margin-right:3px;"></span>Aufbau (+)</span>
         <span><span class="legend-swatch" style="background:var(--weak); vertical-align:middle; margin-right:3px;"></span>Abbau (&minus;)</span>
         <span><span class="legend-swatch" style="background:#f0b429; vertical-align:middle; margin-right:3px;"></span>4W-&Oslash;</span>`;

    host.innerHTML = `
      <div class="cot-delta-head">
        <span class="mono" style="font-weight:700; color:var(--text);">Verlauf der Veränderungen (&Delta; Netto / Woche)</span>
        <div class="cot-delta-btns mono">
          <button type="button" class="cot-delta-btn ${mode === "both" ? "active" : ""}" data-cotdmode="both">Beide</button>
          <button type="button" class="cot-delta-btn ${mode === "lev" ? "active" : ""}" data-cotdmode="lev">Hedgef.</button>
          <button type="button" class="cot-delta-btn ${mode === "am" ? "active" : ""}" data-cotdmode="am">Asset Mgr</button>
          <button type="button" class="cot-delta-btn ${win === 16 ? "active" : ""}" data-cotdwin="16" style="margin-left:3px;">16W</button>
          <button type="button" class="cot-delta-btn ${win >= 26 ? "active" : ""}" data-cotdwin="26">26W</button>
        </div>
      </div>
      <div class="pulse-curve-head mono" style="font-size:10px; gap:10px; justify-content:flex-start;">
        ${legendHtml}
      </div>
      <div class="cot-delta-chart-host">
        <div class="cot-delta-tip mono" id="cot-delta-tip"></div>
        <svg class="pulse-curve-svg" id="cot-delta-svg" viewBox="0 0 ${W} ${H}" style="height:${H}px;" role="img" aria-label="Verlauf der wöchentlichen COT-Veränderungen">
          <line x1="${padL}" y1="${padT}" x2="${(W - padR).toFixed(1)}" y2="${padT}" stroke="rgba(148,163,184,0.12)" stroke-width="1" />
          <line x1="${padL}" y1="${(H - padB).toFixed(1)}" x2="${(W - padR).toFixed(1)}" y2="${(H - padB).toFixed(1)}" stroke="rgba(148,163,184,0.12)" stroke-width="1" />
          <line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${(W - padR).toFixed(1)}" y2="${yZero.toFixed(1)}" stroke="rgba(226,232,240,0.45)" stroke-width="1" stroke-dasharray="3 3" />
          <rect id="cot-delta-hi" x="0" y="${padT}" width="${stepX.toFixed(1)}" height="${plotH}" fill="rgba(148,163,184,0.10)" style="display:none;" />
          ${barsSvg}
          ${smaSvg}
          <text x="${(W - padR + 4).toFixed(1)}" y="${(padT + 4).toFixed(1)}" fill="var(--text-muted)" font-size="8.5" font-family="var(--font-mono)">+${Math.round(absMax)}K</text>
          <text x="${(W - padR + 4).toFixed(1)}" y="${(yZero + 3).toFixed(1)}" fill="var(--text-muted)" font-size="8.5" font-family="var(--font-mono)">0</text>
          <text x="${(W - padR + 4).toFixed(1)}" y="${(H - padB).toFixed(1)}" fill="var(--text-muted)" font-size="8.5" font-family="var(--font-mono)">-${Math.round(absMax)}K</text>
          ${hitRects}
        </svg>
      </div>
      <div class="pulse-curve-foot mono">
        <span>${escHtml(rows[0].d)}</span>
        <span>${escHtml(rows[Math.floor(n / 2)].d)}</span>
        <span>${escHtml(rows[n - 1].d)}</span>
      </div>
      <div class="cot-delta-summary mono">
        <span>4W-Flow Hedgefonds: <strong style="color:${colS(sum4Lev)};">${fmtS(sum4Lev)}</strong></span>
        <span>4W-Flow Asset Mgr: <strong style="color:${colS(sum4Am)};">${fmtS(sum4Am)}</strong></span>
      </div>
    `;

    host.querySelectorAll("[data-cotdmode]").forEach(btn => {
      btn.addEventListener("click", () => {
        window._cotPulseDeltaMode = btn.dataset.cotdmode || "both";
        renderCotDeltaWidget();
      });
    });
    host.querySelectorAll("[data-cotdwin]").forEach(btn => {
      btn.addEventListener("click", () => {
        window._cotPulseDeltaWin = Number(btn.dataset.cotdwin) || 16;
        renderCotDeltaWidget();
      });
    });

    const svgEl = document.getElementById("cot-delta-svg");
    const tipEl = document.getElementById("cot-delta-tip");
    const hiEl = document.getElementById("cot-delta-hi");
    if (svgEl && tipEl && hiEl) {
      svgEl.addEventListener("mousemove", (e) => {
        const hit = e.target.closest(".cot-delta-hit");
        if (!hit) return;
        const idx = Number(hit.dataset.idx);
        const r = rows[idx];
        if (!r) return;
        hiEl.setAttribute("x", (padL + idx * stepX).toFixed(1));
        hiEl.style.display = "block";
        const lsLev = r.dLevL !== null ? ` <span style="color:#94a3b8;">(L ${fmtS(r.dLevL)} / S ${fmtS(r.dLevS)})</span>` : "";
        const lsAm = r.dAmL !== null ? ` <span style="color:#94a3b8;">(L ${fmtS(r.dAmL)} / S ${fmtS(r.dAmS)})</span>` : "";
        const comb = r.dLev + r.dAm;
        tipEl.innerHTML = `
          <div style="font-weight:700; color:#f8fafc; margin-bottom:2px;">Woche ${escHtml(r.date)}</div>
          <div><span style="color:#f59e0b;">Hedgef.:</span> <strong style="color:${colS(r.dLev)};">${fmtS(r.dLev)}</strong>${lsLev}</div>
          <div><span style="color:#60a5fa;">Asset Mgr:</span> <strong style="color:${colS(r.dAm)};">${fmtS(r.dAm)}</strong>${lsAm}</div>
          <div style="margin-top:2px; padding-top:2px; border-top:1px solid rgba(148,163,184,0.2);">Gesamt-Flow: <strong style="color:${colS(comb)};">${fmtS(comb)}</strong></div>
        `;
        tipEl.style.display = "block";
        const rect = svgEl.getBoundingClientRect();
        if ((e.clientX - rect.left) > rect.width * 0.5) {
          tipEl.style.left = "6px";
          tipEl.style.right = "auto";
        } else {
          tipEl.style.left = "auto";
          tipEl.style.right = "44px";
        }
      });
      svgEl.addEventListener("mouseleave", () => {
        tipEl.style.display = "none";
        hiEl.style.display = "none";
      });
    }
  };

  document.getElementById("cot-box").innerHTML = `
    <div class="sub-box-top">
      <strong style="color:var(--text); font-size:12.5px;">CFTC COT-Report · EUR Futures (CME)</strong>
      <span class="mono">Stand ${cot.date} · OI ${(cot.openInterest / 1000).toFixed(0)}K</span>
    </div>
    <div style="display:flex; flex-direction:column; gap:7px; margin-top:2px;">
      <div>
        <div class="prob-label-row" style="font-size:11.5px; margin-bottom:3px;">
          <span>Hedgefonds (Leveraged Funds)</span>
          <strong class="mono" style="color:${levNet >= 0 ? 'var(--strong)' : 'var(--weak)'};">Netto ${fmtK(levNet)} (${levLongPct}% Long)${latestD ? wowChip(latestD.dLev) : ""}</strong>
        </div>
        <div class="cot-split-track">
          <div class="cot-long-fill" style="width:${levLongPct}%;"></div>
          <div class="cot-short-fill" style="width:${100 - levLongPct}%;"></div>
        </div>
      </div>
      <div>
        <div class="prob-label-row" style="font-size:11.5px; margin-bottom:3px;">
          <span>Asset Manager (Institutionelle)</span>
          <strong class="mono" style="color:${assetNet >= 0 ? 'var(--strong)' : 'var(--weak)'};">Netto ${fmtK(assetNet)} (${assetLongPct}% Long)${latestD ? wowChip(latestD.dAm) : ""}</strong>
        </div>
        <div class="cot-split-track">
          <div class="cot-long-fill" style="width:${assetLongPct}%;"></div>
          <div class="cot-short-fill" style="width:${100 - assetLongPct}%;"></div>
        </div>
      </div>
    </div>
    ${buildCotCurveSvg(cot.history)}
    <div id="cot-delta-widget" class="cot-delta-wrap"></div>
  `;

  renderCotDeltaWidget();
  renderCotLegacyPanel();
}

let activeCotGroup = "tffLev";
let activeCotLegacyMetric = "net";
let activeCotLegacyWin = 26;

const COT_GROUP_META = {
  tffLev: {
    label: "Leveraged Funds (TFF)",
    short: "Hedgefonds / CTAs · Fast Money",
    report: "CFTC TFF Futures Only"
  },
  tffAsset: {
    label: "Asset Manager (TFF)",
    short: "Pensionskassen / Fonds · Real Money",
    report: "CFTC TFF Futures Only"
  },
  legacy: {
    label: "Non-Commercials (Legacy)",
    short: "Large Speculators · Klassische Referenz",
    report: "CFTC Legacy Futures Only"
  }
};

function renderCotLegacyPanel() {
  const divEl = document.getElementById("cot-divergence-bar");
  const kpiEl = document.getElementById("cot-legacy-kpis");
  const chartEl = document.getElementById("cot-legacy-chart");
  const tblEl = document.getElementById("cot-legacy-table");
  const ctrlEl = document.getElementById("cot-legacy-controls");
  if (!kpiEl || !chartEl || !tblEl) return;

  if (ctrlEl && !ctrlEl.dataset.bound) {
    ctrlEl.dataset.bound = "1";
    ctrlEl.addEventListener("click", (e) => {
      const gBtn = e.target.closest(".cot-group-btn");
      if (gBtn) {
        activeCotGroup = gBtn.dataset.cotGroup || "tffLev";
        ctrlEl.querySelectorAll(".cot-group-btn").forEach(b => b.classList.toggle("btn-active", b === gBtn));
        renderCotLegacyPanel();
        return;
      }
      const mBtn = e.target.closest(".cot-metric-btn");
      if (mBtn) {
        activeCotLegacyMetric = mBtn.dataset.cotMetric || "net";
        ctrlEl.querySelectorAll(".cot-metric-btn").forEach(b => b.classList.toggle("btn-active", b === mBtn));
        renderCotLegacyPanel();
        return;
      }
      const wBtn = e.target.closest(".cot-win-btn");
      if (wBtn) {
        activeCotLegacyWin = Number(wBtn.dataset.cotWin) || 26;
        ctrlEl.querySelectorAll(".cot-win-btn").forEach(b => b.classList.toggle("btn-active", b === wBtn));
        renderCotLegacyPanel();
      }
    });
  }

  const cotObj = state.marketContext?.cot || {};
  const levRows = Array.isArray(cotObj.tffLev) ? cotObj.tffLev : [];
  const assetRows = Array.isArray(cotObj.tffAsset) ? cotObj.tffAsset : [];
  const legacyRows = Array.isArray(cotObj.legacy) ? cotObj.legacy : [];

  // Fall back gracefully if the selected group isn't populated yet
  let groupKey = activeCotGroup;
  let allRows = groupKey === "tffLev" ? levRows : groupKey === "tffAsset" ? assetRows : legacyRows;
  if (allRows.length < 2) {
    if (levRows.length >= 2) { groupKey = "tffLev"; allRows = levRows; }
    else if (assetRows.length >= 2) { groupKey = "tffAsset"; allRows = assetRows; }
    else if (legacyRows.length >= 2) { groupKey = "legacy"; allRows = legacyRows; }
  }

  const fmtIntDe = (n) => Math.round(Number(n) || 0).toLocaleString("de-DE");
  const fmtSgnIntDe = (n) => {
    const v = Math.round(Number(n) || 0);
    return `${v > 0 ? "+" : ""}${v.toLocaleString("de-DE")}`;
  };
  const fmtPctDe = (n, signed = false) => {
    const v = Number(n) || 0;
    const s = Math.abs(v).toFixed(2).replace(".", ",");
    if (v < 0) return `-${s}%`;
    return `${signed && v > 0 ? "+" : ""}${s}%`;
  };

  // Render Fast Money (Leveraged Funds) vs Real Money (Asset Manager) Divergence Banner
  if (divEl && levRows.length && assetRows.length) {
    const l0 = levRows[0];
    const a0 = assetRows[0];
    const alignedBull = l0.net > 0 && a0.net > 0;
    const alignedBear = l0.net < 0 && a0.net < 0;
    let regimeBadge = "";
    let regimeHint = "";
    if (alignedBull) {
      regimeBadge = `<span class="cot-div-pill">Konsens: Beide EUR-Long</span>`;
      regimeHint = "Fast Money &amp; Real Money ziehen gemeinsam Long — stabiler struktureller Aufwärtsdruck.";
    } else if (alignedBear) {
      regimeBadge = `<span class="cot-div-pill bear">Konsens: Beide EUR-Short</span>`;
      regimeHint = "Fast Money &amp; Real Money ziehen gemeinsam Short — intakter Abwärtsdruck.";
    } else if (a0.net > 0 && l0.net < 0) {
      regimeBadge = `<span class="cot-div-pill warn">Divergenz: Real Money Long vs. Hedgefonds Short</span>`;
      regimeHint = "Asset Manager stützen Dips strukturell — bei positiven EUR-/schwachen US-Daten hohes Short-Covering-Potenzial der Hedgefonds.";
    } else {
      regimeBadge = `<span class="cot-div-pill warn">Divergenz: Hedgefonds Long vs. Real Money Short</span>`;
      regimeHint = "Kurzfristige Hedgefonds-Longs laufen gegen langfristige Kapitalflüsse — erhöhtes Rücksetzer-Risiko an Widerständen.";
    }
    divEl.innerHTML = `
      <div class="cot-div-left">
        ${regimeBadge}
        <span class="mono"><strong>Lev. Funds:</strong> <span style="color:${l0.net >= 0 ? '#60a5fa' : '#f87171'};">${fmtIntDe(l0.net)}</span> (${fmtPctDe(l0.longPct)} L)</span>
        <span style="opacity:0.4;">·</span>
        <span class="mono"><strong>Asset Mgr:</strong> <span style="color:${a0.net >= 0 ? '#60a5fa' : '#f87171'};">${fmtIntDe(a0.net)}</span> (${fmtPctDe(a0.longPct)} L)</span>
        <span style="opacity:0.4;">·</span>
        <span class="mono"><strong>Open Interest:</strong> ${fmtIntDe(l0.openInterest)} (${fmtSgnIntDe(l0.dOi)})</span>
      </div>
      <div style="font-size:11.5px; color:var(--text-muted);">${regimeHint}</div>
    `;
    divEl.style.display = "flex";
  } else if (divEl) {
    divEl.style.display = "none";
  }

  if (!Array.isArray(allRows) || allRows.length < 2) {
    kpiEl.innerHTML = "";
    chartEl.innerHTML = `<div style="font-size:12px; color:var(--text-muted); padding:8px 0;">CFTC COT-Daten werden beim nächsten Live-Abruf geladen…</div>`;
    tblEl.innerHTML = "";
    return;
  }

  const gMeta = COT_GROUP_META[groupKey] || COT_GROUP_META.tffLev;
  const rowsDesc = allRows.slice(0, Math.min(activeCotLegacyWin, allRows.length));
  const rowsAsc = [...rowsDesc].reverse(); // oldest -> newest for chart & trendline
  const latest = rowsDesc[0];

  // Compute 52W COT Index (Percentile of latest Net Position across all available rows)
  const allNets = allRows.map(r => Number(r.net));
  const min52 = Math.min(...allNets);
  const max52 = Math.max(...allNets);
  const cotIndex52 = max52 > min52 ? Math.round(((latest.net - min52) / (max52 - min52)) * 100) : 50;
  const cotIdxTone = cotIndex52 <= 20
    ? { lbl: "Extrem Short (Squeeze-Potenzial)", col: "var(--strong)" }
    : cotIndex52 >= 80
      ? { lbl: "Extrem Long (Überkauft-Risiko)", col: "var(--weak)" }
      : { lbl: "Neutrales Regime", col: "var(--text-secondary)" };

  // Compute OLS linear regression trendline on active series
  const vals = rowsAsc.map(r => activeCotLegacyMetric === "longPct" ? Number(r.longPct) : Number(r.net));
  const n = vals.length;
  const meanX = (n - 1) / 2;
  const meanY = vals.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - meanX) * (vals[i] - meanY);
    den += (i - meanX) * (i - meanX);
  }
  const slope = den > 0 ? num / den : 0;
  const intercept = meanY - slope * meanX;
  const trendVals = vals.map((_, i) => intercept + slope * i);

  // 4-week moving average
  const sma4 = vals.map((_, i) => {
    const start = Math.max(0, i - 3);
    const slice = vals.slice(start, i + 1);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  });

  const slopeTxt = activeCotLegacyMetric === "longPct"
    ? `${slope >= 0 ? "+" : ""}${slope.toFixed(2).replace(".", ",")}% / Woche`
    : `${slope >= 0 ? "+" : ""}${(slope / 1000).toFixed(1).replace(".", ",")}K / Woche`;
  const trendDirLbl = slope > 0 ? "Aufwärtstrend (EUR-Aufbau)" : slope < 0 ? "Abwärtstrend (EUR-Abbau)" : "Seitwärts";
  const trendDirCol = slope >= 0 ? "var(--strong)" : "var(--weak)";

  // 1) KPI Strip
  kpiEl.innerHTML = `
    <div class="cot-kpi-card">
      <span class="cot-kpi-label">${escHtml(gMeta.label)} · Net (${escHtml(latest.date)})</span>
      <span class="cot-kpi-val mono" style="color:${latest.net >= 0 ? '#60a5fa' : '#f87171'};">${fmtIntDe(latest.net)}</span>
      <span class="cot-kpi-sub mono">WoW: <strong style="color:${latest.dNet >= 0 ? 'var(--strong)' : 'var(--weak)'};">${fmtSgnIntDe(latest.dNet)}</strong> Kontrakte</span>
    </div>
    <div class="cot-kpi-card">
      <span class="cot-kpi-label">Long % / Short %</span>
      <span class="cot-kpi-val mono">${fmtPctDe(latest.longPct)} / ${fmtPctDe(latest.shortPct)}</span>
      <span class="cot-kpi-sub mono">Net Change: <strong style="color:${latest.netChangePct >= 0 ? '#60a5fa' : '#f87171'};">${fmtPctDe(latest.netChangePct, true)}</strong></span>
    </div>
    <div class="cot-kpi-card">
      <span class="cot-kpi-label">${allRows.length}W COT-Index (Perzentil)</span>
      <span class="cot-kpi-val mono" style="color:${cotIdxTone.col};">${cotIndex52} / 100</span>
      <span class="cot-kpi-sub">${cotIdxTone.lbl}</span>
    </div>
    <div class="cot-kpi-card">
      <span class="cot-kpi-label">OLS-Trendlinie (${n}W)</span>
      <span class="cot-kpi-val mono" style="color:${trendDirCol};">${slopeTxt}</span>
      <span class="cot-kpi-sub">${trendDirLbl}</span>
    </div>
  `;

  // 2) Interactive SVG Trendline Chart
  const W = 920, H = 215;
  const padL = 62, padR = 18, padT = 16, padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const isPct = activeCotLegacyMetric === "longPct";
  const refVal = isPct ? 50 : 0;

  let minV = Math.min(refVal, ...vals, ...trendVals);
  let maxV = Math.max(refVal, ...vals, ...trendVals);
  const span = Math.max(isPct ? 10 : 25000, maxV - minV);
  minV -= span * 0.1;
  maxV += span * 0.1;

  const xAt = (i) => padL + (i / (n - 1)) * plotW;
  const yAt = (v) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;
  const yRef = yAt(refVal);

  const linePath = (arr) => arr.map((v, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(" ");
  const mainD = linePath(vals);
  const smaD = linePath(sma4);
  const areaD = `${mainD} L${xAt(n - 1).toFixed(1)},${yRef.toFixed(1)} L${xAt(0).toFixed(1)},${yRef.toFixed(1)} Z`;

  const yTicks = 4;
  const gridLines = [];
  for (let t = 0; t <= yTicks; t++) {
    const v = minV + ((maxV - minV) * t) / yTicks;
    const y = yAt(v);
    const lbl = isPct ? `${v.toFixed(0)}%` : `${Math.round(v / 1000)}K`;
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.12)" stroke-width="1" />` +
      `<text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="10.5" font-family="var(--font-mono)">${lbl}</text>`
    );
  }

  // X-axis date ticks (~6 evenly spaced labels)
  const xStep = Math.max(1, Math.floor((n - 1) / 5));
  const xTicksHtml = [];
  for (let i = 0; i < n; i += xStep) {
    xTicksHtml.push(`<text x="${xAt(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="#94a3b8" font-size="10.5" font-family="var(--font-mono)">${escHtml(rowsAsc[i].d)}</text>`);
  }
  if ((n - 1) % xStep !== 0) {
    xTicksHtml.push(`<text x="${xAt(n - 1).toFixed(1)}" y="${H - 6}" text-anchor="end" fill="#cbd5e1" font-size="10.5" font-family="var(--font-mono)">${escHtml(rowsAsc[n - 1].d)}</text>`);
  }

  const lastX = xAt(n - 1).toFixed(1);
  const lastY = yAt(vals[n - 1]).toFixed(1);
  const lastDotCol = vals[n - 1] >= refVal ? "#60a5fa" : "#f87171";

  const hitTargets = rowsAsc.map((r, i) => {
    const x = xAt(i);
    const colW = Math.max(8, plotW / Math.max(1, n - 1));
    return `<rect class="cot-hit" data-idx="${i}" x="${(x - colW / 2).toFixed(1)}" y="${padT}" width="${colW.toFixed(1)}" height="${plotH}" fill="transparent" style="cursor:crosshair;" />`;
  }).join("");

  chartEl.innerHTML = `
    <div class="cot-trend-head">
      <div>
        <strong style="color:var(--text);">${escHtml(gMeta.label)} · ${isPct ? "Long-Anteil (%)" : "Net Position (Kontrakte)"} &amp; Trendlinie (${n}W)</strong>
        <span style="margin-left:8px; color:var(--text-muted); font-size:11px;">${escHtml(gMeta.short)}</span>
      </div>
      <div class="cot-trend-legend mono">
        <span class="cot-leg-item"><span class="cot-leg-line" style="background:#60a5fa;"></span>${isPct ? "Long %" : "Net Position"}</span>
        <span class="cot-leg-item"><span class="cot-leg-line" style="background:#38bdf8; opacity:0.8;"></span>4W-SMA</span>
        <span class="cot-leg-item"><span class="cot-leg-dash"></span>OLS-Trendlinie (${slopeTxt})</span>
      </div>
    </div>
    <div class="cot-trend-svg-wrap">
      <div class="cot-trend-tip mono" id="cot-trend-tip"></div>
      <svg class="cot-trend-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="CFTC COT Trendlinie">
        <defs>
          <clipPath id="cot-clip-pos"><rect x="${padL}" y="${padT}" width="${plotW}" height="${Math.max(0, yRef - padT).toFixed(1)}" /></clipPath>
          <clipPath id="cot-clip-neg"><rect x="${padL}" y="${yRef.toFixed(1)}" width="${plotW}" height="${Math.max(0, padT + plotH - yRef).toFixed(1)}" /></clipPath>
        </defs>
        ${gridLines.join("")}
        <path d="${areaD}" fill="rgba(59, 130, 246, 0.20)" clip-path="url(#cot-clip-pos)" />
        <path d="${areaD}" fill="rgba(239, 68, 68, 0.22)" clip-path="url(#cot-clip-neg)" />
        <line x1="${padL}" y1="${yRef.toFixed(1)}" x2="${W - padR}" y2="${yRef.toFixed(1)}" stroke="rgba(226,232,240,0.45)" stroke-width="1.2" stroke-dasharray="4 4" />
        <path d="${smaD}" fill="none" stroke="#38bdf8" stroke-width="1.5" stroke-opacity="0.72" stroke-linejoin="round" />
        <line x1="${xAt(0).toFixed(1)}" y1="${yAt(trendVals[0]).toFixed(1)}" x2="${xAt(n - 1).toFixed(1)}" y2="${yAt(trendVals[n - 1]).toFixed(1)}" stroke="#f59e0b" stroke-width="2.2" stroke-dasharray="7 5" />
        <path d="${mainD}" fill="none" stroke="#93c5fd" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />
        <circle cx="${lastX}" cy="${lastY}" r="4.2" fill="${lastDotCol}" stroke="#0f172a" stroke-width="1.8" />
        <line id="cot-hover-line" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="rgba(248,250,252,0.45)" stroke-width="1" stroke-dasharray="2 2" style="display:none;" />
        <circle id="cot-hover-dot" cx="0" cy="0" r="4.5" fill="#f59e0b" stroke="#0f172a" stroke-width="1.8" style="display:none;" />
        ${xTicksHtml.join("")}
        ${hitTargets}
      </svg>
    </div>
  `;

  // Bind hover tooltip on SVG
  const tipEl = document.getElementById("cot-trend-tip");
  const hoverLine = document.getElementById("cot-hover-line");
  const hoverDot = document.getElementById("cot-hover-dot");
  const svgEl = chartEl.querySelector(".cot-trend-svg");
  if (svgEl && tipEl && hoverLine && hoverDot) {
    svgEl.addEventListener("mousemove", (e) => {
      const hit = e.target.closest(".cot-hit");
      if (!hit) return;
      const idx = Number(hit.dataset.idx);
      const r = rowsAsc[idx];
      if (!r) return;
      const cx = xAt(idx).toFixed(1);
      const cy = yAt(vals[idx]).toFixed(1);
      hoverLine.setAttribute("x1", cx);
      hoverLine.setAttribute("x2", cx);
      hoverLine.style.display = "block";
      hoverDot.setAttribute("cx", cx);
      hoverDot.setAttribute("cy", cy);
      hoverDot.style.display = "block";

      tipEl.innerHTML = `
        <div style="font-weight:700; color:#f8fafc; margin-bottom:2px;">${escHtml(gMeta.label)} · ${escHtml(r.date)}</div>
        <div>Net: <strong style="color:${r.net >= 0 ? '#60a5fa' : '#f87171'};">${fmtIntDe(r.net)}</strong> (${fmtPctDe(r.netChangePct, true)} WoW)</div>
        <div>Long: <strong style="color:#93c5fd;">${fmtIntDe(r.long)}</strong> (${fmtPctDe(r.longPct)}) · Δ ${fmtSgnIntDe(r.dLong)}</div>
        <div>Short: <strong style="color:#fca5a5;">${fmtIntDe(r.short)}</strong> (${fmtPctDe(r.shortPct)}) · Δ ${fmtSgnIntDe(r.dShort)}</div>
        <div style="color:#cbd5e1;">Open Interest: <strong>${fmtIntDe(r.openInterest)}</strong> (Δ ${fmtSgnIntDe(r.dOi || 0)})</div>
      `;
      tipEl.style.display = "block";
      const rect = svgEl.getBoundingClientRect();
      const relX = e.clientX - rect.left;
      if (relX > rect.width * 0.58) {
        tipEl.style.left = "10px";
        tipEl.style.right = "auto";
      } else {
        tipEl.style.left = "auto";
        tipEl.style.right = "10px";
      }
    });
    svgEl.addEventListener("mouseleave", () => {
      tipEl.style.display = "none";
      hoverLine.style.display = "none";
      hoverDot.style.display = "none";
    });
  }

  // 3) 10-Column Heatmap Table (Date | Net Change % | Long | Short | Δ Long | Δ Short | Long % | Short % | Net Position | Open Interest)
  const blendRgb = (a, b, t) => {
    const c = Math.max(0, Math.min(1, t));
    const r = Math.round(a[0] + (b[0] - a[0]) * c);
    const g = Math.round(a[1] + (b[1] - a[1]) * c);
    const bl = Math.round(a[2] + (b[2] - a[2]) * c);
    return `rgb(${r}, ${g}, ${bl})`;
  };
  const BASE = [26, 31, 43];
  const BLUE_MID = [42, 66, 160];
  const BLUE_HI = [52, 84, 204];
  const RED_MID = [165, 52, 56];
  const RED_HI = [220, 74, 74];
  const TEAL_MID = [25, 62, 74];
  const TEAL_HI = [32, 96, 108];

  const maxAbsChg = Math.max(1.5, ...rowsDesc.map(r => Math.abs(r.netChangePct)));
  const minLong = Math.min(...rowsDesc.map(r => r.long));
  const maxLong = Math.max(...rowsDesc.map(r => r.long));
  const minShort = Math.min(...rowsDesc.map(r => r.short));
  const maxShort = Math.max(...rowsDesc.map(r => r.short));
  const maxAbsDL = Math.max(5000, ...rowsDesc.map(r => Math.abs(r.dLong)));
  const maxAbsDS = Math.max(5000, ...rowsDesc.map(r => Math.abs(r.dShort)));
  const maxAbsNet = Math.max(50000, ...rowsDesc.map(r => Math.abs(r.net)));
  const minOi = Math.min(...rowsDesc.map(r => r.openInterest || 0));
  const maxOi = Math.max(...rowsDesc.map(r => r.openInterest || 0));

  const normRange = (v, lo, hi) => (hi > lo ? (v - lo) / (hi - lo) : 0.5);

  const bodyRowsHtml = rowsDesc.map(r => {
    const chgBg = r.netChangePct >= 0
      ? blendRgb(BASE, BLUE_HI, 0.16 + 0.72 * Math.min(1, Math.abs(r.netChangePct) / maxAbsChg))
      : blendRgb(BASE, RED_HI, 0.16 + 0.72 * Math.min(1, Math.abs(r.netChangePct) / maxAbsChg));

    const longBg = blendRgb(BLUE_MID, BLUE_HI, 0.18 + 0.82 * normRange(r.long, minLong, maxLong));
    const shortBg = blendRgb(RED_MID, RED_HI, 0.18 + 0.82 * normRange(r.short, minShort, maxShort));

    const dLongBg = r.dLong >= 0
      ? blendRgb(BASE, BLUE_HI, 0.25 + 0.70 * Math.min(1, r.dLong / maxAbsDL))
      : blendRgb(BASE, [48, 54, 68], 0.35 + 0.50 * Math.min(1, Math.abs(r.dLong) / maxAbsDL));

    const dShortBg = r.dShort >= 0
      ? blendRgb(BASE, RED_HI, 0.25 + 0.72 * Math.min(1, r.dShort / maxAbsDS))
      : blendRgb(BASE, [48, 54, 68], 0.35 + 0.50 * Math.min(1, Math.abs(r.dShort) / maxAbsDS));

    const lPctBg = blendRgb(BLUE_MID, BLUE_HI, Math.min(1, Math.max(0, (r.longPct - 25) / 50)));
    const sPctBg = blendRgb(RED_MID, RED_HI, Math.min(1, Math.max(0, (r.shortPct - 25) / 50)));

    const netBg = r.net >= 0
      ? blendRgb(BASE, BLUE_HI, 0.25 + 0.72 * Math.min(1, r.net / maxAbsNet))
      : blendRgb(BASE, RED_HI, 0.25 + 0.72 * Math.min(1, Math.abs(r.net) / maxAbsNet));

    const oiBg = blendRgb(TEAL_MID, TEAL_HI, 0.15 + 0.85 * normRange(r.openInterest || 0, minOi, maxOi));
    const dOi = Number(r.dOi) || 0;
    const dOiTxt = dOi !== 0 ? ` <span style="opacity:0.75; font-size:10.5px;">(${dOi > 0 ? "+" : ""}${(dOi / 1000).toFixed(0)}K)</span>` : "";

    return `
      <tr>
        <td class="mono">${escHtml(r.date)}</td>
        <td class="mono" style="background:${chgBg};">${fmtPctDe(r.netChangePct)}</td>
        <td class="mono" style="background:${longBg};">${fmtIntDe(r.long)}</td>
        <td class="mono" style="background:${shortBg};">${fmtIntDe(r.short)}</td>
        <td class="mono" style="background:${dLongBg};">${fmtIntDe(r.dLong)}</td>
        <td class="mono" style="background:${dShortBg};">${fmtIntDe(r.dShort)}</td>
        <td class="mono" style="background:${lPctBg};">${fmtPctDe(r.longPct)}</td>
        <td class="mono" style="background:${sPctBg};">${fmtPctDe(r.shortPct)}</td>
        <td class="mono" style="background:${netBg}; font-weight:700;">${fmtIntDe(r.net)}</td>
        <td class="mono" style="background:${oiBg};">${fmtIntDe(r.openInterest)}${dOiTxt}</td>
      </tr>
    `;
  }).join("");

  tblEl.innerHTML = `
    <table class="cot-hm-table">
      <thead>
        <tr>
          <th>Date &#9662;</th>
          <th>Net Change %</th>
          <th>Long Contracts</th>
          <th>Short Contracts</th>
          <th>&Delta; Long Contracts</th>
          <th>&Delta; Short Contracts</th>
          <th>Long %</th>
          <th>Short %</th>
          <th>Net Position</th>
          <th>Open Interest</th>
        </tr>
      </thead>
      <tbody>${bodyRowsHtml}</tbody>
    </table>
  `;
}

// ============================================================================
// MULTI-TIMEFRAME LIVE CANDLESTICK ANALYSIS (Weekly · Daily · 4H · 1H · 15M)
// ============================================================================
let activeTimeframe = "4H";
const TF_DEFS = [
  { key: "1W", label: "Weekly", interval: 10080 },
  { key: "1D", label: "Daily", interval: 1440 },
  { key: "4H", label: "4H", interval: 240 },
  { key: "1H", label: "1H", interval: 60 },
  { key: "15M", label: "15 Min", interval: 15 },
  { key: "5M", label: "5 Min", interval: 5 }
];

function calcEmaSeries(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function calcRsi14(closes) {
  if (closes.length < 15) return 50;
  let gains = 0, losses = 0;
  for (let i = 1; i <= 14; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgG = gains / 14;
  let avgL = losses / 14;
  for (let i = 15; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgG = (avgG * 13 + (diff > 0 ? diff : 0)) / 14;
    avgL = (avgL * 13 + (diff < 0 ? -diff : 0)) / 14;
  }
  if (avgL === 0) return 100;
  const rs = avgG / avgL;
  return Number((100 - (100 / (1 + rs))).toFixed(1));
}

function calcAtrPips(candles, pipScale = 10000) {
  if (candles.length < 15) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i][2], l = candles[i][3], pc = candles[i - 1][4];
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const tail = trs.slice(-14);
  const atr = tail.reduce((a, b) => a + b, 0) / tail.length;
  return pipScale === 1 ? Number(atr.toFixed(1)) : Math.round(atr * pipScale);
}

function detectMarketStructure(candles) {
  // Compare recent swing highs/lows across two halves of the last 36 bars
  const recent = candles.slice(-36);
  if (recent.length < 12) return { label: "Range", dir: 0 };
  const mid = Math.floor(recent.length / 2);
  const first = recent.slice(0, mid);
  const second = recent.slice(mid);
  const h1 = Math.max(...first.map(c => c[2]));
  const l1 = Math.min(...first.map(c => c[3]));
  const h2 = Math.max(...second.map(c => c[2]));
  const l2 = Math.min(...second.map(c => c[3]));
  if (h2 > h1 && l2 > l1) return { label: "HH / HL (Aufwärts)", dir: 1 };
  if (h2 < h1 && l2 < l1) return { label: "LH / LL (Abwärts)", dir: -1 };
  if (h2 > h1 && l2 < l1) return { label: "Expansive Range", dir: 0 };
  return { label: "Konsolidierung", dir: 0 };
}

function detectCandlePattern(candles) {
  if (candles.length < 3) return { name: "Keine Auffälligkeit", dir: 0 };
  // Analyze last closed candle (index -2) and live candle (-1)
  const c = candles[candles.length - 2];
  const p = candles[candles.length - 3];
  const [ , o, h, l, cl ] = c;
  const [ , po, ph, pl, pcl ] = p;
  const range = Math.max(0.00001, h - l);
  const body = Math.abs(cl - o);
  const upperWick = h - Math.max(o, cl);
  const lowerWick = Math.min(o, cl) - l;
  const isBull = cl > o;
  const isBear = cl < o;
  const pBull = pcl > po;
  const pBear = pcl < po;

  if (isBull && pBear && cl > po && o <= pcl && body > Math.abs(pcl - po)) {
    return { name: "Bullish Engulfing", dir: 1 };
  }
  if (isBear && pBull && cl < po && o >= pcl && body > Math.abs(pcl - po)) {
    return { name: "Bearish Engulfing", dir: -1 };
  }
  if (lowerWick >= body * 2.1 && lowerWick > range * 0.55 && upperWick < range * 0.22) {
    return { name: "Hammer / Bullish Pin Bar", dir: 1 };
  }
  if (upperWick >= body * 2.1 && upperWick > range * 0.55 && lowerWick < range * 0.22) {
    return { name: "Shooting Star / Bearish Pin", dir: -1 };
  }
  if (body / range < 0.14) {
    return { name: "Doji (Unentschlossenheit)", dir: 0 };
  }
  if (h < ph && l > pl) {
    return { name: "Inside Bar (Ausbruch offen)", dir: 0 };
  }
  if (body / range >= 0.72) {
    return isBull ? { name: "Starker Bull-Impuls", dir: 1 } : { name: "Starker Bear-Impuls", dir: -1 };
  }
  return isBull ? { name: "Bullishe Kerze", dir: 0.4 } : { name: "Bearishe Kerze", dir: -0.4 };
}

function analyzeTimeframe(tfKey, candles, opts = {}) {
  const pipScale = opts.pipScale || 10000;
  const precision = typeof opts.precision === "number" ? opts.precision : 5;
  const closes = candles.map(c => c[4]);
  const ema20Arr = calcEmaSeries(closes, 20);
  const ema50Arr = calcEmaSeries(closes, 50);
  const ema200Arr = calcEmaSeries(closes, Math.min(200, closes.length));

  const last = candles[candles.length - 1];
  const price = last[4];
  const ema20 = ema20Arr[ema20Arr.length - 1];
  const ema50 = ema50Arr[ema50Arr.length - 1];
  const ema200 = ema200Arr[ema200Arr.length - 1];
  const rsi = calcRsi14(closes);
  const atrPips = calcAtrPips(candles, pipScale);
  const structure = detectMarketStructure(candles);
  const pattern = detectCandlePattern(candles);

  // Support / Resistance from last 30 candles
  const window30 = candles.slice(-30);
  const resistance = Math.max(...window30.map(c => c[2]));
  const support = Math.min(...window30.map(c => c[3]));

  // Composite Score (-3 .. +3)
  let score = 0;
  score += price > ema20 ? 0.7 : -0.7;
  score += price > ema50 ? 0.7 : -0.7;
  score += ema20 > ema50 ? 0.5 : -0.5;
  score += structure.dir * 0.65;
  if (rsi >= 56) score += 0.35;
  else if (rsi <= 44) score -= 0.35;
  score += pattern.dir * 0.3;

  let bias = "Neutral", cls = "neutral";
  if (score >= 0.85) { bias = "Bullish"; cls = "strong"; }
  else if (score <= -0.85) { bias = "Bearish"; cls = "weak"; }

  const rsiNote = rsi >= 70 ? "überkauft" : rsi <= 30 ? "überverkauft" : rsi >= 55 ? "bullish" : rsi <= 45 ? "bearish" : "neutral";
  const emaPos = (price > ema20 && price > ema50)
    ? "über EMA 20 & EMA 50"
    : (price < ema20 && price < ema50)
      ? "unter EMA 20 & EMA 50"
      : "zwischen EMA 20 & EMA 50";

  const tfLabel = (TF_DEFS.find(t => t.key === tfKey) || { label: tfKey }).label;
  const summary = `${tfLabel}: ${bias} (${structure.label}). Kurs (${price.toFixed(precision)}) handelt ${emaPos}, RSI(14) bei ${rsi} (${rsiNote}), letztes Kerzenmuster: ${pattern.name}.`;

  return {
    tfKey, tfLabel, price, ema20, ema50, ema200, ema20Arr, ema50Arr,
    rsi, atrPips, structure, pattern, support, resistance,
    score: Number(score.toFixed(2)), bias, cls, summary
  };
}

function fmtCandleTime(tsSec, tfKey) {
  const d = new Date(tsSec * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  if (tfKey === "1W" || tfKey === "1D") return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function sanitizeCandles(rows, precision = 5) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const byTs = new Map();
  for (const r of rows) {
    const ts = Math.floor(Number(r[0]));
    const o = Number(r[1]), h = Number(r[2]), l = Number(r[3]), c = Number(r[4]);
    if (!ts || !Number.isFinite(o) || o <= 0 || h <= 0 || l <= 0 || c <= 0) continue;
    byTs.set(ts, [ts, o, Math.max(o, h, c), Math.min(o, l, c), c]);
  }
  const ordered = Array.from(byTs.values()).sort((a, b) => a[0] - b[0]);
  if (ordered.length < 5) return ordered;

  const refPrice = ordered[ordered.length - 1][4];
  const sample = ordered.slice(-80).map(r => Math.abs(r[4] - r[1])).sort((a, b) => a - b);
  const medBody = Math.max(refPrice * 0.0004, sample[Math.floor(sample.length / 2)]);
  const maxWick = medBody * 8.0;

  return ordered.map(([ts, o, h, l, c]) => {
    const top = Math.max(o, c);
    const bot = Math.min(o, c);
    const ch = (h - top) > maxWick ? Number((top + medBody * 1.5).toFixed(precision)) : Number(h.toFixed(precision));
    const cl = (bot - l) > maxWick ? Number((bot - medBody * 1.5).toFixed(precision)) : Number(l.toFixed(precision));
    return [ts, Number(o.toFixed(precision)), ch, cl, Number(c.toFixed(precision))];
  });
}

// TradingView Lightweight Charts State
let tvChart = null;
let tvCandleSeries = null;
let tvEma20Series = null;
let tvEma50Series = null;
let tvResLine = null;
let tvSupLine = null;
let tvHtfLines = [];
let tvResizeObs = null;
let tvLastRenderedKey = "";
let tvOpts = { ema20: true, ema50: true, sr: true, ts: true, tsShowAll: false };

// Turtle Soup Alarm State (persisted in localStorage)
let tsAlarmEnabled = (() => {
  try { return localStorage.getItem("eurusd_ts_alarm") !== "off"; } catch (_) { return true; }
})();
const triggeredSweepIds = new Set();

function playTurtleSoupChime(direction) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = direction === "BULL" ? [523.25, 659.25, 783.99] : [783.99, 659.25, 493.88];
    const now = ctx.currentTime;
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, now + idx * 0.13);
      gain.gain.setValueAtTime(0.001, now + idx * 0.13);
      gain.gain.exponentialRampToValueAtTime(0.16, now + idx * 0.13 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.13 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.13);
      osc.stop(now + idx * 0.13 + 0.3);
    });
    setTimeout(() => ctx.close().catch(() => {}), 900);
  } catch (_) {}
}

function fireTurtleSoupAlarm(sweep, assetLabel = "EUR/USD", precision = 5) {
  if (!tsAlarmEnabled || !sweep || sweep.isLive) return;
  const dedupeKey = `${assetLabel}_${sweep.poolId}_${sweep.dir}_${Math.floor((sweep.ts || 0) / 3600)}`;
  if (triggeredSweepIds.has(sweep.id) || triggeredSweepIds.has(dedupeKey)) return;
  triggeredSweepIds.add(sweep.id);
  triggeredSweepIds.add(dedupeKey);
  playTurtleSoupChime(sweep.dir);
  // Desktop Windows popup for Liquidity Sweeps is controlled exclusively by the
  // Alarm-Center checkbox ("Liquidity Sweep / Turtle Soup") via checkDeskAlerts(),
  // preventing unsolicited or duplicate Windows notifications across 5M/15M.
}

function _cetDayAndHour(tsSec) {
  // CET/MEZ (+1h UTC standard, or Europe/Berlin via Intl if available)
  try {
    const d = new Date(tsSec * 1000);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Berlin",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false
    }).formatToParts(d);
    const m = {};
    parts.forEach(p => { m[p.type] = p.value; });
    return { day: `${m.year}-${m.month}-${m.day}`, hour: parseInt(m.hour, 10) % 24 };
  } catch (_) {
    const d = new Date((tsSec + 3600) * 1000);
    const day = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    return { day, hour: d.getUTCHours() };
  }
}

function computeHtfLiquidityPools(cleanMap, includeSessions = true) {
  const pools = [];
  const w = cleanMap["1W"];
  if (w && w.length >= 2) {
    const prevW = w[w.length - 2];
    const wAfter = w[w.length - 1][0];
    pools.push({ id: "PWH", name: "PWH (Vorwoche Hoch)", side: "BSL", price: prevW[2], color: "#ea3943", rank: 3, afterTs: wAfter });
    pools.push({ id: "PWL", name: "PWL (Vorwoche Tief)", side: "SSL", price: prevW[3], color: "#16c784", rank: 3, afterTs: wAfter });
  }
  const d = cleanMap["1D"];
  if (d && d.length >= 2) {
    const prevD = d[d.length - 2];
    const dAfter = d[d.length - 1][0];
    pools.push({ id: "PDH", name: "PDH (Vortag Hoch)", side: "BSL", price: prevD[2], color: "#f97316", rank: 2, afterTs: dAfter });
    pools.push({ id: "PDL", name: "PDL (Vortag Tief)", side: "SSL", price: prevD[3], color: "#22c55e", rank: 2, afterTs: dAfter });
  }
  const h4 = cleanMap["4H"];
  if (h4 && h4.length >= 12) {
    const win = h4.slice(-25, -1);
    const bsl4 = Math.max(...win.map(c => c[2]));
    const ssl4 = Math.min(...win.map(c => c[3]));
    const bsl4Bar = win.reduce((best, c) => (c[2] >= best[2] ? c : best), win[0]);
    const ssl4Bar = win.reduce((best, c) => (c[3] <= best[3] ? c : best), win[0]);
    pools.push({ id: "4H BSL", name: "4H Swing-Hoch (BSL)", side: "BSL", price: bsl4, color: "#ef4444", rank: 1, afterTs: bsl4Bar[0] });
    pools.push({ id: "4H SSL", name: "4H Swing-Tief (SSL)", side: "SSL", price: ssl4, color: "#10b981", rank: 1, afterTs: ssl4Bar[0] });
  }

  // Intraday Session Liquidity: Asia High/Low (00:00–07:00 MEZ) & London High/Low (08:00–13:00 MEZ)
  if (includeSessions) {
    const intraday = cleanMap["15M"] || cleanMap["1H"];
    if (intraday && intraday.length >= 20) {
      const tagged = intraday.slice(-140).map(c => ({ c, ..._cetDayAndHour(c[0]) }));
      const latestDay = tagged[tagged.length - 1].day;
      let asiaBars = tagged.filter(x => x.day === latestDay && x.hour >= 0 && x.hour < 7);
      if (asiaBars.length < 3) {
        const prevDays = [...new Set(tagged.map(x => x.day))].filter(dy => dy !== latestDay);
        const fallbackDay = prevDays[prevDays.length - 1];
        if (fallbackDay) asiaBars = tagged.filter(x => x.day === fallbackDay && x.hour >= 0 && x.hour < 7);
      }
      if (asiaBars.length >= 2) {
        const asiaH = Math.max(...asiaBars.map(x => x.c[2]));
        const asiaL = Math.min(...asiaBars.map(x => x.c[3]));
        const asiaEndTs = asiaBars[asiaBars.length - 1].c[0];
        pools.push({ id: "Asia H", name: "Asia Session Hoch (BSL)", side: "BSL", price: asiaH, color: "#f59e0b", rank: 1, session: "asia", afterTs: asiaEndTs });
        pools.push({ id: "Asia L", name: "Asia Session Tief (SSL)", side: "SSL", price: asiaL, color: "#06b6d4", rank: 1, session: "asia", afterTs: asiaEndTs });
      }
      let ldnBars = tagged.filter(x => x.day === latestDay && x.hour >= 8 && x.hour < 13);
      if (ldnBars.length < 3) {
        const prevDays = [...new Set(tagged.map(x => x.day))].filter(dy => dy !== latestDay);
        const fallbackDay = prevDays[prevDays.length - 1];
        if (fallbackDay) ldnBars = tagged.filter(x => x.day === fallbackDay && x.hour >= 8 && x.hour < 13);
      }
      if (ldnBars.length >= 2) {
        const ldnH = Math.max(...ldnBars.map(x => x.c[2]));
        const ldnL = Math.min(...ldnBars.map(x => x.c[3]));
        const ldnEndTs = ldnBars[ldnBars.length - 1].c[0];
        pools.push({ id: "LDN H", name: "London Session Hoch (BSL)", side: "BSL", price: ldnH, color: "#fb7185", rank: 1, session: "london", afterTs: ldnEndTs });
        pools.push({ id: "LDN L", name: "London Session Tief (SSL)", side: "SSL", price: ldnL, color: "#34d399", rank: 1, session: "london", afterTs: ldnEndTs });
      }
    }
  }
  return pools;
}

function detectTurtleSoups(tfKey, candles, htfPools, idPrefix = "") {
  const markers = [];
  const htfSweeps = [];
  const allSweeps = [];
  if (!candles || candles.length < 22) return { markers, htfSweeps, allSweeps };

  const startIdx = Math.max(20, candles.length - 100);
  const pfx = idPrefix ? `${idPrefix}_` : "";
  // Track pools that have already been cleanly broken/mitigated by a prior closed candle
  const mitigatedPools = new Set();

  for (let i = startIdx; i < candles.length; i++) {
    const [ts, o, h, l, c] = candles[i];
    const prevClose = candles[i - 1][4];
    const barsAgo = (candles.length - 1) - i;
    const isLive = barsAgo === 0;
    let matchedHtf = null;

    // 1. Check HTF Liquidity Pools (only after pool formed, while unmitigated, approached from proper side)
    for (const pool of htfPools) {
      if (pool.afterTs && ts <= pool.afterTs) continue;
      if (mitigatedPools.has(pool.id)) continue;

      const tightTol = Math.max(1e-6, pool.price * 0.00003); // ~0.3 pips max tolerance (never 5+ pips!)
      const breakBuf = Math.max(1e-6, pool.price * 0.00015); // ~1.5 pips clean close = pool mitigated

      if (pool.side === "BSL") {
        // True BSL sweep: approaches from BELOW, wicks ABOVE pool.price, closes BACK BELOW
        if (
          prevClose <= pool.price + tightTol &&
          o <= pool.price + tightTol &&
          h > pool.price &&
          h > Math.max(o, c) &&
          c < pool.price
        ) {
          if (!matchedHtf || pool.rank > matchedHtf.rank) {
            matchedHtf = {
              id: `${pfx}${tfKey}_${ts}_${pool.id}_BEAR`,
              tf: tfKey, ts, dir: "BEAR", poolId: pool.id, poolName: pool.name,
              level: pool.price, sweepExtreme: h, close: c, isLive, barsAgo, isHtf: true, rank: pool.rank
            };
          }
        }
        // Once a closed candle breaks cleanly above BSL, liquidity is taken/mitigated
        if (!isLive && c > pool.price + breakBuf) {
          mitigatedPools.add(pool.id);
        }
      } else if (pool.side === "SSL") {
        // True SSL sweep: approaches from ABOVE, wicks BELOW pool.price, closes BACK ABOVE
        if (
          prevClose >= pool.price - tightTol &&
          o >= pool.price - tightTol &&
          l < pool.price &&
          l < Math.min(o, c) &&
          c > pool.price
        ) {
          if (!matchedHtf || pool.rank > matchedHtf.rank) {
            matchedHtf = {
              id: `${pfx}${tfKey}_${ts}_${pool.id}_BULL`,
              tf: tfKey, ts, dir: "BULL", poolId: pool.id, poolName: pool.name,
              level: pool.price, sweepExtreme: l, close: c, isLive, barsAgo, isHtf: true, rank: pool.rank
            };
          }
        }
        // Once a closed candle breaks cleanly below SSL, liquidity is taken/mitigated
        if (!isLive && c < pool.price - breakBuf) {
          mitigatedPools.add(pool.id);
        }
      }
    }

    if (matchedHtf) {
      htfSweeps.push(matchedHtf);
      allSweeps.push(matchedHtf);
      markers.push({
        time: ts,
        position: matchedHtf.dir === "BULL" ? "belowBar" : "aboveBar",
        color: matchedHtf.dir === "BULL" ? "#16c784" : "#ea3943",
        shape: matchedHtf.dir === "BULL" ? "arrowUp" : "arrowDown",
        text: `TS ${matchedHtf.dir === "BULL" ? "LONG" : "SHORT"} (${matchedHtf.poolId})`
      });
      continue;
    }

    // 2. Classic 20-Bar Turtle Soup (Stop-Hunt on local 20-bar High/Low)
    const lookback = candles.slice(i - 20, i);
    const high20 = Math.max(...lookback.map(x => x[2]));
    const low20 = Math.min(...lookback.map(x => x[3]));
    if (h > high20 && c < high20 && o <= high20) {
      allSweeps.push({
        id: `${pfx}${tfKey}_${ts}_20H_BEAR`,
        tf: tfKey, ts, dir: "BEAR", poolId: "20H", poolName: "20-Bar Swing High",
        level: high20, sweepExtreme: h, close: c, isLive, barsAgo, isHtf: false, rank: 0
      });
      markers.push({
        time: ts,
        position: "aboveBar",
        color: "#ea3943",
        shape: "arrowDown",
        text: "TS Short (20H)"
      });
    } else if (l < low20 && c > low20 && o >= low20) {
      allSweeps.push({
        id: `${pfx}${tfKey}_${ts}_20L_BULL`,
        tf: tfKey, ts, dir: "BULL", poolId: "20L", poolName: "20-Bar Swing Low",
        level: low20, sweepExtreme: l, close: c, isLive, barsAgo, isHtf: false, rank: 0
      });
      markers.push({
        time: ts,
        position: "belowBar",
        color: "#16c784",
        shape: "arrowUp",
        text: "TS Long (20L)"
      });
    }
  }
  return { markers, htfSweeps, allSweeps };
}

function getTvThemeOptions() {
  const isLight = document.documentElement.dataset.theme === "light";
  return {
    layout: {
      background: { type: "solid", color: isLight ? "#ffffff" : "#0b0f17" },
      textColor: isLight ? "#475569" : "#9aa7bc",
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: 11
    },
    grid: {
      vertLines: { color: isLight ? "#e5ecf4" : "#161e2d" },
      horzLines: { color: isLight ? "#e5ecf4" : "#161e2d" }
    },
    rightPriceScale: {
      borderColor: isLight ? "#d7e0ec" : "#232e42",
      scaleMargins: { top: 0.1, bottom: 0.1 }
    },
    timeScale: {
      borderColor: isLight ? "#d7e0ec" : "#232e42",
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 5
    },
    crosshair: {
      mode: 0
    }
  };
}

function updateOhlcBar(candle, tfKey) {
  const bar = document.getElementById("tv-ohlc-bar");
  if (!bar || !candle) return;
  const chg = candle.open ? (((candle.close - candle.open) / candle.open) * 100) : 0;
  const col = candle.close >= candle.open ? "var(--strong)" : "var(--weak)";
  const tStr = fmtCandleTime(candle.time, tfKey);
  bar.innerHTML = `
    <span style="color:var(--text-muted);">${tStr}</span>
    <span>O <strong>${candle.open.toFixed(5)}</strong></span>
    <span>H <strong style="color:var(--strong);">${candle.high.toFixed(5)}</strong></span>
    <span>L <strong style="color:var(--weak);">${candle.low.toFixed(5)}</strong></span>
    <span>C <strong style="color:${col};">${candle.close.toFixed(5)}</strong></span>
    <span style="color:${col};">(${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%)</span>
  `;
}

function ensureTvChart() {
  const host = document.getElementById("tv-candle-chart");
  if (!host || typeof LightweightCharts === "undefined") return false;
  if (tvChart) return true;

  tvChart = LightweightCharts.createChart(host, {
    width: host.clientWidth || 880,
    height: host.clientHeight || 420,
    ...getTvThemeOptions(),
    handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
    handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true }
  });

  tvCandleSeries = tvChart.addCandlestickSeries({
    upColor: "#16c784",
    downColor: "#ea3943",
    borderUpColor: "#16c784",
    borderDownColor: "#ea3943",
    wickUpColor: "#16c784",
    wickDownColor: "#ea3943",
    priceFormat: { type: "price", precision: 5, minMove: 0.00001 }
  });

  tvEma20Series = tvChart.addLineSeries({
    color: "#3b82f6",
    lineWidth: 2,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: false
  });

  tvEma50Series = tvChart.addLineSeries({
    color: "#f0b429",
    lineWidth: 2,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: false
  });

  tvChart.subscribeCrosshairMove((param) => {
    if (!param || !param.time || !param.seriesData) return;
    const c = param.seriesData.get(tvCandleSeries);
    if (c && typeof c.open === "number") {
      updateOhlcBar(c, activeTimeframe);
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    tvResizeObs = new ResizeObserver(() => {
      if (tvChart && host.clientWidth > 0) {
        tvChart.applyOptions({ width: host.clientWidth, height: host.clientHeight || 420 });
      }
    });
    tvResizeObs.observe(host);
  }
  return true;
}

function applyTvChartTheme() {
  const opts = getTvThemeOptions();
  if (tvChart) tvChart.applyOptions(opts);
  if (typeof ypcChart !== "undefined" && ypcChart) {
    ypcChart.applyOptions(opts);
  }
}

function renderInteractiveCandleChart(tfKey, candles, analysis, htfPools, tsResult) {
  if (!ensureTvChart()) return;

  const tvData = candles.map(c => ({
    time: Number(c[0]),
    open: Number(c[1]),
    high: Number(c[2]),
    low: Number(c[3]),
    close: Number(c[4])
  }));
  const e20Data = candles.map((c, i) => ({ time: Number(c[0]), value: Number(analysis.ema20Arr[i].toFixed(5)) }));
  const e50Data = candles.map((c, i) => ({ time: Number(c[0]), value: Number(analysis.ema50Arr[i].toFixed(5)) }));

  tvCandleSeries.setData(tvData);
  tvEma20Series.setData(tvOpts.ema20 ? e20Data : []);
  tvEma50Series.setData(tvOpts.ema50 ? e50Data : []);

  if (tvResLine) { tvCandleSeries.removePriceLine(tvResLine); tvResLine = null; }
  if (tvSupLine) { tvCandleSeries.removePriceLine(tvSupLine); tvSupLine = null; }
  tvHtfLines.forEach(ln => { try { tvCandleSeries.removePriceLine(ln); } catch (_) {} });
  tvHtfLines = [];

  if (tvOpts.sr) {
    tvResLine = tvCandleSeries.createPriceLine({
      price: analysis.resistance,
      color: "#ea3943",
      lineWidth: 1,
      lineStyle: 2,
      axisLabelVisible: true,
      title: "Widerstand"
    });
    tvSupLine = tvCandleSeries.createPriceLine({
      price: analysis.support,
      color: "#16c784",
      lineWidth: 1,
      lineStyle: 2,
      axisLabelVisible: true,
      title: "Support"
    });
  }

  // Draw HTF Liquidity Levels & Turtle Soup Markers directly on the chart
  if (tvOpts.ts) {
    (htfPools || []).forEach(pool => {
      // Only plot levels reasonably close to the active timeframe range so Y-axis stays crisp
      const distPips = Math.abs(pool.price - analysis.price) * 10000;
      const maxPips = tfKey === "15M" ? 120 : tfKey === "1H" ? 220 : 600;
      if (distPips <= maxPips) {
        const ln = tvCandleSeries.createPriceLine({
          price: pool.price,
          color: pool.color,
          lineWidth: pool.rank >= 2 ? 2 : 1,
          lineStyle: pool.rank === 3 ? 2 : 3,
          axisLabelVisible: true,
          title: pool.id
        });
        tvHtfLines.push(ln);
      }
    });
    const allMarkers = (tsResult && tsResult.markers) ? tsResult.markers : [];
    const shownMarkers = tvOpts.tsShowAll ? allMarkers : allMarkers.slice(-3);
    tvCandleSeries.setMarkers(shownMarkers);
    const tsAllBtn = document.getElementById("tv-toggle-ts-all");
    if (tsAllBtn) {
      tsAllBtn.textContent = tvOpts.tsShowAll
        ? `Sweeps: Alle (${allMarkers.length})`
        : `Sweeps: Letzte ${Math.min(3, allMarkers.length)} / ${allMarkers.length}`;
    }
  } else {
    tvCandleSeries.setMarkers([]);
  }

  tvChart.applyOptions({
    timeScale: { timeVisible: tfKey !== "1W" && tfKey !== "1D", secondsVisible: false }
  });

  // Only reset zoom when switching timeframes or on initial load (preserve user's pan/zoom on 60s refresh!)
  if (tvLastRenderedKey !== tfKey) {
    tvLastRenderedKey = tfKey;
    const total = tvData.length;
    const visibleBars = tfKey === "1W" ? 70 : 65;
    tvChart.timeScale().setVisibleLogicalRange({
      from: Math.max(0, total - visibleBars),
      to: total + 4
    });
  }

  if (tvData.length) {
    updateOhlcBar(tvData[tvData.length - 1], tfKey);
  }
}

function renderTurtleSoupStrip(cleanMap, htfPools, allHtfSweeps, currentPrice, macroBias, testOverride) {
  const banner = document.getElementById("ts-alert-banner");
  const poolsEl = document.getElementById("ts-pools-row");
  if (!banner || !poolsEl) return;

  // Render HTF Liquidity Pool chips with pip distance
  poolsEl.innerHTML = `<span style="color:var(--text-muted); font-family:var(--font-sans);">HTF Liquidity:</span>` +
    htfPools.map(p => {
      const pips = Math.round((p.price - currentPrice) * 10000);
      const sign = pips >= 0 ? "+" : "";
      return `<span class="liq-chip ${p.side === "BSL" ? "bsl" : "ssl"}"><span>${p.id}</span><strong>${p.price.toFixed(5)}</strong><span style="color:var(--text-muted);">(${sign}${pips}p)</span></span>`;
    }).join("");

  // Find the most recent HTF sweep (prefer live/recent candle across 15M/1H/4H)
  const latest = testOverride || (allHtfSweeps.length ? allHtfSweeps[0] : null);
  const nowSec = Math.floor(Date.now() / 1000);
  const isFresh = latest && (latest.isLive || (nowSec - latest.ts) <= 14400 || testOverride);

  if (latest && isFresh) {
    const isBull = latest.dir === "BULL";
    banner.className = `ts-alert-banner ${isBull ? "bull-sweep" : "bear-sweep"}`;
    const align = (isBull && macroBias === "Bullish") || (!isBull && macroBias === "Bearish");
    const alignTag = align ? " · Makro-Konfluenz bestätigt!" : ` · Gegen Makro (${macroBias})`;
    const tStr = testOverride ? "TEST-ALARM" : fmtCandleTime(latest.ts, latest.tf);

    banner.innerHTML = `
      <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
        <span class="status-pill ${isBull ? "strong" : "weak"}"><span class="status-dot"></span>TURTLE SOUP ${isBull ? "LONG (SSL Sweep)" : "SHORT (BSL Sweep)"}</span>
        <strong style="color:var(--text);">${latest.tf}: ${latest.poolName} (${latest.level.toFixed(5)}) gesweept!</strong>
        <span style="color:var(--text-secondary);">Extreme ${latest.sweepExtreme.toFixed(5)} → Close ${latest.close.toFixed(5)}${alignTag}</span>
      </div>
      <span class="mono" style="font-size:11px; color:var(--text-muted);">${tStr} · Alarm ${tsAlarmEnabled ? "AKTIV" : "STUMM"}</span>
    `;

    // Trigger sound + desktop notification once for fresh live sweeps
    if (!testOverride && latest.isFreshForAlarm) {
      fireTurtleSoupAlarm(latest);
    }
  } else if (latest) {
    const isBull = latest.dir === "BULL";
    banner.className = "ts-alert-banner";
    banner.innerHTML = `
      <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
        <span class="status-pill neutral"><span class="status-dot"></span>Turtle Soup Scanner aktiv</span>
        <span style="color:var(--text-secondary);">Kein akuter HTF-Sweep auf der aktuellen Kerze. Letzter HTF-Sweep: <strong>${latest.tf} ${isBull ? "LONG" : "SHORT"}</strong> an <strong>${latest.poolId}</strong> (${latest.level.toFixed(5)} · ${fmtCandleTime(latest.ts, latest.tf)}).</span>
      </div>
      <span class="mono" style="font-size:11px; color:var(--text-muted);">Alarm ${tsAlarmEnabled ? "EIN" : "AUS"}</span>
    `;
  } else {
    banner.className = "ts-alert-banner";
    banner.innerHTML = `
      <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
        <span class="status-pill neutral"><span class="status-dot"></span>Turtle Soup Scanner aktiv</span>
        <span style="color:var(--text-secondary);">Überwacht PWH, PWL, PDH, PDL &amp; 4H BSL/SSL im 60s-Takt auf Liquidity Sweeps.</span>
      </div>
      <span class="mono" style="font-size:11px; color:var(--text-muted);">Alarm ${tsAlarmEnabled ? "EIN" : "AUS"}</span>
    `;
  }
}

function renderMtfAnalysis() {
  const wrap = state.candles;
  const cardsEl = document.getElementById("mtf-cards");
  const confEl = document.getElementById("mtf-confluence");
  if (!wrap || !wrap.timeframes || !Object.keys(wrap.timeframes).length) {
    if (confEl) confEl.innerHTML = `<span style="color:var(--text-muted);">Lade Live-Candlesticks (Weekly · Daily · 4H · 1H · 15M)…</span>`;
    return;
  }

  document.getElementById("mtf-updated-badge").textContent = `Live: ${wrap.updated || "Aktuell"}`;

  const cleanMap = {};
  const analyses = {};
  let bullCount = 0, bearCount = 0;
  TF_DEFS.forEach(tf => {
    const rawRows = wrap.timeframes[tf.key];
    const rows = sanitizeCandles(rawRows);
    if (rows && rows.length >= 20) {
      cleanMap[tf.key] = rows;
      const a = analyzeTimeframe(tf.key, rows);
      analyses[tf.key] = a;
      if (a.bias === "Bullish") bullCount++;
      else if (a.bias === "Bearish") bearCount++;
    }
  });

  // Compute HTF Liquidity Pools & scan Turtle Soups across timeframes
  const htfPools = computeHtfLiquidityPools(cleanMap);
  const tsByTf = {};
  const allHtfSweeps = [];
  ["5M", "15M", "1H", "4H", "1D", "1W"].forEach(tfKey => {
    if (cleanMap[tfKey]) {
      const res = detectTurtleSoups(tfKey, cleanMap[tfKey], htfPools);
      tsByTf[tfKey] = res;
      if (tfKey !== "1W") {
        const prevIdxTs = cleanMap[tfKey][cleanMap[tfKey].length - 2][0];
        res.htfSweeps.forEach(sw => {
          sw.isFreshForAlarm = (sw.ts === prevIdxTs);
          allHtfSweeps.push(sw);
        });
      }
    }
  });
  allHtfSweeps.sort((a, b) => (b.ts - a.ts) || (b.rank - a.rank));
  window._eurusdMtfState = { cleanMap, analyses, tsByTf, bullCount, bearCount, htfPools, allHtfSweeps };

  // Compute Macro vs Chart Confluence
  const totalTfs = Object.keys(analyses).length || 5;
  const eurScore = computeCurrency("EUR").score100;
  const usdScore = computeCurrency("USD").score100;
  const macroDiff = eurScore - usdScore;
  const macroBias = macroDiff <= -10 ? "Bearish" : macroDiff >= 10 ? "Bullish" : "Neutral";

  const chartBias = bullCount >= Math.ceil(totalTfs / 2) ? "Bullish" : bearCount >= Math.ceil(totalTfs / 2) ? "Bearish" : "Gemischt";
  const htfBear = (analyses["1W"]?.bias === "Bearish" || analyses["1D"]?.bias === "Bearish");
  const htfBull = (analyses["1W"]?.bias === "Bullish" || analyses["1D"]?.bias === "Bullish");

  let confCls = "neutral", confTitle = "Gemischte Konfluenz (Abwarten / Range)";
  let confText = `Makro: ${macroBias} · Chart: ${bullCount}× Bullish / ${bearCount}× Bearish.`;

  if (macroBias === "Bearish" && chartBias === "Bearish") {
    confCls = "weak";
    confTitle = "Hohe Short-Konfluenz (Makro + Chart Bearish)";
    confText = `Makro (${eurScore} vs. ${usdScore}) und ${bearCount}/${totalTfs} Timeframes zeigen abwärts → Trend-Short-Setups an Widerständen im Fokus.`;
  } else if (macroBias === "Bullish" && chartBias === "Bullish") {
    confCls = "strong";
    confTitle = "Hohe Long-Konfluenz (Makro + Chart Bullish)";
    confText = `Makro (${eurScore} vs. ${usdScore}) und ${bullCount}/${totalTfs} Timeframes zeigen aufwärts → Trend-Long-Setups an Unterstützungen im Fokus.`;
  } else if (macroBias === "Bearish" && (analyses["15M"]?.bias === "Bullish" || analyses["1H"]?.bias === "Bullish")) {
    confCls = "neutral";
    confTitle = "Makro Bearish · Kurzfristiger Pullback (LTF Bullish)";
    confText = `Übergeordnetes Makro ist bärisch${htfBear ? " (HTF bestätigt)" : ""}, während 15M/1H eine Erholung zeigen → ideal um auf Short-Einstiege am 1H/4H-Widerstand zu achten.`;
  } else if (macroBias === "Bullish" && (analyses["15M"]?.bias === "Bearish" || analyses["1H"]?.bias === "Bearish")) {
    confCls = "neutral";
    confTitle = "Makro Bullish · Kurzfristiger Rücksetzer (LTF Bearish)";
    confText = `Übergeordnetes Makro ist bullisch${htfBull ? " (HTF bestätigt)" : ""}, während 15M/1H korrigieren → auf Long-Bestätigung an Support achten.`;
  }

  confEl.innerHTML = `
    <div class="confluence-left">
      <span class="status-pill ${confCls}"><span class="status-dot"></span>${confTitle}</span>
      <span style="color:var(--text-secondary);">${confText}</span>
    </div>
    <span class="mono" style="font-size:11.5px; color:var(--text-muted);">${bullCount} Bull · ${Math.max(0, totalTfs - bullCount - bearCount)} Neutr · ${bearCount} Bear</span>
  `;

  // Render Timeframe Cards (W · D · 4H · 1H · 15M · 5M)
  cardsEl.innerHTML = TF_DEFS.map(tf => {
    const a = analyses[tf.key];
    if (!a) return "";
    const act = tf.key === activeTimeframe ? "active" : "";
    const tsHit = (tsByTf[tf.key]?.htfSweeps || []).slice(-1)[0];
    const tsBadge = tsHit && tsHit.isFreshForAlarm ? ` · TS!` : "";
    return `
      <button type="button" class="tf-card ${act}" data-tf="${tf.key}">
        <div class="tf-card-head">
          <span class="tf-name mono">${tf.label}${tsBadge}</span>
          <span class="status-pill ${a.cls}" style="padding:2px 6px; font-size:10.5px;">${a.bias}</span>
        </div>
        <div class="tf-meta-row">
          <span>Struktur</span>
          <strong style="color:var(--text);">${a.structure.label.split(" ")[0]}</strong>
        </div>
        <div class="tf-meta-row mono">
          <span>RSI 14: <strong>${a.rsi}</strong></span>
          <span>ATR: <strong>${a.atrPips}p</strong></span>
        </div>
        <div class="tf-pattern" title="${a.pattern.name}">${a.pattern.name}</div>
      </button>
    `;
  }).join("");

  cardsEl.querySelectorAll(".tf-card").forEach(btn => {
    btn.addEventListener("click", () => {
      activeTimeframe = btn.dataset.tf;
      renderMtfAnalysis();
    });
  });

  // Render Active Interactive Candlestick Chart + Turtle Soup Strip
  const cur = analyses[activeTimeframe] || Object.values(analyses)[0];
  if (cur && cleanMap[cur.tfKey]) {
    document.getElementById("active-tf-title").textContent = `EUR/USD · ${cur.tfLabel} Live Candlesticks (${wrap.source || "FX Spot"})`;
    const bEl = document.getElementById("active-tf-badge");
    bEl.className = `status-pill ${cur.cls}`;
    bEl.innerHTML = `<span class="status-dot"></span>${cur.bias} (${cur.score > 0 ? "+" : ""}${cur.score})`;

    renderInteractiveCandleChart(cur.tfKey, cleanMap[cur.tfKey], cur, htfPools, tsByTf[cur.tfKey]);
    renderTurtleSoupStrip(cleanMap, htfPools, allHtfSweeps, cur.price, macroBias, null);

    document.getElementById("active-tf-summary").textContent = cur.summary;
    document.getElementById("active-tf-levels").innerHTML = `
      <span>Widerstand: <strong style="color:var(--weak);">${cur.resistance.toFixed(5)}</strong></span>
      <span>Unterstützung: <strong style="color:var(--strong);">${cur.support.toFixed(5)}</strong></span>
      <span>EMA20: <strong style="color:var(--eur);">${cur.ema20.toFixed(5)}</strong></span>
      <span>EMA50: <strong style="color:var(--neutral);">${cur.ema50.toFixed(5)}</strong></span>
      <span>ATR(14): <strong style="color:var(--text);">${cur.atrPips} Pips</strong></span>
    `;
  }
}

async function refreshLiveCandlesDirect() {
  const btn = document.getElementById("btn-refresh-candles");
  if (btn) btn.disabled = true;
  try {
    const out = {};
    await Promise.all(TF_DEFS.map(async (tf) => {
      const r = await fetch(`https://api.kraken.com/0/public/OHLC?pair=EURUSD&interval=${tf.interval}`);
      if (!r.ok) return;
      const j = await r.json();
      if (j.error && j.error.length) return;
      const res = j.result || {};
      const pk = Object.keys(res).find(k => k !== "last");
      if (!pk) return;
      const raw = res[pk].slice(-220).map(c => [
        Number(c[0]), parseFloat(c[1]), parseFloat(c[2]), parseFloat(c[3]), parseFloat(c[4])
      ]);
      out[tf.key] = sanitizeCandles(raw);
    }));

    if (Object.keys(out).length >= 3 && state) {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const spot = (out["5M"] || out["15M"] || out["1H"] || out["4H"]).slice(-1)[0][4];
      state.candles = {
        source: "EUR/USD Live Spot (bereinigt)",
        updated: `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
        spot,
        timeframes: out
      };
      if (state.meta) state.meta.spotRate = spot;
      document.getElementById("spot-rate").textContent = spot.toFixed(5);
      renderMtfAnalysis();
      renderEntrySignals();
      renderTradeCockpit();
      renderStfv();
      renderBestOfBriefing();
      recalcRiskCalculator();
      if (typeof checkDeskAlerts === "function") checkDeskAlerts(spot, false);
    }
  } catch (_) {
    // Keep clean backend interbank candles if offline
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ============================================================================
// EUR/USD LIVE NEWS & DIRECTIONAL BIAS TRACKER
// ============================================================================
let newsTrackerFilter = "ALL"; // ALL | BULLISH | BEARISH | HIGH

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderNewsTracker() {
  const grid = document.getElementById("news-tracker-grid");
  const pill = document.getElementById("nt-overall-pill");
  const sumEl = document.getElementById("nt-summary-text");
  const cntEl = document.getElementById("nt-counts-line");
  const updEl = document.getElementById("nt-updated-badge");
  const bBull = document.getElementById("nt-bar-bull");
  const bNeut = document.getElementById("nt-bar-neut");
  const bBear = document.getElementById("nt-bar-bear");
  if (!grid) return;

  const nt = state && state.newsTracker;
  if (!nt || !Array.isArray(nt.items) || !nt.items.length) {
    grid.innerHTML = `<div style="color:var(--text-muted); font-size:12.5px; padding:12px;">Lade aktuelle EUR/USD-Nachrichten… Klicke bei Bedarf auf „News aktualisieren“.</div>`;
    return;
  }

  if (updEl) updEl.textContent = `Stand: ${nt.updated || "Aktuell"}`;
  if (pill) {
    pill.className = `status-pill ${nt.biasCls || "neutral"}`;
    pill.innerHTML = `<span class="status-dot"></span>News-Bias: ${escHtml(nt.overallBias || "Neutral")}`;
  }

  // Compare News-Bias with Macro Currency Strength Bias for instant trading confluence
  const eurScore = computeCurrency("EUR").score100;
  const usdScore = computeCurrency("USD").score100;
  const macroDiff = eurScore - usdScore;
  const macroDir = macroDiff <= -10 ? "BEARISH" : macroDiff >= 10 ? "BULLISH" : "NEUTRAL";
  const newsDir = nt.biasCls === "weak" ? "BEARISH" : nt.biasCls === "strong" ? "BULLISH" : "NEUTRAL";
  let confNote = "";
  if (macroDir !== "NEUTRAL" && newsDir === macroDir) {
    confNote = ` · <strong>Makro-Konfluenz bestätigt (${macroDir === "BEARISH" ? "Short" : "Long"})</strong>`;
  } else if (macroDir !== "NEUTRAL" && newsDir !== "NEUTRAL" && newsDir !== macroDir) {
    confNote = ` · <span style="color:var(--neutral);">Divergenz zum Makro-Bias (${macroDir})</span>`;
  }

  if (sumEl) {
    sumEl.innerHTML = `${escHtml(nt.summary || "")}${confNote}`;
  }

  const total = Math.max(1, nt.items.length);
  const bullPct = Math.round((nt.bullishCount / total) * 100);
  const bearPct = Math.round((nt.bearishCount / total) * 100);
  const neutPct = Math.max(0, 100 - bullPct - bearPct);
  if (bBull) bBull.style.width = `${bullPct}%`;
  if (bNeut) bNeut.style.width = `${neutPct}%`;
  if (bBear) bBear.style.width = `${bearPct}%`;
  if (cntEl) {
    cntEl.innerHTML = `<span style="color:var(--strong);">${nt.bullishCount} Bullish ↑</span> · <span>${nt.neutralCount} Neutral</span> · <span style="color:var(--weak);">${nt.bearishCount} Bearish ↓</span> · Net: <strong>${nt.netScore > 0 ? "+" : ""}${nt.netScore}</strong>`;
  }

  const filtered = nt.items.filter(it => {
    if (newsTrackerFilter === "BULLISH") return it.bias === "BULLISH";
    if (newsTrackerFilter === "BEARISH") return it.bias === "BEARISH";
    if (newsTrackerFilter === "HIGH") return it.impact === "Hoch";
    return true;
  });

  if (!filtered.length) {
    grid.innerHTML = `<div style="color:var(--text-muted); font-size:12.5px; padding:12px;">Keine EUR/USD-Meldungen für den gewählten Filter.</div>`;
    return;
  }

  grid.innerHTML = filtered.map(it => {
    const cardCls = it.bias === "BULLISH" ? "bull" : it.bias === "BEARISH" ? "bear" : "neut";
    const pillCls = it.bias === "BULLISH" ? "strong" : it.bias === "BEARISH" ? "weak" : "neutral";
    const impCls = it.impact === "Hoch" ? "high" : it.impact === "Mittel" ? "medium" : "low";
    const safeUrl = it.url && /^https?:\/\//i.test(it.url) ? it.url : "#";
    const titleHtml = safeUrl !== "#"
      ? `<a class="nt-card-title" href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(it.title)}</a>`
      : `<div class="nt-card-title">${escHtml(it.title)}</div>`;

    return `
      <article class="nt-card ${cardCls}">
        <div class="nt-card-head">
          <div class="nt-card-tags">
            <span class="status-pill ${pillCls}" style="padding:2px 7px; font-size:10.5px;">
              <span class="status-dot"></span>${escHtml(it.biasLabel)}
            </span>
            <span class="impact-badge ${impCls}">${escHtml(it.impact)}</span>
            <span class="ccy-tag mono" style="font-size:10px; padding:1px 5px;">${escHtml(it.focus || "EUR/USD")}</span>
          </div>
          <span class="mono" style="color:var(--text-muted);">${escHtml(it.date)} · ${escHtml(it.source)}</span>
        </div>
        ${titleHtml}
        <div class="nt-card-reason">${escHtml(it.reason)}</div>
      </article>
    `;
  }).join("");
}

// ============================================================================
// INSTITUTIONAL BANK REPORTS & CURRENCY IMPACT CONSENSUS
// ============================================================================
let bankReportFilter = "ALL"; // ALL | BULLISH | BEARISH | NEUTRAL

function renderBankReports() {
  const tbody = document.getElementById("bank-reports-tbody");
  const pill = document.getElementById("br-consensus-pill");
  const avgEl = document.getElementById("br-avg-target");
  const sumEl = document.getElementById("br-summary-text");
  const cntEl = document.getElementById("br-counts-line");
  const updEl = document.getElementById("br-updated-badge");
  const bBull = document.getElementById("br-bar-bull");
  const bNeut = document.getElementById("br-bar-neut");
  const bBear = document.getElementById("br-bar-bear");
  if (!tbody) return;

  const br = state && state.bankReports;
  if (!br || !Array.isArray(br.items) || !br.items.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:20px;">Lade aktuelle Bankreports… Klicke bei Bedarf auf „Bankreports aktualisieren“.</td></tr>`;
    return;
  }

  if (updEl) updEl.textContent = `Stand: ${br.updated || "Aktuell"}`;
  if (pill) {
    pill.className = `status-pill ${br.biasCls || "neutral"}`;
    pill.innerHTML = `<span class="status-dot"></span>Banken-Konsens: ${escHtml(br.overallBias || "Neutral")}`;
  }
  if (avgEl) {
    if (typeof br.avgTarget === "number") {
      avgEl.textContent = `Ø Ziel: ${br.avgTarget.toFixed(4)}`;
      avgEl.classList.remove("hidden");
    } else {
      avgEl.classList.add("hidden");
    }
  }

  // Macro confluence tag
  const eurScore = computeCurrency("EUR").score100;
  const usdScore = computeCurrency("USD").score100;
  const macroDiff = eurScore - usdScore;
  const macroDir = macroDiff <= -10 ? "BEARISH" : macroDiff >= 10 ? "BULLISH" : "NEUTRAL";
  const bankDir = br.biasCls === "weak" ? "BEARISH" : br.biasCls === "strong" ? "BULLISH" : "NEUTRAL";
  let confNote = "";
  if (macroDir !== "NEUTRAL" && bankDir === macroDir) {
    confNote = ` · <strong>Stimmt mit Makro-Bias überein (${macroDir === "BEARISH" ? "Short" : "Long"})</strong>`;
  } else if (macroDir !== "NEUTRAL" && bankDir !== "NEUTRAL" && bankDir !== macroDir) {
    confNote = ` · <span style="color:var(--neutral);">Gegen Makro-Bias (${macroDir})</span>`;
  }

  if (sumEl) sumEl.innerHTML = `${escHtml(br.summary || "")}${confNote}`;

  const total = Math.max(1, br.items.length);
  const bullPct = Math.round((br.bullishCount / total) * 100);
  const bearPct = Math.round((br.bearishCount / total) * 100);
  const neutPct = Math.max(0, 100 - bullPct - bearPct);
  if (bBull) bBull.style.width = `${bullPct}%`;
  if (bNeut) bNeut.style.width = `${neutPct}%`;
  if (bBear) bBear.style.width = `${bearPct}%`;
  if (cntEl) {
    cntEl.innerHTML = `<span style="color:var(--strong);">${br.bullishCount} Bullish ↑</span> · <span>${br.neutralCount} Range</span> · <span style="color:var(--weak);">${br.bearishCount} Bearish ↓</span> · ${br.banksCount || br.items.length} Banken`;
  }

  const filtered = br.items.filter(it => {
    if (bankReportFilter === "BULLISH") return it.bias === "BULLISH";
    if (bankReportFilter === "BEARISH") return it.bias === "BEARISH";
    if (bankReportFilter === "NEUTRAL") return it.bias === "NEUTRAL";
    return true;
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:20px;">Keine Bankreports für den gewählten Filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(it => {
    const pillCls = it.bias === "BULLISH" ? "strong" : it.bias === "BEARISH" ? "weak" : "neutral";
    const eurCls = it.bias === "BULLISH" ? "up" : it.bias === "BEARISH" ? "down" : "flat";
    const usdCls = it.bias === "BULLISH" ? "down" : it.bias === "BEARISH" ? "up" : "flat";
    const impCls = it.impact === "Hoch" ? "high" : "medium";
    const safeUrl = it.url && /^https?:\/\//i.test(it.url) ? it.url : "#";
    const titleHtml = safeUrl !== "#"
      ? `<a class="nt-card-title" href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(it.title)}</a>`
      : `<div class="nt-card-title">${escHtml(it.title)}</div>`;
    const tgtHtml = typeof it.target === "number"
      ? `<strong class="mono" style="color:var(--text);">${it.target.toFixed(4)}</strong>`
      : `<span style="color:var(--text-muted);">—</span>`;

    return `
      <tr>
        <td>
          <span class="bank-badge">${escHtml(it.bank)}</span>
          <div class="ind-meta mono">${escHtml(it.date)} · ${escHtml(it.source)}</div>
        </td>
        <td>
          ${titleHtml}
          <div class="ind-meta" style="margin-top:3px;">${escHtml(it.reason)}</div>
        </td>
        <td class="num">${tgtHtml}</td>
        <td>
          <div class="ccy-impact-row">
            <span class="ccy-imp-tag ${eurCls}">${escHtml(it.eurImpact || "EUR →")}</span>
            <span class="ccy-imp-tag ${usdCls}">${escHtml(it.usdImpact || "USD →")}</span>
          </div>
          <div class="ind-meta">Impact: <span class="impact-badge ${impCls}" style="padding:1px 5px; font-size:10px;">${escHtml(it.impact)}</span></div>
        </td>
        <td class="num">
          <span class="status-pill ${pillCls}">
            <span class="status-dot"></span>${escHtml(it.biasLabel)}
          </span>
        </td>
      </tr>
    `;
  }).join("");
}

// ============================================================================
// EUR/USD TRADE-COCKPIT (SMT · KILLZONES · NEWS-SCHUTZSCHILD · 7-SÄULEN-AMPEL)
// + POSITIONSGRÖSSEN-/R:R-RECHNER + 1-KLICK SETUP-JOURNAL
// ============================================================================
let calcDirection = "SHORT";
let calcInitialized = false;
let latestCockpitSummary = {
  scoreText: "—",
  direction: "NEUTRAL",
  sessionName: "—",
  smtLabel: "Synchron",
  sweepTag: "Keiner"
};

function detectPairSmt(eurRows, refRows, isInverse) {
  if (!Array.isArray(eurRows) || !Array.isArray(refRows) || eurRows.length < 18 || refRows.length < 18) {
    return { dir: "NONE", label: "Zu wenig Daten" };
  }
  const refByTs = new Map();
  refRows.forEach(r => refByTs.set(Math.floor(Number(r[0])), r));
  const aligned = [];
  eurRows.forEach(e => {
    const ts = Math.floor(Number(e[0]));
    const ref = refByTs.get(ts);
    if (ref) aligned.push({ e, r: ref });
  });
  if (aligned.length < 16) return { dir: "NONE", label: "Synchron" };

  const win = aligned.slice(-34);
  const split = Math.max(8, win.length - 10);
  const prev = win.slice(0, split);
  const rec = win.slice(split);

  const ePrevH = Math.max(...prev.map(x => x.e[2]));
  const ePrevL = Math.min(...prev.map(x => x.e[3]));
  const eRecH = Math.max(...rec.map(x => x.e[2]));
  const eRecL = Math.min(...rec.map(x => x.e[3]));

  const rPrevH = Math.max(...prev.map(x => x.r[2]));
  const rPrevL = Math.min(...prev.map(x => x.r[3]));
  const rRecH = Math.max(...rec.map(x => x.r[2]));
  const rRecL = Math.min(...rec.map(x => x.r[3]));

  const eBrokeHigh = eRecH > ePrevH;
  const eBrokeLow = eRecL < ePrevL;
  const rBrokeHigh = rRecH > rPrevH;
  const rBrokeLow = rRecL < rPrevL;

  if (isInverse) {
    // EUR/USD vs DXY (inverse): Bullish SMT when EUR makes LL while DXY fails HH, or DXY makes HH while EUR holds HL
    if (eBrokeLow && !rBrokeHigh) return { dir: "BULL", label: "Bullish SMT ↑ (EUR LL / DXY kein HH)" };
    if (rBrokeHigh && !eBrokeLow) return { dir: "BULL", label: "Bullish SMT ↑ (DXY HH / EUR hält HL)" };
    // Bearish SMT when EUR makes HH while DXY fails LL, or DXY makes LL while EUR fails HH
    if (eBrokeHigh && !rBrokeLow) return { dir: "BEAR", label: "Bearish SMT ↓ (EUR HH / DXY kein LL)" };
    if (rBrokeLow && !eBrokeHigh) return { dir: "BEAR", label: "Bearish SMT ↓ (DXY LL / EUR kein HH)" };
  } else {
    // EUR/USD vs GBP/USD (positively correlated)
    if (eBrokeLow && !rBrokeLow) return { dir: "BULL", label: "Bullish SMT ↑ (EUR LL / GBP hält HL)" };
    if (rBrokeLow && !eBrokeLow) return { dir: "BULL", label: "Bullish SMT ↑ (GBP LL / EUR hält HL)" };
    if (eBrokeHigh && !rBrokeHigh) return { dir: "BEAR", label: "Bearish SMT ↓ (EUR HH / GBP kein HH)" };
    if (rBrokeHigh && !eBrokeHigh) return { dir: "BEAR", label: "Bearish SMT ↓ (GBP HH / EUR kein HH)" };
  }
  return { dir: "NONE", label: "Synchron (keine Divergenz)" };
}

function computeSmtState() {
  const smt = state && state.smt;
  const eurMap = window._eurusdMtfState && window._eurusdMtfState.cleanMap;
  const out = {
    dxySpot: smt?.dxy?.spot ?? null,
    dxyChg: smt?.dxy?.changePct ?? null,
    gbpSpot: smt?.gbpusd?.spot ?? null,
    gbpChg: smt?.gbpusd?.changePct ?? null,
    dxy15: { dir: "NONE", label: "Lade…" },
    dxy1h: { dir: "NONE", label: "Lade…" },
    gbp15: { dir: "NONE", label: "Lade…" },
    gbp1h: { dir: "NONE", label: "Lade…" },
    overallDir: "NONE",
    overallLabel: "Synchron"
  };
  if (smt && eurMap) {
    if (smt.dxy?.timeframes) {
      out.dxy15 = detectPairSmt(eurMap["15M"], smt.dxy.timeframes["15M"], true);
      out.dxy1h = detectPairSmt(eurMap["1H"], smt.dxy.timeframes["1H"], true);
    }
    if (smt.gbpusd?.timeframes) {
      out.gbp15 = detectPairSmt(eurMap["15M"], smt.gbpusd.timeframes["15M"], false);
      out.gbp1h = detectPairSmt(eurMap["1H"], smt.gbpusd.timeframes["1H"], false);
    }
    const dirs = [out.dxy1h.dir, out.dxy15.dir, out.gbp1h.dir, out.gbp15.dir];
    const bull = dirs.filter(d => d === "BULL").length;
    const bear = dirs.filter(d => d === "BEAR").length;
    if (bull > bear && bull > 0) {
      out.overallDir = "BULL";
      out.overallLabel = `Bullish SMT ↑ (${bull}×)`;
    } else if (bear > bull && bear > 0) {
      out.overallDir = "BEAR";
      out.overallLabel = `Bearish SMT ↓ (${bear}×)`;
    } else if (bull > 0 && bear > 0) {
      out.overallDir = "MIXED";
      out.overallLabel = "Gemischte SMT";
    } else {
      out.overallDir = "NONE";
      out.overallLabel = "Synchron";
    }
  }
  return out;
}

function getBerlinClockInfo() {
  const now = new Date();
  let h = now.getHours(), m = now.getMinutes(), s = now.getSeconds(), dow = now.getDay();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Berlin",
      weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
    }).formatToParts(now);
    const mp = {};
    parts.forEach(p => { mp[p.type] = p.value; });
    h = parseInt(mp.hour, 10) % 24;
    m = parseInt(mp.minute, 10);
    s = parseInt(mp.second, 10);
    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    if (mp.weekday in dayMap) dow = dayMap[mp.weekday];
  } catch (_) {}

  const mins = h * 60 + m;
  const pad = (n) => String(n).padStart(2, "0");
  const clockStr = `${pad(h)}:${pad(m)}:${pad(s)} MEZ`;

  let name = "Off-Session (Ruhig)", cls = "neutral", nextLabel = "London KZ", nextTargetMin = 8 * 60;
  const isWeekend = (dow === 6) || (dow === 0 && mins < 23 * 60) || (dow === 5 && mins >= 23 * 60);
  if (isWeekend) {
    name = "Wochenende (FX pausiert)";
    cls = "neutral";
    nextLabel = "FX Open So 23:00";
    nextTargetMin = null;
  } else if (mins >= 8 * 60 && mins < 11 * 60) {
    name = "London Open Killzone";
    cls = "strong";
    nextLabel = "NY Killzone";
    nextTargetMin = 13 * 60 + 30;
  } else if (mins >= 13 * 60 + 30 && mins < 17 * 60) {
    name = "NY / London Overlap KZ";
    cls = "strong";
    nextLabel = "London Close";
    nextTargetMin = 17 * 60;
  } else if (mins >= 17 * 60 && mins < 18 * 60) {
    name = "London Close Killzone";
    cls = "neutral";
    nextLabel = "Asia Range";
    nextTargetMin = 24 * 60;
  } else if (mins >= 0 && mins < 7 * 60) {
    name = "Asia Range (Liquidity-Aufbau)";
    cls = "neutral";
    nextLabel = "London KZ";
    nextTargetMin = 8 * 60;
  } else if (mins >= 7 * 60 && mins < 8 * 60) {
    name = "Pre-London (Sweep-Watch)";
    cls = "neutral";
    nextLabel = "London KZ";
    nextTargetMin = 8 * 60;
  } else if (mins >= 11 * 60 && mins < 13 * 60 + 30) {
    name = "London Lunch (Range)";
    cls = "neutral";
    nextLabel = "NY Killzone";
    nextTargetMin = 13 * 60 + 30;
  } else {
    name = "Späthandel (Niedrige Vola)";
    cls = "neutral";
    nextLabel = "Asia Range";
    nextTargetMin = 24 * 60;
  }

  let countdownStr = nextLabel;
  if (nextTargetMin !== null) {
    let diffSec = (nextTargetMin * 60) - (mins * 60 + s);
    if (diffSec < 0) diffSec += 24 * 3600;
    const ch = Math.floor(diffSec / 3600);
    const cm = Math.floor((diffSec % 3600) / 60);
    countdownStr = `${nextLabel} in ${ch > 0 ? `${ch}h ` : ""}${pad(cm)}m`;
  }
  return { clockStr, name, cls, countdownStr };
}

function evaluateNewsShield() {
  const cal = (state && Array.isArray(state.calendar)) ? state.calendar : [];
  const nowMs = Date.now();
  const upcoming = cal
    .filter(ev => (ev.impact === "High") && ev.sortKey)
    .map(ev => ({ ev, ms: Date.parse(ev.sortKey) }))
    .filter(x => Number.isFinite(x.ms) && x.ms > nowMs - 15 * 60 * 1000)
    .sort((a, b) => a.ms - b.ms);

  if (!upcoming.length) {
    return {
      status: "OK",
      pillCls: "strong",
      pillText: "Freie Fahrt",
      headline: "Kein akutes High-Impact EUR/USD Event im Kalender",
      detail: "Aktuelle Woche sauber — reguläres Risiko-Management aktiv."
    };
  }
  const nxt = upcoming[0];
  const diffMin = Math.round((nxt.ms - nowMs) / 60000);
  const title = `${nxt.ev.ccy}: ${nxt.ev.title}`;
  if (diffMin <= 60) {
    const tLbl = diffMin <= 0 ? "GERADE VERÖFFENTLICHT" : `in ${diffMin} Min.`;
    return {
      status: "DANGER",
      pillCls: "weak",
      pillText: "NEWS-SPERRE (<60m)",
      headline: `Achtung: ${title} (${tLbl})`,
      detail: `${nxt.ev.date} ${nxt.ev.time} MEZ · Keine frischen Sweeps direkt vor Red-Folder-News traden!`
    };
  }
  if (diffMin <= 180) {
    const h = Math.floor(diffMin / 60), m = diffMin % 60;
    return {
      status: "WARN",
      pillCls: "neutral",
      pillText: `Event in ${h}h ${m}m`,
      headline: `Bald: ${title}`,
      detail: `${nxt.ev.date} ${nxt.ev.time} MEZ · Bestehende Positionen rechtzeitig auf BE absichern.`
    };
  }
  const h = Math.floor(diffMin / 60), d = Math.floor(h / 24);
  const eta = d >= 1 ? `in ${d}T ${h % 24}h` : `in ${h}h ${diffMin % 60}m`;
  return {
    status: "OK",
    pillCls: "strong",
    pillText: "Freie Fahrt",
    headline: `Nächstes High-Impact: ${title}`,
    detail: `${nxt.ev.date} ${nxt.ev.time} MEZ (${eta}) · Aktuell kein akutes News-Risiko.`
  };
}

function updateLiveCockpitClockAndShield() {
  const kz = getBerlinClockInfo();
  const clkEl = document.getElementById("kz-clock");
  const pillEl = document.getElementById("kz-active-pill");
  const cdEl = document.getElementById("kz-countdown");
  if (clkEl) clkEl.textContent = kz.clockStr;
  if (pillEl) {
    pillEl.className = `status-pill ${kz.cls}`;
    pillEl.innerHTML = `<span class="status-dot"></span>${escHtml(kz.name)}`;
  }
  if (cdEl) cdEl.textContent = kz.countdownStr;
  latestCockpitSummary.sessionName = kz.name;

  // Session Asia & London Levels from live EUR/USD HTF pools
  const lvlEl = document.getElementById("kz-session-levels");
  const pools = (window._eurusdMtfState && window._eurusdMtfState.htfPools) || [];
  if (lvlEl && pools.length) {
    const picks = ["Asia H", "Asia L", "LDN H", "LDN L"].map(id => pools.find(p => p.id === id)).filter(Boolean);
    if (picks.length) {
      lvlEl.innerHTML = picks.map(p =>
        `<span>${p.id}: <strong style="color:${p.side === "BSL" ? "var(--weak)" : "var(--strong)"};">${p.price.toFixed(5)}</strong></span>`
      ).join("");
    }
  }

  // News-Schutzschild
  const sh = evaluateNewsShield();
  const shBox = document.getElementById("cockpit-news-shield");
  const shPill = document.getElementById("shield-pill");
  const shNext = document.getElementById("shield-next-event");
  const shDet = document.getElementById("shield-detail");
  if (shBox) {
    shBox.className = `cockpit-box ${sh.status === "DANGER" ? "shield-danger" : sh.status === "WARN" ? "shield-warn" : ""}`;
  }
  if (shPill) {
    shPill.className = `status-pill ${sh.pillCls}`;
    shPill.innerHTML = `<span class="status-dot"></span>${escHtml(sh.pillText)}`;
  }
  if (shNext) shNext.textContent = sh.headline;
  if (shDet) shDet.textContent = sh.detail;
  return sh;
}

function renderTradeCockpit() {
  if (!state) return;
  const shield = updateLiveCockpitClockAndShield();
  const smt = computeSmtState();

  // Render SMT Box
  const smtPill = document.getElementById("smt-overall-pill");
  const smtRows = document.getElementById("smt-rows");
  const smtNote = document.getElementById("smt-note");
  if (smtPill) {
    const sCls = smt.overallDir === "BULL" ? "strong" : smt.overallDir === "BEAR" ? "weak" : "neutral";
    smtPill.className = `status-pill ${sCls}`;
    smtPill.innerHTML = `<span class="status-dot"></span>${escHtml(smt.overallLabel)}`;
  }
  if (smtRows) {
    const dxyStr = smt.dxySpot !== null ? `${Number(smt.dxySpot).toFixed(3)} (${smt.dxyChg >= 0 ? "+" : ""}${smt.dxyChg}%)` : "—";
    const gbpStr = smt.gbpSpot !== null ? `${Number(smt.gbpSpot).toFixed(5)} (${smt.gbpChg >= 0 ? "+" : ""}${smt.gbpChg}%)` : "—";
    const badgeFor = (res) => {
      const col = res.dir === "BULL" ? "var(--strong)" : res.dir === "BEAR" ? "var(--weak)" : "var(--text-muted)";
      const txt = res.dir === "BULL" ? "Bull SMT ↑" : res.dir === "BEAR" ? "Bear SMT ↓" : "Synchron";
      return `<strong style="color:${col};">${txt}</strong>`;
    };
    smtRows.innerHTML = `
      <div class="smt-mini-row mono">
        <span>DXY <strong>${dxyStr}</strong></span>
        <span>15M: ${badgeFor(smt.dxy15)} · 1H: ${badgeFor(smt.dxy1h)}</span>
      </div>
      <div class="smt-mini-row mono">
        <span>GBP <strong>${gbpStr}</strong></span>
        <span>15M: ${badgeFor(smt.gbp15)} · 1H: ${badgeFor(smt.gbp1h)}</span>
      </div>
    `;
  }
  if (smtNote) {
    const activeMsg = [smt.dxy1h, smt.dxy15, smt.gbp1h, smt.gbp15].find(x => x.dir !== "NONE");
    smtNote.textContent = activeMsg
      ? `Aktiv: ${activeMsg.label} — starke Bestätigung für Turtle-Soup-Setups!`
      : "EUR/USD, DXY & GBP/USD laufen synchron — auf Divergenz an HTF-Pools achten.";
  }

  // Evaluate 7-Pillar EUR/USD Trade-Konfluenz-Ampel
  const eurScore = computeCurrency("EUR").score100;
  const usdScore = computeCurrency("USD").score100;
  const macroDiff = eurScore - usdScore;
  const pMacro = macroDiff >= 10 ? 1 : macroDiff <= -10 ? -1 : 0;

  const y = state.marketContext?.yields;
  const sp2 = y ? Math.round((y.de2y - y.us2y) * 100) : 0;
  const rp = state.ratePath;
  const rpBiasVote = rp ? (rp.bias === "BULLISH" ? 1 : rp.bias === "BEARISH" ? -1 : 0) : 0;
  const sp2Vote = sp2 >= 30 ? 1 : sp2 <= -30 ? -1 : 0;
  const pYield = (sp2Vote + rpBiasVote) > 0 ? 1 : (sp2Vote + rpBiasVote) < 0 ? -1 : sp2Vote;

  const vVal = Number(state.marketContext?.vix?.value || 18);
  const pVix = vVal < 16 ? 1 : vVal >= 22 ? -1 : 0;

  const cot = state.marketContext?.cot;
  const levNet = cot ? (cot.levLong - cot.levShort) : 0;
  const pCot = levNet >= 15000 ? 1 : levNet <= -15000 ? -1 : 0;

  const nt = state.newsTracker;
  const pNews = nt?.biasCls === "strong" ? 1 : nt?.biasCls === "weak" ? -1 : 0;

  const br = state.bankReports;
  const pBanks = br?.biasCls === "strong" ? 1 : br?.biasCls === "weak" ? -1 : 0;

  const mtf = window._eurusdMtfState;
  const chartDir = mtf ? (mtf.bullCount >= 3 ? 1 : mtf.bearCount >= 3 ? -1 : 0) : 0;
  const smtDir = smt.overallDir === "BULL" ? 1 : smt.overallDir === "BEAR" ? -1 : 0;
  const pChart = (chartDir + smtDir) > 0 ? 1 : (chartDir + smtDir) < 0 ? -1 : 0;

  const pillars = [
    { name: "Makro", dir: pMacro },
    { name: "Zinspfad/2Y", dir: pYield },
    { name: "VIX", dir: pVix },
    { name: "COT", dir: pCot },
    { name: "News", dir: pNews },
    { name: "Banken", dir: pBanks },
    { name: "Chart/SMT", dir: pChart }
  ];

  const bullVotes = pillars.filter(p => p.dir > 0).length;
  const bearVotes = pillars.filter(p => p.dir < 0).length;
  const dominantDir = bearVotes > bullVotes ? "SHORT" : bullVotes > bearVotes ? "LONG" : "NEUTRAL";
  const topCount = Math.max(bullVotes, bearVotes);

  const barEl = document.getElementById("confluence-scorecard");
  const rPill = document.getElementById("sc-readiness-pill");
  const hintEl = document.getElementById("sc-sizing-hint");
  const rowEl = document.getElementById("sc-pillars-row");

  let barCls = "scorecard-bar", pillCls = "neutral", pillTxt = `Gemischt (${bullVotes}↑ / ${bearVotes}↓)`, sizing = "Abwarten / Kein klarer Edge — selektiv handeln";
  if (shield.status === "DANGER") {
    barCls = "scorecard-bar shield-lock";
    pillCls = "weak";
    pillTxt = `NEWS-SPERRE · ${dominantDir} (${topCount}/7)`;
    sizing = "Red-Folder-Event in <60 Min. → Keine neuen Entries bis nach News-Release!";
  } else if (dominantDir === "SHORT" && topCount >= 5) {
    barCls = "scorecard-bar bear-ready";
    pillCls = "weak";
    pillTxt = `A+ SHORT-KONFLUENZ (${bearVotes}/7)`;
    sizing = "Volle Positionsgröße (A+) für Short-Setups an BSL-Sweeps (PDH/Asia H/LDN H).";
  } else if (dominantDir === "LONG" && topCount >= 5) {
    barCls = "scorecard-bar bull-ready";
    pillCls = "strong";
    pillTxt = `A+ LONG-KONFLUENZ (${bullVotes}/7)`;
    sizing = "Volle Positionsgröße (A+) für Long-Setups an SSL-Sweeps (PDL/Asia L/LDN L).";
  } else if (topCount >= 3 && Math.abs(bullVotes - bearVotes) >= 2) {
    pillCls = dominantDir === "SHORT" ? "weak" : "strong";
    pillTxt = `B-Setup ${dominantDir} (${topCount}/7)`;
    sizing = `Reduzierte Größe (0,5× Risiko) — auf klare Sweep- oder SMT-Bestätigung warten.`;
  }

  if (barEl) barEl.className = barCls;
  if (rPill) {
    rPill.className = `status-pill ${pillCls}`;
    rPill.innerHTML = `<span class="status-dot"></span>${escHtml(pillTxt)}`;
  }
  if (hintEl) hintEl.textContent = sizing;
  if (rowEl) {
    rowEl.innerHTML = pillars.map(p => {
      const cls = p.dir > 0 ? "bull" : p.dir < 0 ? "bear" : "neut";
      const sym = p.dir > 0 ? "↑" : p.dir < 0 ? "↓" : "→";
      return `<span class="pillar-chip ${cls}">${p.name} ${sym}</span>`;
    }).join("");
  }

  const latestSw = mtf?.allHtfSweeps?.[0];
  latestCockpitSummary = {
    scoreText: `${topCount}/7 ${dominantDir}`,
    direction: dominantDir,
    sessionName: getBerlinClockInfo().name,
    smtLabel: smt.overallLabel,
    sweepTag: latestSw ? `${latestSw.tf} ${latestSw.poolId}` : "Keiner"
  };
}

// ============================================================================
// LIVE POSITION SIZE & R:R CALCULATOR
// ============================================================================
function syncCalcDirButtons() {
  const bL = document.getElementById("calc-dir-long");
  const bS = document.getElementById("calc-dir-short");
  if (bL) bL.classList.toggle("btn-active", calcDirection === "LONG");
  if (bS) bS.classList.toggle("btn-active", calcDirection === "SHORT");
}

function initRiskCalcDefaults() {
  const entryEl = document.getElementById("calc-entry");
  const slEl = document.getElementById("calc-sl");
  const tpEl = document.getElementById("calc-tp");
  if (!entryEl || !slEl || !tpEl) return;
  const spot = Number(state?.meta?.spotRate || 1.0950);
  if (!calcInitialized && spot > 0.5) {
    calcInitialized = true;
    const eurS = computeCurrency("EUR").score100;
    const usdS = computeCurrency("USD").score100;
    calcDirection = (eurS >= usdS) ? "LONG" : "SHORT";
    syncCalcDirButtons();
    entryEl.value = spot.toFixed(5);
    slEl.value = (calcDirection === "LONG" ? spot - 0.0018 : spot + 0.0018).toFixed(5);
    tpEl.value = (calcDirection === "LONG" ? spot + 0.0040 : spot - 0.0040).toFixed(5);
  }
  recalcRiskCalculator();
}

function recalcRiskCalculator() {
  const bal = parseFloat(document.getElementById("calc-balance")?.value) || 0;
  const ccy = document.getElementById("calc-ccy")?.value || "EUR";
  const riskPct = parseFloat(document.getElementById("calc-risk-pct")?.value) || 0;
  const entry = parseFloat(document.getElementById("calc-entry")?.value) || 0;
  const sl = parseFloat(document.getElementById("calc-sl")?.value) || 0;
  const tp = parseFloat(document.getElementById("calc-tp")?.value) || 0;

  const lotsEl = document.getElementById("calc-out-lots");
  const riskEl = document.getElementById("calc-out-risk");
  const pipsEl = document.getElementById("calc-out-pips");
  const rrEl = document.getElementById("calc-out-rr");
  const noteEl = document.getElementById("calc-note");
  if (!lotsEl) return;

  const sym = ccy === "EUR" ? "€" : "$";
  const riskAmt = bal * (riskPct / 100);
  const slDist = calcDirection === "LONG" ? (entry - sl) : (sl - entry);
  const tpDist = calcDirection === "LONG" ? (tp - entry) : (entry - tp);
  const slPips = slDist * 10000;
  const tpPips = tpDist * 10000;

  if (bal <= 0 || riskPct <= 0 || entry <= 0.5 || slPips <= 0.2) {
    lotsEl.textContent = "—";
    riskEl.textContent = `${sym}${riskAmt.toFixed(0)}`;
    pipsEl.textContent = "SL prüfen";
    rrEl.textContent = "—";
    if (noteEl) noteEl.textContent = calcDirection === "LONG"
      ? "Bei LONG muss der Stop-Loss unter dem Entry-Kurs liegen."
      : "Bei SHORT muss der Stop-Loss über dem Entry-Kurs liegen.";
    return null;
  }

  // Pip value per 1.00 Standard Lot EUR/USD = $10 USD (= 10 / spot EUR)
  const spot = Number(state?.meta?.spotRate || entry);
  const pipValPerLot = ccy === "EUR" ? (10.0 / Math.max(0.5, spot)) : 10.0;
  const lots = riskAmt / (slPips * pipValPerLot);
  const rr = tpPips > 0 ? (tpPips / slPips) : 0;
  const potWin = riskAmt * rr;

  lotsEl.textContent = `${lots.toFixed(2)} Lots`;
  riskEl.textContent = `${sym}${riskAmt.toFixed(0)} (${riskPct.toFixed(1)}%)`;
  pipsEl.textContent = `${slPips.toFixed(1)} / ${tpPips > 0 ? tpPips.toFixed(1) : "—"}p`;
  rrEl.textContent = rr > 0 ? `1:${rr.toFixed(2)} (${sym}${potWin.toFixed(0)})` : "—";
  if (noteEl) {
    noteEl.textContent = `1 Pip bei ${lots.toFixed(2)} Lots ≈ ${sym}${(lots * pipValPerLot).toFixed(2)} · Empfehlung: ${latestCockpitSummary.scoreText}`;
  }
  return { lots: Number(lots.toFixed(2)), riskAmt, slPips: Number(slPips.toFixed(1)), tpPips: Number(tpPips.toFixed(1)), rr: Number(rr.toFixed(2)), entry, sl, tp, ccy };
}

function fillRiskCalcFromSweep() {
  const spot = Number(state?.meta?.spotRate || 0);
  const mtf = window._eurusdMtfState;
  if (!spot) return;
  const atrPips = mtf?.analyses?.["15M"]?.atrPips || mtf?.analyses?.["1H"]?.atrPips || 12;
  const buf = Math.max(0.0005, (atrPips * 0.6) / 10000);
  const matchingSweep = (mtf?.allHtfSweeps || []).find(s => (calcDirection === "LONG" ? s.dir === "BULL" : s.dir === "BEAR"));
  const c15 = mtf?.cleanMap?.["15M"] || mtf?.cleanMap?.["1H"] || [];
  let slPrice;
  if (matchingSweep) {
    slPrice = calcDirection === "LONG" ? (matchingSweep.sweepExtreme - buf) : (matchingSweep.sweepExtreme + buf);
  } else if (c15.length >= 10) {
    const win = c15.slice(-12);
    slPrice = calcDirection === "LONG"
      ? (Math.min(...win.map(c => c[3])) - buf)
      : (Math.max(...win.map(c => c[2])) + buf);
  } else {
    slPrice = calcDirection === "LONG" ? spot - 0.0018 : spot + 0.0018;
  }
  // Ensure SL is on valid side of entry
  if (calcDirection === "LONG" && slPrice >= spot - 0.0004) slPrice = spot - Math.max(0.0012, buf * 2);
  if (calcDirection === "SHORT" && slPrice <= spot + 0.0004) slPrice = spot + Math.max(0.0012, buf * 2);

  document.getElementById("calc-entry").value = spot.toFixed(5);
  document.getElementById("calc-sl").value = slPrice.toFixed(5);
  recalcRiskCalculator();
}

function fillRiskCalcTpFromPool() {
  const entry = parseFloat(document.getElementById("calc-entry")?.value) || Number(state?.meta?.spotRate || 0);
  const sl = parseFloat(document.getElementById("calc-sl")?.value) || 0;
  const pools = (window._eurusdMtfState && window._eurusdMtfState.htfPools) || [];
  if (!entry) return;
  const minDist = Math.max(0.0010, Math.abs(entry - sl) * 1.5);
  let target = null;
  if (calcDirection === "LONG") {
    const above = pools.filter(p => p.price > entry + minDist).sort((a, b) => a.price - b.price);
    target = above[0]?.price || (entry + Math.abs(entry - sl) * 2.2);
  } else {
    const below = pools.filter(p => p.price < entry - minDist).sort((a, b) => b.price - a.price);
    target = below[0]?.price || (entry - Math.abs(entry - sl) * 2.2);
  }
  document.getElementById("calc-tp").value = Number(target).toFixed(5);
  recalcRiskCalculator();
}

// ============================================================================
// 1-CLICK EUR/USD SETUP-JOURNAL (PERSISTED IN localStorage)
// ============================================================================
const JOURNAL_STORAGE_KEY = "eurusd_setup_journal_v1";

function loadJournalEntries() {
  try {
    const raw = localStorage.getItem(JOURNAL_STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function saveJournalEntries(entries) {
  try {
    localStorage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify(entries.slice(0, 80)));
  } catch (_) {}
}

function renderTradeJournal() {
  const tbody = document.getElementById("journal-tbody");
  const statsEl = document.getElementById("journal-stats");
  if (!tbody) return;
  const entries = loadJournalEntries();

  const closed = entries.filter(e => e.outcome === "WIN" || e.outcome === "LOSS" || e.outcome === "BE");
  const wins = closed.filter(e => e.outcome === "WIN").length;
  const winrate = closed.length ? `${Math.round((wins / closed.length) * 100)}%` : "—";
  const netR = closed.reduce((acc, e) => {
    if (e.outcome === "WIN") return acc + (Number(e.rr) > 0 ? Number(e.rr) : 2.0);
    if (e.outcome === "LOSS") return acc - 1.0;
    return acc;
  }, 0);

  if (statsEl) {
    statsEl.innerHTML = `
      <span>Trades: <strong>${entries.length}</strong> (${closed.length} abgeschl.)</span>
      <span>Winrate: <strong style="color:${wins >= closed.length / 2 && closed.length ? "var(--strong)" : "var(--text)"};">${winrate}</strong></span>
      <span>Netto-R: <strong style="color:${netR >= 0 ? "var(--strong)" : "var(--weak)"};">${netR >= 0 ? "+" : ""}${netR.toFixed(2)} R</strong></span>
    `;
  }

  if (!entries.length) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--text-muted); padding:16px;">Noch keine Setups geloggt — klicke oben auf „Aktuelles Setup loggen“.</td></tr>`;
    return;
  }

  tbody.innerHTML = entries.map(e => {
    const dirCls = e.dir === "LONG" ? "strong" : "weak";
    const outBtns = ["OPEN", "WIN", "BE", "LOSS"].map(st => {
      const lbl = st === "OPEN" ? "Offen" : st === "WIN" ? "Win" : st === "BE" ? "BE" : "Loss";
      const act = e.outcome === st ? "btn-active" : "";
      return `<button type="button" class="btn btn-xs ${act} j-out-btn" data-jid="${e.id}" data-st="${st}" style="padding:2px 5px; font-size:10px;">${lbl}</button>`;
    }).join("");
    return `
      <tr>
        <td class="mono" style="font-size:11px; white-space:nowrap;">
          <div><strong>${escHtml(e.time)}</strong></div>
          <div style="color:var(--text-muted);">${escHtml(e.session.split(" ")[0])}</div>
        </td>
        <td>
          <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
            <span class="status-pill ${dirCls}" style="padding:1px 6px; font-size:10px;">${escHtml(e.dir)}</span>
            <span class="mono" style="font-size:11px; font-weight:600;">${escHtml(e.confluence)}</span>
            <span class="mono" style="font-size:10.5px; color:var(--text-muted);">SMT: ${escHtml(e.smt)}</span>
          </div>
          <div class="ind-meta">${escHtml(e.note || `${e.entry} → SL ${e.sl} / TP ${e.tp} · Sweep: ${e.sweep}`)}</div>
        </td>
        <td class="num mono" style="font-size:11px; white-space:nowrap;">
          <div><strong>${e.lots}L</strong></div>
          <div style="color:var(--text-muted);">1:${e.rr}</div>
        </td>
        <td class="num" style="white-space:nowrap;">
          <div style="display:inline-flex; gap:3px; align-items:center;">
            ${outBtns}
            <button type="button" class="btn btn-xs j-del-btn" data-jid="${e.id}" title="Löschen" style="padding:2px 5px; font-size:10px;">×</button>
          </div>
        </td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll(".j-out-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const list = loadJournalEntries();
      const item = list.find(x => x.id === btn.dataset.jid);
      if (item) {
        item.outcome = btn.dataset.st;
        saveJournalEntries(list);
        renderTradeJournal();
      }
    });
  });
  tbody.querySelectorAll(".j-del-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const list = loadJournalEntries().filter(x => x.id !== btn.dataset.jid);
      saveJournalEntries(list);
      renderTradeJournal();
    });
  });
}

function logCurrentSetup() {
  const calc = recalcRiskCalculator();
  const noteInput = document.getElementById("journal-note-input");
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const timeStr = `${pad(now.getDate())}.${pad(now.getMonth() + 1)}. ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const entryObj = {
    id: "j_" + Date.now(),
    time: timeStr,
    dir: calcDirection,
    entry: calc ? calc.entry.toFixed(5) : Number(state?.meta?.spotRate || 0).toFixed(5),
    sl: calc ? calc.sl.toFixed(5) : "—",
    tp: calc ? calc.tp.toFixed(5) : "—",
    lots: calc ? calc.lots.toFixed(2) : "—",
    rr: calc ? calc.rr.toFixed(2) : "2.0",
    confluence: latestCockpitSummary.scoreText,
    session: latestCockpitSummary.sessionName,
    smt: latestCockpitSummary.smtLabel,
    sweep: latestCockpitSummary.sweepTag,
    note: (noteInput?.value || "").trim(),
    outcome: "OPEN"
  };
  const list = loadJournalEntries();
  list.unshift(entryObj);
  saveJournalEntries(list);
  if (noteInput) noteInput.value = "";
  renderTradeJournal();
}

function exportJournalCsv() {
  const list = loadJournalEntries();
  if (!list.length) return;
  const hdr = ["Zeit", "Richtung", "Entry", "SL", "TP", "Lots", "R:R", "Konfluenz", "Session", "SMT", "Sweep", "Ergebnis", "Notiz"];
  const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [hdr.join(",")].concat(
    list.map(e => [e.time, e.dir, e.entry, e.sl, e.tp, e.lots, e.rr, e.confluence, e.session, e.smt, e.sweep, e.outcome, e.note].map(escCsv).join(","))
  );
  const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "eurusd-setup-journal.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ============================================================================
// DIRECT BROWSER CORS LIVE REFRESH (WORKS EVEN ON STATIC GITHUB PAGES!)
// ============================================================================
function fmtNowDe() {
  const n = new Date();
  const p = (x) => String(x).padStart(2, "0");
  return `${p(n.getDate())}.${p(n.getMonth() + 1)}.${n.getFullYear()} ${p(n.getHours())}:${p(n.getMinutes())}:${p(n.getSeconds())}`;
}

function _fmtPubShortDe(pubDateStr) {
  const ms = Date.parse((pubDateStr || "").replace(" ", "T") + (pubDateStr && !pubDateStr.includes("T") && !pubDateStr.includes("GMT") && !pubDateStr.includes("+") ? "Z" : ""));
  if (!Number.isFinite(ms)) return { ts: Math.floor(Date.now() / 1000), date: "Aktuell" };
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, "0");
  return { ts: Math.floor(ms / 1000), date: `${p(d.getDate())}.${p(d.getMonth() + 1)}. ${p(d.getHours())}:${p(d.getMinutes())}` };
}

function _analyzeNewsClient(title, desc, source) {
  const cleanTitle = String(title || "").replace(/\s+/g, " ").trim();
  const cleanDesc = String(desc || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const lowT = cleanTitle.toLowerCase();
  const lowAll = `${lowT} ${cleanDesc.toLowerCase()}`;
  if (/what are the main events|asia-pacific market news|kosdaq|nikkei|hang seng|shanghai/.test(lowT)) return null;

  const isPair = /\beur\/?usd\b|euro[- ]?(to[- ]?)?dollar|eurokurs|euro.*us dollar/.test(lowT);
  const isEur = /\beuro\b|\beurozone\b|\beuro area\b|\becb\b|\bezb\b|\blagarde\b|\bgermany\b|\bgerman\b|\bfrance\b|\bfrench\b|\bspain\b|\bspanish\b|\bitaly\b|\bifo\b|\bzew\b/.test(lowT);
  const isUsd = /\busd\b|\bdxy\b|\bu\.?s\.?\s*dollar\b|\bdollar\b|\bgreenback\b|\bfed\b|\bfomc\b|\bfederal reserve\b|\bpowell\b|\bu\.?s\.?\s*(cpi|pce|gdp|inflation|jobs|nfp|payroll|yield|pmi|data)\b/.test(lowT);
  if (!isPair && !isEur && !isUsd) return null;

  const otherPair = /\bloonie\b|\bcanadian\b|\bsterling\b|\bpound\b|\bgbp\b|\bboj\b|\brba\b|\baussie\b|\bkiwi\b|\bchina'?s\b|\bopec\b|\bindian rupee\b|\bsilver\b/.test(lowT);
  if (otherPair && !isPair && !isEur) return null;

  const focus = (isPair || (isEur && isUsd)) ? "EUR/USD" : (isEur ? "EUR" : "USD");
  let score = 0;
  const reasons = [];

  const bearEur = ["euro weakens", "euro dips", "euro slips", "euro falls", "euro drops", "eur/usd slips", "eur/usd falls", "eur/usd drops", "pressure on the euro", "bearish bias", "forecast cut", "downside", "euro unter druck"];
  const bullEur = ["euro rallies", "euro climbs", "euro gains", "euro rises", "euro rebounds", "eur/usd rallies", "eur/usd climbs", "eur/usd gains", "eur/usd rebounds", "bullish bias", "upside", "euro steigt"];
  if (bearEur.some(k => lowAll.includes(k))) { score -= 2; reasons.push("Direkter Abwärtsdruck auf EUR/USD"); }
  if (bullEur.some(k => lowAll.includes(k))) { score += 2; reasons.push("Direkter Aufwärtsimpuls für EUR/USD"); }

  if (isEur) {
    const eurDov = ["comes off the boil", "respite for the ecb", "undershoots", "revised lower", "economic woes", "price pressures ease", "inflation eases", "inflation cools", "ecb cut", "dovish ecb", "contraction", "disappoints"];
    const eurHawk = ["ecb hike", "hawkish ecb", "hotter eurozone", "inflation accelerates", "inflation jumps", "gdp beats", "pmi beats", "rebounds sharply"];
    if (eurDov.some(k => lowAll.includes(k))) { score -= 2; reasons.push("Kühlere Eurozone-Daten / dovishe EZB → Druck auf EUR"); }
    if (eurHawk.some(k => lowAll.includes(k))) { score += 2; reasons.push("Starke Eurozone-Daten / hawkishe EZB → Rückenwind für EUR"); }
  }
  if (isUsd) {
    const usdStrong = ["fed hike", "fed rate hike", "hawkish fed", "sticky pce", "hot u.s. data", "u.s. inflation", "dollar rally", "dollar climbs", "dollar gains", "lifts dollar", "lift the us dollar", "yield supremacy", "higher yields", "stronger dollar", "rate hike bets"];
    const usdWeak = ["dollar drifts lower", "dollar slips", "dollar falls", "dollar weakens", "dollar drops", "dollar reverses", "winning streak", "dollar pauses", "fed cut", "dovish fed", "weaker dollar", "yields fall", "soft us data"];
    if (usdStrong.some(k => lowAll.includes(k))) { score -= 2; reasons.push("Hawkishe Fed / starker USD → drückt EUR/USD"); }
    if (usdWeak.some(k => lowAll.includes(k))) { score += 2; reasons.push("Schwächerer US-Dollar → stützt EUR/USD"); }
  }

  score = Math.max(-3, Math.min(3, score));
  const bias = score >= 1 ? "BULLISH" : score <= -1 ? "BEARISH" : "NEUTRAL";
  const biasLabel = bias === "BULLISH" ? "EUR/USD Bullish ↑" : bias === "BEARISH" ? "EUR/USD Bearish ↓" : "Neutral →";
  const highKw = /\bfed\b|\bfomc\b|\becb\b|\bezb\b|\bcpi\b|\bpce\b|\binflation\b|\bgdp\b|\bnfp\b|\bpayroll\b|\bpmi\b|\bunemployment\b|\brate hike\b|\brate cut\b|\byield\b/.test(lowAll);
  const impact = (Math.abs(score) >= 2 && highKw) ? "Hoch" : (Math.abs(score) >= 1 || isPair) ? "Mittel" : "Niedrig";

  return {
    title: cleanTitle,
    source,
    focus,
    bias,
    biasLabel,
    score,
    impact,
    reason: reasons.length ? reasons.slice(0, 2).join(" · ") : "Marktkommentar ohne klaren Richtungs-Katalysator für EUR/USD"
  };
}

async function refreshNewsTrackerDirect(silent = false) {
  if (!state) return false;
  const feeds = [
    ["https://www.forexlive.com/feed/news", "ForexLive"],
    ["https://www.investing.com/rss/news_1.rss", "Investing.com"],
    ["https://www.fxstreet.com/rss/news", "FXStreet"]
  ];
  const fresh = [];
  let fetchedAny = false;
  await Promise.all(feeds.map(async ([url, src]) => {
    try {
      const r = await fetch(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}`);
      if (!r.ok) return;
      const j = await r.json();
      if (j && j.status === "ok" && Array.isArray(j.items)) {
        fetchedAny = true;
        j.items.forEach(it => {
          const rec = _analyzeNewsClient(it.title, it.description, src);
          if (!rec) return;
          const dt = _fmtPubShortDe(it.pubDate);
          rec.url = it.link || "";
          rec.date = dt.date;
          rec.ts = dt.ts;
          fresh.push(rec);
        });
      }
    } catch (_) {}
  }));

  if (!fetchedAny) return false;
  const prevItems = (state.newsTracker && Array.isArray(state.newsTracker.items)) ? state.newsTracker.items : [];
  const combined = [...fresh, ...prevItems].sort((a, b) => (Number(b.ts || 0) - Number(a.ts || 0)) || (Math.abs(b.score || 0) - Math.abs(a.score || 0)));
  const seen = new Set();
  const deduped = [];
  for (const it of combined) {
    const key = String(it.title || "").toLowerCase().replace(/[^a-z0-9äöüß]+/g, "").slice(0, 48);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(it);
    if (deduped.length >= 18) break;
  }

  const bullCnt = deduped.filter(x => x.bias === "BULLISH").length;
  const bearCnt = deduped.filter(x => x.bias === "BEARISH").length;
  const neutCnt = deduped.filter(x => x.bias === "NEUTRAL").length;
  const netScore = deduped.reduce((a, b) => a + Number(b.score || 0), 0);
  let overallBias = "Neutral / Gemischt", biasCls = "neutral";
  let summary = `Ausgeglichener Newsflow (${bullCnt} Bullish · ${neutCnt} Neutral · ${bearCnt} Bearish) — kurzfristige Impulse abwarten.`;
  if (netScore <= -3 || bearCnt >= bullCnt + 2) {
    overallBias = "EUR/USD Bearish ↓";
    biasCls = "weak";
    summary = `Newsflow drückt EUR/USD abwärts (${bearCnt} Bearish vs. ${bullCnt} Bullish) — überwiegend EUR-Schwäche bzw. starker USD/Fed-Fokus.`;
  } else if (netScore >= 3 || bullCnt >= bearCnt + 2) {
    overallBias = "EUR/USD Bullish ↑";
    biasCls = "strong";
    summary = `Newsflow stützt EUR/USD aufwärts (${bullCnt} Bullish vs. ${bearCnt} Bearish) — überwiegend USD-Schwäche bzw. positive EUR-Impulse.`;
  }

  state.newsTracker = {
    updated: fmtNowDe(),
    overallBias,
    biasCls,
    netScore,
    bullishCount: bullCnt,
    bearishCount: bearCnt,
    neutralCount: neutCnt,
    summary,
    items: deduped
  };
  if (liveSnapshot) liveSnapshot.newsTracker = JSON.parse(JSON.stringify(state.newsTracker));
  renderNewsTracker();
  if (!silent) {
    renderTradeCockpit();
    renderBestOfBriefing();
  }
  return true;
}

const CLIENT_BANK_PATTERNS = [
  ["Goldman Sachs", /\bgoldman\s*sachs\b|\bgoldman\b/i],
  ["J.P. Morgan", /\bj\.?p\.?\s*morgan\b|\bjpmorgan\b/i],
  ["Bank of America", /\bbank of america\b|\bbofa\b/i],
  ["Deutsche Bank", /\bdeutsche bank\b/i],
  ["Commerzbank", /\bcommerzbank\b/i],
  ["Danske Bank", /\bdanske\s*bank\b|\bdanske\b/i],
  ["ING", /\bing\b|\bing\s*think\b/i],
  ["UBS", /\bubs\b/i],
  ["HSBC", /\bhsbc\b/i],
  ["Citibank", /\bcitibank\b|\bcitigroup\b|\bciti\b/i],
  ["Morgan Stanley", /\bmorgan stanley\b/i],
  ["Barclays", /\bbarclays\b/i],
  ["Rabobank", /\brabobank\b/i],
  ["MUFG", /\bmufg\b/i],
  ["SocGen", /\bsocgen\b|\bsoci[eé]t[eé]\s*g[eé]n[eé]rale\b/i],
  ["Credit Agricole", /\bcr[eé]dit\s*agricole\b/i],
  ["Scotiabank", /\bscotiabank\b/i],
  ["TD Securities", /\btd securities\b/i],
  ["Wells Fargo", /\bwells fargo\b/i],
  ["Nordea", /\bnordea\b/i],
  ["Nomura", /\bnomura\b/i],
  ["Standard Chartered", /\bstandard chartered\b/i],
  ["BBH", /\bbbh\b|\bbrown brothers harriman\b/i],
  ["UOB", /\buob\b/i],
  ["OCBC", /\bocbc\b/i]
];

const CLIENT_BLOCKED_BANK_SRC = ["tmgm", "yahoo finance", "credit karma", "smartasset", "upgraded points", "efinancialcareers", "quantisnow", "biggo"];

function _analyzeBankClient(title, desc, source) {
  const lowSrc = String(source || "").toLowerCase();
  if (CLIENT_BLOCKED_BANK_SRC.some(b => lowSrc.includes(b))) return null;
  const cleanTitle = String(title || "").replace(/\s+/g, " ").trim();
  const cleanDesc = String(desc || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const lowT = cleanTitle.toLowerCase();
  const lowAll = `${lowT} ${cleanDesc.toLowerCase()}`;
  const comb = `${cleanTitle} ${source}`;
  let bank = null;
  for (const [name, rx] of CLIENT_BANK_PATTERNS) {
    if (rx.test(comb)) { bank = name; break; }
  }
  if (!bank) return null;
  if (/\bstock\b|\bshares\b|\bshare price\b|\bearnings\b|\bdividend\b|\bbond fund\b|\bseasonal returns\b|\bcredit card\b|\bvisa\b|\bcommodities\b|\bcopper\b|\bgilts\b|\bgold price\b|\bsilver price\b|\bcrypto\b|\bbitcoin\b|\bromania\b|\bpoland\b|\bukraine\b/.test(lowT)) return null;
  const explicitEurUsd = /\beur\/?usd\b|euro[- ]?to[- ]?dollar|euro.*against\s+us\s+dollar/.test(lowT);
  const nonEur = /\bswiss franc\b|\bchf\b|\bjapanese yen\b|\byen\b|\bjpy\b|\bbritish pound\b|\bsterling\b|\bgbp\b|\baustralian dollar\b|\baud\b|\bcanadian dollar\b|\bcad\b|\bsingapore dollar\b|\bsgd\b|\bindian rupee\b|\binr\b|\bchinese yuan\b|\bcny\b|\bnzd\b|\brbi\b|\brba\b/.test(lowT);
  if (nonEur && !explicitEurUsd) return null;
  const hasEur = /\beur\/?usd\b|\beuro\b|\becb\b|\bezb\b|\beurozone\b|\bfrench\b|\bgerman\b/.test(lowT);
  const hasUsd = /\bdxy\b|\bu\.?s\.?\s*dollar\b|\bgreenback\b|\bfederal reserve\b|\bfed\b/.test(lowT);
  if (!hasEur && !hasUsd) return null;

  let target = null;
  const mT = cleanTitle.match(/\b(0\.9\d{1,3}|1\.[0-2]\d{1,3})\b/);
  if (mT) {
    const v = parseFloat(mT[1]);
    if (v >= 0.95 && v <= 1.28) target = Number(v.toFixed(4));
  }

  let score = 0;
  const reasons = [];
  const bearK = ["bearish eur/usd", "eur bearish", "downside", "forecast cut", "under pressure", "break below", "risks fall", "euro to fall", "euro pain", "limited upside", "extends losses", "losses against us dollar", "stem losses", "bullish dxy", "usd bullish", "dollar strength", "yield supremacy", "weakens", "slips", "gloom", "keeps greenback bid", "keeps dxy elevated", "fed hike expectations", "fed hike outlook", "more rate hikes", "hawkish fed"];
  const bullK = ["recovering toward", "rebound", "near-term recovery", "bullish eur/usd", "eur bullish", "upside against us dollar", "support euro", "tightening bias", "euro gains", "higher eur/usd", "usd bearish", "dollar weakness", "weaker jobs outlook"];
  if (bearK.some(k => lowAll.includes(k))) { score -= 2; reasons.push("Abwärtsrisiko für EUR / starker USD-Fokus"); }
  if (bullK.some(k => lowAll.includes(k))) { score += 2; reasons.push("Erholungspotenzial / Fundamentale EUR-Stütze"); }

  const bias = score >= 1 ? "BULLISH" : score <= -1 ? "BEARISH" : "NEUTRAL";
  const biasLabel = bias === "BULLISH" ? "EUR/USD Bullish ↑" : bias === "BEARISH" ? "EUR/USD Bearish ↓" : "Neutral / Range →";
  const eurImpact = bias === "BULLISH" ? "EUR ↑" : bias === "BEARISH" ? "EUR ↓" : "EUR →";
  const usdImpact = bias === "BULLISH" ? "USD ↓" : bias === "BEARISH" ? "USD ↑" : "USD →";
  const impact = (Math.abs(score) >= 2 || target !== null) ? "Hoch" : "Mittel";
  const reason = (target !== null ? `Ziel/Level ${target.toFixed(4)} · ` : "") + (reasons[0] || "Institutioneller Makro- & FX-Ausblick auf EUR/USD");

  return { bank, title: cleanTitle, source, target, bias, biasLabel, eurImpact, usdImpact, impact, score, reason };
}

async function refreshBankReportsDirect(silent = false) {
  if (!state) return false;
  const feeds = [
    ["https://think.ing.com/rss/", "ING Think"],
    ["https://www.fxstreet.com/rss/news", "FXStreet"],
    ["https://www.fxstreet.com/rss/analysis", "FXStreet"],
    ["https://www.investing.com/rss/news_1.rss", "Investing.com"],
    ["https://www.forexlive.com/feed/news", "ForexLive"]
  ];
  const fresh = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const maxAgeSec = 14 * 86400;
  let fetchedAny = false;
  await Promise.all(feeds.map(async ([url, src]) => {
    try {
      const r = await fetch(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}`);
      if (!r.ok) return;
      const j = await r.json();
      if (j && j.status === "ok" && Array.isArray(j.items)) {
        fetchedAny = true;
        j.items.forEach(it => {
          const rec = _analyzeBankClient(it.title, it.description, src);
          if (!rec) return;
          const dt = _fmtPubShortDe(it.pubDate);
          if (!dt.ts || (nowSec - dt.ts) > maxAgeSec || dt.ts > (nowSec + 86400)) return;
          rec.url = it.link || "";
          rec.date = dt.date;
          rec.ts = dt.ts;
          fresh.push(rec);
        });
      }
    } catch (_) {}
  }));

  if (!fetchedAny) return false;
  const prevItems = (state.bankReports && Array.isArray(state.bankReports.items))
    ? state.bankReports.items.filter(it => {
      const ls = String(it.source || "").toLowerCase();
      if (CLIENT_BLOCKED_BANK_SRC.some(b => ls.includes(b))) return false;
      const t = Number(it.ts || 0);
      return t > 0 && (nowSec - t) <= maxAgeSec;
    })
    : [];
  const combined = [...fresh, ...prevItems].sort((a, b) => (Number(b.ts || 0) - Number(a.ts || 0)));
  const seenBank = new Set();
  const deduped = [];
  for (const it of combined) {
    if (!it.bank || seenBank.has(it.bank)) continue;
    seenBank.add(it.bank);
    deduped.push(it);
    if (deduped.length >= 14) break;
  }

  const bullCnt = deduped.filter(x => x.bias === "BULLISH").length;
  const bearCnt = deduped.filter(x => x.bias === "BEARISH").length;
  const neutCnt = deduped.filter(x => x.bias === "NEUTRAL").length;
  const netScore = deduped.reduce((a, b) => a + Number(b.score || 0), 0);
  const tgts = deduped.map(x => x.target).filter(v => typeof v === "number");
  const avgTarget = tgts.length ? Number((tgts.reduce((a, b) => a + b, 0) / tgts.length).toFixed(4)) : null;

  let overallBias = "Neutral / Geteilt", biasCls = "neutral";
  let summary = `Geteiltes Bankenbild (${bullCnt} Bullish · ${neutCnt} Range · ${bearCnt} Bearish) — kurzfristige Seitwärtsphase wahrscheinlich.`;
  if (bearCnt > bullCnt && (bearCnt >= bullCnt + 2 || netScore <= -3)) {
    overallBias = "EUR/USD Bearish ↓";
    biasCls = "weak";
    summary = `Institutioneller Banken-Konsens sieht Abwärtsdruck (${bearCnt} Bearish vs. ${bullCnt} Bullish, ${neutCnt} Range) — überwiegender USD-Vorteil.`;
  } else if (bullCnt > bearCnt && (bullCnt >= bearCnt + 2 || netScore >= 3)) {
    overallBias = "EUR/USD Bullish ↑";
    biasCls = "strong";
    summary = `Institutioneller Banken-Konsens tendiert aufwärts (${bullCnt} Bullish vs. ${bearCnt} Bearish, ${neutCnt} Range) — erwartete EUR-Erholung.`;
  }

  state.bankReports = {
    updated: fmtNowDe(),
    overallBias,
    biasCls,
    netScore,
    bullishCount: bullCnt,
    bearishCount: bearCnt,
    neutralCount: neutCnt,
    avgTarget,
    banksCount: deduped.length,
    summary,
    items: deduped
  };
  if (liveSnapshot) liveSnapshot.bankReports = JSON.parse(JSON.stringify(state.bankReports));
  renderBankReports();
  if (!silent) {
    renderTradeCockpit();
    renderBestOfBriefing();
  }
  return true;
}

// ============================================================================
// EUR/USD EINSTIEGSTIPPS & TRADE-SIGNALE (4H · 1H · 15M · 5M)
// ============================================================================
let latestMasterSignal = null;
let esCompactMode = false;
try { esCompactMode = localStorage.getItem("eurusd_es_compact") === "1"; } catch (_) {}
const esManualChecks = {};

function detectRecentFvg(candles) {
  if (!Array.isArray(candles) || candles.length < 6) return null;
  const lastPrice = candles[candles.length - 1][4];
  const minIdx = Math.max(2, candles.length - 18);
  for (let i = candles.length - 1; i >= minIdx; i--) {
    const prev2H = candles[i - 2][2];
    const prev2L = candles[i - 2][3];
    const curH = candles[i][2];
    const curL = candles[i][3];
    const barsAgo = (candles.length - 1) - i;
    // Bullish Fair Value Gap (candle i low > candle i-2 high)
    if (curL > prev2H + 0.00008) {
      const low = prev2H, high = curL, mid = (low + high) / 2;
      const inZone = lastPrice >= low - 0.00015 && lastPrice <= high + 0.00015;
      if (lastPrice >= low - 0.0004) {
        return { dir: "BULL", low, high, mid, barsAgo, inZone };
      }
    }
    // Bearish Fair Value Gap (candle i high < candle i-2 low)
    if (curH < prev2L - 0.00008) {
      const low = curH, high = prev2L, mid = (low + high) / 2;
      const inZone = lastPrice >= low - 0.00015 && lastPrice <= high + 0.00015;
      if (lastPrice <= high + 0.0004) {
        return { dir: "BEAR", low, high, mid, barsAgo, inZone };
      }
    }
  }
  return null;
}

function detectStructureAndOb(candles, atr) {
  if (!Array.isArray(candles) || candles.length < 12) return { msEvent: null, ob: null };
  const n = candles.length;
  const lastClose = candles[n - 1][4];
  const lookbackStart = Math.max(2, n - 36);

  // Identify 3-bar pivot highs & lows (excluding the last 2 bars so pivots are confirmed)
  const swHighs = [];
  const swLows = [];
  for (let i = lookbackStart; i < n - 2; i++) {
    const h = candles[i][2], l = candles[i][3];
    if (h >= candles[i - 1][2] && h >= candles[i - 2][2] && h > candles[i + 1][2]) {
      swHighs.push({ idx: i, price: h });
    }
    if (l <= candles[i - 1][3] && l <= candles[i - 2][3] && l < candles[i + 1][3]) {
      swLows.push({ idx: i, price: l });
    }
  }

  // Detect recent BOS / CHoCH in the last 6 bars
  let msEvent = null;
  const recentCheckStart = Math.max(0, n - 6);
  const lastSwH = swHighs.length ? swHighs[swHighs.length - 1] : null;
  const prevSwH = swHighs.length >= 2 ? swHighs[swHighs.length - 2] : null;
  const lastSwL = swLows.length ? swLows[swLows.length - 1] : null;
  const prevSwL = swLows.length >= 2 ? swLows[swLows.length - 2] : null;

  for (let i = n - 1; i >= recentCheckStart; i--) {
    const cl = candles[i][4];
    if (lastSwH && i > lastSwH.idx && cl > lastSwH.price + 0.00005) {
      const wasDowntrend = prevSwH && lastSwH.price < prevSwH.price;
      msEvent = {
        type: wasDowntrend ? "CHoCH" : "BOS",
        dir: "BULL",
        level: lastSwH.price,
        barsAgo: (n - 1) - i
      };
      break;
    }
    if (lastSwL && i > lastSwL.idx && cl < lastSwL.price - 0.00005) {
      const wasUptrend = prevSwL && lastSwL.price > prevSwL.price;
      msEvent = {
        type: wasUptrend ? "CHoCH" : "BOS",
        dir: "BEAR",
        level: lastSwL.price,
        barsAgo: (n - 1) - i
      };
      break;
    }
  }

  // Detect most recent unmitigated Orderblock (opposing candle before impulsive displacement >= 1.15 * ATR)
  let ob = null;
  const obStart = Math.max(1, n - 18);
  const minDisp = Math.max(0.00045, atr * 1.15);
  for (let i = n - 2; i >= obStart; i--) {
    const disp = candles[i];
    const prev = candles[i - 1];
    const dispBody = disp[4] - disp[1];
    // Bullish OB: bearish candle followed by strong bullish displacement
    if (dispBody >= minDisp && prev[4] < prev[1]) {
      const low = prev[3], high = Math.max(prev[1], prev[2]), mid = (low + high) / 2;
      if (lastClose >= low - 0.00025) {
        ob = {
          dir: "BULL",
          low,
          high,
          mid,
          barsAgo: (n - 1) - i,
          inZone: lastClose >= low - 0.00015 && lastClose <= high + 0.00015
        };
        break;
      }
    }
    // Bearish OB: bullish candle followed by strong bearish displacement
    if (dispBody <= -minDisp && prev[4] > prev[1]) {
      const low = Math.min(prev[1], prev[3]), high = prev[2], mid = (low + high) / 2;
      if (lastClose <= high + 0.00025) {
        ob = {
          dir: "BEAR",
          low,
          high,
          mid,
          barsAgo: (n - 1) - i,
          inZone: lastClose >= low - 0.00015 && lastClose <= high + 0.00015
        };
        break;
      }
    }
  }

  return { msEvent, ob };
}

function computeExecutionContext(mtf, macroDir, shield) {
  const spot = Number(mtf?.analyses?.["5M"]?.price || mtf?.analyses?.["15M"]?.price || mtf?.analyses?.["1H"]?.price || state?.meta?.spotRate || 1.08);
  const d1 = Array.isArray(mtf?.cleanMap?.["1D"]) ? mtf.cleanMap["1D"] : [];
  const h4 = Array.isArray(mtf?.cleanMap?.["4H"]) ? mtf.cleanMap["4H"] : [];

  // 1. ADR (14-Day Average Daily Range) & Current Day Consumption
  let adrPips = 75, todayRangePips = 0, adrPct = 0, adrRemPips = 75;
  if (d1.length >= 4) {
    const completed = d1.slice(Math.max(0, d1.length - 15), d1.length - 1);
    const ranges = completed.map(c => (c[2] - c[3]) * 10000).filter(v => v > 5 && v < 400);
    if (ranges.length) adrPips = Math.round(ranges.reduce((a, b) => a + b, 0) / ranges.length);
    const cur = d1[d1.length - 1];
    todayRangePips = Math.round((cur[2] - cur[3]) * 10000);
    adrPct = adrPips > 0 ? Math.min(160, Math.round((todayRangePips / adrPips) * 100)) : 0;
    adrRemPips = Math.max(0, adrPips - todayRangePips);
  }

  // 2. Premium / Discount Dealing Range (last 20 4H bars, fallback 1D)
  const pdSrc = h4.length >= 10 ? h4.slice(-20) : d1.slice(-10);
  let pdHigh = spot + 0.005, pdLow = spot - 0.005, pdEq = spot, pdPct = 50, pdZone = "EQUILIBRIUM";
  if (pdSrc.length >= 4) {
    pdHigh = Math.max(...pdSrc.map(c => c[2]));
    pdLow = Math.min(...pdSrc.map(c => c[3]));
    pdEq = (pdHigh + pdLow) / 2;
    const rng = Math.max(0.0005, pdHigh - pdLow);
    pdPct = Math.max(0, Math.min(100, Math.round(((spot - pdLow) / rng) * 100)));
    pdZone = pdPct >= 58 ? "PREMIUM" : pdPct <= 42 ? "DISCOUNT" : "EQUILIBRIUM";
  }

  // 3. 5T-Repricing Direction vs. Vortag
  const rp = state?.ratePath || {};
  const repHist = Array.isArray(rp.repricing5dHistory) ? rp.repricing5dHistory : [];
  const repNow = Number(rp.netRepricing5dBps ?? (repHist.length ? repHist[repHist.length - 1].net5d : 0));
  const repDelta1d = (repHist.length >= 2 && typeof repHist[repHist.length - 1].dNet1d === "number")
    ? Number(repHist[repHist.length - 1].dNet1d)
    : (repHist.length >= 2 ? Number((repNow - Number(repHist[repHist.length - 2].net5d)).toFixed(1)) : null);
  const repDir = repDelta1d === null ? "FLAT" : repDelta1d > 0.5 ? "POS" : repDelta1d < -0.5 ? "NEG" : "FLAT";

  // 4. STFV Z-Score Overextension
  const fv = state?.fairValue || {};
  const stfvZ = typeof fv.zScore === "number" ? fv.zScore : 0;
  const stfvDiffPips = typeof fv.diffPips === "number" ? fv.diffPips : 0;

  // 5. COT Fast-Money vs Real-Money Squeeze Check
  const cot = state?.marketContext?.cot || {};
  const levNet = (Array.isArray(cot.tffLev) && cot.tffLev.length)
    ? Number(cot.tffLev[0].net)
    : (typeof cot.levLong === "number" && typeof cot.levShort === "number" ? cot.levLong - cot.levShort : 0);
  const assetNet = (Array.isArray(cot.tffAsset) && cot.tffAsset.length)
    ? Number(cot.tffAsset[0].net)
    : (typeof cot.assetLong === "number" && typeof cot.assetShort === "number" ? cot.assetLong - cot.assetShort : 0);
  let cotRegime = "NEUTRAL", cotShortTxt = "Ausgewogen";
  if (levNet <= -20000 && assetNet >= 20000) {
    cotRegime = "SHORT_SQUEEZE";
    cotShortTxt = `Divergenz (Lev ${(levNet / 1000).toFixed(0)}K vs AM +${(assetNet / 1000).toFixed(0)}K · Squeeze-Risiko)`;
  } else if (levNet >= 20000 && assetNet <= -20000) {
    cotRegime = "LONG_SQUEEZE";
    cotShortTxt = `Divergenz (Lev +${(levNet / 1000).toFixed(0)}K vs AM ${(assetNet / 1000).toFixed(0)}K · Rücksetzer-Risiko)`;
  } else if (levNet > 10000 && assetNet > 10000) {
    cotRegime = "ALIGNED_BULL";
    cotShortTxt = "Konsens EUR-Long";
  } else if (levNet < -10000 && assetNet < -10000) {
    cotRegime = "ALIGNED_BEAR";
    cotShortTxt = "Konsens EUR-Short";
  }

  // 6. Session / Killzone
  const kz = typeof getBerlinClockInfo === "function" ? getBerlinClockInfo() : { name: "Session", cls: "neutral" };
  const inKillzone = kz.cls === "strong";
  const isWeekend = /wochenende/i.test(kz.name || "");

  return {
    spot,
    macroDir,
    shield,
    adrPips,
    todayRangePips,
    adrPct,
    adrRemPips,
    pdHigh,
    pdLow,
    pdEq,
    pdPct,
    pdZone,
    repNow,
    repDelta1d,
    repDir,
    stfvZ,
    stfvDiffPips,
    levNet,
    assetNet,
    cotRegime,
    cotShortTxt,
    kzName: kz.name || "Off-Session",
    inKillzone,
    isWeekend
  };
}

function computeDynamicRiskSizing(bestSig, ctx, alignedCount) {
  if (!bestSig || bestSig.dir === "WAIT") {
    return { riskPct: 0, label: "0,0% (Kein Trade)", cls: "neutral", reasons: ["Kein klares Multi-TF-Setup aktiv — abwarten."] };
  }
  if (ctx.shield?.status === "DANGER") {
    return { riskPct: 0, label: "0,0% (News-Sperre)", cls: "weak", reasons: ["Red-Folder-News < 60 Min — Spread-/Slippage-Schutz aktiv."] };
  }
  if (ctx.isWeekend) {
    return { riskPct: 0, label: "0,0% (Wochenende)", cls: "neutral", reasons: ["FX-Markt geschlossen — Setup für London/NY-Open vorbereiten."] };
  }
  if (ctx.adrPct >= 98) {
    return { riskPct: 0, label: "0,0% (ADR erschöpft)", cls: "weak", reasons: [`${ctx.adrPct}% der 14T-Tagesrange bereits verbraucht — kein frischer Ausbruch.`] };
  }

  let cap = 1.0;
  const cautions = [];
  const positives = [];

  if (alignedCount >= 3 && (bestSig.grade === "A+" || bestSig.grade === "A")) {
    positives.push(`${alignedCount}/4 TFs + Note ${bestSig.grade}`);
  } else {
    cap = Math.min(cap, 0.5);
    cautions.push(`Selektives Setup (${alignedCount}/4 TFs, Note ${bestSig.grade})`);
  }

  if (!ctx.inKillzone) {
    cap = Math.min(cap, 0.5);
    cautions.push(`Außerhalb Killzone (${ctx.kzName})`);
  } else {
    positives.push(ctx.kzName);
  }

  if (ctx.shield?.status === "WARN") {
    cap = Math.min(cap, 0.5);
    cautions.push("High-Impact-Event in < 3h");
  }
  if (ctx.adrPct >= 80) {
    cap = Math.min(cap, 0.5);
    cautions.push(`ADR zu ${ctx.adrPct}% verbraucht`);
  }

  const counterRepricing = (bestSig.dir === "SHORT" && ctx.repDir === "POS") || (bestSig.dir === "LONG" && ctx.repDir === "NEG");
  if (counterRepricing) {
    cap = Math.min(cap, 0.5);
    cautions.push(`Gegen Vortags-5T-Repricing (${_fmtSignedBps(ctx.repDelta1d, 1)})`);
  }

  const stfvStretched = (bestSig.dir === "SHORT" && ctx.stfvZ <= -1.4) || (bestSig.dir === "LONG" && ctx.stfvZ >= 1.4);
  if (stfvStretched) {
    cap = Math.min(cap, 0.5);
    cautions.push(`STFV überdehnt (${ctx.stfvZ.toFixed(1)}σ)`);
  }

  const badZone = (bestSig.dir === "SHORT" && ctx.pdZone === "DISCOUNT") || (bestSig.dir === "LONG" && ctx.pdZone === "PREMIUM");
  if (badZone) {
    cap = Math.min(cap, 0.5);
    cautions.push(`${bestSig.dir === "SHORT" ? "Short im Discount" : "Long im Premium"} (${ctx.pdPct}%)`);
  }

  if (!bestSig.triggerConfirmed) {
    cap = Math.min(cap, 0.5);
    cautions.push("Noch kein bestätigter BOS/CHoCH/Sweep-Trigger");
  }

  if (cap >= 1.0) {
    return {
      riskPct: 1.0,
      label: "1,0% (Volle Größe)",
      cls: "strong",
      reasons: positives.length ? [`Konfluenz passt: ${positives.join(" · ")}.`] : ["Volle Makro- & Technik-Konfluenz."]
    };
  }
  return {
    riskPct: 0.5,
    label: "0,5% (Halbe Größe)",
    cls: "neutral",
    reasons: cautions.slice(0, 3)
  };
}

function applySignalToCalculator(sig, recRiskPct = null) {
  if (!sig || !sig.dir || sig.dir === "WAIT") return;
  calcDirection = sig.dir === "LONG" ? "LONG" : "SHORT";
  syncCalcDirButtons();
  const eEl = document.getElementById("calc-entry");
  const sEl = document.getElementById("calc-sl");
  const tEl = document.getElementById("calc-tp");
  const rEl = document.getElementById("calc-risk-pct");
  if (eEl) eEl.value = sig.entry.toFixed(5);
  if (sEl) sEl.value = sig.sl.toFixed(5);
  if (tEl) tEl.value = (sig.tp2 || sig.tp).toFixed(5);
  if (rEl && typeof recRiskPct === "number" && recRiskPct > 0) {
    rEl.value = recRiskPct.toFixed(1);
    document.querySelectorAll(".calc-risk-chip").forEach(b => {
      b.classList.toggle("btn-active", Math.abs(parseFloat(b.dataset.risk) - recRiskPct) < 0.05);
    });
  }
  recalcRiskCalculator();
  const card = document.getElementById("risk-calc-card");
  if (card) card.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function evaluateTfEntrySignal(tfKey, candles, analysis, htfPools, tsRes, macroDir, smtState, htfBiasDir, execCtx) {
  const roleMap = {
    "4H": "HTF-Trend & POI",
    "1H": "Struktur & Zone",
    "15M": "Sweep & Shift",
    "5M": "Entry-Trigger"
  };
  const price = analysis.price;
  const atr = Math.max(0.0004, (analysis.atrPips || 8) / 10000);
  const fvg = detectRecentFvg(candles);
  const { msEvent, ob } = detectStructureAndOb(candles, atr);

  // Recent Turtle Soup / Liquidity Sweep within last 10 bars
  const recentSweeps = (tsRes?.allSweeps || []).filter(s => s.barsAgo <= 10);
  const latestSweep = recentSweeps.length ? recentSweeps[recentSweeps.length - 1] : null;

  // EMA 20 / EMA 50 pullback check
  const nearEma20 = Math.abs(price - analysis.ema20) <= atr * 0.85;
  const inEmaZone = (price >= Math.min(analysis.ema20, analysis.ema50) - atr * 0.25) &&
                    (price <= Math.max(analysis.ema20, analysis.ema50) + atr * 0.25);

  // Score directional entry edge
  let score = analysis.score; // -3..+3 base technicals
  const triggers = [];
  const warnings = [];

  if (msEvent) {
    const msBull = msEvent.dir === "BULL";
    score += msBull ? (msEvent.type === "CHoCH" ? 1.5 : 1.1) : (msEvent.type === "CHoCH" ? -1.5 : -1.1);
    triggers.push({
      txt: `${msEvent.type} ${msBull ? "↑" : "↓"}`,
      cls: msBull ? "bull" : "bear"
    });
  }

  if (latestSweep) {
    const swBull = latestSweep.dir === "BULL";
    score += swBull ? (latestSweep.isHtf ? 2.2 : 1.3) : (latestSweep.isHtf ? -2.2 : -1.3);
    triggers.push({
      txt: `${swBull ? "TS Long" : "TS Short"} (${latestSweep.poolId})`,
      cls: swBull ? "bull" : "bear"
    });
  }

  if (fvg) {
    const fBull = fvg.dir === "BULL";
    score += fBull ? (fvg.inZone ? 1.4 : 0.8) : (fvg.inZone ? -1.4 : -0.8);
    triggers.push({
      txt: `${fBull ? "Bull" : "Bear"} FVG${fvg.inZone ? " (Aktiv!)" : ""}`,
      cls: fBull ? "bull" : "bear"
    });
  } else if (ob) {
    const oBull = ob.dir === "BULL";
    score += oBull ? (ob.inZone ? 1.2 : 0.7) : (ob.inZone ? -1.2 : -0.7);
    triggers.push({
      txt: `${oBull ? "Bull" : "Bear"} OB${ob.inZone ? " (Aktiv!)" : ""}`,
      cls: oBull ? "bull" : "bear"
    });
  }

  if ((nearEma20 || inEmaZone) && analysis.ema20 !== analysis.ema50) {
    const eBull = analysis.ema20 > analysis.ema50;
    score += eBull ? 0.6 : -0.6;
    triggers.push({ txt: "EMA20/50 Pullback", cls: eBull ? "bull" : "bear" });
  } else if (analysis.ema20 > analysis.ema50 && price > analysis.ema50) {
    triggers.push({ txt: "EMA Aufwärts", cls: "bull" });
  } else if (analysis.ema20 < analysis.ema50 && price < analysis.ema50) {
    triggers.push({ txt: "EMA Abwärts", cls: "bear" });
  }

  if (Math.abs(analysis.pattern.dir) >= 1) {
    score += analysis.pattern.dir * 0.7;
    triggers.push({
      txt: analysis.pattern.name.split(" / ")[0],
      cls: analysis.pattern.dir > 0 ? "bull" : "bear"
    });
  }

  if (analysis.rsi <= 32) {
    score += 0.7;
    triggers.push({ txt: `RSI ${analysis.rsi} überverkauft`, cls: "bull" });
  } else if (analysis.rsi >= 68) {
    score -= 0.7;
    triggers.push({ txt: `RSI ${analysis.rsi} überkauft`, cls: "bear" });
  }

  if ((tfKey === "5M" || tfKey === "15M" || tfKey === "1H") && smtState && smtState.overallDir !== "NONE" && smtState.overallDir !== "MIXED") {
    const sBull = smtState.overallDir === "BULL";
    score += sBull ? 1.0 : -1.0;
    triggers.push({ txt: sBull ? "SMT ↑" : "SMT ↓", cls: sBull ? "bull" : "bear" });
  }

  // Macro + 5T-Repricing + STFV + Premium/Discount integration
  if (macroDir === "BULL") score += 0.5;
  else if (macroDir === "BEAR") score -= 0.5;

  if (execCtx) {
    if (execCtx.repDir === "POS") score += 0.35;
    else if (execCtx.repDir === "NEG") score -= 0.35;
  }

  // Determine Signal Status & Quality Grade
  let dir = "WAIT", statusLbl = "Abwarten / Range", cardCls = "watch", pillCls = "neutral";
  if (score >= 2.2) {
    dir = "LONG"; statusLbl = "LONG-SIGNAL ↑"; cardCls = "long"; pillCls = "strong";
  } else if (score <= -2.2) {
    dir = "SHORT"; statusLbl = "SHORT-SIGNAL ↓"; cardCls = "short"; pillCls = "weak";
  } else if (score >= 1.1) {
    dir = "LONG"; statusLbl = "Long-Watch (Pullback)"; cardCls = "watch"; pillCls = "strong";
  } else if (score <= -1.1) {
    dir = "SHORT"; statusLbl = "Short-Watch (Pullback)"; cardCls = "watch"; pillCls = "weak";
  }

  // Check Trigger Confirmation (BOS / CHoCH / Sweep / Pattern in signal direction)
  const triggerConfirmed = dir !== "WAIT" && Boolean(
    (msEvent && ((dir === "LONG" && msEvent.dir === "BULL") || (dir === "SHORT" && msEvent.dir === "BEAR"))) ||
    (latestSweep && ((dir === "LONG" && latestSweep.dir === "BULL") || (dir === "SHORT" && latestSweep.dir === "BEAR"))) ||
    (dir === "LONG" && analysis.pattern.dir > 0) ||
    (dir === "SHORT" && analysis.pattern.dir < 0)
  );

  // Regime Warnings (5T Repricing, STFV, COT Squeeze, Premium/Discount)
  if (execCtx && dir !== "WAIT") {
    if (dir === "SHORT" && execCtx.repDir === "POS") warnings.push("⚠ Gegen 5T-Dreh ↑");
    if (dir === "LONG" && execCtx.repDir === "NEG") warnings.push("⚠ Gegen 5T-Dreh ↓");
    if (dir === "SHORT" && execCtx.stfvZ <= -1.4) warnings.push(`⚠ STFV ${execCtx.stfvZ.toFixed(1)}σ`);
    if (dir === "LONG" && execCtx.stfvZ >= 1.4) warnings.push(`⚠ STFV +${execCtx.stfvZ.toFixed(1)}σ`);
    if (dir === "SHORT" && execCtx.pdZone === "DISCOUNT") warnings.push("⚠ Short im Discount");
    if (dir === "LONG" && execCtx.pdZone === "PREMIUM") warnings.push("⚠ Long im Premium");
    if (dir === "SHORT" && execCtx.cotRegime === "SHORT_SQUEEZE") warnings.push("⚠ COT Squeeze-Risiko");
    if (dir === "LONG" && execCtx.cotRegime === "LONG_SQUEEZE") warnings.push("⚠ COT Rücksetzer-Risiko");
  }

  const alignedMacro = (dir === "LONG" && macroDir === "BULL") || (dir === "SHORT" && macroDir === "BEAR");
  const alignedHtf = (dir === "LONG" && htfBiasDir > 0) || (dir === "SHORT" && htfBiasDir < 0);
  const absS = Math.abs(score);
  let grade = "C";
  if (absS >= 3.6 && alignedMacro && triggerConfirmed && warnings.length <= 1) grade = "A+";
  else if (absS >= 2.5 && (alignedMacro || alignedHtf)) grade = "A";
  else if (absS >= 1.4) grade = "B";

  // Concrete Entry, Stop-Loss, Invalidation, TP1 (50% + BE) & TP2 (HTF Pool)
  const swingWin = candles.slice(-12);
  const swHigh = Math.max(...swingWin.map(c => c[2]));
  const swLow = Math.min(...swingWin.map(c => c[3]));
  const slBuf = Math.max(0.0004, atr * 0.55);

  let entry = price, entryZone = `${price.toFixed(5)}`, entryLow = price, entryHigh = price;
  let sl = price, invalidation = price, tp1 = price, tp2 = price, tp2Label = "2,2R-Ziel";
  if (dir === "LONG") {
    if (fvg && fvg.dir === "BULL") {
      entry = fvg.inZone ? price : fvg.mid;
      entryLow = fvg.low; entryHigh = fvg.high;
      entryZone = `${fvg.low.toFixed(5)}–${fvg.high.toFixed(5)}`;
    } else if (ob && ob.dir === "BULL") {
      entry = ob.inZone ? price : ob.mid;
      entryLow = ob.low; entryHigh = ob.high;
      entryZone = `${ob.low.toFixed(5)}–${ob.high.toFixed(5)}`;
    } else if (price > analysis.ema20 + atr * 0.6) {
      entry = analysis.ema20;
      entryLow = analysis.ema20 - atr * 0.2; entryHigh = analysis.ema20 + atr * 0.2;
      entryZone = `${entryLow.toFixed(5)}–${entryHigh.toFixed(5)}`;
    } else {
      entry = price;
      entryLow = price - atr * 0.15; entryHigh = price + atr * 0.15;
      entryZone = `${entryLow.toFixed(5)}–${entryHigh.toFixed(5)}`;
    }
    const baseLow = (latestSweep && latestSweep.dir === "BULL") ? Math.min(latestSweep.sweepExtreme, swLow) : swLow;
    invalidation = baseLow;
    sl = Math.min(entry - Math.max(0.0008, atr * 1.1), baseLow - slBuf);
    const riskDist = Math.max(0.0008, entry - sl);
    const poolTp1 = (htfPools || []).filter(p => p.price >= entry + riskDist * 0.9 && p.price <= entry + riskDist * 1.5).sort((a, b) => a.price - b.price)[0];
    tp1 = poolTp1 ? poolTp1.price : (entry + riskDist * 1.15);
    const poolTp2 = (htfPools || []).filter(p => p.price >= entry + riskDist * 1.85).sort((a, b) => a.price - b.price)[0];
    tp2 = poolTp2 ? poolTp2.price : (entry + riskDist * 2.3);
    tp2Label = poolTp2 ? poolTp2.id : "2,3R-Ziel";
  } else if (dir === "SHORT") {
    if (fvg && fvg.dir === "BEAR") {
      entry = fvg.inZone ? price : fvg.mid;
      entryLow = fvg.low; entryHigh = fvg.high;
      entryZone = `${fvg.low.toFixed(5)}–${fvg.high.toFixed(5)}`;
    } else if (ob && ob.dir === "BEAR") {
      entry = ob.inZone ? price : ob.mid;
      entryLow = ob.low; entryHigh = ob.high;
      entryZone = `${ob.low.toFixed(5)}–${ob.high.toFixed(5)}`;
    } else if (price < analysis.ema20 - atr * 0.6) {
      entry = analysis.ema20;
      entryLow = analysis.ema20 - atr * 0.2; entryHigh = analysis.ema20 + atr * 0.2;
      entryZone = `${entryLow.toFixed(5)}–${entryHigh.toFixed(5)}`;
    } else {
      entry = price;
      entryLow = price - atr * 0.15; entryHigh = price + atr * 0.15;
      entryZone = `${entryLow.toFixed(5)}–${entryHigh.toFixed(5)}`;
    }
    const baseHigh = (latestSweep && latestSweep.dir === "BEAR") ? Math.max(latestSweep.sweepExtreme, swHigh) : swHigh;
    invalidation = baseHigh;
    sl = Math.max(entry + Math.max(0.0008, atr * 1.1), baseHigh + slBuf);
    const riskDist = Math.max(0.0008, sl - entry);
    const poolTp1 = (htfPools || []).filter(p => p.price <= entry - riskDist * 0.9 && p.price >= entry - riskDist * 1.5).sort((a, b) => b.price - a.price)[0];
    tp1 = poolTp1 ? poolTp1.price : (entry - riskDist * 1.15);
    const poolTp2 = (htfPools || []).filter(p => p.price <= entry - riskDist * 1.85).sort((a, b) => b.price - a.price)[0];
    tp2 = poolTp2 ? poolTp2.price : (entry - riskDist * 2.3);
    tp2Label = poolTp2 ? poolTp2.id : "2,3R-Ziel";
  } else {
    invalidation = swLow;
    sl = swLow - slBuf;
    tp1 = (swLow + swHigh) / 2;
    tp2 = swHigh;
  }

  const inEntryZone = price >= entryLow - 0.00015 && price <= entryHigh + 0.00015;
  const distPips = inEntryZone ? 0 : Math.round(Math.min(Math.abs(price - entryLow), Math.abs(price - entryHigh)) * 10000);
  const chaseWarn = !inEntryZone && distPips > Math.max(10, Math.round((atr * 10000) * 0.9));

  const slPips = Math.abs(entry - sl) * 10000;
  const tp1Pips = Math.abs(tp1 - entry) * 10000;
  const tp2Pips = Math.abs(tp2 - entry) * 10000;
  const rr = slPips > 0.2 ? Number((tp2Pips / slPips).toFixed(2)) : 0;

  // Build crisp, actionable German Einstiegstipp
  let tip = "";
  if (dir === "SHORT") {
    const lead = msEvent && msEvent.dir === "BEAR"
      ? `${msEvent.type} ↓ unter ${msEvent.level.toFixed(5)} bestätigt.`
      : latestSweep && latestSweep.dir === "BEAR"
        ? `Bearish Sweep über ${latestSweep.poolId} (${latestSweep.level.toFixed(5)}) aktiv.`
        : fvg && fvg.dir === "BEAR"
          ? `Bearish FVG (${entryZone}) als Einstiegszone erkannt.`
          : ob && ob.dir === "BEAR"
            ? `Bearish Orderblock (${entryZone}) als Angebotszone aktiv.`
            : `Abwärtsstruktur (${analysis.structure.label.split(" ")[0]}) unter EMA 20/50.`;
    const act = (tfKey === "5M" || tfKey === "15M")
      ? `Short-Retest um ${entry.toFixed(5)} → TP1 ${tp1.toFixed(5)} (50% + BE), TP2 ${tp2.toFixed(5)} (${tp2Label}).`
      : `Short-Bias im ${tfKey} — im 5M/15M auf Sweep/CHoCH um ${entry.toFixed(5)} warten; Invalidation über ${invalidation.toFixed(5)}.`;
    tip = `${lead} ${act}`;
  } else if (dir === "LONG") {
    const lead = msEvent && msEvent.dir === "BULL"
      ? `${msEvent.type} ↑ über ${msEvent.level.toFixed(5)} bestätigt.`
      : latestSweep && latestSweep.dir === "BULL"
        ? `Bullish Sweep unter ${latestSweep.poolId} (${latestSweep.level.toFixed(5)}) aktiv.`
        : fvg && fvg.dir === "BULL"
          ? `Bullish FVG (${entryZone}) als Einstiegszone erkannt.`
          : ob && ob.dir === "BULL"
            ? `Bullish Orderblock (${entryZone}) als Nachfragezone aktiv.`
            : `Aufwärtsstruktur (${analysis.structure.label.split(" ")[0]}) über EMA 20/50.`;
    const act = (tfKey === "5M" || tfKey === "15M")
      ? `Long-Retest um ${entry.toFixed(5)} → TP1 ${tp1.toFixed(5)} (50% + BE), TP2 ${tp2.toFixed(5)} (${tp2Label}).`
      : `Long-Bias im ${tfKey} — im 5M/15M auf SSL-Sweep/CHoCH um ${entry.toFixed(5)} warten; Invalidation unter ${invalidation.toFixed(5)}.`;
    tip = `${lead} ${act}`;
  } else {
    tip = `Kein klares Entry-Signal im ${tfKey} (Struktur: ${analysis.structure.label}, RSI ${analysis.rsi}). Erst Sweep/CHoCH an ${analysis.resistance.toFixed(5)} (Res) oder ${analysis.support.toFixed(5)} (Sup) abwarten.`;
  }

  return {
    tfKey,
    tfLabel: analysis.tfLabel,
    role: roleMap[tfKey] || tfKey,
    dir,
    statusLbl,
    cardCls,
    pillCls,
    grade,
    score: Number(score.toFixed(1)),
    triggers: triggers.slice(0, 4),
    warnings: warnings.slice(0, 2),
    triggerConfirmed,
    entry,
    entryZone,
    inEntryZone,
    distPips,
    chaseWarn,
    sl,
    invalidation,
    tp: tp2,
    tp1,
    tp2,
    tp2Label,
    slPips: Number(slPips.toFixed(1)),
    tp1Pips: Number(tp1Pips.toFixed(1)),
    tp2Pips: Number(tp2Pips.toFixed(1)),
    tpPips: Number(tp2Pips.toFixed(1)),
    rr,
    tip
  };
}

function renderEntrySignals() {
  const section = document.getElementById("entry-signals-section");
  const modeBtn = document.getElementById("btn-es-mode-toggle");
  const grid = document.getElementById("es-cards-grid");
  const masterBox = document.getElementById("es-master-plan");
  const masterPill = document.getElementById("es-master-pill");
  const applyMasterBtn = document.getElementById("btn-es-apply-master");
  const regimeEl = document.getElementById("es-regime-strip");
  const scenEl = document.getElementById("es-scenarios-box");
  const checkEl = document.getElementById("es-checklist-box");
  if (!grid || !masterBox) return;

  if (section) section.classList.toggle("es-compact", esCompactMode);
  if (modeBtn) {
    modeBtn.textContent = esCompactMode ? "Ansicht: Kompakt" : "Ansicht: Pro-Playbook";
    if (!modeBtn.dataset.bound) {
      modeBtn.dataset.bound = "1";
      modeBtn.addEventListener("click", () => {
        esCompactMode = !esCompactMode;
        try { localStorage.setItem("eurusd_es_compact", esCompactMode ? "1" : "0"); } catch (_) {}
        if (section) section.classList.toggle("es-compact", esCompactMode);
        modeBtn.textContent = esCompactMode ? "Ansicht: Kompakt" : "Ansicht: Pro-Playbook";
      });
    }
  }

  const mtf = window._eurusdMtfState;
  if (!mtf || !mtf.analyses || !mtf.cleanMap) {
    grid.innerHTML = `<div style="color:var(--text-muted); font-size:12.5px;">Lade 4H · 1H · 15M · 5M Daten…</div>`;
    return;
  }

  const eurS = computeCurrency("EUR").score100;
  const usdS = computeCurrency("USD").score100;
  const macroDir = (eurS - usdS) >= 10 ? "BULL" : (eurS - usdS) <= -10 ? "BEAR" : "NEUT";
  const smtState = computeSmtState();
  const shield = evaluateNewsShield();
  const execCtx = computeExecutionContext(mtf, macroDir, shield);

  const htfBiasDir = ((mtf.analyses["4H"]?.score || 0) + (mtf.analyses["1H"]?.score || 0));
  const targetTfs = ["4H", "1H", "15M", "5M"];
  const sigs = targetTfs
    .filter(k => mtf.cleanMap[k] && mtf.analyses[k])
    .map(k => evaluateTfEntrySignal(k, mtf.cleanMap[k], mtf.analyses[k], mtf.htfPools, mtf.tsByTf?.[k], macroDir, smtState, htfBiasDir, execCtx));

  if (!sigs.length) return;

  // Build Master Multi-Timeframe Entry Verdict
  const longSigs = sigs.filter(s => s.dir === "LONG");
  const shortSigs = sigs.filter(s => s.dir === "SHORT");
  const ltfTrigger = sigs.find(s => (s.tfKey === "5M" || s.tfKey === "15M") && s.triggerConfirmed && Math.abs(s.score) >= 2.0);
  const bestSig = [...sigs].sort((a, b) => {
    const prio = (s) => (Math.abs(s.score) * 10) + ((s.tfKey === "5M" || s.tfKey === "15M") ? 6 : 0) + (s.triggerConfirmed ? 8 : 0) + (s.dir !== "WAIT" ? 20 : 0);
    return prio(b) - prio(a);
  })[0];
  latestMasterSignal = (bestSig && bestSig.dir !== "WAIT") ? bestSig : null;

  const alignedCount = bestSig?.dir === "SHORT" ? shortSigs.length : bestSig?.dir === "LONG" ? longSigs.length : 0;
  const sizing = computeDynamicRiskSizing(bestSig, execCtx, alignedCount);

  let mCls = "es-master-box", mpCls = "neutral", mpTxt = "ABWARTEN · Kein klares Entry-Alignment";
  let mTitle = "Kein klares Multi-Timeframe Entry-Signal aktiv";
  let mSub = "4H, 1H, 15M und 5M zeigen gemischte Signale — auf sauberen Liquidity Sweep + 5M/15M CHoCH/BOS warten.";

  if (shield.status === "DANGER") {
    mCls = "es-master-box short-sig";
    mpCls = "weak";
    mpTxt = "NEWS-SPERRE (<60m)";
    mTitle = `Red-Folder-News steht unmittelbar bevor (${shield.headline})`;
    mSub = "Neue 5M/15M-Einstiege bis nach der Veröffentlichung pausieren — Spread- & Slippage-Risiko!";
  } else if (shortSigs.length >= 3 || (shortSigs.length >= 2 && macroDir === "BEAR")) {
    mCls = "es-master-box short-sig";
    mpCls = "weak";
    mpTxt = ltfTrigger && ltfTrigger.dir === "SHORT" ? `SHORT-ENTRY AKTIV (${shortSigs.length}/4 TFs)` : `SHORT-VORBEREITUNG (${shortSigs.length}/4 TFs)`;
    mTitle = `Bevorzugter Einstieg: SHORT im ${bestSig.tfKey} um ${bestSig.entry.toFixed(5)} (SL ${bestSig.sl.toFixed(5)} · TP1 ${bestSig.tp1.toFixed(5)} · TP2 ${bestSig.tp2.toFixed(5)} · 1:${bestSig.rr}R)`;
    mSub = `${shortSigs.length}/4 TFs bärisch · Empfohlenes Risiko: ${sizing.label} — ${bestSig.tip}`;
  } else if (longSigs.length >= 3 || (longSigs.length >= 2 && macroDir === "BULL")) {
    mCls = "es-master-box long-sig";
    mpCls = "strong";
    mpTxt = ltfTrigger && ltfTrigger.dir === "LONG" ? `LONG-ENTRY AKTIV (${longSigs.length}/4 TFs)` : `LONG-VORBEREITUNG (${longSigs.length}/4 TFs)`;
    mTitle = `Bevorzugter Einstieg: LONG im ${bestSig.tfKey} um ${bestSig.entry.toFixed(5)} (SL ${bestSig.sl.toFixed(5)} · TP1 ${bestSig.tp1.toFixed(5)} · TP2 ${bestSig.tp2.toFixed(5)} · 1:${bestSig.rr}R)`;
    mSub = `${longSigs.length}/4 TFs bullisch · Empfohlenes Risiko: ${sizing.label} — ${bestSig.tip}`;
  } else if (latestMasterSignal) {
    mpCls = latestMasterSignal.dir === "LONG" ? "strong" : "weak";
    mpTxt = `SELEKTIV · ${latestMasterSignal.tfKey} ${latestMasterSignal.dir}`;
    mTitle = `Kurzfristiges ${latestMasterSignal.tfKey}-${latestMasterSignal.dir}-Setup um ${latestMasterSignal.entry.toFixed(5)} (TP1 ${latestMasterSignal.tp1.toFixed(5)} · TP2 ${latestMasterSignal.tp2.toFixed(5)} · 1:${latestMasterSignal.rr}R)`;
    mSub = `Empfohlenes Risiko: ${sizing.label} — ${latestMasterSignal.tip}`;
  }

  if (masterPill) {
    masterPill.className = `status-pill ${mpCls}`;
    masterPill.innerHTML = `<span class="status-dot"></span>${escHtml(mpTxt)}`;
  }
  masterBox.className = mCls;
  masterBox.innerHTML = `
    <div style="flex:1; min-width:260px;">
      <div style="font-weight:700; color:var(--text); margin-bottom:3px;">${escHtml(mTitle)}</div>
      <div style="color:var(--text-secondary); line-height:1.45;">${escHtml(mSub)}</div>
    </div>
    <div class="mono" style="font-size:11.5px; color:var(--text-muted); text-align:right;">
      <div>4H: <strong>${mtf.analyses["4H"]?.bias || "—"}</strong> · 1H: <strong>${mtf.analyses["1H"]?.bias || "—"}</strong></div>
      <div>15M: <strong>${mtf.analyses["15M"]?.bias || "—"}</strong> · 5M: <strong>${mtf.analyses["5M"]?.bias || "—"}</strong></div>
    </div>
  `;
  if (applyMasterBtn) {
    applyMasterBtn.disabled = !latestMasterSignal;
    applyMasterBtn.onclick = () => { if (latestMasterSignal) applySignalToCalculator(latestMasterSignal, sizing.riskPct || 0.5); };
  }

  // Render Pro-Playbook Module 1: Dynamic Risk Sizing, ADR Meter, Premium/Discount & Macro/Squeeze Strip
  if (regimeEl) {
    const adrCol = execCtx.adrPct >= 85 ? "var(--weak)" : execCtx.adrPct >= 70 ? "#f59e0b" : "var(--strong)";
    const pdCol = execCtx.pdZone === "PREMIUM" ? "var(--weak)" : execCtx.pdZone === "DISCOUNT" ? "var(--strong)" : "var(--text)";
    const pdHint = execCtx.pdZone === "PREMIUM"
      ? "Obere Range-Hälfte → günstig für Shorts"
      : execCtx.pdZone === "DISCOUNT"
        ? "Untere Range-Hälfte → günstig für Longs"
        : "Nahe 50%-Equilibrium → auf Sweep warten";
    const repChipCls = execCtx.repDir === "POS" ? "bull" : execCtx.repDir === "NEG" ? "bear" : "";
    const repChipTxt = `5T-Repr: ${_fmtSignedBps(execCtx.repNow, 1)}${execCtx.repDelta1d !== null ? ` (${execCtx.repDelta1d >= 0 ? "+" : ""}${execCtx.repDelta1d.toFixed(1)} ${execCtx.repDir === "POS" ? "↑" : execCtx.repDir === "NEG" ? "↓" : "→"})` : ""}`;
    const stfvChipCls = execCtx.stfvZ <= -1.4 ? "warn" : execCtx.stfvZ >= 1.4 ? "warn" : "";
    const stfvChipTxt = `STFV: ${execCtx.stfvZ >= 0 ? "+" : ""}${execCtx.stfvZ.toFixed(2)}σ (${Math.abs(execCtx.stfvZ) >= 1.4 ? "Überdehnt!" : "Fair"})`;
    const cotChipCls = (execCtx.cotRegime === "SHORT_SQUEEZE" || execCtx.cotRegime === "LONG_SQUEEZE") ? "warn" : (execCtx.cotRegime === "ALIGNED_BULL" ? "bull" : execCtx.cotRegime === "ALIGNED_BEAR" ? "bear" : "");

    regimeEl.innerHTML = `
      <div class="es-reg-card">
        <div class="es-reg-label"><span>Empfohlenes Risk-Sizing</span><span class="status-pill ${sizing.cls}" style="padding:1px 6px; font-size:10px;">${escHtml(sizing.riskPct === 1 ? "A-Qualität" : sizing.riskPct === 0.5 ? "Reduziert" : "Pause")}</span></div>
        <div class="es-reg-val mono" style="color:${sizing.cls === "strong" ? "var(--strong)" : sizing.cls === "weak" ? "var(--weak)" : "#fbbf24"};">${escHtml(sizing.label)}</div>
        <div class="es-reg-sub">${escHtml(sizing.reasons.join(" · "))}</div>
      </div>
      <div class="es-reg-card">
        <div class="es-reg-label"><span>ADR-Verbrauch (14T)</span><span class="mono" style="color:${adrCol}; font-weight:700;">${execCtx.adrPct}%</span></div>
        <div class="es-reg-val mono">${execCtx.todayRangePips} / ${execCtx.adrPips} Pips</div>
        <div class="es-meter-track"><div class="es-meter-fill" style="width:${Math.min(100, execCtx.adrPct)}%; background:${adrCol};"></div></div>
        <div class="es-reg-sub mono">~${execCtx.adrRemPips}p Rest-Potenzial${execCtx.adrPct >= 85 ? " · Erschöpft!" : ""}</div>
      </div>
      <div class="es-reg-card">
        <div class="es-reg-label"><span>Premium / Discount (4H)</span><span class="mono" style="color:${pdCol}; font-weight:700;">${execCtx.pdZone} (${execCtx.pdPct}%)</span></div>
        <div class="es-reg-val mono">EQ ${execCtx.pdEq.toFixed(5)}</div>
        <div class="es-pd-track"><div class="es-pd-mid"></div><div class="es-pd-marker" style="left:${execCtx.pdPct}%;"></div></div>
        <div class="es-reg-sub">${pdHint}</div>
      </div>
      <div class="es-reg-card">
        <div class="es-reg-label"><span>Makro- &amp; Squeeze-Filter</span><span class="mono">${escHtml(execCtx.inKillzone ? "Killzone aktiv" : execCtx.kzName.split(" ")[0])}</span></div>
        <div class="es-chip-row">
          <span class="es-trig-chip ${repChipCls} mono">${escHtml(repChipTxt)}</span>
          <span class="es-trig-chip ${stfvChipCls} mono">${escHtml(stfvChipTxt)}</span>
          <span class="es-trig-chip ${cotChipCls}">${escHtml("COT: " + execCtx.cotShortTxt)}</span>
        </div>
      </div>
    `;
  }

  // Render the 4 Timeframe Signal Cards (4H · 1H · 15M · 5M)
  grid.innerHTML = sigs.map(s => {
    const trigsHtml = s.triggers.length
      ? s.triggers.map(t => `<span class="es-trig-chip ${t.cls}">${escHtml(t.txt)}</span>`).join("")
      : `<span class="es-trig-chip">Neutral / Range</span>`;
    const warnsHtml = s.warnings.length
      ? s.warnings.map(w => `<span class="es-trig-chip warn">${escHtml(w)}</span>`).join("")
      : "";
    const phaseTxt = s.dir === "WAIT"
      ? "Beobachten"
      : s.triggerConfirmed ? "✓ Trigger bestätigt" : "⏳ Vorbereitung (Shift abwarten)";
    const distPill = s.dir === "WAIT"
      ? ""
      : s.inEntryZone
        ? `<span class="es-dist-pill inzone mono">In Zone!</span>`
        : `<span class="es-dist-pill ${s.chaseWarn ? "chase" : ""} mono">${s.distPips}p entfernt${s.chaseWarn ? " (Limit!)" : ""}</span>`;

    return `
      <article class="es-card ${s.cardCls}">
        <div class="es-card-head">
          <div class="es-tf-badge mono">
            <span>${escHtml(s.tfKey)}</span>
            <span class="es-grade">Note ${escHtml(s.grade)}</span>
          </div>
          <span class="status-pill ${s.pillCls}" style="padding:2px 7px; font-size:10.5px;">${escHtml(s.statusLbl)}</span>
        </div>
        <div class="es-phase-row">
          <span>${escHtml(s.role)} · ${escHtml(phaseTxt)}</span>
          ${distPill}
        </div>
        <div class="es-triggers">${trigsHtml}${warnsHtml}</div>
        <div class="es-tip-text">${escHtml(s.tip)}</div>
        <div class="es-levels-grid mono">
          <div><span>Einstiegszone</span><strong>${escHtml(s.entryZone)}</strong></div>
          <div><span>Stop-Loss (${s.slPips}p)</span><strong style="color:var(--weak);">${s.sl.toFixed(5)}</strong></div>
          <div><span>TP1 · 50% + BE (${s.tp1Pips}p)</span><strong style="color:#38bdf8;">${s.tp1.toFixed(5)}</strong></div>
          <div><span>TP2 · ${escHtml(s.tp2Label)} (${s.tp2Pips}p)</span><strong style="color:var(--strong);">${s.tp2.toFixed(5)}</strong></div>
          <div><span>Invalidation</span><strong style="color:#fbbf24;">${s.invalidation.toFixed(5)}</strong></div>
          <div><span>CRV (TP2)</span><strong>${s.rr > 0 ? `1 : ${s.rr}` : "—"}</strong></div>
        </div>
        <div class="es-card-actions">
          <button type="button" class="btn btn-xs es-open-chart" data-tf="${s.tfKey}">${s.tfKey}-Chart zeigen</button>
          <button type="button" class="btn btn-xs ${s.dir !== "WAIT" ? "btn-primary" : ""} es-send-calc" data-tf="${s.tfKey}" ${s.dir === "WAIT" ? "disabled" : ""}>In Rechner →</button>
        </div>
      </article>
    `;
  }).join("");

  // Render Pro-Playbook Module 2A: Scenario A (Primary) vs Scenario B (Alternative / Invalidation Flip)
  if (scenEl) {
    const pools = mtf.htfPools || [];
    if (latestMasterSignal) {
      const s = latestMasterSignal;
      const isShort = s.dir === "SHORT";
      const oppPool = isShort
        ? pools.filter(p => p.price > s.invalidation + 0.0005).sort((a, b) => a.price - b.price)[0]
        : pools.filter(p => p.price < s.invalidation - 0.0005).sort((a, b) => b.price - a.price)[0];
      const flipTarget = oppPool ? `${oppPool.price.toFixed(5)} (${oppPool.id})` : `${(isShort ? s.invalidation + 0.0035 : s.invalidation - 0.0035).toFixed(5)}`;
      const recOrder = s.inEntryZone ? "Markt-/Kerzenschluss-Entry nach 5M-Bestätigung" : `Limit-Order / Preis-Alert bei ${s.entry.toFixed(5)} (noch ${s.distPips}p entfernt — nicht hinterherlaufen!)`;

      scenEl.innerHTML = `
        <div class="es-subpanel-head">
          <strong style="font-size:12.5px;">Wenn–Dann Execution-Playbook (Szenario A vs. B)</strong>
          <span class="mono" style="font-size:11px; color:var(--text-muted);">Basis: ${escHtml(s.tfKey)} (${escHtml(s.dir)})</span>
        </div>
        <div class="es-scen-card ${isShort ? "primary-short" : "primary-long"}">
          <div style="font-weight:700; color:var(--text);">Szenario A (Primär): ${isShort ? "SHORT-Ausführung ↓" : "LONG-Ausführung ↑"} · Risiko ${escHtml(sizing.label)}</div>
          <div style="color:var(--text-secondary); line-height:1.45;">
            <strong>Entry-Plan:</strong> ${escHtml(recOrder)}.<br>
            <strong>Trade-Management:</strong> Bei <strong>TP1 (${s.tp1.toFixed(5)})</strong> 50% Teilgewinn sichern und SL sofort auf <strong>Break-Even (${s.entry.toFixed(5)})</strong> ziehen. Rest bis <strong>TP2 (${s.tp2.toFixed(5)} · ${escHtml(s.tp2Label)})</strong> laufen lassen.
          </div>
          <div class="es-scen-meta mono">
            <span>Entry: <strong>${s.entry.toFixed(5)}</strong></span>
            <span>SL: <strong style="color:var(--weak);">${s.sl.toFixed(5)}</strong> (${s.slPips}p)</span>
            <span>TP1: <strong style="color:#38bdf8;">${s.tp1.toFixed(5)}</strong></span>
            <span>TP2: <strong style="color:var(--strong);">${s.tp2.toFixed(5)}</strong> (1:${s.rr}R)</span>
          </div>
        </div>
        <div class="es-scen-card alt">
          <div style="font-weight:700; color:#fbbf24;">Szenario B (Invalidation / Alternativ-Flip)</div>
          <div style="color:var(--text-secondary); line-height:1.45;">
            <strong>Invalidation:</strong> Schließt eine 15M- oder 1H-Kerze klar ${isShort ? "über" : "unter"} <strong class="mono">${s.invalidation.toFixed(5)}</strong>, ist Szenario A <strong>ungültig</strong> (keine Nachkäufe!).<br>
            <strong>Reaktion:</strong> Entweder flat bleiben oder nach sauberem Retest ${isShort ? "Short-Covering-Long" : "Breakdown-Short"} Richtung <strong class="mono">${escHtml(flipTarget)}</strong> prüfen${execCtx.cotRegime === "SHORT_SQUEEZE" && isShort ? " (erhöhtes COT-Short-Squeeze-Potenzial!)" : ""}.
          </div>
        </div>
      `;
    } else {
      const sup = mtf.analyses["1H"]?.support || execCtx.pdLow;
      const res = mtf.analyses["1H"]?.resistance || execCtx.pdHigh;
      scenEl.innerHTML = `
        <div class="es-subpanel-head">
          <strong style="font-size:12.5px;">Wenn–Dann Execution-Playbook (Range / Abwarten)</strong>
          <span class="mono" style="font-size:11px; color:var(--text-muted);">Kein aktives A-Setup</span>
        </div>
        <div class="es-scen-card alt">
          <div style="font-weight:700; color:#fbbf24;">Aktuell keine einheitliche Multi-TF-Richtung — auf Extrem-Sweep warten</div>
          <div style="color:var(--text-secondary); line-height:1.45;">
            <strong>Szenario A (Short am Premium-Hoch):</strong> Erst nach BSL-Sweep über <strong class="mono">${res.toFixed(5)}</strong> + 5M/15M CHoCH ↓.<br>
            <strong>Szenario B (Long am Discount-Tief):</strong> Erst nach SSL-Sweep unter <strong class="mono">${sup.toFixed(5)}</strong> + 5M/15M CHoCH ↑.
          </div>
        </div>
      `;
    }
  }

  // Render Pro-Playbook Module 2B: Interactive 6-Point Pre-Trade Checklist
  if (checkEl) {
    const s = latestMasterSignal;
    const isShort = s?.dir === "SHORT";
    const isLong = s?.dir === "LONG";

    const c1Ok = execCtx.inKillzone;
    const c2Ok = shield.status === "OK";
    const c2Fail = shield.status === "DANGER";
    const macroRepOk = s ? !((isShort && execCtx.repDir === "POS") || (isLong && execCtx.repDir === "NEG")) && !((isShort && execCtx.stfvZ <= -1.4) || (isLong && execCtx.stfvZ >= 1.4)) : false;
    const adrOk = execCtx.adrPct < 80;
    const adrFail = execCtx.adrPct >= 95;
    const zoneOk = s ? (!s.chaseWarn && !((isShort && execCtx.pdZone === "DISCOUNT") || (isLong && execCtx.pdZone === "PREMIUM"))) : false;
    const rrOk = s ? (s.rr >= 1.8 && s.triggerConfirmed) : false;

    const checks = [
      {
        id: "kz",
        title: "1. Killzone aktiv (London / NY-Overlap)?",
        sub: execCtx.kzName,
        state: c1Ok ? "ok" : "warn",
        badge: c1Ok ? "✓ Aktiv" : "⚠ Ruhig"
      },
      {
        id: "news",
        title: "2. News-Schutzschild frei (> 60 Min)?",
        sub: shield.headline,
        state: c2Ok ? "ok" : (c2Fail ? "fail" : "warn"),
        badge: c2Ok ? "✓ Frei" : (c2Fail ? "✕ Sperre" : "⚠ Bald")
      },
      {
        id: "macro",
        title: "3. Makro, 5T-Repricing & STFV im Einklang?",
        sub: `5T-Dreh: ${execCtx.repDelta1d !== null ? _fmtSignedBps(execCtx.repDelta1d, 1) : "—"} · STFV ${execCtx.stfvZ.toFixed(1)}σ`,
        state: !s ? "warn" : (macroRepOk ? "ok" : "warn"),
        badge: !s ? "— Offen" : (macroRepOk ? "✓ Synchron" : "⚠ Gegenwind")
      },
      {
        id: "adr",
        title: "4. Daily ADR noch nicht erschöpft (< 80%)?",
        sub: `${execCtx.todayRangePips} / ${execCtx.adrPips} Pips (${execCtx.adrPct}% verbraucht)`,
        state: adrOk ? "ok" : (adrFail ? "fail" : "warn"),
        badge: adrOk ? `✓ ${execCtx.adrPct}%` : (adrFail ? `✕ ${execCtx.adrPct}%` : `⚠ ${execCtx.adrPct}%`)
      },
      {
        id: "zone",
        title: "5. Gute Zone (Premium/Discount) & kein Chasing?",
        sub: `${execCtx.pdZone} (${execCtx.pdPct}%)${s ? ` · Abstand ${s.distPips}p` : ""}`,
        state: !s ? "warn" : (zoneOk ? "ok" : "warn"),
        badge: !s ? "— Offen" : (zoneOk ? "✓ Sauber" : "⚠ Limit/Zone")
      },
      {
        id: "rr",
        title: "6. CRV ≥ 1 : 1,8 & bestätigter Trigger (BOS/CHoCH/Sweep)?",
        sub: s ? `CRV 1:${s.rr} · ${s.triggerConfirmed ? "Trigger bestätigt" : "Warte auf Shift"}` : "Kein aktives Setup",
        state: rrOk ? "ok" : "warn",
        badge: rrOk ? `✓ 1:${s.rr}` : (s ? `⚠ 1:${s.rr}` : "— Offen")
      }
    ];

    const autoPass = checks.filter(c => c.state === "ok").length;
    const readyCls = autoPass >= 5 ? "strong" : autoPass >= 3 ? "neutral" : "weak";

    checkEl.innerHTML = `
      <div class="es-subpanel-head">
        <strong style="font-size:12.5px;">Pre-Trade Checkliste (6 Punkte vor Einstieg)</strong>
        <span class="status-pill ${readyCls} mono" style="padding:2px 7px; font-size:10.5px;">${autoPass} / 6 auto-erfüllt</span>
      </div>
      <div class="es-check-list">
        ${checks.map(c => {
          const checked = esManualChecks[c.id] !== undefined ? esManualChecks[c.id] : (c.state === "ok");
          return `
            <label class="es-check-item">
              <span class="es-check-left">
                <input type="checkbox" data-chk-id="${c.id}" ${checked ? "checked" : ""} />
                <span>
                  <strong style="color:var(--text); display:block;">${escHtml(c.title)}</strong>
                  <span style="font-size:10.5px; color:var(--text-muted);">${escHtml(c.sub)}</span>
                </span>
              </span>
              <span class="es-check-status ${c.state} mono">${escHtml(c.badge)}</span>
            </label>
          `;
        }).join("")}
      </div>
    `;

    checkEl.querySelectorAll('input[type="checkbox"][data-chk-id]').forEach(inp => {
      inp.addEventListener("change", () => {
        esManualChecks[inp.dataset.chkId] = inp.checked;
      });
    });
  }

  const sigByTf = {};
  sigs.forEach(s => { sigByTf[s.tfKey] = s; });

  grid.querySelectorAll(".es-open-chart").forEach(btn => {
    btn.addEventListener("click", () => {
      activeTimeframe = btn.dataset.tf;
      renderMtfAnalysis();
      const ch = document.getElementById("tv-candle-chart");
      if (ch) ch.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  });
  grid.querySelectorAll(".es-send-calc").forEach(btn => {
    btn.addEventListener("click", () => {
      const s = sigByTf[btn.dataset.tf];
      if (s) applySignalToCalculator(s, sizing.riskPct || 0.5);
    });
  });
}

// ============================================================================
// SHORT-TERM INTEREST RATE EXPECTATIONS & 12M RATE PATH (FED ZQ · ECB OIS · 3M–2Y)
// ============================================================================
let activeRatePathTab = "meetings"; // 'meetings' | 'curve'

function _fmtSignedBps(val, dec = 1) {
  const n = Number(val || 0);
  const s = n > 0 ? "+" : "";
  return `${s}${n.toFixed(dec)} bps`;
}

function _buildRatePathSvg(rp) {
  const W = 540, H = 222;
  const padL = 42, padR = 54, padT = 20, padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const nowMs = Date.now();
  const ms12m = nowMs + 375 * 86400 * 1000;
  const parseDtMs = (str) => {
    if (!str) return nowMs;
    const m1 = String(str).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m1) return Date.UTC(+m1[1], +m1[2] - 1, +m1[3]);
    const m2 = String(str).match(/^(\d{4})-(\d{2})$/);
    if (m2) return Date.UTC(+m2[1], +m2[2] - 1, 15);
    return nowMs;
  };

  const fedCur = Number(rp.fed?.currentRate ?? state?.centralBanks?.USD?.midRate ?? 3.875);
  const ecbCur = Number(rp.ecb?.currentRate ?? state?.centralBanks?.EUR?.depositRate ?? 2.50);

  const fedPts = [{ ms: nowMs, lbl: "Heute", rate: fedCur, delta: 0, rep5: 0 }];
  (rp.fed?.meetings || []).forEach(m => {
    fedPts.push({ ms: parseDtMs(m.ym), lbl: m.label, rate: Number(m.rate), delta: Number(m.deltaBps || 0), rep5: Number(m.change5dBps || 0) });
  });

  const ecbPts = [{ ms: nowMs, lbl: "Heute", rate: ecbCur, delta: 0, rep5: 0 }];
  const ecb1wPts = [{ ms: nowMs, rate: ecbCur }];
  (rp.ecb?.meetings || []).forEach(m => {
    const ms = parseDtMs(m.date);
    const rNow = Number(m.rate);
    const rep1w = Number(m.change1wBps || 0);
    ecbPts.push({ ms, lbl: m.label, rate: rNow, delta: Number(m.deltaBps || 0), rep5: rep1w, prob: m.modalProb });
    ecb1wPts.push({ ms, rate: rNow - rep1w / 100 });
  });

  const allMs = [...fedPts.map(p => p.ms), ...ecbPts.map(p => p.ms)];
  const minMs = Math.min(nowMs, ...allMs);
  const maxMs = Math.max(ms12m, ...allMs);
  const allRates = [...fedPts.map(p => p.rate), ...ecbPts.map(p => p.rate), ...ecb1wPts.map(p => p.rate)];
  let minR = Math.min(...allRates);
  let maxR = Math.max(...allRates);
  const rSpan = Math.max(0.6, maxR - minR);
  minR = Math.floor((minR - rSpan * 0.14) * 4) / 4;
  maxR = Math.ceil((maxR + rSpan * 0.14) * 4) / 4;

  const xOf = (ms) => padL + ((ms - minMs) / Math.max(1, maxMs - minMs)) * plotW;
  const yOf = (r) => padT + plotH - ((r - minR) / Math.max(0.1, maxR - minR)) * plotH;

  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;

  // Horizontal grid lines (4 ticks)
  for (let i = 0; i <= 3; i++) {
    const v = minR + ((maxR - minR) * i) / 3;
    const y = yOf(v).toFixed(1);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-width="1" />`;
    svg += `<text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" font-size="9.5" font-family="var(--font-mono)" fill="var(--text-muted)">${v.toFixed(2)}%</text>`;
  }

  // X-axis quarter labels
  const deMo = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
  for (let i = 0; i <= 4; i++) {
    const t = minMs + ((maxMs - minMs) * i) / 4;
    const dt = new Date(t);
    const lbl = i === 0 ? "Heute" : `${deMo[dt.getUTCMonth()]} ${String(dt.getUTCFullYear()).slice(2)}`;
    svg += `<text x="${xOf(t).toFixed(1)}" y="${H - 7}" text-anchor="middle" font-size="9.5" font-family="var(--font-mono)" fill="var(--text-muted)">${lbl}</text>`;
  }

  // ECB 1 week ago dashed line
  if (ecb1wPts.length >= 2) {
    const p1w = ecb1wPts.map(p => `${xOf(p.ms).toFixed(1)},${yOf(p.rate).toFixed(1)}`).join(" ");
    svg += `<polyline fill="none" stroke="var(--text-muted)" stroke-width="1.3" stroke-dasharray="4 3" opacity="0.55" points="${p1w}" />`;
  }

  // Fed path
  if (fedPts.length >= 2) {
    const pFed = fedPts.map(p => `${xOf(p.ms).toFixed(1)},${yOf(p.rate).toFixed(1)}`).join(" ");
    svg += `<polyline fill="none" stroke="var(--usd)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" points="${pFed}" />`;
    fedPts.forEach((p, idx) => {
      const cx = xOf(p.ms).toFixed(1);
      const cy = yOf(p.rate).toFixed(1);
      svg += `<circle cx="${cx}" cy="${cy}" r="${idx === 0 ? 3.5 : 3.2}" fill="var(--bg-elevated)" stroke="var(--usd)" stroke-width="2"><title>Fed ${p.lbl}: ${p.rate.toFixed(2)}% (${_fmtSignedBps(p.delta, 0)} ggü. Heute · 5T: ${_fmtSignedBps(p.rep5, 1)})</title></circle>`;
    });
    const lastF = fedPts[fedPts.length - 1];
    svg += `<text x="${W - padR + 6}" y="${(yOf(lastF.rate) + 3.5).toFixed(1)}" font-size="10.5" font-weight="700" font-family="var(--font-mono)" fill="var(--usd)">${lastF.rate.toFixed(2)}%</text>`;
  }

  // ECB path
  if (ecbPts.length >= 2) {
    const pEcb = ecbPts.map(p => `${xOf(p.ms).toFixed(1)},${yOf(p.rate).toFixed(1)}`).join(" ");
    svg += `<polyline fill="none" stroke="var(--eur)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" points="${pEcb}" />`;
    ecbPts.forEach((p, idx) => {
      const cx = xOf(p.ms).toFixed(1);
      const cy = yOf(p.rate).toFixed(1);
      svg += `<circle cx="${cx}" cy="${cy}" r="${idx === 0 ? 3.5 : 3.2}" fill="var(--bg-elevated)" stroke="var(--eur)" stroke-width="2"><title>EZB ${p.lbl}: ${p.rate.toFixed(2)}% (${_fmtSignedBps(p.delta, 0)} ggü. Heute · 1W: ${_fmtSignedBps(p.rep5, 1)})</title></circle>`;
    });
    const lastE = ecbPts[ecbPts.length - 1];
    svg += `<text x="${W - padR + 6}" y="${(yOf(lastE.rate) + 3.5).toFixed(1)}" font-size="10.5" font-weight="700" font-family="var(--font-mono)" fill="var(--eur)">${lastE.rate.toFixed(2)}%</text>`;
  }

  svg += `</svg>`;
  return svg;
}

function renderRatePath() {
  const pill = document.getElementById("rp-bias-pill");
  const updEl = document.getElementById("rp-updated-badge");
  const sumEl = document.getElementById("rp-summary");
  const kpiEl = document.getElementById("rp-kpi-grid");
  const svgEl = document.getElementById("rp-path-svg");
  const tblEl = document.getElementById("rp-table-wrap");
  const ttlEl = document.getElementById("rp-table-title");
  if (!kpiEl || !tblEl) return;

  const rp = state && state.ratePath;
  if (!rp) {
    if (sumEl) sumEl.textContent = "Kurzfrist-Zinspfad wird geladen… Klicke bei Bedarf auf „Zinserwartungen aktualisieren“.";
    kpiEl.innerHTML = "";
    if (svgEl) svgEl.innerHTML = "";
    tblEl.innerHTML = "";
    return;
  }

  if (pill) {
    pill.className = `status-pill ${rp.biasCls || "neutral"}`;
    pill.innerHTML = `<span class="status-dot"></span>${escHtml(rp.biasLabel || "Neutral")}`;
  }
  if (updEl) updEl.textContent = `Stand: ${rp.updated || "Aktuell"}`;
  if (sumEl) sumEl.textContent = rp.summary || "";

  const fedBps = Number(rp.fed?.priced12mBps || 0);
  const ecbBps = Number(rp.ecb?.priced12mBps || 0);
  const fedSteps = (fedBps / 25).toFixed(1);
  const ecbSteps = (ecbBps / 25).toFixed(1);
  const fedRep = Number(rp.fed?.repricing5dBps || 0);
  const ecbRep = Number(rp.ecb?.repricing5dBps || 0);
  const netDiff = Number(rp.netPathDiff12mBps || 0);
  const netRep = Number(rp.netRepricing5dBps || 0);
  const termSp = Number(rp.terminalSpreadBps || 0);
  const ov = rp.overnight || {};
  const sc1y = (rp.shortCurve || []).find(r => r.tenor === "1Y");

  const repCol = (v, invertForEurUsd = false) => {
    const eff = invertForEurUsd ? -v : v;
    return eff > 1.5 ? "var(--strong)" : eff < -1.5 ? "var(--weak)" : "var(--text-secondary)";
  };

  const repHist = Array.isArray(rp.repricing5dHistory) ? rp.repricing5dHistory : [];
  const repLatest = repHist.length >= 1 ? repHist[repHist.length - 1] : null;
  const repPrev = repHist.length >= 2 ? repHist[repHist.length - 2] : null;
  const dNetRep1d = (repLatest && typeof repLatest.dNet1d === "number")
    ? repLatest.dNet1d
    : (repPrev ? Number((netRep - Number(repPrev.net5d)).toFixed(1)) : null);
  const dFedRep1d = (repLatest && typeof repLatest.dFed1d === "number") ? repLatest.dFed1d : null;
  const dEcbRep1d = (repLatest && typeof repLatest.dEcb1d === "number") ? repLatest.dEcb1d : null;

  const repDirBadge = (delta) => {
    if (delta === null || !Number.isFinite(delta)) return "";
    if (delta > 0.5) return `<span class="rp-dir-tag pos">&#8593; Positiver (${_fmtSignedBps(delta, 1)} vs. Vortag)</span>`;
    if (delta < -0.5) return `<span class="rp-dir-tag neg">&#8595; Negativer (${_fmtSignedBps(delta, 1)} vs. Vortag)</span>`;
    return `<span class="rp-dir-tag flat">&#8594; Stabil (${_fmtSignedBps(delta, 1)} vs. Vortag)</span>`;
  };

  kpiEl.innerHTML = `
    <div class="rp-kpi">
      <div class="rp-kpi-label">Fed 12M-Zinspfad (ZQ-Futures)</div>
      <div class="rp-kpi-val mono" style="color:var(--usd);">${fedBps >= 0 ? "+" : ""}${fedBps.toFixed(0)} bps <span style="font-size:12px; font-weight:500; color:var(--text-muted);">(${Number(fedSteps) >= 0 ? "+" : ""}${fedSteps}× 25bp)</span></div>
      <div class="rp-kpi-sub mono">Terminal: <strong>${Number(rp.fed?.terminalRate || 0).toFixed(2)}%</strong> · 5T-Repricing: <strong style="color:${repCol(fedRep, true)};">${_fmtSignedBps(fedRep, 1)}</strong>${dFedRep1d !== null ? ` <span style="color:${repCol(dFedRep1d, true)};">(${dFedRep1d >= 0 ? "+" : ""}${dFedRep1d.toFixed(1)} vs. Vortag)</span>` : ""}</div>
    </div>
    <div class="rp-kpi">
      <div class="rp-kpi-label">EZB 12M-Zinspfad (OIS-Kurve)</div>
      <div class="rp-kpi-val mono" style="color:var(--eur);">${ecbBps >= 0 ? "+" : ""}${ecbBps.toFixed(0)} bps <span style="font-size:12px; font-weight:500; color:var(--text-muted);">(${Number(ecbSteps) >= 0 ? "+" : ""}${ecbSteps}× 25bp)</span></div>
      <div class="rp-kpi-sub mono">Terminal: <strong>${Number(rp.ecb?.terminalRate || 0).toFixed(2)}%</strong> · 1W-Repricing: <strong style="color:${repCol(ecbRep, false)};">${_fmtSignedBps(ecbRep, 1)}</strong>${dEcbRep1d !== null ? ` <span style="color:${repCol(dEcbRep1d, false)};">(${dEcbRep1d >= 0 ? "+" : ""}${dEcbRep1d.toFixed(1)} vs. Vortag)</span>` : ""}</div>
    </div>
    <div class="rp-kpi">
      <div class="rp-kpi-label">Netto-Pfad &amp; 5T-Repricing (EZB − Fed)</div>
      <div class="rp-kpi-val mono" style="color:${repCol(netDiff, false)};">${netDiff >= 0 ? "+" : ""}${netDiff.toFixed(0)} bps <span style="font-size:12px; font-weight:600; color:${repCol(netRep, false)};">(5T: ${_fmtSignedBps(netRep, 1)})</span></div>
      <div class="rp-kpi-sub mono">${dNetRep1d !== null ? `${repDirBadge(dNetRep1d)}` : `Terminal-Carry: <strong>${termSp >= 0 ? "+" : ""}${termSp} bps</strong> (${termSp < 0 ? "USD-Vorteil" : "EUR-Vorteil"})`}</div>
    </div>
    <div class="rp-kpi">
      <div class="rp-kpi-label">Overnight-Anker &amp; 1Y-Spread</div>
      <div class="rp-kpi-val mono">SOFR ${typeof ov.sofr === "number" ? ov.sofr.toFixed(2) + "%" : "—"} <span style="font-size:12px; font-weight:500; color:var(--text-muted);">/ DFR ${Number(ov.ecbDfr || 0).toFixed(2)}%</span></div>
      <div class="rp-kpi-sub mono">EFFR ${typeof ov.effr === "number" ? ov.effr.toFixed(2) + "%" : "—"}${sc1y ? ` · 1Y Spread: <strong>${sc1y.spreadBps > 0 ? "+" : ""}${sc1y.spreadBps.toFixed(0)} bps</strong>` : ""} · Carry ${termSp >= 0 ? "+" : ""}${termSp} bps</div>
    </div>
  `;

  // Render collapsible 6-day history of all 4 Rate Path KPIs (including 5T-Repricing)
  const rpHistSumEl = document.getElementById("rp-history-summary");
  const rpHistTblEl = document.getElementById("rp-history-table");
  if (rpHistTblEl) {
    const raw6 = Array.isArray(rp.last6Days) ? rp.last6Days.slice(-6) : [];
    if (raw6.length) {
      const chrono = raw6.map((row, idx) => {
        const isLatest = idx === raw6.length - 1;
        return {
          d: row.d || "—",
          isLatest,
          fedP12: isLatest ? fedBps : Number(row.fedPriced12mBps || 0),
          fedTerm: isLatest ? Number(rp.fed?.terminalRate || row.fedTerminal || 0) : Number(row.fedTerminal || 0),
          ecbP12: isLatest ? ecbBps : Number(row.ecbPriced12mBps || 0),
          ecbTerm: isLatest ? Number(rp.ecb?.terminalRate || row.ecbTerminal || 0) : Number(row.ecbTerminal || 0),
          netDiff: isLatest ? netDiff : Number(row.netPathDiff12mBps || 0),
          netRep5d: isLatest ? netRep : (typeof row.netRep5dBps === "number" ? row.netRep5dBps : null),
          dNetRep1d: typeof row.dNetRep1dBps === "number" ? row.dNetRep1dBps : null,
          carry: isLatest ? termSp : Number(row.terminalSpreadBps || 0),
          sofr: isLatest && typeof ov.sofr === "number" ? ov.sofr : (typeof row.sofr === "number" ? row.sofr : null),
          effr: isLatest && typeof ov.effr === "number" ? ov.effr : (typeof row.effr === "number" ? row.effr : null),
          ecbDfr: Number(row.ecbDfr || ov.ecbDfr || 0),
          sp1y: isLatest && sc1y ? sc1y.spreadBps : (typeof row.spread1yBps === "number" ? row.spread1yBps : null),
          dFed: null,
          dEcb: null,
          dNet: null,
          dSp1y: null,
        };
      });
      for (let i = 1; i < chrono.length; i++) {
        chrono[i].dFed = chrono[i].fedP12 - chrono[i - 1].fedP12;
        chrono[i].dEcb = chrono[i].ecbP12 - chrono[i - 1].ecbP12;
        chrono[i].dNet = chrono[i].netDiff - chrono[i - 1].netDiff;
        if (chrono[i].dNetRep1d === null && chrono[i].netRep5d !== null && chrono[i - 1].netRep5d !== null) {
          chrono[i].dNetRep1d = Number((chrono[i].netRep5d - chrono[i - 1].netRep5d).toFixed(1));
        }
        if (chrono[i].sp1y !== null && chrono[i - 1].sp1y !== null) {
          chrono[i].dSp1y = chrono[i].sp1y - chrono[i - 1].sp1y;
        }
      }

      if (rpHistSumEl && chrono.length >= 2) {
        const first = chrono[0];
        const latest = chrono[chrono.length - 1];
        const dFed6 = latest.fedP12 - first.fedP12;
        const dEcb6 = latest.ecbP12 - first.ecbP12;
        const dNet6 = latest.netDiff - first.netDiff;
        const sp1yTxt = (first.sp1y !== null && latest.sp1y !== null)
          ? ` &middot; 1Y-Spread <strong>${first.sp1y >= 0 ? "+" : ""}${first.sp1y.toFixed(0)} &rarr; ${latest.sp1y >= 0 ? "+" : ""}${latest.sp1y.toFixed(0)} bps</strong>`
          : "";
        rpHistSumEl.innerHTML =
          `<strong>${chrono.length}T-Trend (${escHtml(first.d)} &rarr; ${escHtml(latest.d)}):</strong> ` +
          `Fed 12M <strong>${first.fedP12 >= 0 ? "+" : ""}${first.fedP12.toFixed(0)} &rarr; ${latest.fedP12 >= 0 ? "+" : ""}${latest.fedP12.toFixed(0)} bps</strong> ` +
          `(<span style="color:${repCol(dFed6, true)}; font-weight:700;">${_fmtSignedBps(dFed6, 1)}</span>) &middot; ` +
          `EZB 12M <strong>${first.ecbP12 >= 0 ? "+" : ""}${first.ecbP12.toFixed(0)} &rarr; ${latest.ecbP12 >= 0 ? "+" : ""}${latest.ecbP12.toFixed(0)} bps</strong> ` +
          `(<span style="color:${repCol(dEcb6, false)}; font-weight:700;">${_fmtSignedBps(dEcb6, 1)}</span>) &middot; ` +
          `Netto <strong>${first.netDiff >= 0 ? "+" : ""}${first.netDiff.toFixed(0)} &rarr; ${latest.netDiff >= 0 ? "+" : ""}${latest.netDiff.toFixed(0)} bps</strong> ` +
          `(<span style="color:${repCol(dNet6, false)}; font-weight:700;">${_fmtSignedBps(dNet6, 1)}</span>)${sp1yTxt}`;
      } else if (rpHistSumEl) {
        rpHistSumEl.textContent = "Tägliche Schlussstände aus CME ZQ-Futures, EZB OIS / AAA 1Y & NY Fed SOFR/EFFR (neuester Tag oben).";
      }

      const fmtDeltaTag = (val, invertForEurUsd = false) => {
        if (val === null || !Number.isFinite(val)) return "";
        const col = repCol(val, invertForEurUsd);
        return ` <span style="font-size:10.5px; color:${col};">(${val >= 0 ? "+" : ""}${val.toFixed(1)})</span>`;
      };

      const descRows = chrono.slice().reverse();
      rpHistTblEl.innerHTML = `
        <table class="rp-mini-tbl mono" style="width:100%;">
          <thead>
            <tr>
              <th>Datum</th>
              <th>Fed 12M-Pfad (Terminal)</th>
              <th>EZB 12M-Pfad (Terminal)</th>
              <th>Netto-Pfad (EZB&minus;Fed)</th>
              <th>5T-Repricing (vs. Vortag)</th>
              <th>Terminal-Carry</th>
              <th>SOFR / EFFR (DFR)</th>
              <th>1Y-Spread</th>
            </tr>
          </thead>
          <tbody>
            ${descRows.map(r => {
              const netCol = repCol(r.netDiff, false);
              const spCol = r.sp1y === null ? "var(--text-muted)" : (r.sp1y > 0 ? "var(--strong)" : r.sp1y < 0 ? "var(--weak)" : "var(--text)");
              const sofrStr = r.sofr !== null ? r.sofr.toFixed(2) + "%" : "—";
              const effrStr = r.effr !== null ? r.effr.toFixed(2) + "%" : "—";
              const sp1yStr = r.sp1y !== null
                ? `<strong style="color:${spCol};">${r.sp1y >= 0 ? "+" : ""}${r.sp1y.toFixed(0)} bps</strong>${fmtDeltaTag(r.dSp1y, false)}`
                : "—";
              const rep5Str = r.netRep5d !== null
                ? `<strong style="color:${repCol(r.netRep5d, false)};">${_fmtSignedBps(r.netRep5d, 1)}</strong>${fmtDeltaTag(r.dNetRep1d, false)}`
                : "—";
              return `
                <tr${r.isLatest ? ' style="background:rgba(56,189,248,0.06);"' : ""}>
                  <td><strong>${escHtml(r.d)}</strong>${r.isLatest ? ' <span style="font-size:10px; color:var(--accent); font-weight:700;">Live</span>' : ""}</td>
                  <td><strong style="color:var(--usd);">${r.fedP12 >= 0 ? "+" : ""}${r.fedP12.toFixed(0)} bps</strong>${fmtDeltaTag(r.dFed, true)} <span style="font-size:10.5px; color:var(--text-muted);">(${r.fedTerm.toFixed(2)}%)</span></td>
                  <td><strong style="color:var(--eur);">${r.ecbP12 >= 0 ? "+" : ""}${r.ecbP12.toFixed(0)} bps</strong>${fmtDeltaTag(r.dEcb, false)} <span style="font-size:10.5px; color:var(--text-muted);">(${r.ecbTerm.toFixed(2)}%)</span></td>
                  <td><strong style="color:${netCol};">${r.netDiff >= 0 ? "+" : ""}${r.netDiff.toFixed(0)} bps</strong>${fmtDeltaTag(r.dNet, false)}</td>
                  <td>${rep5Str}</td>
                  <td style="color:${r.carry < 0 ? "var(--weak)" : "var(--strong)"}; font-weight:600;">${r.carry >= 0 ? "+" : ""}${r.carry} bps</td>
                  <td><strong>${sofrStr}</strong> / ${effrStr} <span style="font-size:10.5px; color:var(--text-muted);">(${r.ecbDfr.toFixed(2)}%)</span></td>
                  <td>${sp1yStr}</td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      `;
    } else {
      if (rpHistSumEl) rpHistSumEl.textContent = "Noch keine historischen Daten verfügbar — bitte „Zinserwartungen aktualisieren“ klicken.";
      rpHistTblEl.innerHTML = "";
    }
  }

  if (svgEl) {
    svgEl.innerHTML = _buildRatePathSvg(rp);
  }

  if (activeRatePathTab === "curve") {
    if (ttlEl) ttlEl.textContent = "Kurzfrist-Renditekurve (3M · 6M · 1Y · 2Y · EZB AAA vs. US Treasury)";
    const rows = rp.shortCurve || [];
    if (!rows.length) {
      tblEl.innerHTML = `<div style="padding:14px; font-size:12px; color:var(--text-muted);">Keine Kurzfrist-Kurvendaten verfügbar.</div>`;
      return;
    }
    tblEl.innerHTML = `
      <table class="rp-mini-tbl mono">
        <thead>
          <tr>
            <th>Laufzeit</th>
            <th class="num">EZB AAA (Impl.)</th>
            <th class="num">US Treasury (Impl.)</th>
            <th class="num">Spread (EUR−USD)</th>
            <th class="num">5T-Repricing</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(r => {
            const spCol = r.spreadBps > 0 ? "var(--strong)" : r.spreadBps < 0 ? "var(--weak)" : "var(--text)";
            const d5Col = r.spreadDelta5dBps > 1 ? "var(--strong)" : r.spreadDelta5dBps < -1 ? "var(--weak)" : "var(--text-muted)";
            return `
              <tr>
                <td><strong>${escHtml(r.tenor)}</strong></td>
                <td class="num">${r.eur.toFixed(2)}% <span style="color:var(--text-muted); font-size:10.5px;">(${r.eurImpliedBps >= 0 ? "+" : ""}${r.eurImpliedBps.toFixed(0)}bp)</span></td>
                <td class="num">${r.usd.toFixed(2)}% <span style="color:var(--text-muted); font-size:10.5px;">(${r.usdImpliedBps >= 0 ? "+" : ""}${r.usdImpliedBps.toFixed(0)}bp)</span></td>
                <td class="num" style="font-weight:700; color:${spCol};">${r.spreadBps >= 0 ? "+" : ""}${r.spreadBps.toFixed(0)} bps</td>
                <td class="num" style="font-weight:600; color:${d5Col};">${_fmtSignedBps(r.spreadDelta5dBps, 1)}</td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    `;
  } else {
    if (ttlEl) ttlEl.textContent = "Eingepreister Meeting- & Futures-Zinspfad (12M)";
    const fedM = rp.fed?.meetings || [];
    const ecbM = rp.ecb?.meetings || [];
    tblEl.innerHTML = `
      <div class="rp-dual-tables">
        <div>
          <div class="bestof-subhead" style="margin-bottom:4px; color:var(--usd);">Fed · CME ZQ-Futures</div>
          <table class="rp-mini-tbl mono">
            <thead><tr><th>Monat</th><th class="num">Rate</th><th class="num">vs. Jetzt</th><th class="num">5T</th></tr></thead>
            <tbody>
              ${fedM.length ? fedM.map(m => {
                const c5 = Number(m.change5dBps || 0);
                const c5Col = c5 > 1 ? "var(--weak)" : c5 < -1 ? "var(--strong)" : "var(--text-muted)";
                return `<tr><td>${escHtml(m.label)}</td><td class="num"><strong>${Number(m.rate).toFixed(2)}%</strong></td><td class="num">${m.deltaBps >= 0 ? "+" : ""}${Number(m.deltaBps).toFixed(0)}bp</td><td class="num" style="color:${c5Col};">${c5 >= 0 ? "+" : ""}${c5.toFixed(1)}</td></tr>`;
              }).join("") : `<tr><td colspan="4" style="color:var(--text-muted);">Keine ZQ-Daten</td></tr>`}
            </tbody>
          </table>
        </div>
        <div>
          <div class="bestof-subhead" style="margin-bottom:4px; color:var(--eur);">EZB · OIS-Meetings</div>
          <table class="rp-mini-tbl mono">
            <thead><tr><th>Meeting</th><th class="num">Rate</th><th class="num">vs. Jetzt</th><th class="num">1W</th></tr></thead>
            <tbody>
              ${ecbM.length ? ecbM.slice(0, 7).map(m => {
                const c1 = Number(m.change1wBps || 0);
                const c1Col = c1 > 1 ? "var(--strong)" : c1 < -1 ? "var(--weak)" : "var(--text-muted)";
                return `<tr><td>${escHtml(m.label)}</td><td class="num"><strong>${Number(m.rate).toFixed(2)}%</strong></td><td class="num">${m.deltaBps >= 0 ? "+" : ""}${Number(m.deltaBps).toFixed(0)}bp</td><td class="num" style="color:${c1Col};">${c1 >= 0 ? "+" : ""}${c1.toFixed(1)}</td></tr>`;
              }).join("") : `<tr><td colspan="4" style="color:var(--text-muted);">Keine EZB-Pfaddaten</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderRepricing5dHistory(rp, repCol);
}

function _renderRepricing5dHistory(rp, repCol) {
  const badgeEl = document.getElementById("rp-rep5d-dir-badge");
  const chartEl = document.getElementById("rp-rep5d-chart");
  const tblEl = document.getElementById("rp-rep5d-table");
  if (!chartEl || !tblEl) return;

  const rows = Array.isArray(rp.repricing5dHistory) ? rp.repricing5dHistory : [];
  if (rows.length < 2) {
    if (badgeEl) badgeEl.innerHTML = "";
    chartEl.innerHTML = `<div style="font-size:12px; color:var(--text-muted); padding:10px 0;">5T-Repricing Historie wird beim nächsten Live-Abruf geladen…</div>`;
    tblEl.innerHTML = "";
    return;
  }

  const latest = rows[rows.length - 1];
  const prev = rows[rows.length - 2];
  const d1 = typeof latest.dNet1d === "number" ? latest.dNet1d : Number((Number(latest.net5d) - Number(prev.net5d)).toFixed(1));

  if (badgeEl) {
    const cls = d1 > 0.5 ? "pos" : d1 < -0.5 ? "neg" : "flat";
    const arrow = d1 > 0.5 ? "&#8593; Dreht positiver (EUR-Entlastung)" : d1 < -0.5 ? "&#8595; Dreht negativer (USD-Druck)" : "&#8594; Stabil vs. Vortag";
    badgeEl.innerHTML = `<span class="rp-dir-tag ${cls} mono">${arrow}: ${_fmtSignedBps(prev.net5d, 1)} &rarr; ${_fmtSignedBps(latest.net5d, 1)} (${_fmtSignedBps(d1, 1)})</span>`;
  }

  // Interactive SVG: Netto 5T Bars (above/below 0) + Netto 5T Momentum Line + Fed 5T / EZB 5T overlays
  const W = 540, H = 195;
  const padL = 48, padR = 14, padT = 18, padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = rows.length;

  const netVals = rows.map(r => Number(r.net5d || 0));
  const fedVals = rows.map(r => Number(r.fed5d || 0));
  const ecbVals = rows.map(r => Number(r.ecb5d || 0));

  let minV = Math.min(0, ...netVals, ...fedVals, ...ecbVals);
  let maxV = Math.max(0, ...netVals, ...fedVals, ...ecbVals);
  const span = Math.max(12, maxV - minV);
  minV -= span * 0.12;
  maxV += span * 0.12;

  const stepX = plotW / n;
  const xCenter = (i) => padL + stepX * (i + 0.5);
  const yAt = (v) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;
  const yZero = yAt(0);

  const gridLines = [];
  for (let t = 0; t <= 4; t++) {
    const v = minV + ((maxV - minV) * t) / 4;
    const y = yAt(v);
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.12)" stroke-width="1" />` +
      `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="10" font-family="var(--font-mono)">${v >= 0 ? "+" : ""}${Math.round(v)}</text>`
    );
  }

  const barW = Math.max(10, Math.min(26, stepX * 0.56));
  const barsHtml = rows.map((r, i) => {
    const v = Number(r.net5d || 0);
    const x = xCenter(i) - barW / 2;
    const y = v >= 0 ? yAt(v) : yZero;
    const h = Math.max(1.5, Math.abs(yAt(v) - yZero));
    const fill = v >= 0 ? "rgba(16, 185, 129, 0.48)" : "rgba(239, 68, 68, 0.48)";
    const stroke = v >= 0 ? "#34d399" : "#f87171";
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2.5" fill="${fill}" stroke="${stroke}" stroke-width="${r.isLatest ? "1.6" : "0.9"}" />`;
  }).join("");

  const pathFor = (arr) => arr.map((v, i) => `${i === 0 ? "M" : "L"}${xCenter(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(" ");
  const netPath = pathFor(netVals);
  const fedPath = pathFor(fedVals);
  const ecbPath = pathFor(ecbVals);

  const dotsHtml = rows.map((r, i) => {
    const cx = xCenter(i).toFixed(1);
    const cy = yAt(Number(r.net5d || 0)).toFixed(1);
    const d1i = r.dNet1d;
    const col = d1i === null || d1i === undefined ? "#cbd5e1" : d1i > 0.5 ? "#34d399" : d1i < -0.5 ? "#f87171" : "#cbd5e1";
    return `<circle cx="${cx}" cy="${cy}" r="${r.isLatest ? "4.2" : "3"}" fill="${col}" stroke="#0f172a" stroke-width="1.4" />`;
  }).join("");

  const xLabels = rows.map((r, i) => {
    if (n > 8 && i % 2 === 1 && i !== n - 1) return "";
    return `<text x="${xCenter(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="${r.isLatest ? "#e2e8f0" : "#94a3b8"}" font-size="9.5" font-weight="${r.isLatest ? "700" : "400"}" font-family="var(--font-mono)">${escHtml(r.d)}</text>`;
  }).join("");

  const hitRects = rows.map((r, i) =>
    `<rect class="rp-rep5d-hit" data-idx="${i}" x="${(padL + i * stepX).toFixed(1)}" y="${padT}" width="${stepX.toFixed(1)}" height="${plotH}" fill="transparent" style="cursor:crosshair;" />`
  ).join("");

  chartEl.innerHTML = `
    <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:6px; font-size:10.5px; color:var(--text-secondary);" class="mono">
      <span><strong>Netto 5T (Balken + Punkte)</strong> · Einheit: bps</span>
      <div style="display:flex; flex-wrap:wrap; gap:10px;">
        <span><i class="legend-dot" style="background:#f59e0b;"></i>Netto-Linie</span>
        <span><i class="legend-dot" style="background:var(--usd);"></i>Fed 5T</span>
        <span><i class="legend-dot" style="background:var(--eur);"></i>EZB 5T</span>
      </div>
    </div>
    <div style="position:relative;">
      <div class="rp-rep5d-tip mono" id="rp-rep5d-tip"></div>
      <svg class="rp-rep5d-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="5T-Repricing Historie">
        ${gridLines.join("")}
        <line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${W - padR}" y2="${yZero.toFixed(1)}" stroke="rgba(226,232,240,0.48)" stroke-width="1.2" stroke-dasharray="4 3" />
        ${barsHtml}
        <path d="${fedPath}" fill="none" stroke="var(--usd)" stroke-width="1.4" stroke-dasharray="3 3" stroke-opacity="0.78" />
        <path d="${ecbPath}" fill="none" stroke="var(--eur)" stroke-width="1.4" stroke-dasharray="3 3" stroke-opacity="0.78" />
        <path d="${netPath}" fill="none" stroke="#f59e0b" stroke-width="2.1" stroke-linejoin="round" />
        ${dotsHtml}
        <line id="rp-rep5d-vline" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="rgba(248,250,252,0.45)" stroke-width="1" stroke-dasharray="2 2" style="display:none;" />
        ${xLabels}
        ${hitRects}
      </svg>
    </div>
  `;

  // Bind hover tooltip
  const tipEl = document.getElementById("rp-rep5d-tip");
  const vlineEl = document.getElementById("rp-rep5d-vline");
  const svgEl = chartEl.querySelector(".rp-rep5d-svg");
  if (svgEl && tipEl && vlineEl) {
    svgEl.addEventListener("mousemove", (e) => {
      const hit = e.target.closest(".rp-rep5d-hit");
      if (!hit) return;
      const idx = Number(hit.dataset.idx);
      const r = rows[idx];
      if (!r) return;
      const cx = xCenter(idx).toFixed(1);
      vlineEl.setAttribute("x1", cx);
      vlineEl.setAttribute("x2", cx);
      vlineEl.style.display = "block";
      const dTxt = r.dNet1d === null || r.dNet1d === undefined
        ? "—"
        : `<strong style="color:${repCol(r.dNet1d, false)};">${_fmtSignedBps(r.dNet1d, 1)}</strong> (${r.dNet1d > 0.5 ? "positiver ↑" : r.dNet1d < -0.5 ? "negativer ↓" : "stabil →"})`;
      tipEl.innerHTML = `
        <div style="font-weight:700; color:#f8fafc; margin-bottom:2px;">${escHtml(r.d)}${r.isLatest ? " · Live" : ""}</div>
        <div>Netto 5T (EZB&minus;Fed): <strong style="color:${repCol(r.net5d, false)};">${_fmtSignedBps(r.net5d, 1)}</strong></div>
        <div>vs. Vortag: ${dTxt}</div>
        <div>Fed 5T (ZQ): <strong style="color:var(--usd);">${_fmtSignedBps(r.fed5d, 1)}</strong> · EZB 5T: <strong style="color:var(--eur);">${_fmtSignedBps(r.ecb5d, 1)}</strong></div>
      `;
      tipEl.style.display = "block";
      const rect = svgEl.getBoundingClientRect();
      if ((e.clientX - rect.left) > rect.width * 0.55) {
        tipEl.style.left = "10px";
        tipEl.style.right = "auto";
      } else {
        tipEl.style.left = "auto";
        tipEl.style.right = "10px";
      }
    });
    svgEl.addEventListener("mouseleave", () => {
      tipEl.style.display = "none";
      vlineEl.style.display = "none";
    });
  }

  // Day-by-Day Table (newest on top)
  const desc = rows.slice().reverse();
  tblEl.innerHTML = `
    <table class="rp-mini-tbl mono" style="width:100%;">
      <thead>
        <tr>
          <th>Datum</th>
          <th class="num">Netto 5T</th>
          <th class="num">&Delta; Vortag</th>
          <th>Bewegung</th>
          <th class="num">Fed 5T</th>
          <th class="num">EZB 5T</th>
        </tr>
      </thead>
      <tbody>
        ${desc.map(r => {
          const d = r.dNet1d;
          let dirHtml = `<span class="rp-dir-tag flat">—</span>`;
          if (typeof d === "number") {
            if (d > 0.5) dirHtml = `<span class="rp-dir-tag pos">&#8593; Positiver</span>`;
            else if (d < -0.5) dirHtml = `<span class="rp-dir-tag neg">&#8595; Negativer</span>`;
            else dirHtml = `<span class="rp-dir-tag flat">&#8594; Stabil</span>`;
          }
          const dStr = typeof d === "number"
            ? `<strong style="color:${repCol(d, false)};">${d >= 0 ? "+" : ""}${d.toFixed(1)}</strong>`
            : "—";
          return `
            <tr${r.isLatest ? ' style="background:rgba(56,189,248,0.08);"' : ""}>
              <td><strong>${escHtml(r.d)}</strong>${r.isLatest ? ' <span style="font-size:9.5px; color:var(--accent); font-weight:700;">Live</span>' : ""}</td>
              <td class="num"><strong style="color:${repCol(r.net5d, false)};">${_fmtSignedBps(r.net5d, 1)}</strong></td>
              <td class="num">${dStr}</td>
              <td>${dirHtml}</td>
              <td class="num" style="color:${repCol(r.fed5d, true)};">${r.fed5d >= 0 ? "+" : ""}${Number(r.fed5d).toFixed(1)}</td>
              <td class="num" style="color:${repCol(r.ecb5d, false)};">${r.ecb5d >= 0 ? "+" : ""}${Number(r.ecb5d).toFixed(1)}</td>
            </tr>
          `;
        }).join("")}
      </tbody>
    </table>
  `;
}

let activeRatesTrioWin = 60;

function renderRatesTrio() {
  const pillEl = document.getElementById("rt-status-pill");
  const verdictEl = document.getElementById("rt-verdict-box");
  const kpiEl = document.getElementById("rt-kpi-grid");
  const chartEl = document.getElementById("rt-chart-wrap");
  if (!verdictEl || !kpiEl || !chartEl) return;

  const rt = state && state.ratesTrio;
  if (!rt || !Array.isArray(rt.series) || rt.series.length < 5) {
    if (pillEl) {
      pillEl.className = "status-pill neutral";
      pillEl.innerHTML = `<span class="status-dot"></span>Keine Trio-Daten`;
    }
    verdictEl.className = "rt-verdict-box";
    verdictEl.innerHTML = `<div class="rt-verdict-detail">Daten für SOFR 3M, US02Y&minus;DE02Y und ZQ Fed Funds werden beim nächsten Live-Abruf geladen…</div>`;
    kpiEl.innerHTML = "";
    chartEl.innerHTML = "";
    return;
  }

  const stSofr = rt.stats?.sofr3m || {};
  const stSp = rt.stats?.spread2y || {};
  const stZq = rt.stats?.zq || {};
  const decomp = rt.spreadDecomp || null;

  let r20 = rt.regime20d || null;
  if (!r20 && stSofr && stSp && stZq && typeof stSp.d20Bps === "number") {
    const r20B = (stSp.d20Bps >= 5 ? 1 : 0) + (stSp.pos20Pct >= 68 ? 1 : 0) + ((stSofr.d20Bps <= -2.5 || stSofr.pos20Pct <= 32) ? 1 : 0) + (stZq.d20Bps <= -2.5 ? 1 : 0);
    const r20U = (stSp.d20Bps <= -5 ? 1 : 0) + (stSp.pos20Pct <= 32 ? 1 : 0) + ((stSofr.d20Bps >= 2.5 || stSofr.pos20Pct >= 68) ? 1 : 0) + (stZq.d20Bps >= 2.5 ? 1 : 0);
    const dir = (r20B >= 2 && r20B > r20U) ? "BEAR" : ((r20U >= 2 && r20U > r20B) ? "BULL" : "NEUT");
    const sigs = [stSofr.eurUsdSig5d, stSp.eurUsdSig5d, stZq.eurUsdSig5d];
    const bCnt = sigs.filter(x => x === "BULL").length;
    const rCnt = sigs.filter(x => x === "BEAR").length;
    const sw = bCnt >= 2 ? "BULL" : (rCnt >= 2 ? "BEAR" : "NEUT");
    r20 = {
      dir,
      label: dir === "BEAR"
        ? `20T-Regime: USD-Vorteil (Spread ${stSp.d20Bps >= 0 ? "+" : ""}${stSp.d20Bps.toFixed(1)} bp · ${stSp.pos20Pct}% Range)`
        : dir === "BULL"
          ? `20T-Regime: EUR-Vorteil (Spread ${stSp.d20Bps >= 0 ? "+" : ""}${stSp.d20Bps.toFixed(1)} bp · ${stSp.pos20Pct}% Range)`
          : `20T-Regime: Range / Neutral (Spread ${stSp.d20Bps >= 0 ? "+" : ""}${stSp.d20Bps.toFixed(1)} bp · ${stSp.pos20Pct}% Range)`,
      isCounterTrend: (sw === "BULL" && dir === "BEAR") || (sw === "BEAR" && dir === "BULL"),
      isTrendConfluence: (bCnt === 3 && dir === "BULL") || (rCnt === 3 && dir === "BEAR"),
      bullVotes5d: bCnt,
      bearVotes5d: rCnt,
    };
  }
  const hMeta = rt.horizonMeta || {
    swingLabel: "Swing-Bias (5T/20T · 2027-Futures)",
    intradayConflict: false,
    timingNote: `Horizont-Trennung: ${rt.sr3Label || "SOFR3M"} & ${rt.zqLabel || "ZQ"} (2027) liefern den Swing-Bias (3–15T) · für Intraday-Timing an CPI-/NFP-Tagen die Live-5M-US02Y-Range nutzen.`,
  };

  // 1. Header Status Pill (strict 3/3 vs 2/3 Partial vs 5D Pullback vs Divergenz)
  if (pillEl) {
    const pillCls = rt.hasDifference ? "neutral" : (rt.statusCls || "neutral");
    const statusMap = {
      SYNC_BULL: "Swing 3/3 · EUR ↑",
      SYNC_BEAR: "Swing 3/3 · EUR ↓",
      PULLBACK_BULL: "5T-Pullback ↑ (vs. 20T)",
      PULLBACK_BEAR: "5T-Pullback ↓ (vs. 20T)",
      PARTIAL_BULL: "Teil-Signal 2/3 ↑",
      PARTIAL_BEAR: "Teil-Signal 2/3 ↓",
      SYNC_FLAT: "Swing · Neutral",
      DIVERGENZ: "Divergenz erkannt",
    };
    const pillTxt = rt.hasDifference ? "Divergenz erkannt" : (statusMap[rt.status] || "Swing · Neutral");
    pillEl.className = `status-pill ${pillCls}`;
    pillEl.innerHTML = `<span class="status-dot"></span>${escHtml(pillTxt)}`;
  }

  // 2. Divergence / Sync / Partial / Pullback Verdict Banner
  const isWarnBanner = rt.hasDifference || (r20 && r20.isCounterTrend) || rt.status === "PARTIAL_BULL" || rt.status === "PARTIAL_BEAR" || rt.status === "PULLBACK_BULL" || rt.status === "PULLBACK_BEAR";
  const vCls = isWarnBanner
    ? "is-div"
    : (rt.status === "SYNC_BULL" ? "is-bull" : rt.status === "SYNC_BEAR" ? "is-bear" : "");
  verdictEl.className = `rt-verdict-box ${vCls}`;

  const corrSZ = typeof rt.corrSofrZq20d === "number" ? `${rt.corrSofrZq20d >= 0 ? "+" : ""}${rt.corrSofrZq20d.toFixed(2)}` : "—";
  const corrZS = typeof rt.corrZqSpread20d === "number" ? `${rt.corrZqSpread20d >= 0 ? "+" : ""}${rt.corrZqSpread20d.toFixed(2)}` : "—";
  const corrZSNote = typeof rt.corrZqSpread20d === "number"
    ? (rt.corrZqSpread20d <= -0.55 ? "invers-synchron" : rt.corrZqSpread20d >= -0.2 ? "entkoppelt!" : "mäßig invers")
    : "";

  const driverCls = decomp
    ? (decomp.driver === "US_DRIVEN" ? "us" : decomp.driver === "DE_DRIVEN" ? "de" : decomp.driver === "DUAL" ? "dual" : "")
    : "";
  const driverChipHtml = decomp
    ? `<span class="rt-corr-chip" title="5T-Zerlegung des US02Y−DE02Y Spreads nach US- und DE-Bein">5T-Treiber: <span class="rt-driver-pill ${driverCls}">${escHtml(decomp.driverLabel || decomp.driverShort || "—")}</span> (US <strong style="color:#fbbf24;">${decomp.us2yD5Bps >= 0 ? "+" : ""}${Number(decomp.us2yD5Bps).toFixed(1)}</strong> · DE <strong style="color:#60a5fa;">${decomp.de2yD5Bps >= 0 ? "+" : ""}${Number(decomp.de2yD5Bps).toFixed(1)}</strong> bp)</span>`
    : "";

  const r20ChipHtml = r20
    ? `<span class="rt-corr-chip ${r20.isCounterTrend ? "rt-chip-warn" : (r20.isTrendConfluence ? "rt-chip-ok" : "")}" title="Vergleich 5T-Signal gegen das übergeordnete 20T-Zinsregime">${r20.isCounterTrend ? "⚠ " : (r20.isTrendConfluence ? "✓ " : "")}${escHtml(r20.label || "")}</span>`
    : "";

  const horizonNoteHtml = hMeta && hMeta.timingNote
    ? `<div class="rt-horizon-note ${hMeta.intradayConflict ? "is-conflict" : ""}">${escHtml(hMeta.timingNote)}</div>`
    : "";

  const buildFallbackDivImpact = (txt) => {
    const low = String(txt || "").toLowerCase();
    if (low.includes("de02y-treiber") && low.includes("taucht")) {
      return { tag: "EUR/USD ↓ gebremst", cls: "weak", text: "EZB-/Euro-Schwäche deckelt EUR/USD direkt — selbst bei weicheren US-Futures scheitern Long-Ausbrüche häufig an Widerständen." };
    }
    if (low.includes("de02y-treiber")) {
      return { tag: "EUR/USD ↑ relativ robust", cls: "strong", text: "Hawkishere EZB fängt US-Zinsdruck ab — EUR/USD hält sich zäh nach unten, Rücksetzer werden eher gekauft." };
    }
    if (low.includes("us-kurven-unterschied") || low.includes("front-end vs. 12m")) {
      const sofrBear = Number(stSofr.d5Bps || 0) < Number(stZq.d5Bps || 0);
      return sofrBear
        ? { tag: "Kurzfristig ↓ · Mittel-Basis ↑", cls: "neutral", text: "Front-End (SOFR) bleibt straffer („kurzfristig länger hoch“), während 12M-ZQ schon tiefere Zinsen einpreist → EUR/USD-Rallyes werden kurzfristig gedeckelt, tiefere Dips aber aufgefangen." }
        : { tag: "Kurzfristig ↑ · Mittel-Deckel ↓", cls: "neutral", text: "Front-End (SOFR) entspannt schneller als der 12M-Pfad (ZQ) → kurzfristige EUR/USD-Spikes nach oben neigen zur Umkehr." };
    }
    if (low.includes("struktur-unterschied") || low.includes("smt-divergenz")) {
      return { tag: "Reversal-Frühwarnsignal", cls: "neutral", text: "Eine Zinskurve markiert 20T-Extreme, die andere bestätigt nicht mehr — klassisches Erschöpfungssignal im EUR/USD (oft Vorbote einer Gegenbewegung)." };
    }
    if (low.includes("transatlantische divergenz") || low.includes("us-kurven-divergenz") || low.includes("us-kurven-spannung")) {
      return stSp.eurUsdSig5d === "BULL"
        ? { tag: "EUR/USD ↑ gebremst (Choppy)", cls: "neutral", text: "Der fallende 2J-Spread stützt EUR/USD zwar als Basis, aber das gegenläufige US-Geldmarkt-Bein bremst Rallyes kurzfristig aus → Fakeout-Gefahr bei Ausbrüchen." }
        : { tag: "EUR/USD ↔ Fehlausbruch-Risiko", cls: "neutral", text: "Gegensätzliche Signale zwischen 2J-Spread und US-Futures dämpfen saubere Trends — erhöhte Gefahr von Fehlausbrüchen & Short-Squeezes." };
    }
    return { tag: "EUR/USD ↔ Gedämpft", cls: "neutral", text: "Uneinheitliche Zinskurven reduzieren die Trend-Wahrscheinlichkeit im EUR/USD → kleinere Positionsgröße und Pullbacks statt Breakouts bevorzugen." };
  };

  let divItems = Array.isArray(rt.divergenceItems) && rt.divergenceItems.length
    ? rt.divergenceItems
    : (Array.isArray(rt.divergences) && rt.divergences.length
        ? rt.divergences.map((txt) => {
            const fb = buildFallbackDivImpact(txt);
            return { text: txt, impactTag: fb.tag, impactCls: fb.cls, impactText: fb.text };
          })
        : []);

  let divImpactBoxHtml = "";
  if (divItems.length) {
    let di = rt.divergenceImpact || null;
    if (!di) {
      const sigs3 = [stSofr.eurUsdSig5d, stSp.eurUsdSig5d, stZq.eurUsdSig5d];
      const bV = sigs3.filter(x => x === "BULL").length;
      const sV = sigs3.filter(x => x === "BEAR").length;
      if (bV > sV) {
        di = {
          badge: "EUR/USD ↑ gedämpft · Choppy",
          cls: "neutral",
          summary: "Die Mehrheit (2 von 3 Zinskurven) stützt zwar eine leichte EUR/USD-Aufwärtsbasis, aber das gegenläufige Bein bremst saubere Trend-Ausbrüche aus — hohe Gefahr von Fehlausbrüchen (Fakeouts).",
          tradingRule: "Trading-Konsequenz: Keine Long-Breakouts jagen · nur an klaren Pullbacks / Liquiditäts-Sweeps mit reduzierter Größe einsteigen und Teilgewinne schneller sichern, bis wieder 3/3 Gleichlauf herrscht.",
        };
      } else if (sV > bV) {
        di = {
          badge: "EUR/USD ↓ gedämpft · Squeeze-Gefahr",
          cls: "neutral",
          summary: "Die Mehrheit (2 von 3 Zinskurven) drückt zwar leicht auf EUR/USD ↓, aber die Gegenbewegung im dritten Bein sorgt für unruhige Rückläufe und Short-Squeeze-Risiko.",
          tradingRule: "Trading-Konsequenz: Keine späten Shorts tief in Unterstützungen jagen · bevorzugt Rallyes in Widerstände mit reduzierter Größe handeln, bis alle 3 Zinskurven wieder synchron fallen.",
        };
      } else {
        di = {
          badge: "EUR/USD ↔ Volatil / Range",
          cls: "neutral",
          summary: "Gegensätzliche Signale zwischen Front-End, 2J-Spread und 12M-Fed-Pfad neutralisieren die klare Trendrichtung — der EUR/USD tendiert in solchen Phasen zu Range-Handel und Stop-Hunts.",
          tradingRule: "Trading-Konsequenz: Trendfolge pausieren · kleinere Positionsgröße, Range-Kanten (PDH/PDL, Session-High/Low) handeln und auf Auflösung der Divergenz warten.",
        };
      }
    }
    divImpactBoxHtml = `
      <div class="rt-div-impact-box">
        <div class="rt-div-impact-head">
          <strong>Was diese Divergenz konkret für EUR/USD bedeutet</strong>
          <span class="status-pill ${escHtml(di.cls || "neutral")}" style="padding:1px 8px; font-size:10px;"><span class="status-dot"></span>${escHtml(di.badge || "EUR/USD ↔")}</span>
        </div>
        <div class="rt-div-impact-txt">${escHtml(di.summary || "")}</div>
        <div class="rt-div-impact-rule">${escHtml(di.tradingRule || "")}</div>
      </div>
    `;
  }

  const divList = divItems.length
    ? `<ul class="rt-div-list">${divItems.map((it) => `
        <li>
          <div>${escHtml(it.text)}</div>
          <div class="rt-div-item-imp">
            <span class="rt-div-imp-tag ${escHtml(it.impactCls || "neutral")}">${escHtml(it.impactTag || "EUR/USD-Einfluss")}</span>
            <span>${escHtml(it.impactText || "")}</span>
          </div>
        </li>`).join("")}</ul>${divImpactBoxHtml}`
    : `<div class="rt-verdict-detail">${escHtml(rt.detail || "")}</div>`;

  verdictEl.innerHTML = `
    <div class="rt-verdict-top">
      <div class="rt-verdict-head">${isWarnBanner ? "⚠ " : "✓ "}${escHtml(rt.headline || "")}</div>
      <div class="rt-corr-chips mono">
        ${r20ChipHtml}
        ${driverChipHtml}
        <span class="rt-corr-chip" title="20-Tage-Korrelation zwischen 3M SOFR Futures & ZQ Fed Funds Futures (Normal: stark positiv)">20T-Korr. SOFR/ZQ: <strong>${corrSZ}</strong></span>
        <span class="rt-corr-chip" title="20-Tage-Korrelation zwischen ZQ-Preis und US02Y−DE02Y Spread (Normal: stark negativ, da ZQ = 100 − Zins)">20T-Korr. ZQ/Spread: <strong>${corrZS}</strong>${corrZSNote ? ` (${corrZSNote})` : ""}</span>
      </div>
    </div>
    ${divList}
    ${horizonNoteHtml}
  `;

  // 3. Movement KPI Cards
  const fmtBps = (v) => {
    if (typeof v !== "number" || Number.isNaN(v)) return "—";
    return `${v >= 0 ? "+" : ""}${v.toFixed(1)} bps`;
  };
  const sigBadge = (sig) => {
    if (sig === "BULL") return `<span class="status-pill strong" style="padding:2px 7px; font-size:10px;"><span class="status-dot"></span>EUR/USD ↑</span>`;
    if (sig === "BEAR") return `<span class="status-pill weak" style="padding:2px 7px; font-size:10px;"><span class="status-dot"></span>EUR/USD ↓</span>`;
    return `<span class="status-pill neutral" style="padding:2px 7px; font-size:10px;"><span class="status-dot"></span>Neutral →</span>`;
  };
  const bpsColor = (v, invertForEur) => {
    if (typeof v !== "number") return "var(--text-muted)";
    const eff = invertForEur ? -v : v;
    if (eff > 1.5) return "var(--strong)";
    if (eff < -1.5) return "var(--weak)";
    return "var(--text-secondary)";
  };
  const moveDesc = (st, isSpread) => {
    const d5 = Number(st.d5Bps || 0);
    if (isSpread) {
      if (d5 > 2) return "Spread weitet sich aus → USD-Zinsvorteil wächst";
      if (d5 < -2) return "Spread engt sich ein → EUR holt Zins-Boden auf";
      return "Spread seitwärts → kein klarer 5T-Zinsimpuls";
    }
    if (d5 > 2) return "Futures steigen → Markt preist dovishere Fed ein";
    if (d5 < -2) return "Futures fallen → Markt preist hawkishere Fed ein";
    return "Futures stabil → Fed-Zinspfad unverändert";
  };

  const iv = rt.intraday || null;
  const ivBadge = document.getElementById("rt-intraday-badge");
  if (ivBadge) {
    if (iv && iv.updatedAt) {
      ivBadge.textContent = `● Intraday Live · ${iv.updatedAt}`;
      ivBadge.style.borderColor = "rgba(34,197,94,0.45)";
      ivBadge.style.color = "#86efac";
    } else {
      ivBadge.textContent = "Intraday: lädt…";
    }
  }

  const decompCardHtml = decomp ? `
    <div class="rt-decomp-box mono">
      <div class="rt-decomp-row">
        <span>Zerlegung 5T: <strong style="color:#fbbf24;">US02Y ${decomp.us2yD5Bps >= 0 ? "+" : ""}${Number(decomp.us2yD5Bps).toFixed(1)} bp</strong> &middot; <strong style="color:#60a5fa;">DE02Y ${decomp.de2yD5Bps >= 0 ? "+" : ""}${Number(decomp.de2yD5Bps).toFixed(1)} bp</strong></span>
        <span class="rt-driver-pill ${driverCls}">${escHtml(decomp.driverShort || "—")}</span>
      </div>
      <div class="rt-decomp-bar" title="Anteil an der 5T-Spread-Bewegung: US02Y ${decomp.usSharePct}% vs. DE02Y ${decomp.deSharePct}%">
        <div class="rt-decomp-us" style="width:${Number(decomp.usSharePct || 50)}%;"></div>
        <div class="rt-decomp-de" style="width:${Number(decomp.deSharePct || 50)}%;"></div>
      </div>
    </div>
  ` : "";

  const intradayBoxHtml = (iv && iv.us2y) ? `
    <div class="rt-intraday-box mono">
      <div class="rt-iv-head">
        <span>US02Y Intraday (5M): <strong style="color:#4ade80;">${Number(iv.us2y.low).toFixed(3)}%</strong> – <strong style="color:#f87171;">${Number(iv.us2y.high).toFixed(3)}%</strong></span>
        <span>Range <strong>${Number(iv.us2y.rangeBps).toFixed(1)} bp</strong> · v. Hoch <strong>${Number(iv.us2y.fromHighBps).toFixed(1)} bp</strong></span>
      </div>
      <div class="rt-iv-track" title="Aktuelle US02Y Position im heutigen Intraday-Range (${iv.us2y.posPct}%)">
        <div class="rt-iv-dot" style="left:${Math.max(4, Math.min(96, Number(iv.us2y.posPct || 50)))}%;"></div>
      </div>
      ${iv.reversalText ? `<div class="rt-iv-rev ${escHtml(iv.reversalCls || "neutral")}">${iv.reversalCls === "strong" || iv.reversalCls === "weak" ? "⚡ " : ""}${escHtml(iv.reversalText)}</div>` : ""}
    </div>
  ` : "";

  const cards = [
    {
      title: rt.sr3Label || "SOFR3M",
      sub: "CME 3M SOFR Futures",
      color: "#7c6cf6",
      st: stSofr,
      isSpread: false,
      valStr: typeof stSofr.now === "number" ? stSofr.now.toFixed(4) : "—",
      impliedStr: typeof stSofr.impliedRate === "number" ? `Impl. Zins: ${stSofr.impliedRate.toFixed(2)}%` : "",
      rangeStr: typeof stSofr.low20 === "number" ? `20T: ${stSofr.low20.toFixed(3)} – ${stSofr.high20.toFixed(3)} (${stSofr.pos20Pct}%)` : "",
      extraHtml: ""
    },
    {
      title: rt.spreadLabel || "US02Y-DE02Y",
      sub: "2J US − DE Renditespread",
      color: "#22c55e",
      st: stSp,
      isSpread: true,
      valStr: typeof stSp.now === "number" ? `${stSp.now.toFixed(3)}%` : "—",
      impliedStr: decomp ? `US ${Number(decomp.us2yNow).toFixed(2)}% − DE ${Number(decomp.de2yNow).toFixed(2)}%` : "Invers zu Futures-Preisen",
      rangeStr: typeof stSp.low20 === "number" ? `20T: ${stSp.low20.toFixed(3)}% – ${stSp.high20.toFixed(3)}% (${stSp.pos20Pct}%)` : "",
      extraHtml: decompCardHtml + intradayBoxHtml
    },
    {
      title: rt.zqLabel || "ZQ",
      sub: "CME 30T Fed Funds Futures",
      color: "#10b981",
      st: stZq,
      isSpread: false,
      valStr: typeof stZq.now === "number" ? stZq.now.toFixed(4) : "—",
      impliedStr: typeof stZq.impliedRate === "number" ? `Impl. Fed: ${stZq.impliedRate.toFixed(2)}%` : "",
      rangeStr: typeof stZq.low20 === "number" ? `20T: ${stZq.low20.toFixed(3)} – ${stZq.high20.toFixed(3)} (${stZq.pos20Pct}%)` : "",
      extraHtml: ""
    }
  ];

  kpiEl.innerHTML = cards.map(c => `
    <div class="rt-kpi-card">
      <div class="rt-kpi-head">
        <div class="rt-kpi-title">
          <span class="rt-swatch" style="background:${c.color};"></span>
          <span>${escHtml(c.title)}</span>
          <span style="font-size:10px; font-weight:500; color:var(--text-muted);">${escHtml(c.sub)}</span>
        </div>
        ${sigBadge(c.st.eurUsdSig5d)}
      </div>
      <div class="rt-kpi-val-row mono">
        <span class="rt-kpi-price">${escHtml(c.valStr)}</span>
        <span class="rt-kpi-implied">${escHtml(c.impliedStr)}</span>
      </div>
      <div class="rt-deltas-row mono">
        <div class="rt-delta-cell">
          <span>1T &Delta;</span>
          <strong style="color:${bpsColor(c.st.d1Bps, c.isSpread)};">${fmtBps(c.st.d1Bps)}</strong>
        </div>
        <div class="rt-delta-cell">
          <span>5T &Delta;</span>
          <strong style="color:${bpsColor(c.st.d5Bps, c.isSpread)};">${fmtBps(c.st.d5Bps)}</strong>
        </div>
        <div class="rt-delta-cell">
          <span>20T &Delta;</span>
          <strong style="color:${bpsColor(c.st.d20Bps, c.isSpread)};">${fmtBps(c.st.d20Bps)}</strong>
        </div>
      </div>
      ${c.extraHtml}
      <div class="rt-kpi-foot">
        <span>${escHtml(moveDesc(c.st, c.isSpread))}</span>
        <span class="mono" style="white-space:nowrap;">${escHtml(c.rangeStr)}</span>
      </div>
    </div>
  `).join("");

  // 4. Synchronized 3-Pane Stacked SVG Chart
  const win = Math.max(15, Math.min(rt.series.length, activeRatesTrioWin || 60));
  const rows = rt.series.slice(-win);
  const n = rows.length;

  const W = 920;
  const H = 390;
  const padL = 14;
  const padR = 76;
  const plotW = W - padL - padR;

  const panes = [
    {
      id: "sofr",
      key: "sofr3m",
      label: rt.sr3Label || "SOFR3M",
      sub: "3M SOFR Futures (Preis = 100 − Zins)",
      yTop: 12,
      yBot: 114,
      stroke: "#7c6cf6",
      badgeBg: "#4f46e5",
      gradId: "rtGradSofr",
      decimals: 3,
      suffix: "",
      hi20: stSofr.high20,
      lo20: stSofr.low20,
      showStructLines: false
    },
    {
      id: "sp",
      key: "spread2y",
      label: "US02Y-DE02Y",
      sub: "2J Renditespread (%) · invers zu Futures",
      yTop: 132,
      yBot: 234,
      stroke: "#22c55e",
      badgeBg: "#15803d",
      gradId: "rtGradSp",
      decimals: 3,
      suffix: "%",
      hi20: stSp.high20,
      lo20: stSp.low20,
      showStructLines: true
    },
    {
      id: "zq",
      key: "zq",
      label: rt.zqLabel || "ZQ",
      sub: "30T Fed Funds Futures (Preis = 100 − Zins)",
      yTop: 252,
      yBot: 354,
      stroke: "#22c55e",
      badgeBg: "#15803d",
      gradId: "rtGradZq",
      decimals: 3,
      suffix: "",
      hi20: stZq.high20,
      lo20: stZq.low20,
      showStructLines: true
    }
  ];

  const xAt = (i) => padL + (n > 1 ? (i / (n - 1)) * plotW : plotW / 2);

  // Compute y-scales for each pane and keep them for interactive hover
  const paneMeta = panes.map(p => {
    const vals = rows.map(r => Number(r[p.key]));
    let mn = Math.min(...vals);
    let mx = Math.max(...vals);
    if (p.showStructLines && typeof p.hi20 === "number" && typeof p.lo20 === "number") {
      mn = Math.min(mn, p.lo20);
      mx = Math.max(mx, p.hi20);
    }
    const span = Math.max(0.02, mx - mn);
    mn -= span * 0.14;
    mx += span * 0.14;
    const h = p.yBot - p.yTop;
    const yAt = (v) => p.yTop + (1 - (v - mn) / (mx - mn)) * h;
    const pts = vals.map((v, i) => ({ x: xAt(i), y: yAt(v), v }));
    const lineD = pts.map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
    const areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${p.yBot} L${pts[0].x.toFixed(1)},${p.yBot} Z`;
    return { ...p, vals, mn, mx, yAt, pts, lineD, areaD };
  });

  const defsHtml = paneMeta.map(p => `
    <linearGradient id="${p.gradId}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${p.stroke}" stop-opacity="0.22" />
      <stop offset="100%" stop-color="${p.stroke}" stop-opacity="0.01" />
    </linearGradient>
  `).join("");

  const panesHtml = paneMeta.map((p, pIdx) => {
    const ticks = [0, 0.5, 1].map(f => {
      const v = p.mn + (p.mx - p.mn) * f;
      const y = p.yAt(v);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.10)" stroke-width="1" />
        <text x="${W - padR + 7}" y="${(y + 3.5).toFixed(1)}" fill="#64748b" font-size="9.5" font-family="var(--font-mono)">${v.toFixed(p.decimals)}${p.suffix}</text>
      `;
    }).join("");

    // 20T Swing High/Low dashed structure lines (just like reference screenshot)
    let structHtml = "";
    if (p.showStructLines && typeof p.hi20 === "number" && typeof p.lo20 === "number") {
      const yHi = p.yAt(p.hi20);
      const yLo = p.yAt(p.lo20);
      structHtml = `
        <line x1="${padL}" y1="${yHi.toFixed(1)}" x2="${W - padR}" y2="${yHi.toFixed(1)}" stroke="rgba(34,197,94,0.45)" stroke-width="1" stroke-dasharray="4 3" />
        <text x="${W - padR - 4}" y="${(yHi - 3).toFixed(1)}" text-anchor="end" fill="rgba(74,222,128,0.72)" font-size="8.5" font-family="var(--font-mono)">20T-Hoch ${p.hi20.toFixed(p.decimals)}${p.suffix}</text>
        <line x1="${padL}" y1="${yLo.toFixed(1)}" x2="${W - padR}" y2="${yLo.toFixed(1)}" stroke="rgba(34,197,94,0.45)" stroke-width="1" stroke-dasharray="4 3" />
        <text x="${W - padR - 4}" y="${(yLo - 3).toFixed(1)}" text-anchor="end" fill="rgba(74,222,128,0.72)" font-size="8.5" font-family="var(--font-mono)">20T-Tief ${p.lo20.toFixed(p.decimals)}${p.suffix}</text>
      `;
    }

    const lastPt = p.pts[p.pts.length - 1];
    const badgeY = Math.max(p.yTop + 8, Math.min(p.yBot - 8, lastPt.y));
    const sepY = p.yBot + 9;
    const sepLine = pIdx < paneMeta.length - 1
      ? `<line x1="${padL}" y1="${sepY}" x2="${W - 6}" y2="${sepY}" stroke="rgba(148,163,184,0.22)" stroke-width="1" />`
      : "";

    return `
      <rect x="${padL}" y="${p.yTop}" width="${plotW}" height="${p.yBot - p.yTop}" fill="rgba(15,23,42,0.42)" rx="3" />
      ${ticks}
      ${structHtml}
      <path d="${p.areaD}" fill="url(#${p.gradId})" />
      <path d="${p.lineD}" fill="none" stroke="${p.stroke}" stroke-width="1.9" stroke-linejoin="round" />
      <line x1="${padL}" y1="${lastPt.y.toFixed(1)}" x2="${W - padR}" y2="${lastPt.y.toFixed(1)}" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="1" stroke-dasharray="2 3" />
      <circle cx="${lastPt.x.toFixed(1)}" cy="${lastPt.y.toFixed(1)}" r="3.2" fill="${p.stroke}" stroke="#0b101b" stroke-width="1.3" />
      <rect x="${W - padR + 3}" y="${(badgeY - 8.5).toFixed(1)}" width="${padR - 6}" height="17" rx="3" fill="${p.badgeBg}" />
      <text x="${W - padR + 7}" y="${(badgeY + 3.5).toFixed(1)}" fill="#ffffff" font-size="9.5" font-weight="700" font-family="var(--font-mono)">${lastPt.v.toFixed(p.decimals)}${p.suffix}</text>
      <text x="${padL + 8}" y="${p.yTop + 14}" fill="#e2e8f0" font-size="10.5" font-weight="700" font-family="var(--font-mono)">${escHtml(p.label)}</text>
      <text x="${padL + 8 + (p.label.length * 6.8 + 8)}" y="${p.yTop + 14}" fill="#94a3b8" font-size="9.5">${escHtml(p.sub)}</text>
      <circle id="rt-dot-${p.id}" cx="0" cy="0" r="4.2" fill="${p.stroke}" stroke="#ffffff" stroke-width="1.5" style="display:none;" />
      ${sepLine}
    `;
  }).join("");

  // Shared X-axis date labels (6-7 labels + latest)
  const tickCount = Math.min(7, n);
  const tickIdxs = new Set();
  for (let k = 0; k < tickCount; k++) {
    tickIdxs.add(Math.round((k * (n - 1)) / Math.max(1, tickCount - 1)));
  }
  const xAxisHtml = Array.from(tickIdxs).sort((a, b) => a - b).map(idx => {
    const x = xAt(idx);
    const isLast = idx === n - 1;
    const anchor = idx === 0 ? "start" : isLast ? "end" : "middle";
    return `
      <line x1="${x.toFixed(1)}" y1="12" x2="${x.toFixed(1)}" y2="354" stroke="rgba(148,163,184,0.06)" stroke-width="1" />
      <text x="${x.toFixed(1)}" y="376" text-anchor="${anchor}" fill="${isLast ? "#e2e8f0" : "#94a3b8"}" font-size="10" font-weight="${isLast ? "700" : "400"}" font-family="var(--font-mono)">${escHtml(rows[idx].d)}</text>
    `;
  }).join("");

  chartEl.innerHTML = `
    <div id="rt-tooltip" class="rt-tooltip mono"></div>
    <svg id="rt-svg" class="rt-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Synchronisierter 3-fach Zinschart: SOFR 3M, US02Y-DE02Y und ZQ Fed Funds">
      <defs>${defsHtml}</defs>
      ${xAxisHtml}
      ${panesHtml}
      <line id="rt-vline" x1="0" y1="12" x2="0" y2="354" stroke="rgba(248,250,252,0.55)" stroke-width="1" stroke-dasharray="3 3" style="display:none;" />
      <rect id="rt-hit-overlay" x="${padL}" y="12" width="${plotW}" height="342" fill="transparent" style="cursor:crosshair;" />
    </svg>
  `;

  // Bind synchronized crosshair hover across all 3 panes
  const svgEl = document.getElementById("rt-svg");
  const hitEl = document.getElementById("rt-hit-overlay");
  const vlineEl = document.getElementById("rt-vline");
  const tipEl = document.getElementById("rt-tooltip");
  const dotSofr = document.getElementById("rt-dot-sofr");
  const dotSp = document.getElementById("rt-dot-sp");
  const dotZq = document.getElementById("rt-dot-zq");

  if (svgEl && hitEl && vlineEl && tipEl) {
    hitEl.addEventListener("mousemove", (e) => {
      const rect = svgEl.getBoundingClientRect();
      const relX = ((e.clientX - rect.left) / rect.width) * W;
      const frac = Math.max(0, Math.min(1, (relX - padL) / plotW));
      const idx = Math.round(frac * (n - 1));
      const r = rows[idx];
      const prev = idx > 0 ? rows[idx - 1] : null;
      if (!r) return;

      const cx = xAt(idx);
      vlineEl.setAttribute("x1", cx.toFixed(1));
      vlineEl.setAttribute("x2", cx.toFixed(1));
      vlineEl.style.display = "block";

      const pSofr = paneMeta[0].pts[idx];
      const pSp = paneMeta[1].pts[idx];
      const pZq = paneMeta[2].pts[idx];
      if (dotSofr && pSofr) { dotSofr.setAttribute("cx", pSofr.x.toFixed(1)); dotSofr.setAttribute("cy", pSofr.y.toFixed(1)); dotSofr.style.display = "block"; }
      if (dotSp && pSp) { dotSp.setAttribute("cx", pSp.x.toFixed(1)); dotSp.setAttribute("cy", pSp.y.toFixed(1)); dotSp.style.display = "block"; }
      if (dotZq && pZq) { dotZq.setAttribute("cx", pZq.x.toFixed(1)); dotZq.setAttribute("cy", pZq.y.toFixed(1)); dotZq.style.display = "block"; }

      const dSofr = prev ? (r.sofr3m - prev.sofr3m) * 100 : null;
      const dSp = prev ? (r.spread2y - prev.spread2y) * 100 : null;
      const dZq = prev ? (r.zq - prev.zq) * 100 : null;
      const dUs = (prev && typeof r.us2y === "number" && typeof prev.us2y === "number") ? (r.us2y - prev.us2y) * 100 : null;
      const dDe = (prev && typeof r.de2y === "number" && typeof prev.de2y === "number") ? (r.de2y - prev.de2y) * 100 : null;
      const dStr = (v) => v === null ? "" : ` (${v >= 0 ? "+" : ""}${v.toFixed(1)}bp)`;

      const legsTip = (typeof r.us2y === "number" && typeof r.de2y === "number")
        ? `<div class="rt-tip-row" style="font-size:10px; color:#94a3b8;"><span>↳ Zerlegung:</span><span><strong style="color:#fbbf24;">US ${r.us2y.toFixed(2)}%</strong>${dStr(dUs)} · <strong style="color:#60a5fa;">DE ${r.de2y.toFixed(2)}%</strong>${dStr(dDe)}</span></div>`
        : "";

      let daySync = "";
      if (dZq !== null && dSp !== null && (Math.abs(dZq) >= 1.5 || Math.abs(dSp) >= 1.5)) {
        const sameSign = (dZq > 1.0 && dSp > 1.0) || (dZq < -1.0 && dSp < -1.0);
        daySync = sameSign
          ? `<div style="margin-top:4px; padding-top:4px; border-top:1px solid rgba(148,163,184,0.2); color:#fbbf24;">⚠ Tages-Divergenz: ZQ &amp; Spread laufen gleichgerichtet</div>`
          : `<div style="margin-top:4px; padding-top:4px; border-top:1px solid rgba(148,163,184,0.2); color:#34d399;">✓ Invers-Synchron (normaler Gleichlauf)</div>`;
      }

      tipEl.innerHTML = `
        <div style="font-weight:700; color:#f8fafc; margin-bottom:4px;">${escHtml(r.d)} (${escHtml(r.iso)})</div>
        <div class="rt-tip-row"><span style="color:#a5b4fc;">${escHtml(rt.sr3Label || "SOFR3M")}:</span><span><strong>${r.sofr3m.toFixed(4)}</strong> <span style="color:#94a3b8;">(${(100 - r.sofr3m).toFixed(2)}%)${dStr(dSofr)}</span></span></div>
        <div class="rt-tip-row"><span style="color:#4ade80;">US02Y&minus;DE02Y:</span><span><strong>${r.spread2y.toFixed(3)}%</strong> <span style="color:#94a3b8;">${dStr(dSp)}</span></span></div>
        ${legsTip}
        <div class="rt-tip-row"><span style="color:#34d399;">${escHtml(rt.zqLabel || "ZQ")}:</span><span><strong>${r.zq.toFixed(4)}</strong> <span style="color:#94a3b8;">(${(100 - r.zq).toFixed(2)}%)${dStr(dZq)}</span></span></div>
        ${daySync}
      `;
      tipEl.style.display = "block";

      if ((e.clientX - rect.left) > rect.width * 0.52) {
        tipEl.style.left = "14px";
        tipEl.style.right = "auto";
      } else {
        tipEl.style.left = "auto";
        tipEl.style.right = "86px";
      }
    });

    hitEl.addEventListener("mouseleave", () => {
      vlineEl.style.display = "none";
      tipEl.style.display = "none";
      if (dotSofr) dotSofr.style.display = "none";
      if (dotSp) dotSp.style.display = "none";
      if (dotZq) dotZq.style.display = "none";
    });
  }
}

// ============================================================================
// LIVE INTRADAY YIELDS ENGINE (CNBC Quotes + 5M Bars · every 60s in Browser)
// ============================================================================
let _liveYieldsTimer = null;
let _liveYieldsBound = false;
let _liveYieldsBusy = false;

async function refreshLiveIntradayYields(isManual = false) {
  if (_liveYieldsBusy || !state) return;
  _liveYieldsBusy = true;
  const btn = document.getElementById("btn-rt-live-refresh");
  const badge = document.getElementById("rt-intraday-badge");
  if (isManual && btn) {
    btn.disabled = true;
    btn.textContent = "Lädt…";
  }

  try {
    const now = new Date();
    const pad2 = (n) => String(n).padStart(2, "0");
    const fmtCnbc = (d, end) => `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}${end ? "235959" : "000000"}`;
    const dStart = new Date(now.getTime() - 2 * 86400000);
    const dEnd = new Date(now.getTime() + 1 * 86400000);
    const sStr = fmtCnbc(dStart, false);
    const eStr = fmtCnbc(dEnd, true);

    const [qRes, u2Res, d2Res, u10Res] = await Promise.all([
      fetch("https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=US2Y|US10Y|DE2Y-DE|DE10Y-DE&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch(`https://ts-api.cnbc.com/harmony/app/bars/US2Y/5M/${sStr}/${eStr}/adjusted/EST5EDT.json`).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch(`https://ts-api.cnbc.com/harmony/app/bars/DE2Y-DE/5M/${sStr}/${eStr}/adjusted/EST5EDT.json`).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch(`https://ts-api.cnbc.com/harmony/app/bars/US10Y/5M/${sStr}/${eStr}/adjusted/EST5EDT.json`).then(r => r.ok ? r.json() : null).catch(() => null),
    ]);

    const parseNum = (v) => {
      const n = parseFloat(String(v ?? "").replace("%", "").replace("+", "").trim());
      return Number.isFinite(n) ? n : null;
    };

    const qList = (qRes && qRes.FormattedQuoteResult && Array.isArray(qRes.FormattedQuoteResult.FormattedQuote))
      ? qRes.FormattedQuoteResult.FormattedQuote : [];
    const quotes = {};
    qList.forEach((q) => {
      const last = parseNum(q.last);
      const prev = parseNum(q.previous_day_closing);
      if (q.symbol && last !== null && last > 0) {
        quotes[q.symbol] = { last, prev: (prev !== null && prev > 0) ? prev : last };
      }
    });

    const parse5m = (raw) => {
      const bars = raw?.barData?.priceBars || [];
      if (!bars.length) return null;
      const lastDay = String(bars[bars.length - 1].tradeTime || "").slice(0, 8);
      const dayBars = bars.filter((b) => String(b.tradeTime || "").startsWith(lastDay));
      if (!dayBars.length) return null;
      let hi = -Infinity, lo = Infinity;
      dayBars.forEach((b) => {
        const h = parseNum(b.high), l = parseNum(b.low);
        if (h !== null && h > hi) hi = h;
        if (l !== null && l < lo) lo = l;
      });
      if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
      const op = parseNum(dayBars[0].open) ?? parseNum(dayBars[0].close) ?? lo;
      const cl = parseNum(dayBars[dayBars.length - 1].close) ?? hi;
      const rangeBps = Number(((hi - lo) * 100).toFixed(1));
      const fromHighBps = Number(((cl - hi) * 100).toFixed(1));
      const fromLowBps = Number(((cl - lo) * 100).toFixed(1));
      const posPct = (hi - lo) > 1e-6 ? Math.round(((cl - lo) / (hi - lo)) * 100) : 50;
      const tt = String(dayBars[dayBars.length - 1].tradeTime || "");
      const time = tt.length >= 12 ? `${tt.slice(8, 10)}:${tt.slice(10, 12)}` : "";
      const date = lastDay.length === 8 ? `${lastDay.slice(0, 4)}-${lastDay.slice(4, 6)}-${lastDay.slice(6, 8)}` : "";
      return { date, time, open: op, high: hi, low: lo, last: cl, rangeBps, fromHighBps, fromLowBps, posPct, bars: dayBars.length };
    };

    const u2Iv = parse5m(u2Res);
    const d2Iv = parse5m(d2Res);
    const u10Iv = parse5m(u10Res);

    const us2Now = quotes["US2Y"]?.last ?? u2Iv?.last ?? null;
    const de2Now = quotes["DE2Y-DE"]?.last ?? d2Iv?.last ?? null;
    const us10Now = quotes["US10Y"]?.last ?? u10Iv?.last ?? null;
    const de10Now = quotes["DE10Y-DE"]?.last ?? null;

    if (us2Now === null && de2Now === null) return;

    const hhmmss = now.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

    // 1) Update state.ratesTrio live (last point + 1T/5T/20T stats + 5T decomp + intraday range/reversal)
    const rt = state.ratesTrio;
    if (rt && Array.isArray(rt.series) && rt.series.length >= 5) {
      const lastRow = rt.series[rt.series.length - 1];
      if (us2Now !== null) lastRow.us2y = Number(us2Now.toFixed(3));
      if (de2Now !== null) lastRow.de2y = Number(de2Now.toFixed(3));
      if (typeof lastRow.us2y === "number" && typeof lastRow.de2y === "number") {
        lastRow.spread2y = Number((lastRow.us2y - lastRow.de2y).toFixed(3));
      }

      const recomputeStat = (key, invert) => {
        const vals = rt.series.map((r) => Number(r[key]));
        const cur = vals[vals.length - 1];
        const prev1 = vals.length >= 2 ? vals[vals.length - 2] : cur;
        const prev5 = vals[Math.max(0, vals.length - 6)];
        const prev20 = vals[Math.max(0, vals.length - 21)];
        const d1 = Number(((cur - prev1) * 100).toFixed(1));
        const d5 = Number(((cur - prev5) * 100).toFixed(1));
        const d20 = Number(((cur - prev20) * 100).toFixed(1));
        const eff5 = invert ? -d5 : d5;
        const w20 = vals.slice(-20);
        const hi20 = Math.max(...w20), lo20 = Math.min(...w20);
        const pos20 = (hi20 - lo20) > 1e-6 ? Math.round(((cur - lo20) / (hi20 - lo20)) * 100) : 50;
        return {
          ...(rt.stats?.[key] || {}),
          now: cur,
          d1Bps: d1,
          d5Bps: d5,
          d20Bps: d20,
          eurUsdSig5d: eff5 > 2.0 ? "BULL" : (eff5 < -2.0 ? "BEAR" : "NEUT"),
          high20: Number(hi20.toFixed(4)),
          low20: Number(lo20.toFixed(4)),
          pos20Pct: pos20,
        };
      };

      if (rt.stats) {
        rt.stats.spread2y = recomputeStat("spread2y", true);
        rt.stats.us2y = recomputeStat("us2y", true);
        rt.stats.de2y = recomputeStat("de2y", false);
      }
      if (rt.spreadDecomp && rt.stats?.us2y && rt.stats?.de2y) {
        rt.spreadDecomp.us2yNow = rt.stats.us2y.now;
        rt.spreadDecomp.de2yNow = rt.stats.de2y.now;
        rt.spreadDecomp.us2yD5Bps = rt.stats.us2y.d5Bps;
        rt.spreadDecomp.de2yD5Bps = rt.stats.de2y.d5Bps;
      }

      // Build live intraday reversal readout
      if (u2Iv) {
        if (us2Now !== null) {
          u2Iv.last = us2Now;
          if (us2Now > u2Iv.high) u2Iv.high = us2Now;
          if (us2Now < u2Iv.low) u2Iv.low = us2Now;
          u2Iv.rangeBps = Number(((u2Iv.high - u2Iv.low) * 100).toFixed(1));
          u2Iv.fromHighBps = Number(((u2Iv.last - u2Iv.high) * 100).toFixed(1));
          u2Iv.fromLowBps = Number(((u2Iv.last - u2Iv.low) * 100).toFixed(1));
          u2Iv.posPct = (u2Iv.high - u2Iv.low) > 1e-6 ? Math.round(((u2Iv.last - u2Iv.low) / (u2Iv.high - u2Iv.low)) * 100) : 50;
        }
        let revTag = "Intraday Stabil", revCls = "neutral", revTxt = "", ivDirEur = "NEUT";
        if (u2Iv.rangeBps >= 5.0 && u2Iv.fromHighBps <= -4.0 && u2Iv.posPct <= 38) {
          revTag = "Intraday-Umschwung · Dovish (EUR ↑)";
          revCls = "strong";
          ivDirEur = "BULL";
          revTxt = `US02Y lief nach Spike auf ${u2Iv.high.toFixed(3)}% um ${u2Iv.fromHighBps.toFixed(1)} bp zurück auf ${u2Iv.last.toFixed(3)}% (Range ${u2Iv.rangeBps.toFixed(1)} bp) → dovisheres Intraday-Momentum (EUR/USD ↑).`;
        } else if (u2Iv.rangeBps >= 5.0 && u2Iv.fromLowBps >= 4.0 && u2Iv.posPct >= 62) {
          revTag = "Intraday-Umschwung · Hawkish (EUR ↓)";
          revCls = "weak";
          ivDirEur = "BEAR";
          revTxt = `US02Y zog vom Tagestief ${u2Iv.low.toFixed(3)}% um +${u2Iv.fromLowBps.toFixed(1)} bp hoch auf ${u2Iv.last.toFixed(3)}% (Range ${u2Iv.rangeBps.toFixed(1)} bp) → hawkisheres Intraday-Momentum (EUR/USD ↓).`;
        } else {
          revTxt = `US02Y Intraday-Spanne ${u2Iv.low.toFixed(3)}%–${u2Iv.high.toFixed(3)}% (${u2Iv.rangeBps.toFixed(1)} bp Swing · ${u2Iv.posPct}% der Range).`;
        }
        rt.intraday = {
          source: "CNBC Live 5M Intraday",
          updatedAt: hhmmss,
          us2y: u2Iv,
          de2y: d2Iv,
          us10y: u10Iv,
          dirEur: ivDirEur,
          reversalTag: revTag,
          reversalCls: revCls,
          reversalText: revTxt,
        };

        // Sync 3/3 deadband gate, 20D regime, and Swing vs Intraday conflict live
        if (rt.stats?.sofr3m && rt.stats?.spread2y && rt.stats?.zq) {
          const sSofr = rt.stats.sofr3m, sSp = rt.stats.spread2y, sZq = rt.stats.zq;
          const r20Bear = (sSp.d20Bps >= 5 ? 1 : 0) + (sSp.pos20Pct >= 68 ? 1 : 0) + ((sSofr.d20Bps <= -2.5 || sSofr.pos20Pct <= 32) ? 1 : 0) + (sZq.d20Bps <= -2.5 ? 1 : 0);
          const r20Bull = (sSp.d20Bps <= -5 ? 1 : 0) + (sSp.pos20Pct <= 32 ? 1 : 0) + ((sSofr.d20Bps >= 2.5 || sSofr.pos20Pct >= 68) ? 1 : 0) + (sZq.d20Bps >= 2.5 ? 1 : 0);
          const r20Dir = (r20Bear >= 2 && r20Bear > r20Bull) ? "BEAR" : ((r20Bull >= 2 && r20Bull > r20Bear) ? "BULL" : "NEUT");
          const r20Lbl = r20Dir === "BEAR"
            ? `20T-Regime: USD-Vorteil (Spread ${sSp.d20Bps >= 0 ? "+" : ""}${sSp.d20Bps.toFixed(1)} bp · ${sSp.pos20Pct}% Range)`
            : r20Dir === "BULL"
              ? `20T-Regime: EUR-Vorteil (Spread ${sSp.d20Bps >= 0 ? "+" : ""}${sSp.d20Bps.toFixed(1)} bp · ${sSp.pos20Pct}% Range)`
              : `20T-Regime: Range / Neutral (Spread ${sSp.d20Bps >= 0 ? "+" : ""}${sSp.d20Bps.toFixed(1)} bp · ${sSp.pos20Pct}% Range)`;

          const sigs = [sSofr.eurUsdSig5d, sSp.eurUsdSig5d, sZq.eurUsdSig5d];
          const bCnt = sigs.filter(x => x === "BULL").length;
          const rCnt = sigs.filter(x => x === "BEAR").length;
          const swingDir = bCnt >= 2 ? "BULL" : (rCnt >= 2 ? "BEAR" : "NEUT");
          const isCT = (swingDir === "BULL" && r20Dir === "BEAR") || (swingDir === "BEAR" && r20Dir === "BULL");
          const isConf = (bCnt === 3 && r20Dir === "BULL") || (rCnt === 3 && r20Dir === "BEAR");
          rt.regime20d = { dir: r20Dir, label: r20Lbl, isCounterTrend: isCT, isTrendConfluence: isConf, bullVotes5d: bCnt, bearVotes5d: rCnt };

          if (!rt.hasDifference) {
            if (bCnt === 3) {
              rt.status = isCT ? "PULLBACK_BULL" : "SYNC_BULL";
              rt.statusCls = isCT ? "neutral" : "strong";
              rt.headline = isCT ? `5T-Pullback (3/3 ↑) gegen 20T-USD-Regime` : `Swing-Bias · Synchron (3/3) · Alle 3 stützen EUR/USD ↑${isConf ? " · 5T+20T Trend-Konfluenz" : ""}`;
            } else if (rCnt === 3) {
              rt.status = isCT ? "PULLBACK_BEAR" : "SYNC_BEAR";
              rt.statusCls = isCT ? "neutral" : "weak";
              rt.headline = isCT ? `5T-Pullback (3/3 ↓) gegen 20T-EUR-Regime` : `Swing-Bias · Synchron (3/3) · Alle 3 drücken EUR/USD ↓${isConf ? " · 5T+20T Trend-Konfluenz" : ""}`;
            } else if (bCnt === 2) {
              rt.status = "PARTIAL_BULL";
              rt.statusCls = "neutral";
              rt.headline = `Teil-Signal (2/3 · Swing ↑) · 1 Bein neutral (Deadband)${isCT ? " · gegen 20T-USD-Regime!" : ""}`;
            } else if (rCnt === 2) {
              rt.status = "PARTIAL_BEAR";
              rt.statusCls = "neutral";
              rt.headline = `Teil-Signal (2/3 · Swing ↓) · 1 Bein neutral (Deadband)${isCT ? " · gegen 20T-EUR-Regime!" : ""}`;
            } else {
              rt.status = "SYNC_FLAT";
              rt.statusCls = "neutral";
              rt.headline = "Swing-Bias · Neutral / Seitwärts (Deadband)";
            }
          }

          const ivConf = (swingDir === "BULL" && ivDirEur === "BEAR") || (swingDir === "BEAR" && ivDirEur === "BULL");
          rt.horizonMeta = {
            swingLabel: "Swing-Bias (5T/20T · 2027-Futures)",
            intradayConflict: ivConf,
            timingNote: ivConf
              ? "⚠ Intraday-vs.-Swing-Konflikt: Akute 5M-US02Y-Bewegung läuft gegen den 5T-Swing-Bias der 2027-Futures — an News-Tagen nicht blind gegen das kurze Ende handeln!"
              : `Horizont-Trennung: ${rt.sr3Label || "SOFR3M"} & ${rt.zqLabel || "ZQ"} (2027) liefern den Swing-Bias (3–15T) · für Intraday-Timing an CPI-/NFP-Tagen die Live-5M-US02Y-Range nutzen.`,
          };
        }
      }
      renderRatesTrio();
    }

    // 2) Update FX-Desk Card 7 (US10Y - US02Y) & Card 8 (Macro Cycle) live
    const u210 = state.fxDesk?.realCurve?.us2s10s;
    if (u210 && us10Now !== null && us2Now !== null) {
      const spBps = Number(((us10Now - us2Now) * 100).toFixed(1));
      u210.legA = Number(us10Now.toFixed(3));
      u210.legB = Number(us2Now.toFixed(3));
      u210.bps = spBps;
      if (quotes["US10Y"] && quotes["US2Y"]) {
        const prevSp = (quotes["US10Y"].prev - quotes["US2Y"].prev) * 100;
        u210.d1Bps = Number((spBps - prevSp).toFixed(1));
      }
      if (state.fxDesk?.macroCycle?.signals) {
        state.fxDesk.macroCycle.signals.us2y = Number(us2Now.toFixed(2));
        state.fxDesk.macroCycle.signals.us10y = Number(us10Now.toFixed(2));
        state.fxDesk.macroCycle.signals.s2s10sBps = spBps;
      }
      renderFxDesk();
    }

    // 3) Update Market Pulse Yields summary live
    const yl = state.marketContext?.yields;
    if (yl) {
      if (us2Now !== null) yl.us2y = Number(us2Now.toFixed(2));
      if (de2Now !== null) yl.de2y = Number(de2Now.toFixed(2));
      if (us10Now !== null) yl.us10y = Number(us10Now.toFixed(2));
      if (de10Now !== null) yl.de10y = Number(de10Now.toFixed(2));
      if (typeof yl.us2y === "number" && typeof yl.de2y === "number") {
        yl.spread2y = Number((yl.us2y - yl.de2y).toFixed(2));
      }
      if (typeof renderMarketPulse === "function") renderMarketPulse();
    }

    if (badge) {
      badge.textContent = `● Intraday Live · ${hhmmss}`;
      badge.style.borderColor = "rgba(34,197,94,0.45)";
      badge.style.color = "#86efac";
    }
  } catch (err) {
    console.warn("[LiveIntradayYields]", err);
  } finally {
    _liveYieldsBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = "Live-Zinsen &#8635;";
    }
  }
}

function initLiveIntradayYields() {
  if (_liveYieldsBound) return;
  _liveYieldsBound = true;
  const btn = document.getElementById("btn-rt-live-refresh");
  if (btn) {
    btn.addEventListener("click", () => refreshLiveIntradayYields(true));
  }
  // Initial live intraday pull right after dashboard load + every 60s during the day
  setTimeout(() => refreshLiveIntradayYields(false), 1200);
  if (_liveYieldsTimer) clearInterval(_liveYieldsTimer);
  _liveYieldsTimer = setInterval(() => {
    if (!document.hidden && !scenarioMode) {
      refreshLiveIntradayYields(false);
    }
  }, 60000);
}

// ============================================================================
// PRO 2Y BOND YIELD CHART BOX (US 2Y & DE 2Y · LIVE OHLC INTRADAY + 5Y DAILY)
// ============================================================================
let ypcSym = "us2y";        // "us2y" | "de2y" | "compare" | "spread"
let ypcTf = "1Y";           // "5m" | "15m" | "30m" | "1H" | "4H" | "1M" | "3M" | "6M" | "1Y" | "2Y" | "5Y" | "MAX"
let ypcStyle = "candles";   // "candles" | "area" | "line"
let ypcShowSma20 = true;
let ypcShowSma50 = false;
let ypcShowHl52 = true;
let ypcChart = null;
let ypcResizeObs = null;
let ypcActiveSeries = [];
let ypcBarByKey = new Map();
let ypcSma20ByKey = new Map();
let ypcSma50ByKey = new Map();
let ypcLatestBars = [];
let ypcDailyRows = [];
let ypcLiveCache = {};      // { "5M": { us, de, ts }, "30M": ..., "1H": ... }
let ypcLiveQuote = null;    // { us, usChg, usTime, de, deChg, deTime }

function _ypcIsIntraday(tf) {
  return tf === "5m" || tf === "15m" || tf === "30m" || tf === "1H" || tf === "4H";
}

function _ypcFmtDeDate(iso) {
  if (!iso || String(iso).length < 10) return String(iso || "—");
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}.${m}.${y}`;
}

function _ypcFmtTimeKey(k) {
  if (typeof k === "number") {
    const dt = new Date(k * 1000);
    const dd = String(dt.getDate()).padStart(2, "0");
    const mm = String(dt.getMonth() + 1).padStart(2, "0");
    const hh = String(dt.getHours()).padStart(2, "0");
    const mi = String(dt.getMinutes()).padStart(2, "0");
    return `${dd}.${mm}.${dt.getFullYear()} ${hh}:${mi}`;
  }
  return _ypcFmtDeDate(k);
}

function _ypcComputeSma(points, period) {
  const out = [];
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    sum += points[i].value;
    if (i >= period) sum -= points[i - period].value;
    if (i >= period - 1) {
      out.push({ time: points[i].time, value: Number((sum / period).toFixed(4)) });
    }
  }
  return out;
}

function _ypcAggregateOhlc(bars, bucketSec) {
  if (!Array.isArray(bars) || !bars.length) return [];
  const buckets = new Map();
  for (const b of bars) {
    const t = Number(b[0]);
    const bk = Math.floor(t / bucketSec) * bucketSec;
    const prev = buckets.get(bk);
    if (!prev) {
      buckets.set(bk, [bk, b[1], b[2], b[3], b[4]]);
    } else {
      prev[2] = Math.max(prev[2], b[2]);
      prev[3] = Math.min(prev[3], b[3]);
      prev[4] = b[4];
    }
  }
  return Array.from(buckets.keys()).sort((a, b) => a - b).map(k => buckets.get(k));
}

function _ypcAlignSpreadBars(usBars, deBars) {
  if (!usBars.length || !deBars.length) return [];
  const usMap = new Map(usBars.map(b => [b[0], b]));
  const deMap = new Map(deBars.map(b => [b[0], b]));
  const allKeys = Array.from(new Set([...usMap.keys(), ...deMap.keys()])).sort((a, b) => (a > b ? 1 : a < b ? -1 : 0));
  const out = [];
  let lastU = null, lastD = null;
  for (const k of allKeys) {
    if (usMap.has(k)) lastU = usMap.get(k);
    if (deMap.has(k)) lastD = deMap.get(k);
    if (!lastU || !lastD) continue;
    const o = Number((lastU[1] - lastD[1]).toFixed(4));
    const c = Number((lastU[4] - lastD[4]).toFixed(4));
    const h = Number(Math.max(o, c, lastU[2] - lastD[3]).toFixed(4));
    const l = Number(Math.min(o, c, lastU[3] - lastD[2]).toFixed(4));
    out.push([k, o, h, l, c, lastU[4], lastD[4]]);
  }
  return out;
}

function _ypcUpdateCrosshairBar(timeKey) {
  const bar = document.getElementById("ypc-crosshair-bar");
  if (!bar) return;
  const b = (timeKey !== null && timeKey !== undefined && ypcBarByKey.get(timeKey))
    || (ypcLatestBars.length ? ypcLatestBars[ypcLatestBars.length - 1] : null);
  if (!b) {
    bar.innerHTML = `<span>Keine 2Y-Verlaufsdaten verfügbar.</span>`;
    return;
  }
  const tKey = b[0];
  const isLatest = ypcLatestBars.length && tKey === ypcLatestBars[ypcLatestBars.length - 1][0];
  const s20 = ypcSma20ByKey.get(tKey);
  const s50 = ypcSma50ByKey.get(tKey);

  if (ypcSym === "compare") {
    const usV = Number(b[5] ?? b[4]);
    const deV = Number(b[6] ?? b[4]);
    const spV = usV - deV;
    bar.innerHTML = `
      <span>Zeit: <strong>${escHtml(_ypcFmtTimeKey(tKey))}</strong>${isLatest ? ' <span style="color:var(--accent);">(Aktuell)</span>' : ""}</span>
      <span><span class="rt-swatch" style="display:inline-block; background:#f59e0b; margin-right:4px; vertical-align:middle;"></span>US 2Y: <strong style="color:#f59e0b;">${usV.toFixed(3)}%</strong></span>
      <span><span class="rt-swatch" style="display:inline-block; background:#3b82f6; margin-right:4px; vertical-align:middle;"></span>DE 2Y: <strong style="color:#60a5fa;">${deV.toFixed(3)}%</strong></span>
      <span>Spread (US&minus;DE): <strong>${spV >= 0 ? "+" : ""}${spV.toFixed(3)}%</strong> (${Math.round(spV * 100)} bps)</span>
    `;
    return;
  }

  const o = Number(b[1]), h = Number(b[2]), l = Number(b[3]), c = Number(b[4]);
  const chg = c - o;
  const col = chg >= 0 ? "var(--strong)" : "var(--weak)";
  const symLbl = ypcSym === "de2y" ? "DE 2Y" : ypcSym === "spread" ? "US−DE 2Y" : "US 2Y";
  bar.innerHTML = `
    <span>${escHtml(_ypcFmtTimeKey(tKey))}${isLatest ? ' <span style="color:var(--accent);">(Aktuell)</span>' : ""}</span>
    <span><strong>${symLbl}</strong></span>
    <span>O <strong>${o.toFixed(3)}%</strong></span>
    <span>H <strong style="color:var(--strong);">${h.toFixed(3)}%</strong></span>
    <span>L <strong style="color:var(--weak);">${l.toFixed(3)}%</strong></span>
    <span>C <strong style="color:${col};">${c.toFixed(3)}%</strong></span>
    ${ypcShowSma20 && typeof s20 === "number" ? `<span>SMA20 <strong style="color:#38bdf8;">${s20.toFixed(3)}%</strong></span>` : ""}
    ${ypcShowSma50 && typeof s50 === "number" ? `<span>SMA50 <strong style="color:#c084fc;">${s50.toFixed(3)}%</strong></span>` : ""}
  `;
}

function _ypcApplyTimeframeRange() {
  if (!ypcChart || !ypcLatestBars.length) return;
  const total = ypcLatestBars.length;
  if (_ypcIsIntraday(ypcTf)) {
    const wantIntra = { "5m": 120, "15m": 110, "30m": 100, "1H": 120, "4H": 90 }[ypcTf] || 110;
    if (total <= wantIntra) {
      ypcChart.timeScale().fitContent();
    } else {
      ypcChart.timeScale().setVisibleLogicalRange({ from: total - wantIntra, to: total + 4 });
    }
    return;
  }
  const barsMap = { "1M": 23, "3M": 66, "6M": 132, "1Y": 258, "2Y": 515, "5Y": 1265, "MAX": total };
  const want = barsMap[ypcTf] || 258;
  if (ypcTf === "MAX" || want >= total) {
    ypcChart.timeScale().fitContent();
  } else {
    ypcChart.timeScale().setVisibleLogicalRange({
      from: Math.max(0, total - want),
      to: total + 5
    });
  }
}

async function fetchYpcLiveCnbc(tf, force = false) {
  const badge = document.getElementById("ypc-live-badge");
  const liveBtn = document.getElementById("ypc-btn-live");
  const apiIv = (tf === "5m" || tf === "15m") ? "5M" : (tf === "30m" ? "30M" : "1H");
  const nowMs = Date.now();
  const cached = ypcLiveCache[apiIv];
  if (!force && cached && (nowMs - cached.ts) < 90000) {
    return true;
  }

  if (badge) badge.textContent = `Lade Live ${tf}…`;
  if (liveBtn) liveBtn.disabled = true;

  const fmtCnbcDate = (dt) => {
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dt.getUTCDate()).padStart(2, "0");
    return `${y}${m}${d}000000`;
  };
  const endDt = new Date(nowMs + 2 * 86400000);
  const lookbackDays = apiIv === "5M" ? 7 : apiIv === "30M" ? 16 : 45;
  const startDt = new Date(nowMs - lookbackDays * 86400000);
  const sStr = fmtCnbcDate(startDt);
  const eStr = fmtCnbcDate(endDt);

  const parseBars = (json) => {
    const raw = (json?.barData?.priceBars) || [];
    const byT = new Map();
    for (const b of raw) {
      const o = parseFloat(b.open), h = parseFloat(b.high), l = parseFloat(b.low), c = parseFloat(b.close);
      const ms = Number(b.tradeTimeinMills);
      if (!ms || [o, h, l, c].some(Number.isNaN)) continue;
      const sec = Math.floor(ms / 1000);
      byT.set(sec, [sec, Number(o.toFixed(4)), Number(h.toFixed(4)), Number(l.toFixed(4)), Number(c.toFixed(4))]);
    }
    return Array.from(byT.keys()).sort((a, b) => a - b).map(k => byT.get(k));
  };

  try {
    const [rUs, rDe, rQ] = await Promise.all([
      fetch(`https://ts-api.cnbc.com/harmony/app/bars/US2Y/${apiIv}/${sStr}/${eStr}/adjusted/EST5EDT.json`).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch(`https://ts-api.cnbc.com/harmony/app/bars/DE2Y-DE/${apiIv}/${sStr}/${eStr}/adjusted/EST5EDT.json`).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=US2Y|DE2Y-DE&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json").then(r => r.ok ? r.json() : null).catch(() => null)
    ]);

    const usBars = parseBars(rUs);
    const deBars = parseBars(rDe);
    if (usBars.length || deBars.length) {
      ypcLiveCache[apiIv] = { us: usBars, de: deBars, ts: Date.now() };
    }

    const qList = rQ?.FormattedQuoteResult?.FormattedQuote || [];
    if (qList.length) {
      const qUs = qList.find(q => q.symbol === "US2Y");
      const qDe = qList.find(q => q.symbol === "DE2Y-DE");
      const pNum = (s) => {
        const v = parseFloat(String(s || "").replace("%", "").replace("+", ""));
        return Number.isNaN(v) ? null : v;
      };
      ypcLiveQuote = {
        us: pNum(qUs?.last),
        usChg: pNum(qUs?.change),
        usTime: qUs?.last_timedate || "",
        de: pNum(qDe?.last),
        deChg: pNum(qDe?.change),
        deTime: qDe?.last_timedate || ""
      };
    }

    if (badge) {
      const tStr = new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
      badge.textContent = `● Live ${tStr} · CNBC OHLC`;
    }
    return true;
  } catch (_) {
    if (badge) badge.textContent = "Snapshot · OHLC";
    return false;
  } finally {
    if (liveBtn) liveBtn.disabled = false;
  }
}

function renderYieldsProChart() {
  const panel = document.getElementById("yields-pro-chart-panel");
  const titleEl = document.getElementById("ypc-title");
  const quoteEl = document.getElementById("ypc-quote-strip");
  const host = document.getElementById("ypc-chart-host");
  if (!panel || !quoteEl || !host) return;

  const y = state?.marketContext?.yields;
  const hl = y?.history2yLong || {};
  let dailyRows = Array.isArray(hl.rows) && hl.rows.length >= 10
    ? hl.rows
    : (Array.isArray(y?.history2y) ? y.history2y.map(p => [p.iso, Number(p.us), Number(p.de)]) : []);

  const byDate = new Map();
  for (const r of dailyRows) {
    if (!Array.isArray(r) || r.length < 3) continue;
    const iso = String(r[0] || "").slice(0, 10);
    const u = Number(r[1]), d = Number(r[2]);
    if (iso.length === 10 && !Number.isNaN(u) && !Number.isNaN(d)) byDate.set(iso, [iso, u, d]);
  }
  dailyRows = Array.from(byDate.keys()).sort().map(k => byDate.get(k));
  ypcDailyRows = dailyRows;

  // Dynamic Title
  const tfSuffix = _ypcIsIntraday(ypcTf) ? ` · Intraday ${ypcTf}` : ` · Tageschart (${ypcTf === "1Y" ? "1J" : ypcTf === "2Y" ? "2J" : ypcTf === "5Y" ? "5J" : ypcTf})`;
  const titles = {
    us2y: `United States 2-Year Note Yield (US02Y)${tfSuffix}`,
    de2y: `Germany 2-Year Bond Yield (DE02Y · Bund)${tfSuffix}`,
    compare: `US 2Y (US02Y) vs. Germany 2Y (DE02Y) · Direktvergleich${tfSuffix}`,
    spread: `2Y Renditespread · US 2Y minus DE 2Y (US02Y−DE02Y)${tfSuffix}`
  };
  if (titleEl) titleEl.textContent = titles[ypcSym] || titles.us2y;

  // Render TradingEconomics-style Quote & Period Stats Strip
  if (dailyRows.length >= 2) {
    const valFn = (r) => ypcSym === "de2y" ? r[2] : ypcSym === "spread" ? (r[1] - r[2]) : r[1];
    const vals = dailyRows.map(valFn);
    const n = vals.length;
    let nowV = vals[n - 1];
    let prevV = vals[n - 2];
    let d1 = nowV - prevV;
    let liveTimeNote = `Stand: ${_ypcFmtDeDate(dailyRows[n - 1][0])}`;

    if (ypcLiveQuote) {
      if (ypcSym === "us2y" && typeof ypcLiveQuote.us === "number") {
        nowV = ypcLiveQuote.us;
        if (typeof ypcLiveQuote.usChg === "number") d1 = ypcLiveQuote.usChg;
        if (ypcLiveQuote.usTime) liveTimeNote = `Live: ${ypcLiveQuote.usTime}`;
      } else if (ypcSym === "de2y" && typeof ypcLiveQuote.de === "number") {
        nowV = ypcLiveQuote.de;
        if (typeof ypcLiveQuote.deChg === "number") d1 = ypcLiveQuote.deChg;
        if (ypcLiveQuote.deTime) liveTimeNote = `Live: ${ypcLiveQuote.deTime}`;
      } else if (ypcSym === "spread" && typeof ypcLiveQuote.us === "number" && typeof ypcLiveQuote.de === "number") {
        nowV = ypcLiveQuote.us - ypcLiveQuote.de;
        d1 = (ypcLiveQuote.usChg || 0) - (ypcLiveQuote.deChg || 0);
        if (ypcLiveQuote.usTime) liveTimeNote = `Live: ${ypcLiveQuote.usTime}`;
      }
    }

    const d1Bps = Math.round(d1 * 100);
    const atBack = (k) => vals[Math.max(0, n - 1 - k)];
    const d5Bps = Math.round((nowV - atBack(5)) * 100);
    const d1mBps = Math.round((nowV - atBack(22)) * 100);
    const d6mBps = Math.round((nowV - atBack(126)) * 100);
    const d1yBps = Math.round((nowV - atBack(252)) * 100);
    const w52 = vals.slice(-Math.min(252, n));
    const hi52 = Math.max(...w52, nowV);
    const lo52 = Math.min(...w52, nowV);

    const fmtBp = (b) => {
      const col = b > 0 ? "var(--strong)" : b < 0 ? "var(--weak)" : "var(--text-secondary)";
      return `<strong style="color:${col};">${b >= 0 ? "+" : ""}${b} bps</strong>`;
    };
    const pillCls = d1Bps > 0 ? "up" : d1Bps < 0 ? "down" : "flat";
    const mainCol = ypcSym === "de2y" ? "#3b82f6" : ypcSym === "spread" ? "#16c784" : "#f59e0b";

    if (ypcSym === "compare") {
      const last = dailyRows[n - 1];
      const prev = dailyRows[n - 2];
      const usNow = (ypcLiveQuote && typeof ypcLiveQuote.us === "number") ? ypcLiveQuote.us : last[1];
      const deNow = (ypcLiveQuote && typeof ypcLiveQuote.de === "number") ? ypcLiveQuote.de : last[2];
      const uD1 = Math.round(((ypcLiveQuote && typeof ypcLiveQuote.usChg === "number") ? ypcLiveQuote.usChg : (usNow - prev[1])) * 100);
      const dD1 = Math.round(((ypcLiveQuote && typeof ypcLiveQuote.deChg === "number") ? ypcLiveQuote.deChg : (deNow - prev[2])) * 100);
      const spNow = Math.round((usNow - deNow) * 100);
      const sp1y = Math.round(((usNow - deNow) - (dailyRows[Math.max(0, n - 253)][1] - dailyRows[Math.max(0, n - 253)][2])) * 100);
      quoteEl.innerHTML = `
        <div class="ypc-quote-main mono">
          <span style="font-size:12px; color:#f59e0b; font-weight:700;">US 2Y</span>
          <span class="ypc-big-val" style="color:#f59e0b;">${usNow.toFixed(3)}%</span>
          <span class="ypc-delta-pill ${uD1 > 0 ? "up" : uD1 < 0 ? "down" : "flat"}">${uD1 >= 0 ? "+" : ""}${uD1} bps</span>
          <span style="font-size:12px; color:#60a5fa; font-weight:700; margin-left:8px;">DE 2Y</span>
          <span class="ypc-big-val" style="color:#3b82f6;">${deNow.toFixed(3)}%</span>
          <span class="ypc-delta-pill ${dD1 > 0 ? "up" : dD1 < 0 ? "down" : "flat"}">${dD1 >= 0 ? "+" : ""}${dD1} bps</span>
        </div>
        <div class="ypc-stats-grid mono">
          <div class="ypc-stat-item"><span>Spread (US&minus;DE)</span><strong>${spNow >= 0 ? "+" : ""}${spNow} bps</strong></div>
          <div class="ypc-stat-item"><span>Spread 1J &Delta;</span>${fmtBp(sp1y)}</div>
          <div class="ypc-stat-item"><span>Daten</span><strong>${n} Tage</strong></div>
        </div>
      `;
    } else {
      quoteEl.innerHTML = `
        <div class="ypc-quote-main mono">
          <span class="ypc-big-val" style="color:${mainCol};">${ypcSym === "spread" && nowV >= 0 ? "+" : ""}${nowV.toFixed(3)}%</span>
          <span class="ypc-delta-pill ${pillCls}">${d1 >= 0 ? "+" : ""}${d1.toFixed(3)}% (${d1Bps >= 0 ? "+" : ""}${d1Bps} bps)</span>
          <span style="font-size:11.5px; color:var(--text-muted);">${escHtml(liveTimeNote)}</span>
        </div>
        <div class="ypc-stats-grid mono">
          <div class="ypc-stat-item"><span>5T &Delta;</span>${fmtBp(d5Bps)}</div>
          <div class="ypc-stat-item"><span>1M &Delta;</span>${fmtBp(d1mBps)}</div>
          <div class="ypc-stat-item"><span>6M &Delta;</span>${fmtBp(d6mBps)}</div>
          <div class="ypc-stat-item"><span>1J &Delta;</span>${fmtBp(d1yBps)}</div>
          <div class="ypc-stat-item"><span>52W Hoch</span><strong>${hi52.toFixed(2)}%</strong></div>
          <div class="ypc-stat-item"><span>52W Tief</span><strong>${lo52.toFixed(2)}%</strong></div>
        </div>
      `;
    }
  } else {
    quoteEl.innerHTML = `<span style="font-size:12px; color:var(--text-muted);">Lade 2Y-Renditedaten…</span>`;
  }

  if (typeof LightweightCharts === "undefined") {
    host.innerHTML = `<div style="padding:24px; color:var(--text-muted); font-size:12px;">Interaktive Chart-Engine wird geladen…</div>`;
    return;
  }

  // Select OHLC series for current timeframe (Intraday vs Daily)
  const isIntra = _ypcIsIntraday(ypcTf);
  let usBars = [];
  let deBars = [];

  if (isIntra) {
    if (ypcTf === "5m") {
      usBars = ypcLiveCache["5M"]?.us || [];
      deBars = ypcLiveCache["5M"]?.de || [];
    } else if (ypcTf === "15m") {
      usBars = _ypcAggregateOhlc(ypcLiveCache["5M"]?.us || [], 900);
      deBars = _ypcAggregateOhlc(ypcLiveCache["5M"]?.de || [], 900);
    } else if (ypcTf === "30m") {
      usBars = ypcLiveCache["30M"]?.us || [];
      deBars = ypcLiveCache["30M"]?.de || [];
    } else if (ypcTf === "1H") {
      usBars = (ypcLiveCache["1H"]?.us && ypcLiveCache["1H"].us.length) ? ypcLiveCache["1H"].us : (hl.usOhlc1h || []);
      deBars = (ypcLiveCache["1H"]?.de && ypcLiveCache["1H"].de.length) ? ypcLiveCache["1H"].de : (hl.deOhlc1h || []);
    } else if (ypcTf === "4H") {
      const baseU = (ypcLiveCache["1H"]?.us && ypcLiveCache["1H"].us.length) ? ypcLiveCache["1H"].us : (hl.usOhlc1h || []);
      const baseD = (ypcLiveCache["1H"]?.de && ypcLiveCache["1H"].de.length) ? ypcLiveCache["1H"].de : (hl.deOhlc1h || []);
      usBars = _ypcAggregateOhlc(baseU, 14400);
      deBars = _ypcAggregateOhlc(baseD, 14400);
    }
  } else {
    usBars = (Array.isArray(hl.usOhlc1d) && hl.usOhlc1d.length >= 10)
      ? hl.usOhlc1d
      : dailyRows.map(r => [r[0], r[1], r[1], r[1], r[1]]);
    deBars = (Array.isArray(hl.deOhlc1d) && hl.deOhlc1d.length >= 10)
      ? hl.deOhlc1d
      : dailyRows.map(r => [r[0], r[2], r[2], r[2], r[2]]);
  }

  let activeBars = [];
  if (ypcSym === "us2y") activeBars = usBars;
  else if (ypcSym === "de2y") activeBars = deBars;
  else activeBars = _ypcAlignSpreadBars(usBars, deBars);

  if (!activeBars.length) {
    if (!ypcChart && isIntra) {
      host.innerHTML = `<div style="padding:36px; text-align:center; color:var(--text-muted); font-size:12.5px;">Lade Live ${escHtml(ypcTf)}-Kerzen für US 2Y &amp; DE 2Y…</div>`;
    }
    return;
  }

  // Create LightweightCharts instance once
  if (!ypcChart) {
    host.innerHTML = "";
    ypcChart = LightweightCharts.createChart(host, {
      width: host.clientWidth || 960,
      height: host.clientHeight || 410,
      ...getTvThemeOptions(),
      rightPriceScale: {
        borderVisible: true,
        scaleMargins: { top: 0.12, bottom: 0.12 }
      },
      timeScale: {
        borderVisible: true,
        timeVisible: isIntra,
        secondsVisible: false,
        rightOffset: 6
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true }
    });

    ypcChart.subscribeCrosshairMove((param) => {
      if (!param || param.time === undefined || param.time === null) {
        _ypcUpdateCrosshairBar(null);
        return;
      }
      const key = typeof param.time === "number"
        ? param.time
        : typeof param.time === "string"
          ? param.time
          : `${param.time.year}-${String(param.time.month).padStart(2, "0")}-${String(param.time.day).padStart(2, "0")}`;
      _ypcUpdateCrosshairBar(key);
    });

    if (typeof ResizeObserver !== "undefined") {
      ypcResizeObs = new ResizeObserver(() => {
        if (ypcChart && host.clientWidth > 0) {
          ypcChart.applyOptions({ width: host.clientWidth, height: host.clientHeight || 410 });
        }
      });
      ypcResizeObs.observe(host);
    }
  } else {
    ypcChart.applyOptions({ timeScale: { timeVisible: isIntra, secondsVisible: false } });
  }

  // Clear previous series cleanly
  for (const s of ypcActiveSeries) {
    try { ypcChart.removeSeries(s); } catch (_) {}
  }
  ypcActiveSeries = [];
  ypcLatestBars = activeBars;
  ypcBarByKey = new Map(activeBars.map(b => [b[0], b]));
  ypcSma20ByKey = new Map();
  ypcSma50ByKey = new Map();

  const pctFmt = { type: "custom", minMove: 0.001, formatter: (p) => `${Number(p).toFixed(3)}%` };

  if (ypcSym === "compare") {
    const usData = activeBars.map(b => ({ time: b[0], value: Number(b[5]) }));
    const deData = activeBars.map(b => ({ time: b[0], value: Number(b[6]) }));
    const sUs = ypcChart.addLineSeries({
      color: "#f59e0b",
      lineWidth: 2.3,
      title: "US 2Y",
      priceFormat: pctFmt
    });
    const sDe = ypcChart.addLineSeries({
      color: "#3b82f6",
      lineWidth: 2.3,
      title: "DE 2Y",
      priceFormat: pctFmt
    });
    sUs.setData(usData);
    sDe.setData(deData);
    ypcActiveSeries.push(sUs, sDe);
  } else {
    const lineCol = ypcSym === "de2y" ? "#3b82f6" : ypcSym === "spread" ? "#16c784" : "#f59e0b";
    const topFill = ypcSym === "de2y"
      ? "rgba(59, 130, 246, 0.30)"
      : ypcSym === "spread"
        ? "rgba(22, 199, 132, 0.28)"
        : "rgba(245, 158, 11, 0.30)";
    const botFill = ypcSym === "de2y"
      ? "rgba(59, 130, 246, 0.01)"
      : ypcSym === "spread"
        ? "rgba(22, 199, 132, 0.01)"
        : "rgba(245, 158, 11, 0.01)";
    const mainTitle = ypcSym === "de2y" ? "DE 2Y" : ypcSym === "spread" ? "US−DE 2Y" : "US 2Y";
    const closeData = activeBars.map(b => ({ time: b[0], value: Number(b[4]) }));
    const ohlcData = activeBars.map(b => ({ time: b[0], open: Number(b[1]), high: Number(b[2]), low: Number(b[3]), close: Number(b[4]) }));

    let mainSeries;
    if (ypcStyle === "candles") {
      mainSeries = ypcChart.addCandlestickSeries({
        upColor: "#16c784",
        downColor: "#ea3943",
        borderUpColor: "#16c784",
        borderDownColor: "#ea3943",
        wickUpColor: "#16c784",
        wickDownColor: "#ea3943",
        title: mainTitle,
        priceFormat: pctFmt
      });
      mainSeries.setData(ohlcData);
    } else if (ypcStyle === "area") {
      mainSeries = ypcChart.addAreaSeries({
        lineColor: lineCol,
        topColor: topFill,
        bottomColor: botFill,
        lineWidth: 2.2,
        title: mainTitle,
        priceFormat: pctFmt
      });
      mainSeries.setData(closeData);
    } else {
      mainSeries = ypcChart.addLineSeries({
        color: lineCol,
        lineWidth: 2.3,
        title: mainTitle,
        priceFormat: pctFmt
      });
      mainSeries.setData(closeData);
    }
    ypcActiveSeries.push(mainSeries);

    // 52W High / Low dashed lines (on daily) or Period High / Low (on intraday)
    if (ypcShowHl52 && activeBars.length >= 10) {
      const slice = isIntra ? activeBars : activeBars.slice(-Math.min(252, activeBars.length));
      const hiV = Math.max(...slice.map(b => Number(b[2])));
      const loV = Math.min(...slice.map(b => Number(b[3])));
      mainSeries.createPriceLine({
        price: hiV,
        color: "rgba(22, 199, 132, 0.65)",
        lineWidth: 1,
        lineStyle: LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true,
        title: isIntra ? "Range Hoch" : "52W Hoch"
      });
      mainSeries.createPriceLine({
        price: loV,
        color: "rgba(234, 57, 67, 0.65)",
        lineWidth: 1,
        lineStyle: LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true,
        title: isIntra ? "Range Tief" : "52W Tief"
      });
    }

    if (ypcSym === "spread") {
      mainSeries.createPriceLine({
        price: 0,
        color: "rgba(148, 163, 184, 0.45)",
        lineWidth: 1,
        lineStyle: LightweightCharts.LineStyle.Dotted,
        axisLabelVisible: false,
        title: "0.00%"
      });
    }

    // SMA 20 & SMA 50 overlays
    if (ypcShowSma20 && closeData.length >= 20) {
      const s20Data = _ypcComputeSma(closeData, 20);
      s20Data.forEach(p => ypcSma20ByKey.set(p.time, p.value));
      const s20 = ypcChart.addLineSeries({
        color: "#38bdf8",
        lineWidth: 1.5,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        priceFormat: pctFmt
      });
      s20.setData(s20Data);
      ypcActiveSeries.push(s20);
    }

    if (ypcShowSma50 && closeData.length >= 50) {
      const s50Data = _ypcComputeSma(closeData, 50);
      s50Data.forEach(p => ypcSma50ByKey.set(p.time, p.value));
      const s50 = ypcChart.addLineSeries({
        color: "#c084fc",
        lineWidth: 1.5,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        priceFormat: pctFmt
      });
      s50.setData(s50Data);
      ypcActiveSeries.push(s50);
    }
  }

  _ypcApplyTimeframeRange();
  _ypcUpdateCrosshairBar(null);

  if (!window._ypcAutoBooted) {
    window._ypcAutoBooted = true;
    fetchYpcLiveCnbc("1H", false).then((ok) => {
      if (ok) renderYieldsProChart();
    }).catch(() => {});
  }
}

async function refreshRatePathDirect() {
  if (!state || !state.ratePath) return false;
  let updatedAny = false;
  try {
    // 1. Live NY Fed SOFR & EFFR (CORS ACAO: *)
    const [sofrR, effrR] = await Promise.all([
      fetch("https://markets.newyorkfed.org/api/rates/secured/sofr/last/6.json").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("https://markets.newyorkfed.org/api/rates/unsecured/effr/last/6.json").then(r => r.ok ? r.json() : null).catch(() => null)
    ]);
    if (sofrR && Array.isArray(sofrR.refRates) && sofrR.refRates.length) {
      state.ratePath.overnight = state.ratePath.overnight || {};
      state.ratePath.overnight.sofr = Number(Number(sofrR.refRates[0].percentRate).toFixed(2));
      state.ratePath.overnight.sofrDate = sofrR.refRates[0].effectiveDate || "";
      updatedAny = true;
    }
    if (effrR && Array.isArray(effrR.refRates) && effrR.refRates.length) {
      state.ratePath.overnight = state.ratePath.overnight || {};
      state.ratePath.overnight.effr = Number(Number(effrR.refRates[0].percentRate).toFixed(2));
      updatedAny = true;
    }

    // 2. Live ECB AAA Short-End Curve (3M · 6M · 1Y · 2Y)
    const parseEcbCsvLast = (txt) => {
      const lines = String(txt || "").trim().split(/\r?\n/);
      if (lines.length < 2) return null;
      const hdr = lines[0].split(",");
      const vIdx = hdr.indexOf("OBS_VALUE");
      if (vIdx < 0) return null;
      const vals = lines.slice(1).map(l => parseFloat(l.split(",")[vIdx])).filter(v => Number.isFinite(v));
      if (!vals.length) return null;
      return { now: vals[vals.length - 1], prev5: vals[Math.max(0, vals.length - 6)] };
    };
    const ecbKeys = [["3M", "SR_3M"], ["6M", "SR_6M"], ["1Y", "SR_1Y"], ["2Y", "SR_2Y"]];
    await Promise.all(ecbKeys.map(async ([tenor, code]) => {
      try {
        const r = await fetch(`https://data-api.ecb.europa.eu/service/data/YC/B.U2.EUR.4F.G_N_A.SV_C_YM.${code}?format=csvdata&lastNObservations=10`);
        if (!r.ok) return;
        const parsed = parseEcbCsvLast(await r.text());
        if (!parsed) return;
        const row = (state.ratePath.shortCurve || []).find(x => x.tenor === tenor);
        if (row) {
          const ecbDfr = Number(state.centralBanks?.EUR?.depositRate || 2.5);
          row.eur = Number(parsed.now.toFixed(2));
          row.eurImpliedBps = Number(((row.eur - ecbDfr) * 100).toFixed(1));
          row.eurDelta5dBps = Number(((parsed.now - parsed.prev5) * 100).toFixed(1));
          row.spreadBps = Number(((row.eur - row.usd) * 100).toFixed(1));
          row.spreadDelta5dBps = Number((row.eurDelta5dBps - Number(row.usdDelta5dBps || 0)).toFixed(1));
          updatedAny = true;
        }
      } catch (_) {}
    }));
  } catch (_) {}

  if (updatedAny) {
    state.ratePath.updated = fmtNowDe();
    if (liveSnapshot) liveSnapshot.ratePath = JSON.parse(JSON.stringify(state.ratePath));
    renderRatePath();
    renderTradeCockpit();
    renderBestOfBriefing();
  }
  return updatedAny;
}

// ============================================================================
// EUR/USD SHORT-TERM FAIR VALUE (STFV · 90T-OLS)
// ============================================================================
function _buildStfvSvg(fv, liveSpot) {
  const hist = (fv && Array.isArray(fv.history)) ? fv.history : [];
  if (hist.length < 5) {
    return `<div style="padding:18px; color:var(--text-muted); font-size:12px;">Zu wenig Datenpunkte für die Verlaufskurve.</div>`;
  }
  const W = 540, H = 228;
  const padL = 46, padR = 54, padT = 18, padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const pts = hist.map((p, i) => ({
    ...p,
    spotVal: (i === hist.length - 1 && liveSpot > 0.5) ? liveSpot : Number(p.spot)
  }));

  const allVals = pts.flatMap(p => [p.spotVal, Number(p.fv), Number(p.upper), Number(p.lower)]);
  let minV = Math.min(...allVals);
  let maxV = Math.max(...allVals);
  const span = Math.max(0.015, maxV - minV);
  minV -= span * 0.08;
  maxV += span * 0.08;

  const xOf = (i) => padL + (i / Math.max(1, pts.length - 1)) * plotW;
  const yOf = (v) => padT + plotH - ((v - minV) / Math.max(0.0001, maxV - minV)) * plotH;

  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;

  // Horizontal grid lines (4 ticks)
  for (let i = 0; i <= 3; i++) {
    const v = minV + ((maxV - minV) * i) / 3;
    const y = yOf(v).toFixed(1);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-width="1" />`;
    svg += `<text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" font-size="9.5" font-family="var(--font-mono)" fill="var(--text-muted)">${v.toFixed(4)}</text>`;
  }

  // X-axis date ticks (5 evenly spaced)
  for (let i = 0; i <= 4; i++) {
    const idx = Math.round(((pts.length - 1) * i) / 4);
    svg += `<text x="${xOf(idx).toFixed(1)}" y="${H - 7}" text-anchor="middle" font-size="9.5" font-family="var(--font-mono)" fill="var(--text-muted)">${escHtml(pts[idx].d)}</text>`;
  }

  // Shaded ±1.5σ Fair Value band polygon
  const topEdge = pts.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.upper).toFixed(1)}`).join(" ");
  const botEdge = pts.slice().reverse().map((p, revI) => {
    const i = pts.length - 1 - revI;
    return `${xOf(i).toFixed(1)},${yOf(p.lower).toFixed(1)}`;
  }).join(" ");
  svg += `<polygon points="${topEdge} ${botEdge}" fill="var(--accent)" opacity="0.11" />`;
  svg += `<polyline fill="none" stroke="var(--accent)" stroke-width="0.9" stroke-dasharray="2 3" opacity="0.38" points="${topEdge}" />`;
  svg += `<polyline fill="none" stroke="var(--accent)" stroke-width="0.9" stroke-dasharray="2 3" opacity="0.38" points="${pts.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.lower).toFixed(1)}`).join(" ")}" />`;

  // Fair Value line (dashed accent)
  const fvLine = pts.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.fv).toFixed(1)}`).join(" ");
  svg += `<polyline fill="none" stroke="var(--accent)" stroke-width="2" stroke-dasharray="5 3" stroke-linecap="round" points="${fvLine}" />`;

  // Spot line (solid crisp)
  const spotLine = pts.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.spotVal).toFixed(1)}`).join(" ");
  svg += `<polyline fill="none" stroke="var(--text)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${spotLine}" />`;

  // Interactive hover markers every ~5th point + final point
  pts.forEach((p, i) => {
    if (i % 5 !== 0 && i !== pts.length - 1) return;
    const isLast = i === pts.length - 1;
    const cx = xOf(i).toFixed(1);
    const cy = yOf(p.spotVal).toFixed(1);
    const dp = ((p.spotVal - p.fv) * 10000).toFixed(0);
    svg += `<circle cx="${cx}" cy="${cy}" r="${isLast ? 3.8 : 2.3}" fill="${isLast ? "var(--text)" : "var(--bg-elevated)"}" stroke="var(--text)" stroke-width="1.6"><title>${p.d} · Spot ${p.spotVal.toFixed(4)} vs. FV ${Number(p.fv).toFixed(4)} (${Number(dp) >= 0 ? "+" : ""}${dp}p · Z ${Number(p.z) >= 0 ? "+" : ""}${Number(p.z).toFixed(2)}σ)</title></circle>`;
  });

  // Right-side end labels (avoid overlap)
  const lastP = pts[pts.length - 1];
  let yFv = yOf(lastP.fv) + 3.5;
  let ySp = yOf(lastP.spotVal) + 3.5;
  if (Math.abs(yFv - ySp) < 12) {
    if (ySp > yFv) ySp = yFv + 12;
    else yFv = ySp + 12;
  }
  svg += `<text x="${W - padR + 5}" y="${yFv.toFixed(1)}" font-size="10" font-weight="700" font-family="var(--font-mono)" fill="var(--accent)">${Number(lastP.fv).toFixed(4)}</text>`;
  svg += `<text x="${W - padR + 5}" y="${ySp.toFixed(1)}" font-size="10" font-weight="700" font-family="var(--font-mono)" fill="var(--text)">${lastP.spotVal.toFixed(4)}</text>`;

  svg += `</svg>`;
  return svg;
}

function renderStfv() {
  const pill = document.getElementById("stfv-val-pill");
  const updEl = document.getElementById("stfv-updated-badge");
  const hintEl = document.getElementById("stfv-action-hint");
  const kpiEl = document.getElementById("stfv-kpi-grid");
  const svgEl = document.getElementById("stfv-chart-svg");
  const drvEl = document.getElementById("stfv-drivers-list");
  const metaEl = document.getElementById("stfv-meta-tag");
  if (!kpiEl || !drvEl) return;

  const fv = state && state.fairValue;
  if (!fv || typeof fv.fairValue !== "number") {
    if (hintEl) hintEl.textContent = "Short-Term Fair Value wird berechnet… Klicke bei Bedarf auf „Fair Value aktualisieren“.";
    kpiEl.innerHTML = "";
    if (svgEl) svgEl.innerHTML = "";
    drvEl.innerHTML = "";
    return;
  }

  // Always recalculate deviation live against current spot rate
  const liveSpot = Number(state.meta?.spotRate || fv.spot || 0);
  const fvVal = Number(fv.fairValue);
  const sigmaVal = Number(fv.sigmaPips || 0) / 10000;
  const diffPips = liveSpot > 0.5 ? (liveSpot - fvVal) * 10000 : Number(fv.diffPips || 0);
  const diffPct = (liveSpot > 0.5 && fvVal > 0) ? ((liveSpot - fvVal) / fvVal) * 100 : Number(fv.diffPct || 0);
  const zScore = (sigmaVal > 0 && liveSpot > 0.5) ? (liveSpot - fvVal) / sigmaVal : Number(fv.zScore || 0);
  const r2 = Number(fv.r2 || 0);

  let valLabel = "FAIR BEWERTET", valCls = "neutral";
  if (zScore <= -1.5) { valLabel = "STARK UNTERBEWERTET"; valCls = "strong"; }
  else if (zScore <= -0.8) { valLabel = "LEICHT UNTERBEWERTET"; valCls = "strong"; }
  else if (zScore >= 1.5) { valLabel = "STARK ÜBERBEWERTET"; valCls = "weak"; }
  else if (zScore >= 0.8) { valLabel = "LEICHT ÜBERBEWERTET"; valCls = "weak"; }

  if (pill) {
    pill.className = `status-pill ${valCls}`;
    pill.innerHTML = `<span class="status-dot"></span>${valLabel} (${zScore >= 0 ? "+" : ""}${zScore.toFixed(2)}σ)`;
  }
  if (updEl) updEl.textContent = `Stand: ${fv.updated || "Aktuell"}`;
  if (metaEl) metaEl.textContent = `${fv.windowDays || 90}T · ${fv.us2ySource || "2Y"}`;

  let liveHint = fv.actionHint || "";
  if (r2 < 0.40) {
    liveHint = `Geringe Modellgüte (R² ${r2.toFixed(2)}) — Regime-Wechsel/Sonderfaktoren dominieren. Fair Value nur als Hintergrund nutzen, Chart-Technik priorisieren.`;
  } else if (zScore <= -1.5) {
    liveHint = `EUR/USD handelt ${Math.abs(diffPips).toFixed(0)} Pips (${zScore.toFixed(2)}σ) unter dem Fair Value (${fvVal.toFixed(4)}) — Short-Chasen vermeiden! Auf SSL-Turtle-Soup oder Bullish-SMT-Reversal achten.`;
  } else if (zScore >= 1.5) {
    liveHint = `EUR/USD handelt +${diffPips.toFixed(0)} Pips (+${zScore.toFixed(2)}σ) über dem Fair Value (${fvVal.toFixed(4)}) — Long-Chasen vermeiden! Auf BSL-Sweep oder Bearish-Reversal achten.`;
  }
  if (hintEl) hintEl.textContent = liveHint;

  const diffCol = zScore <= -0.8 ? "var(--strong)" : zScore >= 0.8 ? "var(--weak)" : "var(--text)";
  const r2Col = r2 >= 0.60 ? "var(--strong)" : r2 >= 0.40 ? "var(--neutral)" : "var(--weak)";

  kpiEl.innerHTML = `
    <div class="rp-kpi">
      <div class="rp-kpi-label">Theoretischer Fair Value (STFV)</div>
      <div class="rp-kpi-val mono" style="color:var(--accent);">${fvVal.toFixed(4)}</div>
      <div class="rp-kpi-sub mono">Live-Spot: <strong>${liveSpot.toFixed(4)}</strong></div>
    </div>
    <div class="rp-kpi">
      <div class="rp-kpi-label">Abweichung (Spot − Fair Value)</div>
      <div class="rp-kpi-val mono" style="color:${diffCol};">${diffPips >= 0 ? "+" : ""}${diffPips.toFixed(0)} Pips <span style="font-size:12px; font-weight:600;">(${diffPct >= 0 ? "+" : ""}${diffPct.toFixed(2)}%)</span></div>
      <div class="rp-kpi-sub mono">${diffPips < -30 ? "Abschlag → Mean-Reversion ↑ Risiko" : diffPips > 30 ? "Aufschlag → Rücksetzer ↓ Risiko" : "Nahe am fundamentalen Gleichgewicht"}</div>
    </div>
    <div class="rp-kpi">
      <div class="rp-kpi-label">Z-Score (&sigma;) &amp; &plusmn;1,5&sigma;-Band</div>
      <div class="rp-kpi-val mono" style="color:${diffCol};">${zScore >= 0 ? "+" : ""}${zScore.toFixed(2)}&sigma; <span style="font-size:11.5px; font-weight:500; color:var(--text-muted);">(1&sigma; = ${Number(fv.sigmaPips || 0).toFixed(0)}p)</span></div>
      <div class="rp-kpi-sub mono">Band: <strong>${Number(fv.bandLower15 || 0).toFixed(4)} – ${Number(fv.bandUpper15 || 0).toFixed(4)}</strong></div>
    </div>
    <div class="rp-kpi">
      <div class="rp-kpi-label">Modellgüte (R&sup2; · 90T-OLS)</div>
      <div class="rp-kpi-val mono" style="color:${r2Col};">${(r2 * 100).toFixed(1)}% <span style="font-size:12px; font-weight:600;">(${escHtml(fv.r2Quality || "—")})</span></div>
      <div class="rp-kpi-sub mono">${r2 >= 0.60 ? "Hohe Erklärungskraft — verlässlicher Filter" : r2 >= 0.40 ? "Solide — mit Chart kombinieren" : "Niedrig — Technik klar priorisieren"}</div>
    </div>
  `;

  // Render collapsible 6-day history of all 4 STFV KPIs
  const histSumEl = document.getElementById("stfv-history-summary");
  const histTblEl = document.getElementById("stfv-history-table");
  if (histTblEl) {
    const raw6 = Array.isArray(fv.last6Days) && fv.last6Days.length
      ? fv.last6Days.slice(-6)
      : (Array.isArray(fv.history) ? fv.history.slice(-6) : []);
    if (raw6.length) {
      const chrono = raw6.map((row, idx) => {
        const isLatest = idx === raw6.length - 1;
        const rFv = isLatest ? fvVal : Number(row.fv || 0);
        const rSpot = isLatest && liveSpot > 0.5 ? liveSpot : Number(row.spot || 0);
        const rDiffPips = isLatest ? diffPips : (typeof row.diffPips === "number" ? row.diffPips : (rSpot - rFv) * 10000);
        const rDiffPct = isLatest ? diffPct : (typeof row.diffPct === "number" ? row.diffPct : (rFv > 0 ? ((rSpot - rFv) / rFv) * 100 : 0));
        const rZ = isLatest ? zScore : Number(row.z || 0);
        const rSig = isLatest ? Number(fv.sigmaPips || 0) : Number(row.sigmaPips || fv.sigmaPips || 0);
        const rLow = isLatest ? Number(fv.bandLower15 || row.lower || 0) : Number(row.lower || 0);
        const rHigh = isLatest ? Number(fv.bandUpper15 || row.upper || 0) : Number(row.upper || 0);
        const rR2 = isLatest ? r2 : (typeof row.r2 === "number" ? row.r2 : r2);
        const rR2Q = rR2 >= 0.60 ? "Hoch" : rR2 >= 0.40 ? "Mittel" : "Niedrig";
        return {
          d: row.d || "—",
          isLatest,
          fv: rFv,
          spot: rSpot,
          diffPips: rDiffPips,
          diffPct: rDiffPct,
          z: rZ,
          sigmaPips: rSig,
          lower: rLow,
          upper: rHigh,
          r2: rR2,
          r2Quality: rR2Q,
          dFvPips: null,
        };
      });
      for (let i = 1; i < chrono.length; i++) {
        chrono[i].dFvPips = (chrono[i].fv - chrono[i - 1].fv) * 10000;
      }

      if (histSumEl && chrono.length >= 2) {
        const first = chrono[0];
        const latest = chrono[chrono.length - 1];
        const fvDelta = (latest.fv - first.fv) * 10000;
        const fvDeltaCol = fvDelta >= 0 ? "var(--strong)" : "var(--weak)";
        histSumEl.innerHTML =
          `<strong>${chrono.length}T-Trend (${escHtml(first.d)} &rarr; ${escHtml(latest.d)}):</strong> ` +
          `Fair Value <strong>${first.fv.toFixed(4)} &rarr; ${latest.fv.toFixed(4)}</strong> ` +
          `(<span style="color:${fvDeltaCol}; font-weight:700;">${fvDelta >= 0 ? "+" : ""}${fvDelta.toFixed(0)} Pips</span>) &middot; ` +
          `Abweichung <strong>${first.diffPips >= 0 ? "+" : ""}${first.diffPips.toFixed(0)}p &rarr; ${latest.diffPips >= 0 ? "+" : ""}${latest.diffPips.toFixed(0)}p</strong> &middot; ` +
          `Z-Score <strong>${first.z >= 0 ? "+" : ""}${first.z.toFixed(2)}&sigma; &rarr; ${latest.z >= 0 ? "+" : ""}${latest.z.toFixed(2)}&sigma;</strong> &middot; ` +
          `R&sup2; <strong>${(first.r2 * 100).toFixed(1)}% &rarr; ${(latest.r2 * 100).toFixed(1)}%</strong>`;
      } else if (histSumEl) {
        histSumEl.textContent = "Rollierende 90-Tage-OLS-Werte je Handelstag (neuester Tag oben).";
      }

      const descRows = chrono.slice().reverse();
      histTblEl.innerHTML = `
        <table class="rp-mini-tbl mono" style="width:100%;">
          <thead>
            <tr>
              <th>Datum</th>
              <th>Fair Value (STFV)</th>
              <th>Spot</th>
              <th>Abweichung</th>
              <th>Z-Score &amp; &plusmn;1,5&sigma;-Band</th>
              <th>Modellgüte (R&sup2;)</th>
              <th>Bewertung</th>
            </tr>
          </thead>
          <tbody>
            ${descRows.map(r => {
              const dCol = r.z <= -0.8 ? "var(--strong)" : r.z >= 0.8 ? "var(--weak)" : "var(--text)";
              const qCol = r.r2 >= 0.60 ? "var(--strong)" : r.r2 >= 0.40 ? "var(--neutral)" : "var(--weak)";
              const dFvStr = r.dFvPips === null
                ? ""
                : ` <span style="font-size:10.5px; color:${r.dFvPips >= 0 ? "var(--strong)" : "var(--weak)"};">(${r.dFvPips >= 0 ? "+" : ""}${r.dFvPips.toFixed(0)}p)</span>`;
              let tagTxt = "FAIR", tagCol = "var(--text-muted)";
              if (r.z <= -1.5) { tagTxt = "STARK UNTERBEW."; tagCol = "var(--strong)"; }
              else if (r.z <= -0.8) { tagTxt = "UNTERBEWERTET"; tagCol = "var(--strong)"; }
              else if (r.z >= 1.5) { tagTxt = "STARK ÜBERBEW."; tagCol = "var(--weak)"; }
              else if (r.z >= 0.8) { tagTxt = "ÜBERBEWERTET"; tagCol = "var(--weak)"; }
              return `
                <tr${r.isLatest ? ' style="background:rgba(56,189,248,0.06);"' : ""}>
                  <td><strong>${escHtml(r.d)}</strong>${r.isLatest ? ' <span style="font-size:10px; color:var(--accent); font-weight:700;">Live</span>' : ""}</td>
                  <td><strong style="color:var(--accent);">${r.fv.toFixed(4)}</strong>${dFvStr}</td>
                  <td>${r.spot.toFixed(4)}</td>
                  <td style="color:${dCol}; font-weight:700;">${r.diffPips >= 0 ? "+" : ""}${r.diffPips.toFixed(0)} Pips <span style="font-weight:500; opacity:0.85;">(${r.diffPct >= 0 ? "+" : ""}${r.diffPct.toFixed(2)}%)</span></td>
                  <td><strong style="color:${dCol};">${r.z >= 0 ? "+" : ""}${r.z.toFixed(2)}&sigma;</strong> <span style="font-size:10.5px; color:var(--text-muted);">(${r.lower.toFixed(4)}–${r.upper.toFixed(4)})</span></td>
                  <td style="color:${qCol}; font-weight:700;">${(r.r2 * 100).toFixed(1)}% <span style="font-weight:500; font-size:10.5px;">(${escHtml(r.r2Quality)})</span></td>
                  <td style="color:${tagCol}; font-weight:700; font-size:10.5px;">${tagTxt}</td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      `;
    } else {
      if (histSumEl) histSumEl.textContent = "Noch keine historischen Daten verfügbar — bitte „Fair Value aktualisieren“ klicken.";
      histTblEl.innerHTML = "";
    }
  }

  if (svgEl) {
    svgEl.innerHTML = _buildStfvSvg(fv, liveSpot);
  }

  const drivers = fv.drivers || [];
  drvEl.innerHTML = drivers.map(d => {
    const bp = Number(d.betaPips || 0);
    const w = Math.max(4, Math.min(100, Number(d.weightPct || 0)));
    const col = bp >= 0 ? "var(--strong)" : "var(--weak)";
    return `
      <div class="stfv-driver-row">
        <div class="stfv-driver-top">
          <strong>${escHtml(d.name)}</strong>
          <span class="mono" style="font-weight:700; color:${col};">${bp >= 0 ? "+" : ""}${bp.toFixed(0)} Pips / +1&sigma; <span style="color:var(--text-muted); font-weight:500;">(${w.toFixed(0)}%)</span></span>
        </div>
        <div class="bar-track" style="height:5px;"><div class="bar-fill" style="width:${w}%; background:${col};"></div></div>
        <div class="stfv-driver-meta mono">
          <span>Stand: <strong>${escHtml(d.current)}</strong> · ${escHtml(d.delta5d)}</span>
          <span>${escHtml(d.effect)}</span>
        </div>
      </div>
    `;
  }).join("");
}

// ============================================================================
// EUR/USD BEST-OF 3-DAY BRIEFING BOX (GESTERN · HEUTE · MORGEN)
// ============================================================================
function _berlinDateInfo(dateObj) {
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Berlin",
      weekday: "short", year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(d);
    const mp = {};
    parts.forEach(p => { mp[p.type] = p.value; });
    const wdMap = { Mon: "Mo", Tue: "Di", Wed: "Mi", Thu: "Do", Fri: "Fr", Sat: "Sa", Sun: "So" };
    const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const iso = `${mp.year}-${mp.month}-${mp.day}`;
    const shortDe = `${mp.day}.${mp.month}.`;
    const wdDe = wdMap[mp.weekday] || mp.weekday || "";
    return { iso, shortDe, label: `${wdDe} ${shortDe}`, dow: dowMap[mp.weekday] ?? d.getDay() };
  } catch (_) {
    const pad = (n) => String(n).padStart(2, "0");
    const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const shortDe = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.`;
    return { iso, shortDe, label: shortDe, dow: d.getDay() };
  }
}

function _shiftBerlinDay(isoStr, deltaDays) {
  const [y, m, d] = isoStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return _berlinDateInfo(dt);
}

function _parseMacroNum(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s || s === "—" || s === "-" || s.toLowerCase() === "n/a") return null;
  const m = s.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  if (!m) return null;
  let val = parseFloat(m[0]);
  if (/[kK]\b/.test(s)) val *= 1e3;
  else if (/[mM]\b/.test(s)) val *= 1e6;
  else if (/[bB]\b/.test(s)) val *= 1e9;
  return Number.isFinite(val) ? val : null;
}

function _evalCalendarEventImpact(ev, isPast) {
  const title = String(ev.title || "");
  const ccy = String(ev.ccy || "").toUpperCase();
  const low = title.toLowerCase();
  const isInverse = /unemployment|jobless|claims|arbeitslos|layoff|cuts/.test(low);
  const isSpeech = /speaks|speech|press conference|testifies|minutes|statement|meeting|symposium/.test(low);

  const act = _parseMacroNum(ev.actual);
  const fc = _parseMacroNum(ev.forecast);
  const prev = _parseMacroNum(ev.previous);

  if (isPast && act !== null && (fc !== null || prev !== null)) {
    const ref = fc !== null ? fc : prev;
    const refLbl = fc !== null ? "Prog." : "Vorh.";
    const diff = act - ref;
    const tol = Math.max(0.0001, Math.abs(ref) * 0.015);
    if (Math.abs(diff) <= tol) {
      return {
        cls: "neut",
        pillCls: "neutral",
        tag: "Neutral →",
        note: `Ist ${ev.actual} im Rahmen (${refLbl} ${fc !== null ? ev.forecast : ev.previous}) — kaum Richtungs-Impuls.`
      };
    }
    const ccyBull = isInverse ? (diff < 0) : (diff > 0);
    const eurUsdBull = ccy === "EUR" ? ccyBull : ccy === "USD" ? !ccyBull : null;
    const dirVerb = diff > 0 ? "über" : "unter";
    if (eurUsdBull === true) {
      return {
        cls: "bull",
        pillCls: "strong",
        tag: "EUR/USD ↑",
        note: `Ist ${ev.actual} ${dirVerb} ${refLbl} (${fc !== null ? ev.forecast : ev.previous}) → ${ccy === "EUR" ? "EUR gestärkt" : "USD geschwächt"}.`
      };
    }
    if (eurUsdBull === false) {
      return {
        cls: "bear",
        pillCls: "weak",
        tag: "EUR/USD ↓",
        note: `Ist ${ev.actual} ${dirVerb} ${refLbl} (${fc !== null ? ev.forecast : ev.previous}) → ${ccy === "USD" ? "USD gestärkt" : "EUR geschwächt"}.`
      };
    }
  }

  if (isSpeech) {
    const se = (isPast && ev.speechEval && typeof ev.speechEval === "object") ? ev.speechEval : null;
    if (se) {
      const cls = se.dir === "BULL" ? "bull" : se.dir === "BEAR" ? "bear" : "neut";
      const pillCls = se.dir === "BULL" ? "strong" : se.dir === "BEAR" ? "weak" : "neutral";
      const parts = [];
      if (se.tone) parts.push(se.tone);
      if (se.reactionText) parts.push(se.reactionText);
      return {
        cls,
        pillCls,
        tag: se.label || (se.dir === "BULL" ? "EUR/USD ↑" : se.dir === "BEAR" ? "EUR/USD ↓" : "Neutral"),
        note: parts.join(" · ") || "Aussagen ausgewertet",
        speechSummary: se.summary || "",
        speechSource: se.source || "",
        speechUrl: se.url || ""
      };
    }
    return {
      cls: "neut",
      pillCls: "neutral",
      tag: `${ccy} Rhetorik`,
      note: ccy === "USD"
        ? "Hawkish Fed → USD ↑ (EUR/USD ↓) · Dovish → EUR/USD ↑."
        : "Hawkish EZB → EUR ↑ (EUR/USD ↑) · Dovish → EUR/USD ↓."
    };
  }

  // Forward-looking or past without numeric Actual
  const fcTxt = ev.forecast && ev.forecast !== "—" ? `Prog. ${ev.forecast}` : (ev.previous && ev.previous !== "—" ? `Vorh. ${ev.previous}` : "");
  const rule = ccy === "USD"
    ? (isInverse ? "Höher als Prog. → USD ↓ (EUR/USD ↑)" : "Stärker als Prog. → USD ↑ (EUR/USD ↓)")
    : (isInverse ? "Höher als Prog. → EUR ↓ (EUR/USD ↓)" : "Stärker als Prog. → EUR ↑ (EUR/USD ↑)");
  return {
    cls: "neut",
    pillCls: "neutral",
    tag: ev.impact === "High" ? "High Vola" : "Watch",
    note: fcTxt ? `${fcTxt} · ${rule}` : rule
  };
}

function _topBankProbLabel(cbObj) {
  if (!cbObj || !cbObj.probabilities) return "";
  const p = cbObj.probabilities;
  const arr = [
    ["Hike", Number(p.hike || 0)],
    ["Hold", Number(p.hold || 0)],
    ["Cut", Number(p.cut || 0)]
  ].sort((a, b) => b[1] - a[1]);
  return `${arr[0][0]} ${Math.round(arr[0][1])}%`;
}

function renderBestOfBriefing() {
  const yEl = document.getElementById("bestof-yesterday");
  const tEl = document.getElementById("bestof-today");
  const mEl = document.getElementById("bestof-tomorrow");
  const rangeEl = document.getElementById("bestof-date-range");
  if (!yEl || !tEl || !mEl || !state) return;

  const nowMs = Date.now();
  const todayInfo = _berlinDateInfo(new Date(nowMs));
  let yestInfo = _shiftBerlinDay(todayInfo.iso, -1);
  let tomInfo = _shiftBerlinDay(todayInfo.iso, +1);

  // On Monday, yesterday (Sunday) has no FX session — step back to Friday if Sunday has no events
  const calAll = (state.calendar || []).map(ev => {
    const ms = ev.sortKey ? Date.parse(ev.sortKey) : NaN;
    const iso = Number.isFinite(ms) ? _berlinDateInfo(new Date(ms)).iso : "";
    const isPast = Number.isFinite(ms) ? (ms < nowMs) : false;
    return { ...ev, _ms: ms, _iso: iso, _isPast: isPast };
  });

  if (yestInfo.dow === 0 || yestInfo.dow === 6) {
    const hasWeekendEv = calAll.some(ev => ev._iso === yestInfo.iso && (ev.impact === "High" || ev.impact === "Medium"));
    if (!hasWeekendEv) {
      yestInfo = _shiftBerlinDay(todayInfo.iso, yestInfo.dow === 0 ? -2 : -1);
    }
  }
  if (tomInfo.dow === 6 || tomInfo.dow === 0) {
    tomInfo = _shiftBerlinDay(todayInfo.iso, tomInfo.dow === 6 ? +2 : +1);
  }

  // If tomorrow has no High/Medium events in this week's calendar, check next upcoming trading day with events
  const impRank = (imp) => imp === "High" ? 3 : imp === "Medium" ? 2 : 1;
  let tomDayLabel = `Morgen · ${tomInfo.label}`;
  let tomCal = calAll.filter(ev => ev._iso === tomInfo.iso).sort((a, b) => impRank(b.impact) - impRank(a.impact) || (a._ms || 0) - (b._ms || 0));
  if (!tomCal.length) {
    const nextFuture = calAll.find(ev => ev._iso > todayInfo.iso && (ev.impact === "High" || ev.impact === "Medium"))
      || calAll.find(ev => ev._iso > todayInfo.iso);
    if (nextFuture && nextFuture._iso) {
      tomInfo = _berlinDateInfo(new Date(nextFuture._ms));
      tomDayLabel = `Nächster Fokus · ${tomInfo.label}`;
      tomCal = calAll.filter(ev => ev._iso === tomInfo.iso).sort((a, b) => impRank(b.impact) - impRank(a.impact) || (a._ms || 0) - (b._ms || 0));
    }
  }

  if (rangeEl) {
    rangeEl.textContent = `${yestInfo.shortDe} · ${todayInfo.shortDe} · ${tomInfo.shortDe}`;
  }

  // Partition news tracker items by Berlin day
  const ntItems = (state.newsTracker && Array.isArray(state.newsTracker.items)) ? state.newsTracker.items : [];
  const newsByDay = (iso) => ntItems.filter(it => {
    const ts = Number(it.ts || 0);
    if (!ts) return false;
    return _berlinDateInfo(new Date(ts * 1000)).iso === iso;
  }).sort((a, b) => (Math.abs(b.score || 0) - Math.abs(a.score || 0)) || ((b.ts || 0) - (a.ts || 0)));

  const yestCal = calAll.filter(ev => ev._iso === yestInfo.iso)
    .sort((a, b) => impRank(b.impact) - impRank(a.impact) || (a._ms || 0) - (b._ms || 0));
  const todayCal = calAll.filter(ev => ev._iso === todayInfo.iso)
    .sort((a, b) => impRank(b.impact) - impRank(a.impact) || (a._ms || 0) - (b._ms || 0));

  const yestNews = newsByDay(yestInfo.iso);
  const todayNews = newsByDay(todayInfo.iso);

  // Daily candle moves (1D)
  const dailyCandles = (window._eurusdMtfState && window._eurusdMtfState.cleanMap && window._eurusdMtfState.cleanMap["1D"])
    || (state.candles && state.candles.timeframes && state.candles.timeframes["1D"]) || [];
  const spot = Number(state.meta?.spotRate || (dailyCandles.length ? dailyCandles[dailyCandles.length - 1][4] : 0));
  const prevDayBar = dailyCandles.length >= 2 ? dailyCandles[dailyCandles.length - 2] : null;
  const currDayBar = dailyCandles.length >= 1 ? dailyCandles[dailyCandles.length - 1] : null;

  const fmtMoveHtml = (open, close, low, high, isLive) => {
    if (!open || !close) return `<span class="mono" style="color:var(--text-muted);">Kursdaten werden geladen…</span>`;
    const pips = (close - open) * 10000;
    const pct = ((close - open) / open) * 100;
    const rngPips = (high - low) * 10000;
    const col = pips >= 1 ? "var(--strong)" : pips <= -1 ? "var(--weak)" : "var(--neutral)";
    const sign = pips >= 0 ? "+" : "";
    return `
      <div>
        <span style="color:var(--text-muted);">${isLive ? "Heute" : "Tag"}:</span>
        <strong class="mono" style="color:${col}; margin-left:4px;">${sign}${pips.toFixed(1)}p (${sign}${pct.toFixed(2)}%)</strong>
      </div>
      <div class="mono" style="color:var(--text-secondary); font-size:11px;">
        Range ${rngPips.toFixed(0)}p · ${low.toFixed(4)}–${high.toFixed(4)}
      </div>
    `;
  };

  const renderCalItem = (ev, forcePast) => {
    const isPast = forcePast !== undefined ? forcePast : ev._isPast;
    const evImp = _evalCalendarEventImpact(ev, isPast);
    const impCls = ev.impact === "High" ? "high" : ev.impact === "Medium" ? "medium" : "low";
    const statusTxt = isPast ? "Vergangen" : `${ev.time || "Offen"} MEZ`;
    let quoteHtml = "";
    if (evImp.speechSummary) {
      const safeUrl = evImp.speechUrl && /^https?:\/\//i.test(evImp.speechUrl) ? evImp.speechUrl : "";
      const srcTag = safeUrl
        ? `<a href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent); text-decoration:none; white-space:nowrap; margin-left:4px;">${escHtml(evImp.speechSource || "Quelle")} &#8599;</a>`
        : (evImp.speechSource ? ` <span style="color:var(--text-muted);">(${escHtml(evImp.speechSource)})</span>` : "");
      quoteHtml = `<div style="font-size:10.5px; color:var(--text-muted); margin-top:2px; line-height:1.35;">„${escHtml(evImp.speechSummary)}“${srcTag}</div>`;
    }
    return `
      <div class="bestof-item ${evImp.cls}">
        <div class="bestof-item-top">
          <span class="mono"><strong>${escHtml(ev.ccy)}</strong> · ${escHtml(statusTxt)} · <span class="impact-badge ${impCls}" style="padding:1px 5px; font-size:9.5px;">${escHtml(ev.impact)}</span></span>
          <span class="status-pill ${evImp.pillCls}" style="padding:1px 6px; font-size:10px;"><span class="status-dot"></span>${escHtml(evImp.tag)}</span>
        </div>
        <div style="font-weight:600; color:var(--text);">${escHtml(ev.title)}</div>
        <div style="font-size:11px; color:var(--text-secondary);">${escHtml(evImp.note)}</div>
        ${quoteHtml}
      </div>
    `;
  };

  const renderNewsItem = (it) => {
    const cls = it.bias === "BULLISH" ? "bull" : it.bias === "BEARISH" ? "bear" : "neut";
    const pillCls = it.bias === "BULLISH" ? "strong" : it.bias === "BEARISH" ? "weak" : "neutral";
    const shortTag = it.bias === "BULLISH" ? "EUR/USD ↑" : it.bias === "BEARISH" ? "EUR/USD ↓" : "Neutral";
    const safeUrl = it.url && /^https?:\/\//i.test(it.url) ? it.url : "";
    const titleEl = safeUrl
      ? `<a href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600; color:var(--text); text-decoration:none;">${escHtml(it.title)} ↗</a>`
      : `<div style="font-weight:600; color:var(--text);">${escHtml(it.title)}</div>`;
    return `
      <div class="bestof-item ${cls}">
        <div class="bestof-item-top">
          <span class="mono">${escHtml(it.source || "News")} · ${escHtml(it.focus || "EUR/USD")}</span>
          <span class="status-pill ${pillCls}" style="padding:1px 6px; font-size:10px;"><span class="status-dot"></span>${shortTag}</span>
        </div>
        ${titleEl}
        <div style="font-size:11px; color:var(--text-secondary);">${escHtml(it.reason || "")}</div>
      </div>
    `;
  };

  // ---------------- CARD 1: GESTERN (RÜCKBLICK) ----------------
  const yestMove = prevDayBar
    ? fmtMoveHtml(prevDayBar[1], prevDayBar[4], prevDayBar[3], prevDayBar[2], false)
    : `<span class="mono" style="color:var(--text-muted);">Keine Vortageskerze verfügbar</span>`;
  const yestDirBadge = prevDayBar
    ? (prevDayBar[4] > prevDayBar[1] + 0.0002
      ? `<span class="status-pill strong" style="padding:2px 7px; font-size:10.5px;"><span class="status-dot"></span>Bullish</span>`
      : prevDayBar[4] < prevDayBar[1] - 0.0002
        ? `<span class="status-pill weak" style="padding:2px 7px; font-size:10.5px;"><span class="status-dot"></span>Bearish</span>`
        : `<span class="status-pill neutral" style="padding:2px 7px; font-size:10.5px;"><span class="status-dot"></span>Doji / Range</span>`)
    : "";

  const yestRows = [];
  yestCal.slice(0, 2).forEach(ev => yestRows.push(renderCalItem(ev, true)));
  const yestNewsLimit = Math.max(1, 3 - yestRows.length);
  (yestNews.length ? yestNews : ntItems.slice(3, 6)).slice(0, yestNewsLimit).forEach(it => yestRows.push(renderNewsItem(it)));

  const yestTopics = [];
  if (prevDayBar) {
    yestTopics.push(`PDH ${prevDayBar[2].toFixed(4)}`);
    yestTopics.push(`PDL ${prevDayBar[3].toFixed(4)}`);
    const bodyPct = Math.abs(prevDayBar[4] - prevDayBar[1]) / Math.max(0.0001, prevDayBar[2] - prevDayBar[3]);
    yestTopics.push(bodyPct >= 0.55 ? "Klare Trend-Kerze" : "Lange Dochte / Reversal-Zone");
  }
  if (yestCal.length) yestTopics.push(`${yestCal.length} Makro-Events`);

  yEl.innerHTML = `
    <div class="bestof-head">
      <div class="bestof-day-title">Gestern · ${escHtml(yestInfo.label)}</div>
      ${yestDirBadge}
    </div>
    <div class="bestof-move-strip">${yestMove}</div>
    <div class="bestof-subhead">Gekommene News &amp; EUR/USD-Impact</div>
    <div class="bestof-list">
      ${yestRows.length ? yestRows.join("") : `<div class="bestof-item neut">Ruhiger Handelstag ohne High-Impact-Katalysatoren — Fokus lag auf technischer Range.</div>`}
    </div>
    <div class="bestof-topics">
      ${yestTopics.map(t => `<span class="es-trig-chip mono">${escHtml(t)}</span>`).join("")}
    </div>
  `;

  // ---------------- CARD 2: HEUTE (LIVE-BRIEFING) ----------------
  const todayOpen = currDayBar ? currDayBar[1] : null;
  const todayHigh = currDayBar ? Math.max(currDayBar[2], spot || 0) : null;
  const todayLow = currDayBar ? Math.min(currDayBar[3], spot || currDayBar[3]) : null;
  const todayMove = fmtMoveHtml(todayOpen, spot || (currDayBar ? currDayBar[4] : null), todayLow, todayHigh, true);
  const dxyChg = state.smt?.dxy?.changePct;
  const dxyChip = typeof dxyChg === "number"
    ? `<span class="mono" style="font-size:11px; color:${dxyChg > 0 ? "var(--weak)" : dxyChg < 0 ? "var(--strong)" : "var(--text-muted)"};">DXY ${dxyChg >= 0 ? "+" : ""}${dxyChg.toFixed(2)}%</span>`
    : "";
  const sess = getBerlinClockInfo();

  const todayRows = [];
  todayCal.slice(0, 2).forEach(ev => todayRows.push(renderCalItem(ev)));
  const todayNewsPool = todayNews.length ? todayNews : ntItems;
  todayNewsPool.slice(0, Math.max(2, 4 - todayRows.length)).forEach(it => todayRows.push(renderNewsItem(it)));

  const todayTopics = [];
  if (latestCockpitSummary && latestCockpitSummary.scoreText) {
    todayTopics.push(`Konfluenz: ${latestCockpitSummary.scoreText}`);
  }
  const yld = state.marketContext?.yields;
  if (yld && typeof yld.de2y === "number" && typeof yld.us2y === "number") {
    const sp2 = Math.round((yld.de2y - yld.us2y) * 100);
    todayTopics.push(`2Y Spread ${sp2 > 0 ? "+" : ""}${sp2} bps`);
  }
  const rpLive = state.ratePath;
  if (rpLive && typeof rpLive.netPathDiff12mBps === "number") {
    todayTopics.push(`12M Zinspfad: ${rpLive.netPathDiff12mBps >= 0 ? "+" : ""}${rpLive.netPathDiff12mBps.toFixed(0)}bp (5T: ${rpLive.netRepricing5dBps >= 0 ? "+" : ""}${Number(rpLive.netRepricing5dBps || 0).toFixed(1)}bp)`);
  }
  const fvLive = state.fairValue;
  if (fvLive && typeof fvLive.fairValue === "number") {
    const sigV = Number(fvLive.sigmaPips || 0) / 10000;
    const zNow = (sigV > 0 && spot > 0.5) ? (spot - fvLive.fairValue) / sigV : Number(fvLive.zScore || 0);
    todayTopics.push(`STFV ${fvLive.fairValue.toFixed(4)} (${zNow >= 0 ? "+" : ""}${zNow.toFixed(1)}σ)`);
  }
  const vixV = state.marketContext?.vix?.value;
  if (typeof vixV === "number") {
    const reg = vixV < 16 ? "Risk-On" : vixV >= 22 ? "Risk-Off" : "Neutral";
    todayTopics.push(`VIX ${vixV.toFixed(1)} (${reg})`);
  }
  if (latestCockpitSummary?.sweepTag && latestCockpitSummary.sweepTag !== "Keiner") {
    todayTopics.push(`Sweep: ${latestCockpitSummary.sweepTag}`);
  }
  if (latestCockpitSummary?.smtLabel && latestCockpitSummary.smtLabel !== "Synchron") {
    todayTopics.push(latestCockpitSummary.smtLabel);
  }
  const br = state.bankReports;
  if (br && br.overallBias) {
    const avgT = typeof br.avgTarget === "number" ? ` · Ø ${br.avgTarget.toFixed(4)}` : "";
    todayTopics.push(`Banken: ${br.overallBias.replace("EUR/USD ", "")}${avgT}`);
  }

  tEl.innerHTML = `
    <div class="bestof-head">
      <div class="bestof-day-title">Heute · ${escHtml(todayInfo.label)}</div>
      <span class="status-pill ${sess.cls}" style="padding:2px 7px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(sess.name.split(" (")[0])}</span>
    </div>
    <div class="bestof-move-strip">
      ${todayMove}
      ${dxyChip}
    </div>
    <div class="bestof-subhead">Aktuelle News, Releases &amp; EUR/USD-Impact</div>
    <div class="bestof-list">
      ${todayRows.length ? todayRows.join("") : `<div class="bestof-item neut">Aktuell keine neuen EUR/USD-Meldungen — Klick auf „Live-News aktualisieren“ für frischen Scan.</div>`}
    </div>
    <div class="bestof-topics">
      ${todayTopics.map(t => `<span class="es-trig-chip mono">${escHtml(t)}</span>`).join("")}
    </div>
  `;

  // ---------------- CARD 3: MORGEN / NÄCHSTER HANDELSTAG ----------------
  const highTomCnt = tomCal.filter(e => e.impact === "High").length;
  const medTomCnt = tomCal.filter(e => e.impact === "Medium").length;
  const volaPill = highTomCnt >= 2
    ? `<span class="status-pill weak" style="padding:2px 7px; font-size:10.5px;"><span class="status-dot"></span>Hohe Vola (${highTomCnt} High)</span>`
    : highTomCnt === 1
      ? `<span class="status-pill neutral" style="padding:2px 7px; font-size:10.5px;"><span class="status-dot"></span>Event-Tag (1 High)</span>`
      : `<span class="status-pill strong" style="padding:2px 7px; font-size:10.5px;"><span class="status-dot"></span>Technischer Tag</span>`;

  const eurSc = computeCurrency("EUR").score100;
  const usdSc = computeCurrency("USD").score100;
  const mDiff = eurSc - usdSc;
  const macroLabel = mDiff <= -10 ? "Makro: Bearish ↓" : mDiff >= 10 ? "Makro: Bullish ↑" : "Makro: Neutral →";
  const sigNote = latestMasterSignal && latestMasterSignal.dir && latestMasterSignal.dir !== "WAIT"
    ? `Chart-Plan: ${latestMasterSignal.dir} (${latestMasterSignal.grade || ""})`
    : "Chart-Plan: Auf Sweep/FVG warten";

  const tomRows = tomCal.slice(0, 3).map(ev => renderCalItem(ev, false));
  if (!tomRows.length) {
    tomRows.push(`
      <div class="bestof-item neut">
        <div class="bestof-item-top"><span class="mono">Kalender-Vorschau</span><span class="status-pill neutral" style="padding:1px 6px; font-size:10px;">Technik-Fokus</span></div>
        <div style="font-weight:600; color:var(--text);">Keine High/Medium EUR/USD-Daten im Kalender für ${escHtml(tomInfo.label)}</div>
        <div style="font-size:11px; color:var(--text-secondary);">Fokus liegt auf London/NY Killzone-Sweeps an PDH/PDL, Asia Range &amp; US-Yield-Dynamik.</div>
      </div>
    `);
  }

  // Key upcoming themes: Central bank meetings + Terminal Rate Carry + HTF Liquidity pools + COT
  const tomTopics = [];
  const fedCb = state.centralBanks?.USD;
  const ecbCb = state.centralBanks?.EUR;
  if (fedCb) tomTopics.push(`Fed ${fedCb.nextMeeting}: ${_topBankProbLabel(fedCb)}`);
  if (ecbCb) tomTopics.push(`EZB ${ecbCb.nextMeeting}: ${_topBankProbLabel(ecbCb)}`);
  if (rpLive && typeof rpLive.terminalSpreadBps === "number") {
    tomTopics.push(`Terminal Carry ${rpLive.terminalSpreadBps >= 0 ? "+" : ""}${rpLive.terminalSpreadBps} bps`);
  }
  const htfPools = window._eurusdMtfState?.htfPools || [];
  const pwh = htfPools.find(p => p.id === "PWH");
  const pwl = htfPools.find(p => p.id === "PWL");
  if (pwh && spot) tomTopics.push(`PWH ${pwh.price.toFixed(4)} (${((pwh.price - spot) * 10000 >= 0 ? "+" : "")}${((pwh.price - spot) * 10000).toFixed(0)}p)`);
  if (pwl && spot) tomTopics.push(`PWL ${pwl.price.toFixed(4)} (${((pwl.price - spot) * 10000 >= 0 ? "+" : "")}${((pwl.price - spot) * 10000).toFixed(0)}p)`);
  const cot = state.marketContext?.cot;
  if (cot && typeof cot.levLong === "number" && typeof cot.levShort === "number") {
    const netK = ((cot.levLong - cot.levShort) / 1000).toFixed(1);
    tomTopics.push(`COT Funds ${Number(netK) >= 0 ? "+" : ""}${netK}k`);
  }

  mEl.innerHTML = `
    <div class="bestof-head">
      <div class="bestof-day-title">${escHtml(tomDayLabel)}</div>
      ${volaPill}
    </div>
    <div class="bestof-move-strip">
      <strong class="mono" style="color:var(--text);">${escHtml(macroLabel)}</strong>
      <span class="mono" style="color:var(--text-secondary); font-size:11px;">${escHtml(sigNote)} · ${highTomCnt}H / ${medTomCnt}M</span>
    </div>
    <div class="bestof-subhead">Anstehende Events &amp; Erwarteter EUR/USD-Impact</div>
    <div class="bestof-list">
      ${tomRows.join("")}
    </div>
    <div class="bestof-topics">
      ${tomTopics.map(t => `<span class="es-trig-chip mono">${escHtml(t)}</span>`).join("")}
    </div>
  `;

  renderBestOfDeepDive({
    todayInfo, yestInfo, tomInfo,
    spot, prevDayBar, currDayBar,
    yestCal, todayCal, tomCal, calAll,
    yestNews, todayNews, ntItems,
    htfPools
  });
}

function renderBestOfDeepDive(ctx) {
  const el = document.getElementById("bestof-deepdive");
  if (!el || !state) return;

  const {
    todayInfo, spot, prevDayBar, currDayBar,
    yestCal, todayCal, tomCal, calAll,
    todayNews, yestNews, ntItems, htfPools
  } = ctx;

  const pill = (txt, cls = "") => `<span class="dd-pill ${cls}">${escHtml(txt)}</span>`;
  const fmtDe = (n, dec = 1) => Number(n || 0).toFixed(dec).replace(".", ",");
  const sgnDe = (n, dec = 1) => `${Number(n || 0) >= 0 ? "+" : "−"}${Math.abs(Number(n || 0)).toFixed(dec).replace(".", ",")}`;

  // Full German date for section 2 heading (e.g., "3. Dezember 2026")
  const monthsFull = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
  const isoParts = String(todayInfo.iso || "").split("-");
  const fullDateDe = isoParts.length === 3
    ? `${parseInt(isoParts[2], 10)}. ${monthsFull[Math.max(0, parseInt(isoParts[1], 10) - 1)]} ${isoParts[0]}`
    : todayInfo.label;

  // Gather live metrics across all engines
  const rp = state.ratePath || {};
  const fv = state.fairValue || {};
  const yld = state.marketContext?.yields || {};
  const vix = state.marketContext?.vix || {};
  const cot = state.marketContext?.cot || {};
  const br = state.bankReports || {};
  const smtDxyChg = state.smt?.dxy?.changePct;

  const eurSc = computeCurrency("EUR").score100;
  const usdSc = computeCurrency("USD").score100;
  const macroDiff = eurSc - usdSc;

  const netRep5d = Number(rp.netRepricing5dBps ?? 0);
  const netPath12m = Number(rp.netPathDiff12mBps ?? 0);
  const termCarry = Number(rp.terminalSpreadBps ?? Math.round(((state.centralBanks?.EUR?.depositRate || 2.5) - (state.centralBanks?.USD?.midRate || 3.875)) * 100));
  const fed12m = Number(rp.fed?.priced12mBps ?? 0);
  const ecb12m = Number(rp.ecb?.priced12mBps ?? 0);
  const fed1d = Number(rp.fed?.repricing1dBps ?? 0);
  const fed5d = Number(rp.fed?.repricing5dBps ?? 0);
  const ecb5d = Number(rp.ecb?.repricing5dBps ?? 0);
  const fedTerm = Number(rp.fed?.terminalRate ?? state.centralBanks?.USD?.midRate ?? 3.88);
  const ecbTerm = Number(rp.ecb?.terminalRate ?? state.centralBanks?.EUR?.depositRate ?? 2.50);

  const sp2Bps = (typeof yld.de2y === "number" && typeof yld.us2y === "number")
    ? Math.round((yld.de2y - yld.us2y) * 100)
    : null;
  const sc2y = (rp.shortCurve || []).find(r => r.tenor === "2Y");
  const sp2Delta5d = sc2y ? Number(sc2y.spreadDelta5dBps || 0) : null;

  const fvVal = typeof fv.fairValue === "number" ? fv.fairValue : null;
  const sigVal = Number(fv.sigmaPips || 0) / 10000;
  const zNow = (fvVal && sigVal > 0 && spot > 0.5) ? (spot - fvVal) / sigVal : Number(fv.zScore || 0);
  const fvDiffPips = (fvVal && spot > 0.5) ? (spot - fvVal) * 10000 : Number(fv.diffPips || 0);
  const r2 = Number(fv.r2 || 0);

  const todayPips = (currDayBar && spot > 0.5) ? (spot - currDayBar[1]) * 10000 : 0;
  const yestPips = prevDayBar ? (prevDayBar[4] - prevDayBar[1]) * 10000 : 0;

  // Determine structural trend vs. short-term momentum cooling/heating
  const structVotes = (termCarry <= -50 ? -1 : termCarry >= 50 ? 1 : 0)
    + (netPath12m <= -10 ? -1 : netPath12m >= 10 ? 1 : 0)
    + (macroDiff <= -10 ? -1 : macroDiff >= 10 ? 1 : 0)
    + (netRep5d <= -3 ? -1 : netRep5d >= 3 ? 1 : 0);
  const isStructBear = structVotes <= -2;
  const isStructBull = structVotes >= 2;
  const trendDirWord = isStructBear ? "bärisch" : isStructBull ? "bullisch" : "neutral bis gemischt";
  const trendCls = isStructBear ? "bear" : isStructBull ? "bull" : "";

  // Check if acute momentum is cooling against the structural trend
  const bearCooling = isStructBear && (fed1d <= -0.5 || todayPips >= 8 || zNow <= -1.5);
  const bullCooling = isStructBull && (fed1d >= 0.5 || todayPips <= -8 || zNow >= 1.5);

  // Next major upcoming High-Impact catalyst across today/tomorrow/this week
  const nextHighEv = calAll.find(ev => !ev._isPast && ev.impact === "High")
    || tomCal.find(ev => ev.impact === "High")
    || tomCal[0]
    || calAll.find(ev => !ev._isPast);
  const nextHighLabel = nextHighEv
    ? `${nextHighEv.ccy} ${nextHighEv.title} (${nextHighEv.date}${nextHighEv.time ? `, ${nextHighEv.time} MEZ` : ""})`
    : "den nächsten US-/EZB-High-Impact-Daten";

  // ---------------- SECTION 1: WAS DAS KONKRET BEDEUTET ----------------
  let sec1Lead = "";
  let sec1TrendBullet = "";
  let sec1MomBullet = "";

  if (isStructBear) {
    sec1Lead = bearCooling
      ? `In der Formel ${pill("EZB − Fed")} zeigt das 5-Tage-Repricing von ${pill(`${sgnDe(netRep5d)} bps`, "bear")} zwar weiter klaren US-Zinsdruck, doch im kurzfristigen Tagesverlauf (${pill(`Fed-Futures 1T: ${sgnDe(fed1d)} bps`)}, Spot heute ${pill(`${sgnDe(todayPips, 0)} Pips`, todayPips >= 0 ? "bull" : "bear")}) lässt der Markt <strong>etwas Luft aus dem akuten USD-Schub</strong> — während die EZB-Kurve stabil bleibt.`
      : `In der Formel ${pill("EZB − Fed")} bestätigen 12M-Zinspfad (${pill(`${sgnDe(netPath12m, 0)} bps`, "bear")}) und 5T-Repricing (${pill(`${sgnDe(netRep5d)} bps`, "bear")}) einen <strong>intakten fundamentalen USD-Vorteil</strong>: Der Markt preist die Fed spürbar restriktiver ein als die EZB.`;

    sec1TrendBullet = `<strong>Trend bleibt bärisch für EUR/USD:</strong> Mit ${pill(`${sgnDe(netRep5d)} bps`, "bear")} im 5-Tage-Repricing, ${pill(`${sgnDe(termCarry, 0)} bps`, "bear")} Terminal-Carry${sp2Bps !== null ? ` und ${pill(`${sgnDe(sp2Bps, 0)} bps`, "bear")} 2Y-Zinsspread` : ""} liegt der strukturelle Zinsvorteil weiterhin eindeutig beim US-Dollar${latestCockpitSummary?.scoreText ? ` (Konfluenz: ${pill(latestCockpitSummary.scoreText)})` : ""}.`;

    sec1MomBullet = bearCooling
      ? `<strong>Momentum kühlt ab / Überdehnung baut sich auf:</strong> ${fvVal && zNow <= -1.2 ? `EUR/USD handelt bereits ${pill(`${sgnDe(zNow, 2)}σ`, "bull")} (${pill(`${sgnDe(fvDiffPips, 0)} Pips`)}) unter dem 90T-Fair-Value (${pill(fvVal.toFixed(4))})` : `Der akute Abwärtsdruck hat im Tagesverlauf nachgelassen`} — genau das liefert Raum für <strong>technische Bounces und Short-Covering</strong> vor ${escHtml(nextHighLabel)}.`
      : `<strong>Abwärts-Momentum bleibt aktiv:</strong> Ohne spürbare Entspannung bei den US-Renditen (${pill(`Fed 1T: ${sgnDe(fed1d)} bps`)}) bleiben Erholungen in Richtung Widerstände / BSL-Pools anfällig für neue Verkaufswellen.`;
  } else if (isStructBull) {
    sec1Lead = bullCooling
      ? `In der Formel ${pill("EZB − Fed")} liegt der mittelfristige Zins- und Makro-Rückenwind auf Euro-Seite (${pill(`${sgnDe(netRep5d)} bps`, "bull")}), kurzfristig setzt jedoch eine <strong>Konsolidierung / Gewinnmitnahme</strong> (${pill(`${sgnDe(todayPips, 0)} Pips`)}) ein.`
      : `In der Formel ${pill("EZB − Fed")} verschiebt sich das relative Zins-Repricing (${pill(`${sgnDe(netRep5d)} bps`, "bull")}) zugunsten des Euro — die EZB-Erwartungen holen gegenüber der Fed spürbar auf.`;

    sec1TrendBullet = `<strong>Trend bleibt bullisch für EUR/USD:</strong> Relative Zinsdynamik (${pill(`${sgnDe(netRep5d)} bps`, "bull")}) und Makro-Score (${pill(`EUR ${eurSc} vs. USD ${usdSc}`, "bull")}) sprechen strukturell für steigende Kurse.`;

    sec1MomBullet = bullCooling
      ? `<strong>Momentum pausiert kurzfristig:</strong> ${fvVal && zNow >= 1.2 ? `Mit ${pill(`${sgnDe(zNow, 2)}σ`, "bear")} über Fair Value (${pill(fvVal.toFixed(4))}) ist die Bewegung kurzfristig heiß gelaufen` : "Nach dem jüngsten Schub nimmt die Dynamik etwas ab"} — saubere Pullbacks an SSL-Pools abwarten statt Ausbrüchen hinterherzulaufen.`
      : `<strong>Aufwärts-Momentum intakt:</strong> Zinsdifferenz und Kursstruktur ziehen am selben Strang — Dips an EMA/FVG-Zonen bieten das beste Chance-Risiko-Verhältnis.`;
  } else {
    sec1Lead = `Aktuell prallen gegenläufige Kräfte aufeinander: Einerseits bleibt der langfristige Carry (${pill(`${sgnDe(termCarry, 0)} bps`, termCarry < 0 ? "bear" : "bull")}) spürbar, andererseits zeigt das kurzfristige Repricing (${pill(`${sgnDe(netRep5d)} bps`)}) keinen einseitigen Ausbruch — klassisches <strong>Übergangs- &amp; Range-Regime</strong>.`;
    sec1TrendBullet = `<strong>Struktur uneinheitlich:</strong> Makro-Score (${pill(`EUR ${eurSc} vs. USD ${usdSc}`)}) und 12M-Zinspfad (${pill(`${sgnDe(netPath12m, 0)} bps`)}) liefern derzeit kein extremes Einbahnstraßen-Regime.`;
    sec1MomBullet = `<strong>Event- &amp; Range-Modus:</strong> Bis ${escHtml(nextHighLabel)} dominieren Liquiditäts-Sweeps an Tages- und Session-Extremen (PDH/PDL, Asia/London Range).`;
  }

  // ---------------- SECTION 2: WIESO DAS HEUTE & GESTERN PASSIERT IST ----------------
  const driversList = [];

  // Driver 1: Concrete Macro Data Releases (Today & Yesterday with Actual vs Forecast)
  const releasedEvs = [...todayCal, ...yestCal].filter(
    ev => ev._isPast && ev.actual && ev.actual !== "—" && ev.actual !== "Vergangen" && ev.actual !== "Offen"
  );
  const hiRel = releasedEvs.filter(ev => ev.impact === "High" || ev.impact === "Medium");
  if (hiRel.length) {
    const topEvs = hiRel.slice(0, 3).map(ev => {
      const imp = _evalCalendarEventImpact(ev, true);
      const ref = (ev.forecast && ev.forecast !== "—") ? `vs. Prog. ${ev.forecast}` : (ev.previous && ev.previous !== "—" ? `vs. Vorh. ${ev.previous}` : "");
      return `<strong>${escHtml(ev.ccy)} ${escHtml(ev.title)}</strong>: Ist ${pill(ev.actual, imp.cls)} ${escHtml(ref)} (${pill(imp.tag, imp.cls)})`;
    });
    driversList.push(`<li><strong>Makro-Daten &amp; Überraschungen (Heute &amp; Gestern):</strong> ${topEvs.join(" · ")}. Diese Releases steuern unmittelbar die kurzfristigen Fed- und EZB-Zinserwartungen vor den nächsten Sitzungen.</li>`);
  } else {
    const upcomingToday = todayCal.filter(ev => !ev._isPast && (ev.impact === "High" || ev.impact === "Medium"));
    if (upcomingToday.length) {
      const upTxt = upcomingToday.slice(0, 2).map(e => `<strong>${escHtml(e.ccy)} ${escHtml(e.title)}</strong> (${escHtml(e.time)} MEZ, Prog. ${pill(e.forecast || "—")})`).join(" und ");
      driversList.push(`<li><strong>Warteschleife auf heutige Makro-Daten:</strong> Bisher kaum neue Ist-Zahlen — der Markt positioniert sich vor ${upTxt} sowie nach dem gestrigen Tages-Move (${pill(`${sgnDe(yestPips, 0)} Pips`, yestPips >= 0 ? "bull" : "bear")}).</li>`);
    } else {
      driversList.push(`<li><strong>Technisch geprägte Sitzung ohne frische Daten-Schocks:</strong> Nach der gestrigen Tagesbewegung von ${pill(`${sgnDe(yestPips, 0)} Pips`, yestPips >= 0 ? "bull" : "bear")} reagiert EUR/USD primär auf Anleiherenditen, Cross-Asset-Flows und Session-Liquidität.</li>`);
    }
  }

  // Driver 2: Rate Curve, Fed Futures vs ECB OIS & 2Y Spread
  const ovSofr = rp.overnight?.sofr;
  driversList.push(
    `<li><strong>Zinskurve, Rate-Repricing &amp; Anleihemarkt:</strong> Die CME Fed Funds Futures preisen über 12 Monate ${pill(`${sgnDe(fed12m, 0)} bps`)} (Terminal ${pill(`${fmtDe(fedTerm, 2)}%`)}, 5T: ${pill(`${sgnDe(fed5d)} bps`, fed5d > 0 ? "bear" : "bull")}, 1T: ${pill(`${sgnDe(fed1d)} bps`)}) ein, während die EZB-OIS-Kurve bei ${pill(`${sgnDe(ecb12m, 0)} bps`)} (Terminal ${pill(`${fmtDe(ecbTerm, 2)}%`)}, 1W: ${pill(`${sgnDe(ecb5d)} bps`, ecb5d > 0 ? "bull" : "bear")}) liegt.${sp2Bps !== null ? ` Der 2Y-Spread steht bei ${pill(`${sgnDe(sp2Bps, 0)} bps`, sp2Bps < 0 ? "bear" : "bull")} (DE ${fmtDe(yld.de2y, 2)}% vs. US ${fmtDe(yld.us2y, 2)}%${sp2Delta5d !== null ? `, 5T: ${sgnDe(sp2Delta5d)} bps` : ""})` : ""}${typeof ovSofr === "number" ? ` · US-Overnight SOFR ${pill(`${fmtDe(ovSofr, 2)}%`)}` : ""}.</li>`
  );

  // Driver 3: Cross-Asset Risk Sentiment (VIX, Equities, Oil, DXY, SMT)
  const fvDrv = fv.drivers || [];
  const dVix = fvDrv.find(d => d.key === "vix");
  const dOil = fvDrv.find(d => d.key === "brent");
  const dEq = fvDrv.find(d => d.key === "equities");
  const vVal = Number(vix.value || 18);
  const vReg = vVal >= 22 ? "Risk-Off / Flight-to-Safety (USD-Stütze)" : vVal < 16 ? "Risk-On (EUR-freundlich)" : "erhöhte Vorsicht / neutrales Risiko-Regime";
  const crossBits = [
    `<strong>CBOE VIX</strong> bei ${pill(fmtDe(vVal, 1))}${dVix ? ` (${escHtml(dVix.delta5d)})` : ""} → ${vReg}`
  ];
  if (dOil) crossBits.push(`<strong>Brent Rohöl</strong> ${pill(dOil.current)} (${escHtml(dOil.delta5d)}, Terms-of-Trade-Faktor für Eurozone)`);
  if (dEq) crossBits.push(`<strong>Euro Stoxx / S&amp;P Ratio</strong> ${pill(dEq.current)} (${escHtml(dEq.delta5d)})`);
  if (typeof smtDxyChg === "number") crossBits.push(`<strong>DXY</strong> ${pill(`${sgnDe(smtDxyChg, 2)}%`, smtDxyChg > 0 ? "bear" : "bull")}`);
  if (latestCockpitSummary?.smtLabel && latestCockpitSummary.smtLabel !== "Synchron") {
    crossBits.push(`<strong>SMT:</strong> ${pill(latestCockpitSummary.smtLabel)}`);
  }
  driversList.push(`<li><strong>Risikostimmung, Aktien &amp; Rohstoffe (Cross-Asset):</strong> ${crossBits.join(" · ")}.</li>`);

  // Driver 4: Central Bank Rhetoric, Live Newsflow & Bank Consensus
  const topNewsPool = (todayNews.length ? todayNews : (yestNews.length ? yestNews : ntItems))
    .slice()
    .sort((a, b) => (Math.abs(b.score || 0) - Math.abs(a.score || 0)) || ((b.ts || 0) - (a.ts || 0)));
  const topHeadline = topNewsPool[0];
  const secondHeadline = topNewsPool[1];
  const fmtHead = (it) => {
    if (!it) return "";
    const tagCls = it.bias === "BULLISH" ? "bull" : it.bias === "BEARISH" ? "bear" : "";
    const safeUrl = it.url && /^https?:\/\//i.test(it.url) ? it.url : "";
    const link = safeUrl
      ? `<a href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(it.title)} ↗</a>`
      : `<strong>${escHtml(it.title)}</strong>`;
    return `${link} (${escHtml(it.source)}, ${pill(it.bias === "BULLISH" ? "EUR/USD ↑" : it.bias === "BEARISH" ? "EUR/USD ↓" : "Neutral", tagCls)})`;
  };
  const bankLine = br.overallBias
    ? ` Institutioneller Banken-Konsens: ${pill(br.overallBias, br.biasCls === "strong" ? "bull" : br.biasCls === "weak" ? "bear" : "")}${typeof br.avgTarget === "number" ? ` (Ø-Ziel ${pill(br.avgTarget.toFixed(4))})` : ""}.`
    : "";
  if (topHeadline) {
    driversList.push(`<li><strong>Notenbank-Rhetorik, Newsflow &amp; Banken-Konsens:</strong> Marktbewegende Meldungen: ${fmtHead(topHeadline)}${secondHeadline ? ` sowie ${fmtHead(secondHeadline)}` : ""}.${bankLine}</li>`);
  } else if (bankLine) {
    driversList.push(`<li><strong>Banken-Konsens:</strong>${bankLine}</li>`);
  }

  // Driver 5: Positioning (COT) & Pre-Event De-Risking
  const cotNetK = (typeof cot.levLong === "number" && typeof cot.levShort === "number")
    ? (cot.levLong - cot.levShort) / 1000
    : null;
  const cotTxt = cotNetK !== null
    ? `CFTC COT Leveraged Funds stehen netto bei ${pill(`${sgnDe(cotNetK, 1)}k`, cotNetK >= 0 ? "bull" : "bear")} Kontrakten (${cotNetK >= 20 ? "stark EUR-Long positioniert — Squeeze-Risiko bei USD-Stärke" : cotNetK <= -20 ? "stark EUR-Short — Short-Covering-Potenzial bei positiven EUR-News" : "ausgewogen positioniert"}).`
    : "";
  driversList.push(`<li><strong>Positioning &amp; De-Risking vor Morgen:</strong> Vor ${pill(nextHighLabel)} bauen kurzfristige Händler häufig Risikopositionen ab und glätten Übertreibungen. ${cotTxt}</li>`);

  // ---------------- SECTION 3: DEVIL'S ADVOCATE (3 GRÜNDE) ----------------
  const devilTitle = isStructBear
    ? `3. Devil's Advocate: 3 Gründe, warum das <em>kein</em> blindes Long-Signal ist`
    : isStructBull
      ? `3. Devil's Advocate: 3 Gründe, warum das <em>kein</em> blindes Short-Signal ist`
      : `3. Devil's Advocate: 3 Risiken gegen vorschnelle Ausbruchs-Trades`;

  const pdh = htfPools.find(p => p.id === "PDH");
  const pdl = htfPools.find(p => p.id === "PDL");
  const pwh = htfPools.find(p => p.id === "PWH");
  const pwl = htfPools.find(p => p.id === "PWL");
  const liqTxt = (pdh && pdl)
    ? `PDH ${pill(pdh.price.toFixed(4))} / PDL ${pill(pdl.price.toFixed(4))}${pwh && pwl ? ` sowie PWH ${pill(pwh.price.toFixed(4))} / PWL ${pill(pwl.price.toFixed(4))}` : ""}`
    : "die nächsten HTF-Tages- und Wochenextremen";

  const devilsPoints = [];
  if (isStructBear) {
    devilsPoints.push(
      `<li><strong>Kurzfristiges Rauschen ist kein Regimewechsel:</strong> Ein einzelner Tages-Rücksetzer bei den Fed-Futures (${pill(`1T: ${sgnDe(fed1d)} bps`)}) ändert nichts daran, dass die Fed auf 5-Tage-Sicht um ${pill(`${sgnDe(netRep5d)} bps`, "bear")} stärker hochgepreist wurde als die EZB. <strong>Erst wenn das 5T-Repricing Richtung ${pill("0 bps")} kippt oder ins Plus dreht</strong>, wechselt der Makro-Wind wirklich.</li>`
    );
    devilsPoints.push(
      `<li><strong>Struktureller Carry &amp; 2Y-Rendite bleiben auf USD-Seite:</strong> Selbst bei einer starken statistischen Unterbewertung (${fvVal ? `STFV ${pill(fvVal.toFixed(4))}, Z-Score ${pill(`${sgnDe(zNow, 2)}σ`, "bull")}, R² ${pill(`${(r2 * 100).toFixed(0)}%`)}` : "technisch überverkauft"}) bleibt der Terminal-Carry von ${pill(`${sgnDe(termCarry, 0)} bps`, "bear")}${sp2Bps !== null ? ` (2Y-Spread ${pill(`${sgnDe(sp2Bps, 0)} bps`, "bear")})` : ""} ein ständiger Gegenwind für EUR-Longs — ein Paar kann bei Schocks mehrere Tage unter Fair Value verharren.</li>`
    );
    devilsPoints.push(
      `<li><strong>Event- &amp; Liquiditätsfalle vor ${escHtml(nextHighLabel)}:</strong> Vor großen US-/EZB-Daten laufen in der London-/NY-Killzone häufig gezielte Stop-Hunts an ${liqTxt}. Wer ohne klaren <strong>SSL-Turtle-Soup-Sweep + 15M-Bestätigung</strong> ins fallende Messer greift, riskiert beim Release sofort ausgestoppt zu werden.</li>`
    );
  } else if (isStructBull) {
    devilsPoints.push(
      `<li><strong>Einzelner Dip ist kein Trendbruch:</strong> Solange das 5T-Repricing (${pill(`${sgnDe(netRep5d)} bps`, "bull")}) positiv für die EZB bleibt, sind rote Intraday-Kerzen primär Gewinnmitnahmen statt eines echten Makro-Wechsels.</li>`
    );
    devilsPoints.push(
      `<li><strong>Fair Value &amp; Makro-Rückenwind beachten:</strong> ${fvVal ? `Bei STFV ${pill(fvVal.toFixed(4))} (${pill(`${sgnDe(zNow, 2)}σ`)}, R² ${pill(`${(r2 * 100).toFixed(0)}%`)})` : "Solange der Makro-Score klar für EUR spricht"} liefern voreilige Gegentrend-Shorts ohne BSL-Sweep an Widerständen oft ein schlechtes Chance-Risiko-Verhältnis.</li>`
    );
    devilsPoints.push(
      `<li><strong>Event-Risiko &amp; Killzone-Sweeps:</strong> Vor ${escHtml(nextHighLabel)} können scharfe Spikes an ${liqTxt} frühe Short-Stops abräumen — Einstieg nur nach sauberer Ablehnung im 15M-/1H-Chart.</li>`
    );
  } else {
    devilsPoints.push(
      `<li><strong>Kein klarer Zins-Katalysator:</strong> Bei einem 5T-Repricing von ${pill(`${sgnDe(netRep5d)} bps`)} fehlt dem Markt ein eindeutiger Trend-Motor — Breakouts außerhalb der Killzones scheitern häufig als Fakeouts.</li>`
    );
    devilsPoints.push(
      `<li><strong>STFV &amp; Spread-Spannungsfeld:</strong> ${fvVal ? `Spot (${pill(spot.toFixed(4))}) vs. Fair Value (${pill(fvVal.toFixed(4))}, ${pill(`${sgnDe(zNow, 2)}σ`)})` : "Uneinheitliche Makro-Treiber"} mahnen zu reduzierter Positionsgröße (0,5× Risiko).</li>`
    );
    devilsPoints.push(
      `<li><strong>Volatilitäts-Sprung vor ${escHtml(nextHighLabel)}:</strong> Erst nach dem Release oder einem klaren Sweep an ${liqTxt} entsteht verlässliche Richtungs-Konfluenz.</li>`
    );
  }

  // ---------------- COMPACT 3-COLUMN PLAYBOOK ----------------
  const playBias = isStructBear
    ? (zNow <= -1.5 ? `Strukturell <strong>Short</strong>, aber kurzfristig <strong>stark überdehnt (${fmtDe(zNow, 2)}σ)</strong> → nur Erholungen an BSL/EMA shorten oder selektiven SSL-Reversal-Scalp mit engem SL.` : `<strong>Short-Bias</strong> — Erholungen an Widerstände, FVG &amp; BSL-Pools (PDH / Asia H / London H) für Trendfolge nutzen.`)
    : isStructBull
      ? (zNow >= 1.5 ? `Strukturell <strong>Long</strong>, aber überdehnt (+${fmtDe(zNow, 2)}σ) → Pullback an SSL/EMA abwarten.` : `<strong>Long-Bias</strong> — Rücksetzer an SSL-Pools (PDL / Asia L / London L) &amp; FVG nutzen.`)
      : `<strong>Neutral / Range</strong> — Extreme (PDH/PDL, Asia Range) über Turtle Soup handeln, kein Trend-Chasing.`;

  const playAvoid = isStructBear
    ? (zNow <= -1.5 ? `Spätes <strong>Short-Chasen am Tagestief</strong> (schlechtes R:R bei ${fmtDe(fvDiffPips, 0)} Pips Abschlag zum Fair Value) und blinde Longs ohne Sweep-Bestätigung.` : `Gegentrend-Longs gegen den ${sgnDe(termCarry, 0)} bps Terminal-Carry und neue Entries &lt;60 Min. vor ${escHtml(nextHighLabel)}.`)
    : isStructBull
      ? `Spätes Long-Chasen direkt in Widerstände sowie unbestätigte Gegentrend-Shorts.`
      : `Ausbruchs-Trades in der Mittags-Range (11:00–13:30 MEZ) ohne SMT- oder Sweep-Bestätigung.`;

  const playInvalid = isStructBear
    ? `Makro-Umdenken erst, wenn das <strong>5T-Repricing Richtung 0 bps / positiv</strong> dreht, der 2Y-Spread nachhaltig enger wird und EUR/USD per 4H-Close über ${pdh ? pill(pdh.price.toFixed(4)) : "PDH"} ausbricht.`
    : isStructBull
      ? `Makro-Umdenken erst, wenn das 5T-Repricing ins Minus dreht (Fed hawkisher) und EUR/USD unter ${pdl ? pill(pdl.price.toFixed(4)) : "PDL"} schließt.`
      : `Klarer Regime-Wechsel nach ${escHtml(nextHighLabel)} bei nachhaltigem 1H/4H-Schluss außerhalb von ${pdh && pdl ? `${pill(pdl.price.toFixed(4))}–${pill(pdh.price.toFixed(4))}` : "PDL–PDH"}.`;

  el.innerHTML = `
    <div class="dd-header-bar">
      <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
        <strong style="font-size:13px; color:var(--text);">FX-Desk Deep-Dive · Institutionelle Einordnung (${escHtml(fullDateDe)})</strong>
        <span class="status-pill ${isStructBear ? "weak" : isStructBull ? "strong" : "neutral"}" style="padding:2px 8px; font-size:10.5px;">
          <span class="status-dot"></span>Struktur-Trend: ${escHtml(trendDirWord.toUpperCase())}
        </span>
      </div>
      <span class="mono" style="font-size:10.5px; color:var(--text-muted);">Live synthetisiert aus Zinspfad · STFV (90T-OLS) · Kalender · News · COT · Chart</span>
    </div>

    <article class="dd-section">
      <h3 class="dd-section-title">1. Was das konkret bedeutet</h3>
      <p class="dd-lead">${sec1Lead}</p>
      <ul class="dd-list">
        <li>${sec1TrendBullet}</li>
        <li>${sec1MomBullet}</li>
      </ul>
    </article>

    <article class="dd-section">
      <h3 class="dd-section-title">2. Wieso das heute (${escHtml(fullDateDe)}) &amp; gestern passiert ist</h3>
      <p class="dd-lead">Diese konkreten Makro-, Zins- und Markt-Faktoren treiben die aktuelle Bewegung in EUR/USD:</p>
      <ul class="dd-list">
        ${driversList.join("")}
      </ul>
    </article>

    <article class="dd-section dd-devils">
      <h3 class="dd-section-title">${devilTitle}</h3>
      <ol class="dd-list">
        ${devilsPoints.join("")}
      </ol>
    </article>

    <div class="dd-playbook-grid">
      <div class="dd-play-card">
        <strong>Primärer Trading-Ansatz</strong>
        ${playBias}
      </div>
      <div class="dd-play-card">
        <strong>Was aktuell vermeiden</strong>
        ${playAvoid}
      </div>
      <div class="dd-play-card">
        <strong>Wann umdenken (Invalidierung)</strong>
        ${playInvalid}
      </div>
    </div>
  `;
}

// ============================================================================
// INSTITUTIONAL FX-DESK PANEL + STICKY SESSION / COUNTDOWN TOP-BAR
// ============================================================================
function renderFxDesk() {
  const updEl = document.getElementById("fxd-updated-badge");
  const cCross = document.getElementById("fxd-crosses");
  const cEu = document.getElementById("fxd-eurisk");
  const cReal = document.getElementById("fxd-realcurve");
  const cSent = document.getElementById("fxd-sentvol");
  if (!cCross || !cEu || !cReal || !cSent) return;

  const fd = state && state.fxDesk;
  if (!fd) {
    const empty = `<div style="font-size:12px; color:var(--text-muted); padding:10px 0;">FX-Desk Live-Daten werden beim nächsten Abruf geladen…</div>`;
    cCross.innerHTML = empty;
    cEu.innerHTML = empty;
    cReal.innerHTML = empty;
    cSent.innerHTML = empty;
    return;
  }
  if (updEl) updEl.textContent = `Stand: ${fd.updated || "Aktuell"}`;

  const fmtPct = (v) => {
    if (typeof v !== "number" || Number.isNaN(v)) return "—";
    const col = v > 0.02 ? "var(--strong)" : v < -0.02 ? "var(--weak)" : "var(--text-secondary)";
    return `<strong style="color:${col};">${v >= 0 ? "+" : ""}${v.toFixed(2)}%</strong>`;
  };
  const fmtBp = (v, invertColor = false) => {
    if (typeof v !== "number" || Number.isNaN(v)) return "—";
    const eff = invertColor ? -v : v;
    const col = eff > 0.5 ? "var(--strong)" : eff < -0.5 ? "var(--weak)" : "var(--text-secondary)";
    return `<strong style="color:${col};">${v >= 0 ? "+" : ""}${v.toFixed(1)} bp</strong>`;
  };

  // --- CARD 1: EUR-CROSSES & CROSS-ASSET MATRIX ---
  const cr = fd.crosses || {};
  const crItems = Array.isArray(cr.items) ? cr.items : [];
  const sigChip = (sig) => {
    if (sig === "BULL") return `<span class="status-pill strong" style="padding:1px 6px; font-size:9.5px;">EUR ↑</span>`;
    if (sig === "BEAR") return `<span class="status-pill weak" style="padding:1px 6px; font-size:9.5px;">EUR ↓</span>`;
    return `<span class="status-pill neutral" style="padding:1px 6px; font-size:9.5px;">→</span>`;
  };
  const relEq = typeof cr.sx5eVsSpx5d === "number"
    ? `Euro Stoxx 50 vs. S&amp;P 500 (5T): <strong style="color:${cr.sx5eVsSpx5d >= 0 ? "var(--strong)" : "var(--weak)"};">${cr.sx5eVsSpx5d >= 0 ? "+" : ""}${cr.sx5eVsSpx5d.toFixed(2)}%</strong> (${cr.sx5eVsSpx5d >= 0 ? "EU-Outperformance → EUR-Stütze" : "US-Outperformance → USD-Sog"})`
    : "";

  cCross.innerHTML = `
    <div class="fxd-card-head">
      <div>
        <div class="fxd-card-title">1. EUR-Cross-Check &amp; Cross-Asset Matrix</div>
        <div class="fxd-card-sub">Prüft, ob eine Bewegung echte EUR-Stärke/-Schwäche oder reiner USD-Treiber (DXY) ist</div>
      </div>
      <span class="status-pill ${escHtml(cr.verdictCls || "neutral")}" style="padding:2px 8px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(cr.verdictLabel || "—")}</span>
    </div>
    <div class="table-wrap">
      <table class="fxd-mini-tbl mono">
        <thead>
          <tr><th>Instrument</th><th class="num">Kurs</th><th class="num">1T</th><th class="num">5T</th><th class="num">Signal</th></tr>
        </thead>
        <tbody>
          ${crItems.map(it => {
            const valFmt = `${it.unit || ""}${Number(it.last).toFixed(Number(it.decimals || 0))}`;
            return `
              <tr>
                <td><strong style="color:var(--text);">${escHtml(it.label)}</strong> <span style="font-size:10px; color:var(--text-muted);">${escHtml(it.desc)}</span></td>
                <td class="num"><strong style="color:var(--text);">${escHtml(valFmt)}</strong></td>
                <td class="num">${fmtPct(it.d1Pct)}</td>
                <td class="num">${fmtPct(it.d5Pct)}</td>
                <td class="num">${sigChip(it.eurSig)}</td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    </div>
    <div class="fxd-note">${escHtml(cr.verdictDetail || "")}${relEq ? `<br/>${relEq}` : ""}</div>
  `;

  // --- CARD 2: EUROPA-RISIKO & ENERGIE / TERMS-OF-TRADE ---
  const eu = fd.euRisk || {};
  const btp = eu.btpBund;
  const oat = eu.oatBund;
  const ttf = eu.ttf;
  const brent = eu.brent;
  const spColor = (bps, warnAt) => bps >= warnAt ? "var(--weak)" : "var(--text)";

  cEu.innerHTML = `
    <div class="fxd-card-head">
      <div>
        <div class="fxd-card-title">2. Europa-Risiko &amp; Energie (Terms-of-Trade)</div>
        <div class="fxd-card-sub">Peripherie-Spreads (BTP/OAT vs. Bund) + Erdgas TTF &amp; Brent als EUR-Belastungsfilter</div>
      </div>
      <span class="status-pill ${escHtml(eu.cls || "neutral")}" style="padding:2px 8px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(eu.label || "—")}</span>
    </div>
    <div class="fxd-kv-grid mono">
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>BTP&minus;Bund 10Y (IT&minus;DE)</span><span>${btp && btp.bps >= 135 ? "⚠ Stress" : "OK"}</span></div>
        <div class="fxd-kv-val" style="color:${btp ? spColor(btp.bps, 135) : "var(--text)"};">${btp ? `+${btp.bps.toFixed(0)} bps` : "—"}</div>
        <div class="fxd-kv-meta">
          <span>${btp ? `IT ${btp.legA.toFixed(2)}% / DE ${btp.legB.toFixed(2)}%` : "—"}</span>
          <span>5T: ${btp ? fmtBp(btp.d5Bps, true) : "—"}</span>
        </div>
      </div>
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>OAT&minus;Bund 10Y (FR&minus;DE)</span><span>${oat && oat.bps >= 95 ? "⚠ Erhöht" : "OK"}</span></div>
        <div class="fxd-kv-val" style="color:${oat ? spColor(oat.bps, 95) : "var(--text)"};">${oat ? `+${oat.bps.toFixed(0)} bps` : "—"}</div>
        <div class="fxd-kv-meta">
          <span>${oat ? `FR ${oat.legA.toFixed(2)}% / DE ${oat.legB.toFixed(2)}%` : "—"}</span>
          <span>5T: ${oat ? fmtBp(oat.d5Bps, true) : "—"}</span>
        </div>
      </div>
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>TTF Erdgas (Europa)</span><span>€/MWh</span></div>
        <div class="fxd-kv-val" style="color:${ttf && ttf.last >= 55 ? "var(--weak)" : "var(--text)"};">${ttf ? `€${Number(ttf.last).toFixed(2)}` : "—"}</div>
        <div class="fxd-kv-meta">
          <span>1T: ${ttf ? fmtPct(ttf.d1Pct) : "—"}</span>
          <span>5T: ${ttf ? fmtPct(ttf.d5Pct) : "—"}</span>
        </div>
      </div>
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>Brent Rohöl</span><span>USD/bbl</span></div>
        <div class="fxd-kv-val" style="color:${brent && brent.last >= 85 ? "var(--neutral)" : "var(--text)"};">${brent ? `$${Number(brent.last).toFixed(2)}` : "—"}</div>
        <div class="fxd-kv-meta">
          <span>1T: ${brent ? fmtPct(brent.d1Pct) : "—"}</span>
          <span>5T: ${brent ? fmtPct(brent.d5Pct) : "—"}</span>
        </div>
      </div>
    </div>
    <div class="fxd-note">
      ${Array.isArray(eu.flags) && eu.flags.length
        ? `<strong>Aktive Belastungsfaktoren:</strong> ${eu.flags.map(escHtml).join(" · ")} — steigende EU-Energiepreise &amp; breite Peripherie-Spreads dämpfen EUR-Rallyes.`
        : "Keine akuten Stress-Signale aus EU-Staatsanleihen oder Energiemärkten."}
    </div>
  `;

  // --- CARD 3: REALZINSEN (US 10Y TIPS VS BREAKEVEN) & 2s10s KURVE ---
  const rc = fd.realCurve || {};
  const nom10 = rc.us10Nom;
  const real10 = rc.us10Real;
  const be10 = rc.us10Breakeven;
  const realShare = (typeof nom10 === "number" && typeof real10 === "number" && nom10 > 0)
    ? Math.max(10, Math.min(90, Math.round((real10 / nom10) * 100)))
    : 55;
  const u210 = rc.us2s10s;
  const d210 = rc.de2s10s;

  cReal.innerHTML = `
    <div class="fxd-card-head">
      <div>
        <div class="fxd-card-title">3. Realzinsen (US TIPS) &amp; Zinskurven-Steilheit (2s10s)</div>
        <div class="fxd-card-sub">Nominalzins-Zerlegung (Realzins vs. Breakeven-Inflation) + US/DE 2s10s Kurven-Regime</div>
      </div>
      <span class="status-pill ${escHtml(rc.verdictCls || "neutral")}" style="padding:2px 8px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(rc.verdict || "—")}</span>
    </div>
    <div class="fxd-kv-grid mono">
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>US 10Y Realzins (TIPS)</span><span>${rc.asOf ? escHtml(rc.asOf) : "UST"}</span></div>
        <div class="fxd-kv-val" style="color:#f59e0b;">${typeof real10 === "number" ? `${real10.toFixed(2)}%` : "—"}</div>
        <div class="fxd-kv-meta">
          <span>1T: ${fmtBp(rc.us10RealD1Bps, true)}</span>
          <span>5T: ${fmtBp(rc.us10RealD5Bps, true)}</span>
        </div>
      </div>
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>US 10Y Breakeven (Infl.)</span><span>Nom ${typeof nom10 === "number" ? nom10.toFixed(2) + "%" : "—"}</span></div>
        <div class="fxd-kv-val" style="color:#38bdf8;">${typeof be10 === "number" ? `${be10.toFixed(2)}%` : "—"}</div>
        <div class="fxd-kv-meta">
          <span>5T: ${fmtBp(rc.us10BreakevenD5Bps, false)}</span>
          <span>TIPS 5Y ${typeof rc.us5Real === "number" ? rc.us5Real.toFixed(2) + "%" : "—"} · 30Y ${typeof rc.us30Real === "number" ? rc.us30Real.toFixed(2) + "%" : "—"}</span>
        </div>
      </div>
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>US 2s10s Kurve</span><span>${u210 ? escHtml(u210.regime || "") : "—"}</span></div>
        <div class="fxd-kv-val">${u210 ? `${u210.bps >= 0 ? "+" : ""}${u210.bps.toFixed(1)} bp` : "—"}</div>
        <div class="fxd-kv-meta">
          <span>${u210 ? `10Y ${u210.legA.toFixed(2)}% − 2Y ${u210.legB.toFixed(2)}%` : "—"}</span>
          <span>5T: ${u210 ? fmtBp(u210.d5Bps, false) : "—"}</span>
        </div>
      </div>
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>DE 2s10s Kurve</span><span>${d210 ? escHtml(d210.regime || "") : "—"}</span></div>
        <div class="fxd-kv-val">${d210 ? `${d210.bps >= 0 ? "+" : ""}${d210.bps.toFixed(1)} bp` : "—"}</div>
        <div class="fxd-kv-meta">
          <span>${d210 ? `10Y ${d210.legA.toFixed(2)}% − 2Y ${d210.legB.toFixed(2)}%` : "—"}</span>
          <span>5T: ${d210 ? fmtBp(d210.d5Bps, false) : "—"}</span>
        </div>
      </div>
    </div>
    <div style="display:flex; flex-direction:column; gap:4px;">
      <div class="mono" style="display:flex; justify-content:space-between; font-size:10px; color:var(--text-muted);">
        <span>Realzins-Anteil am US 10Y: <strong style="color:#f59e0b;">${realShare}%</strong></span>
        <span>Breakeven-Inflation: <strong style="color:#38bdf8;">${100 - realShare}%</strong></span>
      </div>
      <div class="fxd-split-bar">
        <div style="width:${realShare}%; background:#f59e0b;"></div>
        <div style="width:${100 - realShare}%; background:#38bdf8;"></div>
      </div>
    </div>
  `;

  // --- CARD 4: RETAIL SENTIMENT (CONTRARIAN) & VOLATILITÄTS-REGIME / ERWARTETE RANGE ---
  const ret = fd.retailSentiment;
  const vol = fd.volatility;
  const retBar = ret ? `
    <div style="display:flex; flex-direction:column; gap:5px;">
      <div class="mono" style="display:flex; justify-content:space-between; font-size:11px;">
        <span style="color:var(--strong); font-weight:700;">Retail Long: ${ret.longPct.toFixed(1)}%</span>
        <span style="color:var(--weak); font-weight:700;">Retail Short: ${ret.shortPct.toFixed(1)}%</span>
      </div>
      <div class="fxd-split-bar">
        <div style="width:${ret.longPct}%; background:var(--strong);"></div>
        <div style="width:${ret.shortPct}%; background:var(--weak);"></div>
      </div>
      <div class="fxd-broker-chips mono">
        ${(ret.brokers || []).map(b => `<span class="fxd-broker-chip">${escHtml(b.name)}: <strong style="color:${b.longPct >= 65 ? "var(--weak)" : b.longPct <= 35 ? "var(--strong)" : "var(--text)"};">${b.longPct.toFixed(0)}% L</strong></span>`).join("")}
      </div>
    </div>
  ` : `<div style="font-size:11.5px; color:var(--text-muted);">Retail-Sentiment wird geladen…</div>`;

  const volBlock = vol ? `
    <div class="fxd-kv-grid mono">
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>Erwartete Tages- / Wochen-Range</span><span>${vol.eventUpliftPct > 0 ? `+${vol.eventUpliftPct}% Event` : "1σ"}</span></div>
        <div class="fxd-kv-val">&plusmn;${vol.dailyRangePips}p <span style="font-size:12px; font-weight:600; color:var(--text-muted);">/ Woche &plusmn;${vol.weeklyRangePips}p</span></div>
        <div class="fxd-kv-meta"><span>Wochenband: <strong>${vol.weekLow.toFixed(4)} – ${vol.weekHigh.toFixed(4)}</strong></span></div>
      </div>
      <div class="fxd-kv">
        <div class="fxd-kv-lbl"><span>Realisierte Vola (EUR/USD)</span><span class="status-pill ${escHtml(vol.cls)}" style="padding:1px 6px; font-size:9.5px;">${escHtml(vol.label)}</span></div>
        <div class="fxd-kv-val">${vol.rv10Pct.toFixed(2)}% <span style="font-size:11px; font-weight:600; color:var(--text-muted);">(10T)</span></div>
        <div class="fxd-kv-meta"><span>20T: <strong>${vol.rv20Pct.toFixed(2)}%</strong> · 60T: <strong>${vol.rv60Pct.toFixed(2)}%</strong></span></div>
      </div>
    </div>
  ` : "";

  cSent.innerHTML = `
    <div class="fxd-card-head">
      <div>
        <div class="fxd-card-title">4. Retail-Sentiment (Contrarian) &amp; Vola-Range</div>
        <div class="fxd-card-sub">Multi-Broker Retail Positioning (Kontraindikator) + realisierte Volatilität &amp; Wochen-Range</div>
      </div>
      ${ret ? `<span class="status-pill ${escHtml(ret.cls)}" style="padding:2px 8px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(ret.label)}</span>` : ""}
    </div>
    ${retBar}
    ${volBlock}
    <div class="fxd-note">
      ${ret ? escHtml(ret.note) : ""}${vol && vol.nextHighEvent ? ` <strong>Nächster Vola-Katalysator:</strong> ${escHtml(vol.nextHighEvent)} (${vol.highImpactCount} High-Impact-Event${vol.highImpactCount > 1 ? "s" : ""} in 5T).` : ""}
    </div>
  `;

  // --- CARD 5: US HIGH-YIELD-SPREAD (ICE BofA HY OAS · FRED BAMLH0A0HYM2) ---
  const cHy = document.getElementById("fxd-hyoas");
  if (cHy) {
    const hy = fd.hyOas;
    if (!hy) {
      cHy.innerHTML = `<div class="fxd-card-head"><div><div class="fxd-card-title">5. US High-Yield-Spread (ICE BofA HY OAS)</div><div class="fxd-card-sub">FRED BAMLH0A0HYM2 wird geladen…</div></div></div>`;
    } else {
      const hist = Array.isArray(hy.history) ? hy.history : [];
      let sparkSvg = "";
      if (hist.length >= 4) {
        const W = 380, H = 74, padX = 6, padY = 8;
        const vals = hist.map(p => Number(p.bps));
        const minV = Math.min(...vals, 300) - 10;
        const maxV = Math.max(...vals, 460) + 10;
        const span = Math.max(20, maxV - minV);
        const xOf = (i) => padX + (i / (hist.length - 1)) * (W - padX * 2);
        const yOf = (v) => H - padY - ((v - minV) / span) * (H - padY * 2);
        const ptsStr = hist.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.bps).toFixed(1)}`).join(" ");
        const areaStr = `${padX},${H - padY} ${ptsStr} ${(W - padX).toFixed(1)},${H - padY}`;
        const yStress = yOf(450);
        const lineCol = hy.cls === "weak" ? "#ef4444" : hy.cls === "neutral" ? "#f59e0b" : "#10b981";
        sparkSvg = `
          <div class="hy-spark-wrap">
            <div class="mono" style="display:flex; justify-content:space-between; font-size:9.5px; color:var(--text-muted); margin-bottom:2px;">
              <span>60T-Verlauf (${escHtml(hist[0].d)} – ${escHtml(hist[hist.length - 1].d)})</span>
              <span>Range: ${hy.min60Bps.toFixed(0)}–${hy.max60Bps.toFixed(0)} bps · Stress &ge; 450</span>
            </div>
            <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="none" style="display:block;">
              <line x1="${padX}" y1="${yStress.toFixed(1)}" x2="${W - padX}" y2="${yStress.toFixed(1)}" stroke="rgba(239,68,68,0.45)" stroke-dasharray="4 3" stroke-width="1"/>
              <text x="${W - padX - 2}" y="${Math.max(10, yStress - 3).toFixed(1)}" text-anchor="end" fill="rgba(239,68,68,0.75)" font-size="9" font-family="monospace">450 bp Stress</text>
              <polygon points="${areaStr}" fill="${lineCol}" fill-opacity="0.14"/>
              <polyline points="${ptsStr}" fill="none" stroke="${lineCol}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
              <circle cx="${xOf(hist.length - 1).toFixed(1)}" cy="${yOf(hy.bps).toFixed(1)}" r="3.2" fill="${lineCol}"/>
            </svg>
          </div>
        `;
      }
      cHy.innerHTML = `
        <div class="fxd-card-head">
          <div>
            <div class="fxd-card-title">5. US High-Yield-Spread (ICE BofA HY OAS)</div>
            <div class="fxd-card-sub">US-Kreditstress-Seismograf (FRED BAMLH0A0HYM2) · Stand ${escHtml(hy.asOf || "—")}</div>
          </div>
          <span class="status-pill ${escHtml(hy.cls || "neutral")}" style="padding:2px 8px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(hy.label || "—")}</span>
        </div>
        <div class="fxd-kv-grid mono">
          <div class="fxd-kv">
            <div class="fxd-kv-lbl"><span>Aktueller HY OAS</span><span>${hy.pct.toFixed(2)}%</span></div>
            <div class="fxd-kv-val" style="color:${hy.cls === "weak" ? "var(--weak)" : hy.cls === "neutral" ? "var(--neutral)" : "var(--strong)"};">${hy.bps.toFixed(0)} bps</div>
            <div class="fxd-kv-meta"><span>1T: ${fmtBp(hy.d1Bps, true)}</span><span>5T: ${fmtBp(hy.d5Bps, true)}</span></div>
          </div>
          <div class="fxd-kv">
            <div class="fxd-kv-lbl"><span>Mittelfrist-Trend (20T)</span><span>Schwelle 450 bp</span></div>
            <div class="fxd-kv-val">${hy.d20Bps >= 0 ? "+" : ""}${hy.d20Bps.toFixed(0)} bp</div>
            <div class="fxd-kv-meta"><span>60T-Tief: <strong>${hy.min60Bps.toFixed(0)}</strong></span><span>60T-Hoch: <strong>${hy.max60Bps.toFixed(0)}</strong></span></div>
          </div>
        </div>
        ${sparkSvg}
        <div class="fxd-note">${escHtml(hy.note || "")}</div>
      `;
    }
  }

  // --- CARD 6: FED POLICY-ERROR 3-PUNKTE-AMPEL ---
  const cPe = document.getElementById("fxd-policyerror");
  if (cPe) {
    const pe = fd.policyError;
    if (!pe) {
      cPe.innerHTML = `<div class="fxd-card-head"><div><div class="fxd-card-title">6. Fed Policy-Error-Radar (3-Punkte-Ampel)</div><div class="fxd-card-sub">Daten werden geladen…</div></div></div>`;
    } else {
      const ism = pe.ism || {};
      const cl = pe.claims || {};
      const st = pe.steep || {};
      const rowCls = (obj) => obj.hit ? "pe-hit" : obj.watch ? "pe-watch" : "";
      const dotCls = (obj) => obj.hit ? "hit" : obj.watch ? "watch" : "";
      const stTag = (obj) => obj.hit
        ? `<strong style="color:var(--weak);">ALARM</strong>`
        : obj.watch
          ? `<strong style="color:var(--neutral);">BEOBACHTEN</strong>`
          : `<strong style="color:var(--strong);">OK</strong>`;

      const ismValTxt = (typeof ism.orders === "number" && typeof ism.prices === "number")
        ? `Orders <strong>${ism.orders.toFixed(1)}</strong> · Prices <strong>${ism.prices.toFixed(1)}</strong>`
        : "—";
      const ismSrvTxt = (typeof ism.srvOrders === "number" && typeof ism.srvPrices === "number")
        ? ` · Services ${ism.srvOrders.toFixed(1)} / ${ism.srvPrices.toFixed(1)}`
        : "";

      const clValTxt = typeof cl.valK === "number"
        ? `<strong>${cl.valK.toFixed(1)}k</strong> <span style="color:var(--text-muted);">(4W: ${cl.d4wK >= 0 ? "+" : ""}${Number(cl.d4wK || 0).toFixed(1)}k)</span>`
        : "—";

      const stValTxt = (typeof st.us2y === "number" && typeof st.us10y === "number")
        ? `2Y <strong>${st.us2y.toFixed(2)}%</strong> · 10Y <strong>${st.us10y.toFixed(2)}%</strong>`
        : "—";
      const stDynTxt = (typeof st.us2yD10Bps === "number" && typeof st.s2s10sD10Bps === "number")
        ? `10T: 2Y ${st.us2yD10Bps >= 0 ? "+" : ""}${st.us2yD10Bps.toFixed(0)}bp · 2s10s ${st.s2s10sD10Bps >= 0 ? "+" : ""}${st.s2s10sD10Bps.toFixed(0)}bp`
        : "";

      cPe.innerHTML = `
        <div class="fxd-card-head">
          <div>
            <div class="fxd-card-title">6. Fed Policy-Error-Radar (3-Punkte-Ampel)</div>
            <div class="fxd-card-sub">Frühwarnsystem für Stagflation, Arbeitsmarkt-Bruch &amp; Bull Steepening</div>
          </div>
          <span class="status-pill ${escHtml(pe.cls || "neutral")}" style="padding:2px 8px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(pe.label || "—")}</span>
        </div>
        <div class="pe-lights-list">
          <div class="pe-row ${rowCls(ism)}">
            <div class="pe-left">
              <span class="pe-dot ${dotCls(ism)}"></span>
              <div>
                <div class="pe-title">1. ISM Stagflation (New Orders &lt; 48 &amp; Prices &gt; 60)</div>
                <div class="pe-sub mono">Mfg Stand ${escHtml(ism.asOf || "—")}${escHtml(ismSrvTxt)}</div>
              </div>
            </div>
            <div class="pe-right mono">
              <div>${ismValTxt}</div>
              <div>${stTag(ism)}</div>
            </div>
          </div>

          <div class="pe-row ${rowCls(cl)}">
            <div class="pe-left">
              <span class="pe-dot ${dotCls(cl)}"></span>
              <div>
                <div class="pe-title">2. Initial Claims 4W-Schnitt (&gt; 240k · FRED IC4WSA)</div>
                <div class="pe-sub mono">Stand ${escHtml(cl.asOf || "—")} · Puffer bis 240k: ${typeof cl.valK === "number" ? `${(240 - cl.valK).toFixed(1)}k` : "—"}</div>
              </div>
            </div>
            <div class="pe-right mono">
              <div>${clValTxt}</div>
              <div>${stTag(cl)}</div>
            </div>
          </div>

          <div class="pe-row ${rowCls(st)}">
            <div class="pe-left">
              <span class="pe-dot ${dotCls(st)}"></span>
              <div>
                <div class="pe-title">3. Bull Steepening (US02Y &lt; 4,50% &amp; US10Y &gt; 4,80%)</div>
                <div class="pe-sub mono">${escHtml(stDynTxt || "Prüft Level- & 10T-Steepening-Dynamik")}</div>
              </div>
            </div>
            <div class="pe-right mono">
              <div>${stValTxt}</div>
              <div>${stTag(st)}</div>
            </div>
          </div>
        </div>
        <div class="fxd-note">${escHtml(pe.verdict || "")}</div>
      `;
    }
  }

  // --- CARD 7: US10Y − US02Y ZINSKURVEN-SPREAD & EUR/USD-AUSWIRKUNG ---
  const c210 = document.getElementById("fxd-us2s10s");
  if (c210) {
    const u = fd.realCurve?.us2s10s;
    if (!u || typeof u.bps !== "number") {
      c210.innerHTML = `<div class="fxd-card-head"><div><div class="fxd-card-title">7. US-Zinskurven-Spread (US10Y &minus; US02Y) &amp; EUR/USD-Einfluss</div><div class="fxd-card-sub">US-Renditekurve wird geladen…</div></div></div>`;
    } else {
      const hist = Array.isArray(u.history) ? u.history : [];
      let chartSvg = "";
      if (hist.length >= 4) {
        const W = 520, H = 96, padX = 8, padY = 10;
        const vals = hist.map(p => Number(p.bps));
        const minV = Math.min(...vals, -5) - 4;
        const maxV = Math.max(...vals, 25) + 4;
        const span = Math.max(15, maxV - minV);
        const xOf = (i) => padX + (i / (hist.length - 1)) * (W - padX * 2);
        const yOf = (v) => H - padY - ((v - minV) / span) * (H - padY * 2);
        const yZero = yOf(0);
        const ptsStr = hist.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.bps).toFixed(1)}`).join(" ");
        const areaStr = `${padX},${yZero.toFixed(1)} ${ptsStr} ${(W - padX).toFixed(1)},${yZero.toFixed(1)}`;
        const lineCol = u.inverted ? "#ef4444" : (u.eurUsdCls === "strong" ? "#10b981" : u.eurUsdCls === "weak" ? "#f59e0b" : "#38bdf8");
        chartSvg = `
          <div class="hy-spark-wrap" style="display:flex; flex-direction:column; justify-content:space-between;">
            <div class="mono" style="display:flex; justify-content:space-between; font-size:10px; color:var(--text-muted); margin-bottom:3px;">
              <span>US10Y &minus; US02Y Verlauf (${escHtml(hist[0].d)} – ${escHtml(hist[hist.length - 1].d)})</span>
              <span>Range: ${Number(u.minBps).toFixed(1)} bis ${Number(u.maxBps).toFixed(1)} bp · Inversion &lt; 0 bp</span>
            </div>
            <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="none" style="display:block;">
              <rect x="${padX}" y="${yZero.toFixed(1)}" width="${W - padX * 2}" height="${Math.max(0, H - padY - yZero).toFixed(1)}" fill="rgba(239,68,68,0.08)"/>
              <line x1="${padX}" y1="${yZero.toFixed(1)}" x2="${W - padX}" y2="${yZero.toFixed(1)}" stroke="rgba(239,68,68,0.6)" stroke-dasharray="4 3" stroke-width="1.2"/>
              <text x="${W - padX - 2}" y="${Math.max(10, yZero - 3).toFixed(1)}" text-anchor="end" fill="rgba(239,68,68,0.8)" font-size="9.5" font-family="monospace">0 bp (Inversion)</text>
              <polygon points="${areaStr}" fill="${lineCol}" fill-opacity="0.14"/>
              <polyline points="${ptsStr}" fill="none" stroke="${lineCol}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>
              <circle cx="${xOf(hist.length - 1).toFixed(1)}" cy="${yOf(u.bps).toFixed(1)}" r="3.6" fill="${lineCol}"/>
            </svg>
          </div>
        `;
      }

      const fmtLegD = (v) => typeof v === "number"
        ? `<strong style="color:${v > 0.5 ? "var(--weak)" : v < -0.5 ? "var(--strong)" : "var(--text-secondary)"};">${v >= 0 ? "+" : ""}${v.toFixed(1)} bp</strong>`
        : "—";
      const rk = u.regimeKey || "STABLE";
      const spCol = u.inverted ? "var(--weak)" : u.bps < 20 ? "var(--neutral)" : "var(--strong)";

      c210.innerHTML = `
        <div class="fxd-card-head">
          <div>
            <div class="fxd-card-title">7. US-Zinskurven-Spread (US10Y &minus; US02Y) &amp; EUR/USD-Einfluss</div>
            <div class="fxd-card-sub">Zinsdifferenz zwischen 10-jährigen und 2-jährigen US-Staatsanleihen · Zustand: <strong>${escHtml(u.shapeLabel || u.regime || "—")}</strong></div>
          </div>
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
            <span class="stance-chip mono" style="font-size:10.5px;">${escHtml(u.regime || "—")}</span>
            <span class="status-pill ${escHtml(u.eurUsdCls || "neutral")}" style="padding:2px 9px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(u.eurUsdTag || "EUR/USD →")}</span>
          </div>
        </div>

        <div class="yc210-layout">
          <div class="fxd-kv-grid mono">
            <div class="fxd-kv">
              <div class="fxd-kv-lbl"><span>Spread (US10Y &minus; US02Y)</span><span>${(u.bps / 100).toFixed(2)}%</span></div>
              <div class="fxd-kv-val" style="color:${spCol};">${u.bps >= 0 ? "+" : ""}${u.bps.toFixed(1)} bps</div>
              <div class="fxd-kv-meta">
                <span>1T: ${fmtBp(u.d1Bps, false)}</span>
                <span>5T: ${fmtBp(u.d5Bps, false)}</span>
                <span>20T: ${typeof u.d20Bps === "number" ? fmtBp(u.d20Bps, false) : "—"}</span>
              </div>
            </div>
            <div class="fxd-kv">
              <div class="fxd-kv-lbl"><span>Bein-Zerlegung (5T &Delta;)</span><span>Welches Bein treibt?</span></div>
              <div class="fxd-kv-val" style="font-size:15px;">10Y ${Number(u.legA).toFixed(2)}% <span style="color:var(--text-muted);">&minus;</span> 2Y ${Number(u.legB).toFixed(2)}%</div>
              <div class="fxd-kv-meta">
                <span>US10Y 5T: ${fmtLegD(u.us10D5Bps)}</span>
                <span>US02Y 5T: ${fmtLegD(u.us2D5Bps)}</span>
              </div>
            </div>
          </div>
          ${chartSvg}
        </div>

        <div class="yc210-regimes">
          <div class="yc210-reg-chip ${rk === "BULL_STEEP" ? "active" : ""}">
            <strong>Bull Steepener (2Y &darr;&darr;)</strong>
            <span style="color:var(--strong); font-weight:700;">EUR/USD &uarr; Bullish</span> &middot; Markt preist Fed-Cuts ein
          </div>
          <div class="yc210-reg-chip ${rk === "BEAR_FLAT" ? "active" : ""}">
            <strong>Bear Flattener (2Y &uarr;&uarr;)</strong>
            <span style="color:var(--weak); font-weight:700;">EUR/USD &darr; Bearish</span> &middot; Hawkische Fed / Higher-for-Longer
          </div>
          <div class="yc210-reg-chip ${rk === "BULL_FLAT" ? "active" : ""}">
            <strong>Bull Flattener (10Y &darr;&darr;)</strong>
            <span style="color:var(--neutral); font-weight:700;">EUR/USD &darr;/&rarr; Gebremst</span> &middot; Safe-Haven-10Y, 2Y hält USD
          </div>
          <div class="yc210-reg-chip ${rk === "BEAR_STEEP" ? "active" : ""}">
            <strong>Bear Steepener (10Y &uarr;&uarr;)</strong>
            <span style="color:var(--neutral); font-weight:700;">EUR/USD &harr; Volatil</span> &middot; Inflation / Defizit (TIPS prüfen!)
          </div>
        </div>

        <div class="fxd-note"><strong>Was das aktuell für EUR/USD bedeutet:</strong> ${escHtml(u.eurUsdMeaning || "")}</div>
      `;
    }
  }

  // ---- Card 8: Live 4-Quadrant Economic Cycle Compass & Playbook ----
  const cycEl = document.getElementById("fxd-macrocycle");
  if (cycEl) {
    const cyc = fd.macroCycle;
    if (!cyc || !cyc.usa || !Array.isArray(cyc.quads)) {
      cycEl.innerHTML = `
        <div class="fxd-card-head">
          <div>
            <div class="fxd-card-title">8. Live Wirtschaftszyklus-Kompass (4-Quadranten-Playbook)</div>
            <div class="fxd-card-sub">Zinsen, Zinskurven &amp; Wirtschaftszyklus (Quad #1–#4)</div>
          </div>
        </div>
        <div class="fxd-note">Wirtschaftszyklus-Daten werden beim nächsten Live-Update berechnet …</div>`;
    } else {
      if (window._cycSelectedQuad == null) {
        window._cycSelectedQuad = cyc.usa.quad || 2;
      }
      const selId = Number(window._cycSelectedQuad) || cyc.usa.quad || 2;
      const activeQ = cyc.quads.find((q) => q.id === selId) || cyc.quads[1];
      const sig = cyc.signals || {};

      // Plot USA & EUR pins onto 400x280 SVG quadrant grid (x in [-100..100], y in [-100..100])
      const W = 400, H = 276;
      const padL = 22, padR = 22, padT = 24, padB = 24;
      const cx = W / 2, cy = H / 2;
      const halfW = (W - padL - padR) / 2;
      const halfH = (H - padT - padB) / 2;
      const mapX = (x) => cx + (Math.max(-95, Math.min(95, Number(x) || 0)) / 100) * halfW;
      const mapY = (y) => cy - (Math.max(-95, Math.min(95, Number(y) || 0)) / 100) * halfH;

      const usPx = mapX(cyc.usa.x), usPy = mapY(cyc.usa.y);
      const euPx = mapX(cyc.eur.x), euPy = mapY(cyc.eur.y);

      const qFill = (qid) => {
        if (qid === selId) {
          if (qid === 1) return "rgba(34, 197, 94, 0.16)";
          if (qid === 2) return "rgba(245, 158, 11, 0.17)";
          if (qid === 3) return "rgba(239, 68, 68, 0.16)";
          return "rgba(59, 130, 246, 0.16)";
        }
        return "rgba(255, 255, 255, 0.018)";
      };

      const radarSvg = `
        <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="4-Quadranten Wirtschaftszyklus Radar USA und Eurozone">
          <!-- 4 Quadrant Backgrounds (clickable) -->
          <rect x="${padL}" y="${padT}" width="${halfW}" height="${halfH}" fill="${qFill(1)}" stroke="rgba(148,163,184,0.16)" rx="6" data-cyc-quad="1" style="cursor:pointer;"/>
          <rect x="${cx}" y="${padT}" width="${halfW}" height="${halfH}" fill="${qFill(2)}" stroke="rgba(148,163,184,0.16)" rx="6" data-cyc-quad="2" style="cursor:pointer;"/>
          <rect x="${cx}" y="${cy}" width="${halfW}" height="${halfH}" fill="${qFill(3)}" stroke="rgba(148,163,184,0.16)" rx="6" data-cyc-quad="3" style="cursor:pointer;"/>
          <rect x="${padL}" y="${cy}" width="${halfW}" height="${halfH}" fill="${qFill(4)}" stroke="rgba(148,163,184,0.16)" rx="6" data-cyc-quad="4" style="cursor:pointer;"/>

          <!-- Crosshair Axes -->
          <line x1="${padL}" y1="${cy}" x2="${W - padR}" y2="${cy}" stroke="rgba(148,163,184,0.45)" stroke-width="1.2" stroke-dasharray="4 3"/>
          <line x1="${cx}" y1="${padT}" x2="${cx}" y2="${H - padB}" stroke="rgba(148,163,184,0.45)" stroke-width="1.2" stroke-dasharray="4 3"/>

          <!-- Axis Labels -->
          <text x="${cx}" y="14" text-anchor="middle" fill="#4ade80" font-size="10" font-weight="800">▲ EXPANSION · HIGH BETA (β)</text>
          <text x="${cx}" y="${H - 7}" text-anchor="middle" fill="#f87171" font-size="10" font-weight="800">▼ KONTRAKTION · LOW BETA (β)</text>
          <text x="${padL + 4}" y="${cy - 5}" text-anchor="start" fill="#60a5fa" font-size="9.5" font-weight="700">← DEFLATION</text>
          <text x="${W - padR - 4}" y="${cy - 5}" text-anchor="end" fill="#fbbf24" font-size="9.5" font-weight="700">INFLATION →</text>

          <!-- Quadrant Titles -->
          <text x="${padL + 10}" y="${padT + 18}" fill="#cbd5e1" font-size="11" font-weight="800" data-cyc-quad="1" style="cursor:pointer;">Quad #1</text>
          <text x="${padL + 10}" y="${padT + 31}" fill="#94a3b8" font-size="9.5" data-cyc-quad="1" style="cursor:pointer;">Aufschwung (EUR/USD ↑)</text>

          <text x="${W - padR - 10}" y="${padT + 18}" text-anchor="end" fill="#cbd5e1" font-size="11" font-weight="800" data-cyc-quad="2" style="cursor:pointer;">Quad #2</text>
          <text x="${W - padR - 10}" y="${padT + 31}" text-anchor="end" fill="#94a3b8" font-size="9.5" data-cyc-quad="2" style="cursor:pointer;">Boom (Spät: USD ↑)</text>

          <text x="${W - padR - 10}" y="${H - padB - 18}" text-anchor="end" fill="#cbd5e1" font-size="11" font-weight="800" data-cyc-quad="3" style="cursor:pointer;">Quad #3</text>
          <text x="${W - padR - 10}" y="${H - padB - 6}" text-anchor="end" fill="#94a3b8" font-size="9.5" data-cyc-quad="3" style="cursor:pointer;">Abschwung / Stagflation</text>

          <text x="${padL + 10}" y="${H - padB - 18}" fill="#cbd5e1" font-size="11" font-weight="800" data-cyc-quad="4" style="cursor:pointer;">Quad #4</text>
          <text x="${padL + 10}" y="${H - padB - 6}" fill="#94a3b8" font-size="9.5" data-cyc-quad="4" style="cursor:pointer;">Rezession (Dovish Fed)</text>

          <!-- Live EUR Pin -->
          <circle cx="${euPx.toFixed(1)}" cy="${euPy.toFixed(1)}" r="11" fill="rgba(96,165,250,0.22)"/>
          <circle cx="${euPx.toFixed(1)}" cy="${euPy.toFixed(1)}" r="5.5" fill="#60a5fa" stroke="#0b1120" stroke-width="1.8"/>
          <text x="${(euPx - 10).toFixed(1)}" y="${(euPy + 16).toFixed(1)}" text-anchor="middle" fill="#93c5fd" font-size="10" font-weight="800">EUR</text>

          <!-- Live USA Pin (Primary Cycle Driver) -->
          <circle cx="${usPx.toFixed(1)}" cy="${usPy.toFixed(1)}" r="14" fill="rgba(251,191,36,0.22)"/>
          <circle cx="${usPx.toFixed(1)}" cy="${usPy.toFixed(1)}" r="6.5" fill="#fbbf24" stroke="#0b1120" stroke-width="2"/>
          <text x="${(usPx + 2).toFixed(1)}" y="${(usPy - 12).toFixed(1)}" text-anchor="middle" fill="#fde68a" font-size="10.5" font-weight="800">USA</text>
        </svg>
      `;

      const fmtSign = (v, unit) => (typeof v === "number" && Number.isFinite(v)) ? `${v > 0 ? "+" : ""}${v.toFixed(1)}${unit}` : "—";
      const tabsHtml = cyc.quads.map((q) => {
        const isSel = q.id === selId;
        const isUsNow = q.id === cyc.usa.quad;
        const isEuNow = q.id === cyc.eur.quad;
        let liveTag = "";
        if (isUsNow && isEuNow) liveTag = `<span class="cyc-live-badge">USA + EUR</span>`;
        else if (isUsNow) liveTag = `<span class="cyc-live-badge">USA JETZT</span>`;
        else if (isEuNow) liveTag = `<span class="cyc-live-badge" style="background:rgba(96,165,250,0.2);color:#93c5fd;border-color:rgba(96,165,250,0.45);">EUR JETZT</span>`;
        return `
          <button type="button" class="cyc-qtab ${isSel ? "selected" : ""}" data-cyc-quad="${q.id}">
            <div class="cyc-qtab-top"><span>${escHtml(q.code)}</span>${liveTag}</div>
            <div class="cyc-qtab-name">${escHtml(q.name)}</div>
            <div class="cyc-qtab-sub">${escHtml(q.eurUsdTag)}</div>
          </button>
        `;
      }).join("");

      cycEl.innerHTML = `
        <div class="fxd-card-head">
          <div>
            <div class="fxd-card-title">8. Live Wirtschaftszyklus-Kompass &amp; Playbook (Quad #1–#4)</div>
            <div class="fxd-card-sub">Zinsen, Zinskurven &amp; Makro-Zyklus · USA: <strong>${escHtml(cyc.usa.phaseLabel)}</strong> &middot; Europa: <strong>${escHtml(cyc.eur.phaseLabel)}</strong></div>
          </div>
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
            <span class="status-pill ${escHtml(cyc.fxBiasCls || "neutral")}" style="padding:2px 10px; font-size:10.8px;"><span class="status-dot"></span>${escHtml(cyc.fxBiasTag || "EUR/USD →")}</span>
          </div>
        </div>

        <div class="cyc-layout">
          <div class="cyc-radar-box">
            <div class="cyc-svg-wrap">${radarSvg}</div>
            <div class="cyc-pin-legend">
              <span class="cyc-pin-item"><span class="cyc-dot usa"></span><strong>USA:</strong> ${escHtml(cyc.usa.summary || "—")}</span>
              <span class="cyc-pin-item"><span class="cyc-dot eur"></span><strong>EUR:</strong> ${escHtml(cyc.eur.summary || "—")}</span>
            </div>
            <div class="cyc-signals-grid mono">
              <div class="cyc-sig-chip">
                <span class="cyc-sig-lbl">US02Y / US10Y</span>
                <span class="cyc-sig-val">${sig.us2y ? sig.us2y.toFixed(2) + "%" : "—"} / ${sig.us10y ? sig.us10y.toFixed(2) + "%" : "—"}</span>
                <span class="cyc-sig-sub">5T: ${fmtSign(sig.us2yD5Bps, "bp")} / ${fmtSign(sig.us10yD5Bps, "bp")}</span>
              </div>
              <div class="cyc-sig-chip">
                <span class="cyc-sig-lbl">Zinskurve (2s10s)</span>
                <span class="cyc-sig-val">${typeof sig.s2s10sBps === "number" ? (sig.s2s10sBps >= 0 ? "+" : "") + sig.s2s10sBps.toFixed(1) + " bp" : "—"}</span>
                <span class="cyc-sig-sub">${escHtml(sig.ycRegime || "—")}</span>
              </div>
              <div class="cyc-sig-chip">
                <span class="cyc-sig-lbl">VIX / MOVE (Bonds)</span>
                <span class="cyc-sig-val">${sig.vix ? Number(sig.vix).toFixed(1) : "—"} / ${sig.move ? Number(sig.move).toFixed(1) : "—"}</span>
                <span class="cyc-sig-sub">HY OAS: ${sig.hyOasBps ? Math.round(sig.hyOasBps) + " bp" : "—"}</span>
              </div>
            </div>
          </div>

          <div class="cyc-right">
            <div class="cyc-diag-box">
              <strong>Aktuelle Zyklus-Einordnung (Stand ${escHtml(cyc.asOf || "—")}):</strong><br/>
              ${escHtml(cyc.diagnosis || "")}
            </div>

            <div class="cyc-quad-tabs" role="tablist" aria-label="Wirtschaftszyklus Quadranten Playbook">
              ${tabsHtml}
            </div>

            <div class="cyc-detail-card">
              <div class="cyc-detail-head">
                <div>
                  <strong style="font-size:13.5px; color:var(--text);">${escHtml(activeQ.code)} &middot; ${escHtml(activeQ.name)}</strong>
                  <span style="font-size:11px; color:var(--text-muted); margin-left:7px;">${escHtml(activeQ.tag)}</span>
                </div>
                <span class="status-pill ${escHtml(activeQ.eurUsdCls || "neutral")}" style="padding:2px 9px; font-size:10.5px;"><span class="status-dot"></span>${escHtml(activeQ.eurUsdTag)}</span>
              </div>

              <div class="cyc-detail-grid">
                <div class="cyc-detail-item">
                  <span class="cyc-detail-lbl">Makro &amp; Notenbank</span>
                  <div>${escHtml(activeQ.macro)}</div>
                  <div style="margin-top:3px; color:var(--text); font-weight:600;">${escHtml(activeQ.cb)}</div>
                </div>
                <div class="cyc-detail-item">
                  <span class="cyc-detail-lbl">Zinskurve &amp; Volatilität</span>
                  <div>${escHtml(activeQ.curve)}</div>
                  <div style="margin-top:3px; color:var(--text-muted);">${escHtml(activeQ.vol)}</div>
                </div>
                <div class="cyc-detail-item long-box">
                  <span class="cyc-detail-lbl" style="color:#4ade80;">Favorisierte Assets (Long)</span>
                  ${escHtml(activeQ.longAssets)}
                </div>
                <div class="cyc-detail-item short-box">
                  <span class="cyc-detail-lbl" style="color:#f87171;">Meiden / Untergewichten (Short)</span>
                  ${escHtml(activeQ.shortAssets)}
                </div>
              </div>

              <div class="cyc-fx-box">
                <strong>EUR/USD-Implikation in ${escHtml(activeQ.code)} (${escHtml(activeQ.name)}):</strong> ${escHtml(activeQ.eurUsdImpl)}
              </div>
            </div>
          </div>
        </div>
      `;

      if (!cycEl._cycBound) {
        cycEl._cycBound = true;
        cycEl.addEventListener("click", (e) => {
          const hit = e.target.closest("[data-cyc-quad]");
          if (!hit) return;
          const qid = Number(hit.getAttribute("data-cyc-quad"));
          if (qid >= 1 && qid <= 4) {
            window._cycSelectedQuad = qid;
            renderFxDesk();
          }
        });
      }
    }
  }
}

function updateDeskStickyBar() {
  const sessEl = document.getElementById("desk-session-pill");
  const cdEl = document.getElementById("desk-countdown-pill");
  if (!sessEl && !cdEl) return;

  const now = new Date();
  // Convert to Europe/Berlin local hour & weekday cleanly
  let berlinHour = now.getUTCHours() + 1;
  let berlinMin = now.getUTCMinutes();
  let berlinDay = now.getUTCDay();
  try {
    const fmt = new Intl.DateTimeFormat("de-DE", {
      timeZone: "Europe/Berlin",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).map(p => [p.type, p.value]));
    berlinHour = Number(parts.hour);
    berlinMin = Number(parts.minute);
    const wd = String(parts.weekday || "").toLowerCase();
    if (wd.startsWith("sa")) berlinDay = 6;
    else if (wd.startsWith("so")) berlinDay = 0;
    else berlinDay = 1;
  } catch (_) {}

  if (sessEl) {
    const mins = berlinHour * 60 + berlinMin;
    const hm = `${String(berlinHour).padStart(2, "0")}:${String(berlinMin).padStart(2, "0")} MEZ`;
    let sCls = "desk-chip";
    let sTxt = `Off-Peak · ${hm}`;
    if (berlinDay === 6 || (berlinDay === 0 && berlinHour < 23)) {
      sTxt = `Wochenende · ${hm}`;
    } else if (mins >= 16 * 60 + 45 && mins <= 17 * 60 + 15) {
      sCls = "desk-chip live-amber";
      sTxt = `London Fix (17:00) · ${hm}`;
    } else if (mins >= 14 * 60 && mins < 17 * 60) {
      sCls = "desk-chip live-green";
      sTxt = `London–NY Overlap · ${hm}`;
    } else if (mins >= 8 * 60 && mins < 14 * 60) {
      sCls = "desk-chip live-green";
      sTxt = `London Session · ${hm}`;
    } else if (mins >= 17 * 60 && mins < 22 * 60) {
      sCls = "desk-chip live-green";
      sTxt = `NY Session · ${hm}`;
    } else {
      sTxt = `Asia Session · ${hm}`;
    }
    sessEl.className = sCls;
    sessEl.innerHTML = `<span class="status-dot"></span>${escHtml(sTxt)}`;
  }

  if (cdEl) {
    const nowMs = Date.now();
    const cal = Array.isArray(state?.calendar) ? state.calendar : [];
    const nextHi = cal
      .map(ev => ({ ev, ms: ev.sortKey ? Date.parse(ev.sortKey) : NaN }))
      .filter(x => x.ev.impact === "High" && Number.isFinite(x.ms) && x.ms > nowMs)
      .sort((a, b) => a.ms - b.ms)[0];

    if (!nextHi) {
      cdEl.className = "desk-chip live-green";
      cdEl.innerHTML = `<span class="status-dot"></span>Kein High-Impact-Event offen`;
    } else {
      const diffSec = Math.max(0, Math.floor((nextHi.ms - nowMs) / 1000));
      const d = Math.floor(diffSec / 86400);
      const h = Math.floor((diffSec % 86400) / 3600);
      const m = Math.floor((diffSec % 3600) / 60);
      const s = diffSec % 60;
      const tStr = d > 0
        ? `${d}T ${h}h ${String(m).padStart(2, "0")}m`
        : h > 0
          ? `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`
          : `${m}m ${String(s).padStart(2, "0")}s`;
      const shortT = String(nextHi.ev.title || "Event").slice(0, 26);
      const cls = diffSec <= 1800
        ? "desk-chip live-red"
        : diffSec <= 7200
          ? "desk-chip live-amber"
          : "desk-chip";
      const prefix = diffSec <= 1800 ? "⚠ SPERRE: " : "⏳ ";
      cdEl.className = cls;
      cdEl.title = `${nextHi.ev.ccy} · ${nextHi.ev.title} (${nextHi.ev.date} ${nextHi.ev.time} MEZ)`;
      cdEl.innerHTML = `<span class="status-dot"></span>${prefix}${escHtml(shortT)} in ${tStr}`;
    }
  }
}

function initDeskStickyNav() {
  if (window._deskStickyInit) return;
  window._deskStickyInit = true;
  updateDeskStickyBar();
  setInterval(updateDeskStickyBar, 1000);

  const pills = Array.from(document.querySelectorAll(".desk-nav-pill"));
  const sections = pills
    .map(p => ({ pill: p, el: document.getElementById(p.dataset.target || "") }))
    .filter(x => x.el);

  pills.forEach(p => {
    p.addEventListener("click", (e) => {
      const target = document.getElementById(p.dataset.target || "");
      if (!target) return;
      e.preventDefault();
      const y = target.getBoundingClientRect().top + window.scrollY - 66;
      window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
      pills.forEach(x => x.classList.toggle("active", x === p));
    });
  });

  if (sections.length) {
    let ticking = false;
    window.addEventListener("scroll", () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        const y = window.scrollY + 110;
        let activeIdx = 0;
        for (let i = 0; i < sections.length; i++) {
          if (sections[i].el.offsetTop <= y) activeIdx = i;
        }
        pills.forEach((p, i) => p.classList.toggle("active", i === activeIdx));
        ticking = false;
      });
    }, { passive: true });
  }
}

// ============================================================================
// 1-BLICK-MASTER-SYNTHESE (6-SÄULEN-ENTSCHEIDUNGS-BOARD GANZ OBEN)
// ============================================================================
function renderMasterSynthesis() {
  const el = document.getElementById("master-synth-bar");
  if (!el || !state) return;

  // Pillar 1: Zinsen & 5T-Repricing
  const rp = state.ratePath || {};
  const rt = state.ratesTrio || {};
  const rep5 = typeof rp.netRepricing5dBps === "number" ? rp.netRepricing5dBps : null;
  const sp5 = typeof rt.stats?.spread2y?.d5Bps === "number" ? rt.stats.spread2y.d5Bps : null;
  let p1Dir = "neut", p1Txt = "Neutral", p1Sub = "Kein klarer 5T-Zinsimpuls";
  const zScoreSum = (rep5 !== null ? (rep5 > 3 ? 1 : rep5 < -3 ? -1 : 0) : 0)
    + (sp5 !== null ? (sp5 < -3 ? 1 : sp5 > 3 ? -1 : 0) : 0);
  if (zScoreSum >= 1) {
    p1Dir = "bull"; p1Txt = "Bullish ↑";
  } else if (zScoreSum <= -1) {
    p1Dir = "bear"; p1Txt = "Bearish ↓";
  }
  const drv = rt.spreadDecomp?.driverShort ? ` · ${rt.spreadDecomp.driverShort}` : "";
  if (sp5 !== null) p1Sub = `Spread 5T ${sp5 >= 0 ? "+" : ""}${sp5.toFixed(1)}bp${drv}`;
  else if (rep5 !== null) p1Sub = `5T-Repr. ${rep5 >= 0 ? "+" : ""}${rep5.toFixed(1)}bp`;

  // Pillar 2: Short-Term Fair Value (STFV)
  const fv = state.fairValue || {};
  const zNow = typeof fv.zScore === "number" ? fv.zScore : null;
  const misP = typeof fv.mispricingPips === "number" ? fv.mispricingPips : null;
  let p2Dir = "neut", p2Txt = "Fair →", p2Sub = "Im Fair-Value-Band";
  if (zNow !== null) {
    if (zNow <= -0.75) { p2Dir = "bull"; p2Txt = "Unterbew. ↑"; }
    else if (zNow >= 0.75) { p2Dir = "bear"; p2Txt = "Überbew. ↓"; }
    p2Sub = `${zNow >= 0 ? "+" : ""}${zNow.toFixed(1)}σ${misP !== null ? ` (${misP >= 0 ? "+" : ""}${Math.round(misP)}p)` : ""}`;
  }

  // Pillar 3: FX-Desk (EUR-Crosses, Europa-Risiko & US-Realzins)
  const fd = state.fxDesk || {};
  let p3Score = 0;
  if (fd.crosses?.verdict === "EUR_STRENGTH") p3Score += 1.2;
  else if (fd.crosses?.verdict === "EUR_WEAKNESS") p3Score -= 1.2;
  else if (fd.crosses?.verdict === "USD_DRIVEN") p3Score += (fd.crosses?.verdictCls === "strong" ? 1.0 : -1.0);
  if (fd.euRisk?.cls === "weak") p3Score -= 0.7;
  if (fd.realCurve?.verdictCls === "weak") p3Score -= 0.6;
  else if (fd.realCurve?.verdictCls === "strong") p3Score += 0.6;
  let p3Dir = "neut", p3Txt = "Gemischt →";
  if (p3Score >= 0.7) { p3Dir = "bull"; p3Txt = "Bullish ↑"; }
  else if (p3Score <= -0.7) { p3Dir = "bear"; p3Txt = "Bearish ↓"; }
  const p3Sub = fd.crosses?.verdict === "EUR_STRENGTH"
    ? `Crosses EUR ↑${fd.euRisk?.cls === "weak" ? " · EU-Stress" : ""}`
    : fd.crosses?.verdict === "EUR_WEAKNESS"
      ? "Breite EUR-Schwäche"
      : (fd.euRisk?.label || "Crosses & Realzins");

  // Pillar 4: Sentiment (Retail Contrarian + COT)
  const ret = fd.retailSentiment;
  const cot = state.marketContext?.cot || {};
  let p4Score = 0;
  if (ret?.signal === "CONTRARIAN_BEAR") p4Score -= 1.2;
  else if (ret?.signal === "CONTRARIAN_BULL") p4Score += 1.2;
  const levNet = (typeof cot.levLong === "number" && typeof cot.levShort === "number") ? (cot.levLong - cot.levShort) : 0;
  if (levNet > 20000) p4Score += 0.6;
  else if (levNet < -20000) p4Score -= 0.6;
  let p4Dir = "neut", p4Txt = "Neutral →";
  if (p4Score >= 0.7) { p4Dir = "bull"; p4Txt = "Bullish ↑"; }
  else if (p4Score <= -0.7) { p4Dir = "bear"; p4Txt = "Bearish ↓"; }
  const p4Sub = ret
    ? `Retail ${ret.longPct.toFixed(0)}% L · COT ${(levNet / 1000).toFixed(0)}K`
    : `COT Funds ${(levNet / 1000).toFixed(0)}K`;

  // Pillar 5: MTF-Chart & Technik
  const mtfSt = window._eurusdMtfState || {};
  const sig = (typeof latestMasterSignal !== "undefined" && latestMasterSignal) ? latestMasterSignal : null;
  let p5Dir = "neut", p5Txt = "Range →", p5Sub = "Kein klares Setup";
  const tfs = mtfSt.analyses || {};
  const techVotes = ["1D", "4H", "1H"].map(k => tfs[k]?.bias || tfs[k]?.trend || "").filter(Boolean);
  const tBull = techVotes.filter(b => /bull|up|long/i.test(b)).length;
  const tBear = techVotes.filter(b => /bear|down|short/i.test(b)).length;
  if (sig && sig.dir === "LONG") { p5Dir = "bull"; p5Txt = `LONG (${sig.grade || "OK"})`; p5Sub = sig.headline || "Chart bullish ausgerichtet"; }
  else if (sig && sig.dir === "SHORT") { p5Dir = "bear"; p5Txt = `SHORT (${sig.grade || "OK"})`; p5Sub = sig.headline || "Chart bearish ausgerichtet"; }
  else if (tBull >= 2) { p5Dir = "bull"; p5Txt = "Bullish ↑"; p5Sub = `${tBull}/3 HTF (D/4H/1H) bullish`; }
  else if (tBear >= 2) { p5Dir = "bear"; p5Txt = "Bearish ↓"; p5Sub = `${tBear}/3 HTF (D/4H/1H) bearish`; }

  // Pillar 6: Event- & Vola-Risiko
  const nowMs = Date.now();
  const nextHi = (state.calendar || [])
    .map(ev => ({ ev, ms: ev.sortKey ? Date.parse(ev.sortKey) : NaN }))
    .filter(x => x.ev.impact === "High" && Number.isFinite(x.ms) && x.ms > nowMs)
    .sort((a, b) => a.ms - b.ms)[0];
  const hrsToHi = nextHi ? (nextHi.ms - nowMs) / 3600000 : 999;
  const volPips = fd.volatility?.dailyRangePips;
  let p6Dir = "bull", p6Txt = "Frei ✓", p6Sub = volPips ? `Erw. Tag ±${volPips}p` : "Kein High-Event <24h";
  if (hrsToHi <= 2.0) {
    p6Dir = "bear"; p6Txt = "⚠ Sperre";
    p6Sub = `${String(nextHi.ev.title || "Event").slice(0, 18)} (<2h)`;
  } else if (hrsToHi <= 24.0) {
    p6Dir = "neut"; p6Txt = "Vorsicht";
    p6Sub = `${String(nextHi.ev.title || "Event").slice(0, 18)} (${Math.round(hrsToHi)}h)`;
  }

  // Synthesize Master Bias & Conflict Warning across the 5 directional pillars
  const dirPillars = [
    { name: "Zinsen", dir: p1Dir },
    { name: "STFV", dir: p2Dir },
    { name: "FX-Desk", dir: p3Dir },
    { name: "Sentiment", dir: p4Dir },
    { name: "Chart", dir: p5Dir }
  ];
  const bulls = dirPillars.filter(p => p.dir === "bull");
  const bears = dirPillars.filter(p => p.dir === "bear");

  let panelCls = "is-neut", pillCls = "neutral", biasLbl = "NEUTRAL / ABWARTEN";
  let sizingTxt = "Kein klares Übergewicht — nur auf A+ Liquiditäts-Sweeps warten oder Flat bleiben.";

  if (bulls.length >= 3 && bears.length === 0) {
    panelCls = "is-bull"; pillCls = "strong"; biasLbl = "STRONG LONG BIAS ↑";
    sizingTxt = "Hohe Konfluenz auf der Long-Seite → <strong>volle Größe (1,0 % Risiko)</strong> auf Pullbacks in Discount/OB.";
  } else if (bears.length >= 3 && bulls.length === 0) {
    panelCls = "is-bear"; pillCls = "weak"; biasLbl = "STRONG SHORT BIAS ↓";
    sizingTxt = "Hohe Konfluenz auf der Short-Seite → <strong>volle Größe (1,0 % Risiko)</strong> auf Pullbacks in Premium/OB.";
  } else if (bulls.length > bears.length) {
    panelCls = "is-bull"; pillCls = "strong"; biasLbl = "LONG-BEVORZUGUNG ↑";
    const conflict = bears.length ? `<strong>Konflikt:</strong> ${bears.map(x => x.name).join(" & ")} dagegen → <strong>halbe Größe (0,5 % Risiko)</strong> &amp; Bestätigung abwarten.` : "Solides Long-Übergewicht → Pullback-Entries bevorzugen.";
    sizingTxt = conflict;
  } else if (bears.length > bulls.length) {
    panelCls = "is-bear"; pillCls = "weak"; biasLbl = "SHORT-BEVORZUGUNG ↓";
    const conflict = bulls.length ? `<strong>Konflikt:</strong> ${bulls.map(x => x.name).join(" & ")} dagegen → <strong>halbe Größe (0,5 % Risiko)</strong> &amp; Bestätigung abwarten.` : "Solides Short-Übergewicht → Pullback-Entries bevorzugen.";
    sizingTxt = conflict;
  } else if (bulls.length > 0 && bears.length > 0) {
    panelCls = "is-neut"; pillCls = "neutral"; biasLbl = "KONFLIKT / GEMISCHT ↔";
    sizingTxt = `<strong>Gegensignale:</strong> ${bulls.map(x => x.name).join(", ")} (↑) vs. ${bears.map(x => x.name).join(", ")} (↓) → <strong>reduzierte Größe / abwarten</strong> bis eine Seite bricht.`;
  }

  if (hrsToHi <= 2.0 && nextHi) {
    sizingTxt = `<strong>⚠ Event-Sperre vor ${escHtml(nextHi.ev.title)} (&lt;2h):</strong> Keine neuen Positionen vor Release — erst Post-News-Reaktion handeln. (${sizingTxt})`;
  } else if (hrsToHi <= 12.0 && nextHi) {
    sizingTxt += ` · <strong>Event-Hinweis:</strong> ${escHtml(nextHi.ev.title)} in ca. ${Math.max(1, Math.round(hrsToHi))}h.`;
  }

  const cards = [
    { lbl: "1. Zinsen", dir: p1Dir, txt: p1Txt, sub: p1Sub, href: "#rates-trio-panel" },
    { lbl: "2. STFV", dir: p2Dir, txt: p2Txt, sub: p2Sub, href: "#stfv-panel" },
    { lbl: "3. FX-Desk", dir: p3Dir, txt: p3Txt, sub: p3Sub, href: "#fx-desk-panel" },
    { lbl: "4. Sent./COT", dir: p4Dir, txt: p4Txt, sub: p4Sub, href: "#cot-legacy-section" },
    { lbl: "5. MTF-Chart", dir: p5Dir, txt: p5Txt, sub: p5Sub, href: "#mtf-section" },
    { lbl: "6. Events/Vola", dir: p6Dir, txt: p6Txt, sub: p6Sub, href: "#cal-tbody" }
  ];

  window._currentMasterBiasLabel = biasLbl;
  el.className = `panel msynth-panel ${panelCls}`;
  el.innerHTML = `
    <div class="msynth-top">
      <div class="msynth-verdict-row">
        <span class="eyebrow" style="margin:0;">1-Blick-Master-Synthese</span>
        <span class="status-pill ${pillCls}" style="font-size:11.5px; padding:3px 10px;"><span class="status-dot"></span>${escHtml(biasLbl)}</span>
        <span class="mono" style="font-size:11px; color:var(--text-muted);">${bulls.length} Bullish · ${bears.length} Bearish · ${5 - bulls.length - bears.length} Neutral</span>
      </div>
      <div class="msynth-action">${sizingTxt}</div>
    </div>
    <div class="msynth-pillars">
      ${cards.map(c => `
        <a href="${c.href}" class="msynth-pillar ${c.dir}">
          <div class="msynth-p-head">
            <span>${escHtml(c.lbl)}</span>
            <span class="msynth-p-dir ${c.dir} mono">${escHtml(c.txt)}</span>
          </div>
          <div class="msynth-p-sub mono" title="${escHtml(c.sub)}">${escHtml(c.sub)}</div>
        </a>
      `).join("")}
    </div>
  `;
}

// ============================================================================
// PRICE & EVENT ALERT ENGINE (WEB AUDIO CHIME + BROWSER NOTIFICATIONS + 30S POLL)
// ============================================================================
const DESK_ALERTS_KEY = "eurusd_desk_alerts_v1";
const DESK_ALERT_CFG_KEY = "eurusd_desk_alert_cfg_v1";

function _loadDeskAlerts() {
  try {
    const arr = JSON.parse(localStorage.getItem(DESK_ALERTS_KEY) || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}

function _syncAlertsToDesktopBackend() {
  if (!window.__EURUSD_DESKTOP_APP__) return;
  try {
    const rawAlerts = JSON.parse(localStorage.getItem(DESK_ALERTS_KEY) || "[]");
    const rawCfg = JSON.parse(localStorage.getItem(DESK_ALERT_CFG_KEY) || "{}");
    fetch("/api/alert-prefs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alerts: Array.isArray(rawAlerts) ? rawAlerts : [], cfg: rawCfg || {} })
    }).catch(() => {});
  } catch (_) {}
}

function _saveDeskAlerts(arr) {
  try { localStorage.setItem(DESK_ALERTS_KEY, JSON.stringify(arr)); } catch (_) {}
  _syncAlertsToDesktopBackend();
}

function _loadDeskAlertCfg() {
  try {
    const c = JSON.parse(localStorage.getItem(DESK_ALERT_CFG_KEY) || "{}");
    return {
      event15: c.event15 !== false,
      results: c.results !== false,
      sweep: !!c.sweep,
      bias: !!c.bias,
      trio: !!c.trio,
      sticky: c.sticky !== false,
      sound: c.sound !== false,
      selectedEvents: (c.selectedEvents && typeof c.selectedEvents === "object") ? c.selectedEvents : null,
      firedEvents: (c.firedEvents && typeof c.firedEvents === "object") ? c.firedEvents : {},
      firedResults: (c.firedResults && typeof c.firedResults === "object") ? c.firedResults : {},
      lastSignals: (c.lastSignals && typeof c.lastSignals === "object") ? c.lastSignals : {}
    };
  } catch (_) {
    return {
      event15: true, results: true, sweep: false, bias: false, trio: false,
      sticky: true, sound: true, selectedEvents: null, firedEvents: {}, firedResults: {}, lastSignals: {}
    };
  }
}

function _saveDeskAlertCfg(cfg) {
  try { localStorage.setItem(DESK_ALERT_CFG_KEY, JSON.stringify(cfg)); } catch (_) {}
  _syncAlertsToDesktopBackend();
}

function _calEvKey(ev) {
  return `${String(ev.sortKey || "").slice(0, 16)}_${String(ev.ccy || "").toUpperCase()}_${String(ev.title || "")}`;
}

function _isEventWatched(ev, cfg) {
  const k = _calEvKey(ev);
  if (cfg.selectedEvents && Object.prototype.hasOwnProperty.call(cfg.selectedEvents, k)) {
    return !!cfg.selectedEvents[k];
  }
  // Default: all High-impact events watched automatically
  return ev.impact === "High";
}

function playAlertChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = [880, 1174.66, 1318.5];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t0 = ctx.currentTime + i * 0.13;
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.16, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.30);
    });
  } catch (_) {}
}

function showDeskAlertToast(title, body) {
  const el = document.getElementById("desk-alert-toast");
  if (!el) return;
  el.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:10px;">
      <strong style="color:var(--neutral);">&#128276; ${escHtml(title)}</strong>
      <button type="button" id="btn-toast-close" class="btn btn-xs">✕</button>
    </div>
    <div style="color:var(--text-secondary); line-height:1.4;">${escHtml(body)}</div>
  `;
  el.classList.remove("hidden");
  const clsBtn = document.getElementById("btn-toast-close");
  if (clsBtn) clsBtn.addEventListener("click", () => el.classList.add("hidden"));
  if (window._deskToastTimer) clearTimeout(window._deskToastTimer);
  window._deskToastTimer = setTimeout(() => el.classList.add("hidden"), 20000);
}

const _popupIconCache = {};
function _makePopupIconDataUrl(dir) {
  const key = dir === "bull" ? "bull" : dir === "bear" ? "bear" : "neut";
  if (_popupIconCache[key]) return _popupIconCache[key];
  try {
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 64;
    const ctx = c.getContext("2d");
    if (!ctx) return undefined;
    ctx.fillStyle = key === "bull" ? "#0d8a3c" : key === "bear" ? "#e10000" : "#b45309";
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(0, 0, 64, 64, 12) : ctx.fillRect(0, 0, 64, 64);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 36px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(key === "bull" ? "↑" : key === "bear" ? "↓" : "→", 32, 34);
    const url = c.toDataURL("image/png");
    _popupIconCache[key] = url;
    return url;
  } catch (_) {
    return undefined;
  }
}

function fireDeskAlert(title, body, tag = "", opts = {}) {
  const cfg = _loadDeskAlertCfg();
  if (cfg.sound) playAlertChime();
  showDeskAlertToast(title, body);
  if (window.__EURUSD_DESKTOP_APP__) {
    fetch("/api/desktop-notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        body,
        tag: tag || "",
        dir: (opts && opts.dir) || "neut",
        sticky: !!cfg.sticky
      })
    }).catch(() => {});
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    try {
      const iconUrl = opts && opts.dir ? _makePopupIconDataUrl(opts.dir) : undefined;
      const n = new Notification(title, {
        body,
        tag: tag || undefined,
        icon: iconUrl,
        requireInteraction: !!cfg.sticky
      });
      n.onclick = () => {
        try { window.focus(); } catch (_) {}
        n.close();
      };
    } catch (_) {}
  }
}

function _fmtNewsReleaseTime(ev) {
  if (ev && ev.sortKey) {
    const ms = Date.parse(ev.sortKey);
    if (Number.isFinite(ms)) {
      try {
        const s = new Intl.DateTimeFormat("de-DE", {
          timeZone: "Europe/Berlin",
          hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
        }).format(new Date(ms));
        return `${s} MEZ`;
      } catch (_) {}
    }
  }
  const t = String(ev?.time || "").trim();
  if (/^\d{1,2}:\d{2}$/.test(t)) return `${t}:00 MEZ`;
  return t ? `${t} MEZ` : new Date().toLocaleTimeString("de-DE") + " MEZ";
}

function _buildNewsReleasePayload(ev) {
  const imp = typeof _evalCalendarEventImpact === "function"
    ? _evalCalendarEventImpact(ev, true)
    : { cls: "neut", tag: "Neutral →", note: "" };
  const hasAct = ev.actual && !["", "Offen", "Vergangen", "—"].includes(String(ev.actual).trim());
  const se = (!hasAct && ev.speechEval && typeof ev.speechEval === "object") ? ev.speechEval : null;

  let dir = imp.cls === "bull" ? "bull" : imp.cls === "bear" ? "bear" : "neut";
  if (se) dir = se.dir === "BULL" ? "bull" : se.dir === "BEAR" ? "bear" : "neut";

  const ccy = String(ev.ccy || "").toUpperCase();
  const titleClean = String(ev.title || "News").trim();
  const titleUpper = (titleClean.toUpperCase().startsWith(ccy + " ") || !ccy ? titleClean : `${ccy} ${titleClean}`).toUpperCase();
  const timeStr = _fmtNewsReleaseTime(ev);
  const previous = (ev.previous && String(ev.previous).trim() !== "") ? String(ev.previous).trim() : "—";
  const consensus = (ev.forecast && String(ev.forecast).trim() !== "") ? String(ev.forecast).trim() : "—";
  const actual = hasAct ? String(ev.actual).trim() : (se ? (se.tone || "REDE") : "—");

  const impactTag = dir === "bull"
    ? "EUR/USD ↑ BULLISH"
    : dir === "bear"
      ? "EUR/USD ↓ BEARISH"
      : "EUR/USD → NEUTRAL";

  let impactWhy = "IM RAHMEN";
  if (dir === "bull") impactWhy = ccy === "EUR" ? "EUR GESTÄRKT" : "USD GESCHWÄCHT";
  else if (dir === "bear") impactWhy = ccy === "USD" ? "USD GESTÄRKT" : "EUR GESCHWÄCHT";
  if (se && se.reactionText) impactWhy = `${impactWhy} · ${se.reactionText}`.toUpperCase();

  const noteDetail = se
    ? `${se.tone || ""}${se.reactionText ? " · " + se.reactionText : ""}${se.summary ? " — " + se.summary : ""}`
    : (imp.note || `${impactTag} (${impactWhy})`);

  const notifTitle = `${impactTag} | ${titleUpper}`;
  const notifBody = hasAct
    ? `${timeStr} | PREVIOUS: ${previous} | CONSENSUS: ${consensus} | ACTUAL: ${actual}\nEINFLUSS: ${impactTag} (${impactWhy}) — ${noteDetail}`
    : `${timeStr} | ${noteDetail}\nEINFLUSS: ${impactTag}`;

  return {
    key: _calEvKey(ev) + ":" + actual,
    timeStr,
    titleUpper,
    previous,
    consensus,
    actual,
    isSpeech: !hasAct && !!se,
    speechNote: se ? (se.tone || se.summary || "Ausgewertet") : "",
    dir,
    impactTag,
    impactWhy,
    notifTitle,
    notifBody
  };
}

window._newsTapeItems = window._newsTapeItems || [];
window._newsTapeIdx = 0;

function renderNewsReleaseTape(flash = false) {
  const wrap = document.getElementById("news-release-tape");
  const txtEl = document.getElementById("news-tape-text");
  const pagerEl = document.getElementById("news-tape-pager");
  const idxEl = document.getElementById("news-tape-idx");
  const reopenBtn = document.getElementById("btn-news-tape-reopen");
  const items = window._newsTapeItems || [];

  if (reopenBtn) {
    reopenBtn.classList.toggle("hidden", !items.length);
  }
  if (!wrap || !txtEl || !items.length) return;

  if (window._newsTapeIdx < 0) window._newsTapeIdx = 0;
  if (window._newsTapeIdx >= items.length) window._newsTapeIdx = items.length - 1;
  const item = items[window._newsTapeIdx];

  wrap.classList.remove("news-tape-bull", "news-tape-bear", "news-tape-neut", "news-tape-flash");
  wrap.classList.add(item.dir === "bull" ? "news-tape-bull" : item.dir === "bear" ? "news-tape-bear" : "news-tape-neut");

  const sep = `<span class="news-tape-sep">|</span>`;
  if (item.isSpeech) {
    txtEl.innerHTML = `
      <span>${escHtml(item.timeStr)}</span>${sep}
      <span>${escHtml(item.titleUpper)}</span>${sep}
      <span class="news-tape-actual">${escHtml(item.speechNote)}</span>${sep}
      <span class="news-tape-impact">${escHtml(item.impactTag)} · ${escHtml(item.impactWhy)}</span>
    `;
  } else {
    txtEl.innerHTML = `
      <span>${escHtml(item.timeStr)}</span>${sep}
      <span>${escHtml(item.titleUpper)}</span>${sep}
      <span>PREVIOUS: ${escHtml(item.previous)}</span>${sep}
      <span>CONSENSUS: ${escHtml(item.consensus)}</span>${sep}
      <span class="news-tape-actual">ACTUAL: ${escHtml(item.actual)}</span>${sep}
      <span class="news-tape-impact">${escHtml(item.impactTag)} · ${escHtml(item.impactWhy)}</span>
    `;
  }

  if (pagerEl && idxEl) {
    pagerEl.classList.toggle("hidden", items.length <= 1);
    idxEl.textContent = `${window._newsTapeIdx + 1}/${items.length}`;
  }

  if (flash) {
    void wrap.offsetWidth;
    wrap.classList.add("news-tape-flash");
  }
}

function pushNewsReleaseTape(payload, autoOpen = true) {
  if (!payload) return;
  const items = window._newsTapeItems || [];
  const existIdx = items.findIndex(x => x.key === payload.key);
  if (existIdx >= 0) items.splice(existIdx, 1);
  items.unshift(payload);
  if (items.length > 15) items.length = 15;
  window._newsTapeItems = items;
  window._newsTapeIdx = 0;

  const wrap = document.getElementById("news-release-tape");
  if (wrap && autoOpen) wrap.classList.remove("hidden");
  renderNewsReleaseTape(autoOpen);
}

function seedRecentNewsTape() {
  if (!Array.isArray(state?.calendar)) return;
  const nowMs = Date.now();
  const recent = state.calendar
    .filter(ev => {
      if (!ev.sortKey || (ev.impact !== "High" && ev.impact !== "Medium")) return false;
      const ms = Date.parse(ev.sortKey);
      if (!Number.isFinite(ms)) return false;
      const ageMin = (nowMs - ms) / 60000;
      const hasAct = ev.actual && !["", "Offen", "Vergangen", "—"].includes(String(ev.actual).trim());
      return ageMin >= -5 && ageMin <= 1440 && (hasAct || !!ev.speechEval);
    })
    .sort((a, b) => Date.parse(a.sortKey) - Date.parse(b.sortKey));

  if (!recent.length) return;
  recent.forEach(ev => {
    const ms = Date.parse(ev.sortKey);
    const isVeryFresh = ((nowMs - ms) / 60000) <= 45;
    pushNewsReleaseTape(_buildNewsReleasePayload(ev), isVeryFresh);
  });
}

function renderDeskEventSelector() {
  const listEl = document.getElementById("desk-alert-events-list");
  const cntEl = document.getElementById("alert-ev-sel-cnt");
  if (!listEl) return;

  const cfg = _loadDeskAlertCfg();
  const cal = (state?.calendar || []).filter(ev => ev.impact === "High" || ev.impact === "Medium");
  if (!cal.length) {
    listEl.innerHTML = `<div style="color:var(--text-muted); padding:6px 2px;">Keine High/Medium Kalender-Events geladen.</div>`;
    if (cntEl) cntEl.textContent = "";
    return;
  }

  const nowMs = Date.now();
  // Show upcoming events first, then recent past events (last 24h)
  const relevant = cal
    .map(ev => ({ ev, ms: ev.sortKey ? Date.parse(ev.sortKey) : NaN }))
    .filter(x => !Number.isFinite(x.ms) || x.ms >= nowMs - 24 * 3600000)
    .sort((a, b) => (a.ms || 0) - (b.ms || 0));

  let selCnt = 0;
  listEl.innerHTML = relevant.map(({ ev, ms }) => {
    const k = _calEvKey(ev);
    const checked = _isEventWatched(ev, cfg);
    if (checked) selCnt++;
    const isPast = Number.isFinite(ms) && ms < nowMs;
    const impCls = ev.impact === "High" ? "high" : "medium";
    const hasAct = ev.actual && !["Offen", "Vergangen", "—"].includes(String(ev.actual).trim());
    const rightTxt = hasAct
      ? `<span style="color:var(--accent); font-weight:700;">Ist ${escHtml(ev.actual)}</span>`
      : (ev.speechEval ? `<span style="color:var(--accent);">${escHtml(ev.speechEval.dir === "BULL" ? "EUR ↑" : ev.speechEval.dir === "BEAR" ? "EUR ↓" : "Neut.")}</span>` : (isPast ? `<span style="color:var(--text-muted);">Verg.</span>` : `<span style="color:var(--text-muted);">${escHtml(ev.date)} ${escHtml(ev.time)}</span>`));
    return `
      <label class="alert-ev-row">
        <span class="alert-ev-left">
          <input type="checkbox" class="alert-ev-chk" data-evkey="${escHtml(k)}" ${checked ? "checked" : ""} />
          <span class="impact-badge ${impCls}" style="padding:1px 4px; font-size:9px;">${ev.impact === "High" ? "H" : "M"}</span>
          <strong style="color:var(--text-secondary);">${escHtml(ev.ccy)}</strong>
          <span class="alert-ev-title" title="${escHtml(ev.title)}">${escHtml(ev.title)}</span>
        </span>
        <span style="white-space:nowrap; font-size:10px;">${rightTxt}</span>
      </label>
    `;
  }).join("");

  if (cntEl) cntEl.textContent = `(${selCnt}/${relevant.length} aktiv)`;

  listEl.querySelectorAll(".alert-ev-chk").forEach(chk => {
    chk.addEventListener("change", () => {
      const c = _loadDeskAlertCfg();
      if (!c.selectedEvents) {
        c.selectedEvents = {};
        relevant.forEach(({ ev }) => { c.selectedEvents[_calEvKey(ev)] = (ev.impact === "High"); });
      }
      c.selectedEvents[chk.dataset.evkey] = chk.checked;
      _saveDeskAlertCfg(c);
      renderDeskEventSelector();
    });
  });
}

function renderDeskAlertList() {
  const listEl = document.getElementById("desk-alert-list");
  const cntEl = document.getElementById("desk-alert-count");
  const btnEl = document.getElementById("btn-desk-alerts");
  const alerts = _loadDeskAlerts();
  const activeCnt = alerts.filter(a => a.active).length;
  const firedCnt = alerts.filter(a => !a.active && a.firedAt).length;

  if (cntEl) cntEl.textContent = activeCnt > 0 ? `(${activeCnt})` : "";
  if (btnEl) btnEl.classList.toggle("has-fired", firedCnt > 0);
  if (!listEl) return;

  const spot = Number(state?.meta?.spotRate || 0);
  if (!alerts.length) {
    listEl.innerHTML = `<div style="color:var(--text-muted); padding:6px 2px;">Noch keine Preis-Alarme gesetzt. Nutze die Schnellwahl (+25p / PDH / Sessions) oder gib einen Kurs ein.</div>`;
    return;
  }

  listEl.innerHTML = alerts.map(a => {
    const dirTxt = a.dir === "above" ? "≥" : "≤";
    const diffPips = spot > 0 ? ((a.price - spot) * 10000) : null;
    const distTxt = !a.active
      ? `<span style="color:var(--neutral);">Ausgelöst ${escHtml(a.firedAt || "")}</span>`
      : (diffPips !== null ? `<span style="color:var(--text-muted);">noch ${diffPips >= 0 ? "+" : ""}${diffPips.toFixed(0)}p</span>` : "");
    return `
      <div class="alert-row ${a.active ? "" : "fired"}">
        <div>
          <strong style="color:var(--text);">EUR/USD ${dirTxt} ${Number(a.price).toFixed(4)}</strong>
          ${a.note ? `<span style="color:var(--accent); margin-left:4px;">· ${escHtml(a.note)}</span>` : ""}
          <span style="margin-left:6px;">${distTxt}</span>
        </div>
        <button type="button" class="btn btn-xs alert-del-btn" data-aid="${escHtml(a.id)}" title="Alarm löschen">✕</button>
      </div>
    `;
  }).join("");

  listEl.querySelectorAll(".alert-del-btn").forEach(b => {
    b.addEventListener("click", () => {
      const next = _loadDeskAlerts().filter(x => x.id !== b.dataset.aid);
      _saveDeskAlerts(next);
      renderDeskAlertList();
    });
  });
}

function checkDeskAlerts(liveSpotOverride, isInitialBoot = false) {
  // CRITICAL: Price Alerts must ONLY ever evaluate against a verified real-time live tick
  // (never against stale cached data.json / yesterday's ECB Frankfurter rate!).
  const liveSpot = Number(liveSpotOverride);
  const hasVerifiedLiveSpot = Number.isFinite(liveSpot) && liveSpot > 0.5 && liveSpot < 2.0;
  const alerts = _loadDeskAlerts();
  let changed = false;

  // 1. Price Alerts (strictly live-spot-only)
  if (hasVerifiedLiveSpot && alerts.length) {
    for (const a of alerts) {
      if (!a.active) continue;
      const hit = (a.dir === "above" && liveSpot >= a.price) || (a.dir === "below" && liveSpot <= a.price);
      if (hit) {
        a.active = false;
        a.firedAt = new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
        changed = true;
        const dirWord = a.dir === "above" ? "gestiegen über" : "gefallen unter";
        fireDeskAlert(
          `EUR/USD Preis-Alarm (${Number(a.price).toFixed(4)})`,
          `Live-Kurs ist ${dirWord} ${Number(a.price).toFixed(4)} (Aktuell: ${liveSpot.toFixed(4)})${a.note ? " · " + a.note : ""}`,
          `price_${a.id}`,
          { dir: a.dir === "above" ? "bull" : "bear" }
        );
      }
    }
    if (changed) {
      _saveDeskAlerts(alerts);
      renderDeskAlertList();
    }
  }

  const cfg = _loadDeskAlertCfg();
  let cfgDirty = false;
  const nowMs = Date.now();

  // 2. Selected Calendar Events: 15-Min Pre-Warning + Published Results (PREVIOUS / CONSENSUS / ACTUAL + EUR/USD Impact!)
  if (Array.isArray(state?.calendar)) {
    for (const ev of state.calendar) {
      if (!ev.sortKey || (ev.impact !== "High" && ev.impact !== "Medium")) continue;
      if (!_isEventWatched(ev, cfg)) continue;
      const ms = Date.parse(ev.sortKey);
      if (!Number.isFinite(ms)) continue;
      const evKey = _calEvKey(ev);
      const diffMin = (ms - nowMs) / 60000;

      // 2a. 15-min Pre-Event Warning
      if (cfg.event15 && diffMin > 0 && diffMin <= 15 && !cfg.firedEvents[evKey]) {
        cfg.firedEvents[evKey] = nowMs;
        cfgDirty = true;
        const fcTxt = ev.forecast && ev.forecast !== "—" ? ` | CONSENSUS: ${ev.forecast}` : "";
        const prTxt = ev.previous && ev.previous !== "—" ? ` | PREVIOUS: ${ev.previous}` : "";
        fireDeskAlert(
          `IN ${Math.max(1, Math.round(diffMin))} MIN.: ${ev.ccy} ${ev.title}`,
          `${_fmtNewsReleaseTime(ev)}${prTxt}${fcTxt} — erhöhte EUR/USD-Volatilität erwartet.`,
          `pre_${evKey}`,
          { dir: "neut" }
        );
      }

      // 2b. Published News Result (Actual or Speech Evaluation) -> Breaking-News Tape + Windows Popup!
      if (cfg.results) {
        const hasAct = ev.actual && !["", "Offen", "Vergangen", "—"].includes(String(ev.actual).trim());
        const hasSe = Boolean(ev.speechEval && typeof ev.speechEval === "object");
        if (hasAct || hasSe) {
          const resSig = hasAct ? `act:${ev.actual}` : `se:${ev.speechEval.dir}:${ev.speechEval.summary || ""}`;
          if (cfg.firedResults[evKey] !== resSig) {
            const ageMin = (nowMs - ms) / 60000;
            // On initial page load, silently baseline old historical releases (>45 min old) so we never spam past days
            if (isInitialBoot && ageMin > 45) {
              cfg.firedResults[evKey] = resSig;
              cfgDirty = true;
            } else if (ageMin >= -5 && ageMin <= 180) {
              cfg.firedResults[evKey] = resSig;
              cfgDirty = true;
              const payload = _buildNewsReleasePayload(ev);
              pushNewsReleaseTape(payload, true);
              fireDeskAlert(
                payload.notifTitle,
                payload.notifBody,
                `res_${evKey}`,
                { dir: payload.dir }
              );
            }
          }
        }
      }
    }
  }

  // 3. Optional Dashboard Signal Change Alerts (Sweeps, Master Bias Flip, Rates Trio Divergence)
  const ls = cfg.lastSignals || {};
  const sweeps = window._eurusdMtfState?.allHtfSweeps || [];
  // allHtfSweeps is sorted newest-first; only consider confirmed (closed) fresh sweeps (< 2h old)
  const nowSec = Math.floor(nowMs / 1000);
  const latestSweep = sweeps.find(s => !s.isLive && s.ts && (nowSec - s.ts) <= 7200) || null;
  const sweepSig = latestSweep
    ? `${latestSweep.poolId || ""}_${latestSweep.dir || ""}_${Math.floor((latestSweep.ts || 0) / 3600)}`
    : "";
  if (sweepSig && ls.sweep !== sweepSig) {
    if (!isInitialBoot && cfg.sweep && ls.sweep !== undefined) {
      const sideLbl = latestSweep.dir === "BULL" ? "SSL Sweep (Long-Reversal)" : "BSL Sweep (Short-Reversal)";
      const lvlTxt = Number.isFinite(latestSweep.level) ? ` (${latestSweep.level.toFixed(5)})` : "";
      fireDeskAlert(
        `EUR/USD ${latestSweep.tf || ""} ${sideLbl}`,
        `${latestSweep.poolName || latestSweep.poolId || "Liquidity-Pool"}${lvlTxt} sauber per Kerzenschluss gesweept — Reversal-Setup im Chart prüfen.`,
        `sweep_${sweepSig}`,
        { dir: latestSweep.dir === "BULL" ? "bull" : "bear" }
      );
    }
    ls.sweep = sweepSig;
    cfgDirty = true;
  }

  const curBias = window._currentMasterBiasLabel || "";
  if (curBias && ls.bias !== curBias) {
    if (!isInitialBoot && cfg.bias && ls.bias) {
      fireDeskAlert(
        `EUR/USD Master-Bias gewechselt: ${curBias}`,
        `Vorher: ${ls.bias} → Neu: ${curBias} (6-Säulen-Synthese).`,
        `bias_${curBias}`,
        { dir: /Long/i.test(curBias) ? "bull" : /Short/i.test(curBias) ? "bear" : "neut" }
      );
    }
    ls.bias = curBias;
    cfgDirty = true;
  }

  const rtHead = state?.ratesTrio?.hasDifference ? (state.ratesTrio.headline || "Divergenz") : "SYNC";
  if (ls.trio !== rtHead) {
    if (!isInitialBoot && cfg.trio && ls.trio && rtHead !== "SYNC") {
      fireDeskAlert(
        `Zins-Trio Divergenz erkannt`,
        `${state.ratesTrio.detail || rtHead}`,
        `trio_${rtHead}`,
        { dir: "neut" }
      );
    }
    ls.trio = rtHead;
    cfgDirty = true;
  }

  if (cfgDirty) {
    cfg.lastSignals = ls;
    _saveDeskAlertCfg(cfg);
  }
}

let _liveSpotPollInFlight = false;
async function pollLiveSpotForAlerts(forceFetch = false) {
  if (_liveSpotPollInFlight) return;
  const active = _loadDeskAlerts().filter(a => a.active);
  if (!forceFetch && !active.length) return;
  _liveSpotPollInFlight = true;
  try {
    const r = await fetch("https://api.kraken.com/0/public/Ticker?pair=EURUSD&t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) return;
    const j = await r.json();
    const pairObj = j && j.result && (j.result.ZEURZUSD || j.result.EURUSD || Object.values(j.result)[0]);
    const liveP = pairObj && pairObj.c ? parseFloat(pairObj.c[0]) : NaN;
    if (Number.isFinite(liveP) && liveP > 0.5 && liveP < 2.0) {
      window._liveSpotPrice = Number(liveP.toFixed(5));
      window._liveSpotAt = Date.now();
      if (state && state.meta) {
        state.meta.spotRate = window._liveSpotPrice;
        const spEl = document.getElementById("spot-rate");
        if (spEl) spEl.textContent = liveP.toFixed(4);
      }
      checkDeskAlerts(liveP, false);
      renderDeskAlertList();
    }
  } catch (_) {} finally {
    _liveSpotPollInFlight = false;
  }
}

async function pollPendingEventResults() {
  const cfg = _loadDeskAlertCfg();
  if (!cfg.results || !Array.isArray(state?.calendar)) return;
  const nowMs = Date.now();
  const hasDueWatched = state.calendar.some(ev => {
    if (!ev.sortKey || !_isEventWatched(ev, cfg)) return false;
    const ms = Date.parse(ev.sortKey);
    if (!Number.isFinite(ms)) return false;
    const ageMin = (nowMs - ms) / 60000;
    const hasAct = ev.actual && !["", "Offen", "Vergangen", "—"].includes(String(ev.actual).trim());
    return ageMin >= -1 && ageMin <= 35 && !hasAct && !ev.speechEval;
  });
  if (!hasDueWatched) return;
  try {
    const isLocal = Boolean(window.__EURUSD_DESKTOP_APP__) || /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname || "");
    const url = isLocal ? `/api/calendar-live?t=${Date.now()}` : `./data.json?t=${Date.now()}`;
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) return;
    const fresh = await r.json();
    if (fresh && Array.isArray(fresh.calendar) && fresh.calendar.length) {
      state.calendar = fresh.calendar;
      if (fresh.fomcOfficial) state.fomcOfficial = fresh.fomcOfficial;
      if (fresh.centralBanks && fresh.centralBanks.USD && state.centralBanks) {
        state.centralBanks.USD = fresh.centralBanks.USD;
        renderHero();
      }
      renderCalendar();
      renderBestOfBriefing();
      renderDeskEventSelector();
      checkDeskAlerts(null, false);
    }
  } catch (_) {}
}

function _getDeskSessionLevels() {
  const tf = state?.candles?.timeframes || {};
  const m15 = Array.isArray(tf["15M"]) ? tf["15M"] : [];
  const h1 = Array.isArray(tf["1H"]) ? tf["1H"] : [];
  const raw = h1.length >= 24 ? h1.slice(-120) : m15.slice(-200);
  const merged = [];
  const seen = new Set();
  for (const c of [...raw, ...m15.slice(-140)]) {
    if (!Array.isArray(c) || c.length < 5) continue;
    const t = Number(c[0]);
    if (!Number.isFinite(t) || seen.has(t)) continue;
    seen.add(t);
    merged.push(c);
  }
  merged.sort((a, b) => Number(a[0]) - Number(b[0]));

  const out = { asiaH: null, asiaL: null, ldnH: null, ldnL: null, nyH: null, nyL: null };
  const pools = window._eurusdMtfState?.htfPools || [];
  const pMap = { "Asia H": "asiaH", "Asia L": "asiaL", "LDN H": "ldnH", "LDN L": "ldnL" };
  pools.forEach(p => {
    const k = pMap[p.id];
    if (k && typeof p.price === "number") out[k] = Number(p.price);
  });

  if (!merged.length) return out;
  const tagged = merged.map(c => ({ c, ..._cetDayAndHour(Number(c[0])) }));
  const days = [...new Set(tagged.map(x => x.day))];
  const latestDay = days[days.length - 1];
  const prevDay = days.length >= 2 ? days[days.length - 2] : null;

  const pickSession = (hStart, hEnd) => {
    let bars = tagged.filter(x => x.day === latestDay && x.hour >= hStart && x.hour < hEnd);
    if (bars.length < 1 && prevDay) {
      bars = tagged.filter(x => x.day === prevDay && x.hour >= hStart && x.hour < hEnd);
    }
    if (!bars.length) return null;
    return {
      high: Math.max(...bars.map(x => Number(x.c[2]))),
      low: Math.min(...bars.map(x => Number(x.c[3])))
    };
  };

  const asia = pickSession(0, 7);
  if (asia) {
    if (out.asiaH === null) out.asiaH = asia.high;
    if (out.asiaL === null) out.asiaL = asia.low;
  }
  const ldn = pickSession(8, 14);
  if (ldn) {
    if (out.ldnH === null) out.ldnH = ldn.high;
    if (out.ldnL === null) out.ldnL = ldn.low;
  }
  const ny = pickSession(14, 22);
  if (ny) {
    out.nyH = ny.high;
    out.nyL = ny.low;
  }
  return out;
}

function _syncSessionAlertLabels() {
  const lvls = _getDeskSessionLevels();
  const labels = {
    asiaH: ["Asia H", "Asia Session Hoch (00–07 MEZ)"],
    asiaL: ["Asia L", "Asia Session Tief (00–07 MEZ)"],
    ldnH: ["London H", "London Session Hoch (08–13 MEZ)"],
    ldnL: ["London L", "London Session Tief (08–13 MEZ)"],
    nyH: ["NY H", "NY Session Hoch (14–21 MEZ)"],
    nyL: ["NY L", "NY Session Tief (14–21 MEZ)"]
  };
  Object.entries(labels).forEach(([k, [shortLbl, fullLbl]]) => {
    const btn = document.querySelector(`.alert-qf-btn[data-qf="${k}"]`);
    if (!btn) return;
    const v = lvls[k];
    if (typeof v === "number" && Number.isFinite(v)) {
      btn.textContent = `${shortLbl} ${v.toFixed(4)}`;
      btn.title = `${fullLbl}: ${v.toFixed(4)}`;
      btn.disabled = false;
    } else {
      btn.textContent = shortLbl;
      btn.title = `${fullLbl}: keine Kerzen verfügbar`;
      btn.disabled = true;
    }
  });
}

function _addDeskPriceAlert(price, dir, note) {
  if (!Number.isFinite(price) || price < 0.5 || price > 2.0) return false;
  const rounded = Number(price.toFixed(4));
  const alerts = _loadDeskAlerts();
  const exists = alerts.some(a => a.active && a.dir === dir && Math.abs(Number(a.price) - rounded) < 0.00005);
  if (exists) return false;
  alerts.unshift({
    id: `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    dir: dir === "below" ? "below" : "above",
    price: rounded,
    note: String(note || "").trim().slice(0, 32),
    active: true,
    firedAt: null
  });
  _saveDeskAlerts(alerts.slice(0, 25));
  return true;
}

function initDeskAlerts() {
  if (window._deskAlertsInit) {
    _syncSessionAlertLabels();
    renderDeskAlertList();
    renderDeskEventSelector();
    checkDeskAlerts(null, false);
    return;
  }
  window._deskAlertsInit = true;

  const btnToggle = document.getElementById("btn-desk-alerts");
  const drawer = document.getElementById("desk-alert-drawer");
  const btnClose = document.getElementById("btn-alert-close");
  const btnAdd = document.getElementById("btn-alert-add");
  const btnClear = document.getElementById("btn-alert-clear-trig");
  const btnTest = document.getElementById("btn-alert-test-sound");
  const btnPerm = document.getElementById("btn-alert-notif-perm");
  const dirIn = document.getElementById("alert-dir-input");
  const priceIn = document.getElementById("alert-price-input");
  const noteIn = document.getElementById("alert-note-input");

  const chkMap = [
    ["chk-alert-results", "results"],
    ["chk-alert-event15", "event15"],
    ["chk-alert-sweep", "sweep"],
    ["chk-alert-bias", "bias"],
    ["chk-alert-trio", "trio"],
    ["chk-alert-sticky", "sticky"],
    ["chk-alert-sound", "sound"]
  ];

  const cfg = _loadDeskAlertCfg();
  chkMap.forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.checked = !!cfg[key];
    el.addEventListener("change", () => {
      const c = _loadDeskAlertCfg();
      c[key] = el.checked;
      _saveDeskAlertCfg(c);
    });
  });

  const syncPermBtn = () => {
    if (!btnPerm) return;
    if (window.__EURUSD_DESKTOP_APP__) {
      btnPerm.textContent = "✓ Windows-App Alerts aktiv";
      btnPerm.classList.add("btn-active");
      btnPerm.disabled = true;
      return;
    }
    if (typeof Notification === "undefined") {
      btnPerm.textContent = "Windows-Alerts n/v";
      btnPerm.disabled = true;
    } else if (Notification.permission === "granted") {
      btnPerm.textContent = "✓ Windows-Alerts aktiv";
      btnPerm.classList.add("btn-active");
    } else if (Notification.permission === "denied") {
      btnPerm.textContent = "Browser blockiert Popups";
    } else {
      btnPerm.textContent = "Browser-Alerts erlauben";
    }
  };
  syncPermBtn();

  const toggleDrawer = (open) => {
    if (!drawer) return;
    drawer.classList.toggle("hidden", !open);
    if (btnToggle) btnToggle.setAttribute("aria-expanded", String(open));
    if (open) {
      _syncSessionAlertLabels();
      renderDeskEventSelector();
      if (priceIn && !priceIn.value && state?.meta?.spotRate) {
        priceIn.value = (Number(state.meta.spotRate) + 0.0025).toFixed(4);
      }
      renderDeskAlertList();
    }
  };

  if (btnToggle) btnToggle.addEventListener("click", () => toggleDrawer(drawer.classList.contains("hidden")));
  if (btnClose) btnClose.addEventListener("click", () => toggleDrawer(false));

  const tapeWrap = document.getElementById("news-release-tape");
  const tapeClose = document.getElementById("btn-news-tape-close");
  const tapePrev = document.getElementById("btn-news-tape-prev");
  const tapeNext = document.getElementById("btn-news-tape-next");
  const tapeReopen = document.getElementById("btn-news-tape-reopen");

  if (tapeClose && tapeWrap) tapeClose.addEventListener("click", () => tapeWrap.classList.add("hidden"));
  if (tapePrev) tapePrev.addEventListener("click", () => {
    window._newsTapeIdx = Math.max(0, (window._newsTapeIdx || 0) - 1);
    renderNewsReleaseTape(false);
  });
  if (tapeNext) tapeNext.addEventListener("click", () => {
    const maxI = Math.max(0, (window._newsTapeItems || []).length - 1);
    window._newsTapeIdx = Math.min(maxI, (window._newsTapeIdx || 0) + 1);
    renderNewsReleaseTape(false);
  });
  if (tapeReopen && tapeWrap) tapeReopen.addEventListener("click", () => {
    tapeWrap.classList.remove("hidden");
    renderNewsReleaseTape(true);
  });

  window._newsTestToggle = 0;
  if (btnTest) btnTest.addEventListener("click", async () => {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      try { await Notification.requestPermission(); } catch (_) {}
      syncPermBtn();
    }
    const demoEvs = [
      {
        ccy: "USD",
        title: "Existing Home Sales Total SAAR Nov",
        time: "16:00",
        previous: "3.8M",
        forecast: "3.7M",
        actual: "3.5M",
        impact: "High"
      },
      {
        ccy: "USD",
        title: "Non-Farm Employment Change (NFP)",
        time: "14:30",
        previous: "190K",
        forecast: "180K",
        actual: "245K",
        impact: "High"
      }
    ];
    const sampleEv = demoEvs[window._newsTestToggle % demoEvs.length];
    window._newsTestToggle++;
    const payload = _buildNewsReleasePayload(sampleEv);
    pushNewsReleaseTape(payload, true);
    fireDeskAlert(payload.notifTitle, payload.notifBody, "test_windows_popup_" + window._newsTestToggle, { dir: payload.dir });
  });

  if (btnPerm) btnPerm.addEventListener("click", async () => {
    if (typeof Notification === "undefined") return;
    try { await Notification.requestPermission(); } catch (_) {}
    syncPermBtn();
  });

  document.querySelectorAll(".alert-ev-preset").forEach(btn => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.preset;
      const c = _loadDeskAlertCfg();
      const map = {};
      (state?.calendar || []).filter(ev => ev.impact === "High" || ev.impact === "Medium").forEach(ev => {
        const k = _calEvKey(ev);
        map[k] = preset === "all" ? true : preset === "high" ? (ev.impact === "High") : false;
      });
      c.selectedEvents = map;
      _saveDeskAlertCfg(c);
      renderDeskEventSelector();
    });
  });

  document.querySelectorAll(".alert-qf-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const spot = Number(state?.meta?.spotRate || 1.0870);
      const qf = btn.dataset.qf;
      const dBars = state?.candles?.timeframes?.["1D"] || [];
      const prevBar = dBars.length >= 2 ? dBars[dBars.length - 2] : null;
      const sess = _getDeskSessionLevels();
      let target = spot;
      let dir = "above";
      let note = "";
      if (qf === "p25") { target = spot + 0.0025; dir = "above"; note = "+25p Ziel"; }
      else if (qf === "m25") { target = spot - 0.0025; dir = "below"; note = "−25p Ziel"; }
      else if (qf === "p50") { target = spot + 0.0050; dir = "above"; note = "+50p Ziel"; }
      else if (qf === "m50") { target = spot - 0.0050; dir = "below"; note = "−50p Ziel"; }
      else if (qf === "pdh" && prevBar) { target = Number(prevBar[2]); dir = target >= spot ? "above" : "below"; note = "PDH"; }
      else if (qf === "pdl" && prevBar) { target = Number(prevBar[3]); dir = target >= spot ? "above" : "below"; note = "PDL"; }
      else if (qf === "asiaH" && sess.asiaH) { target = sess.asiaH; dir = target >= spot ? "above" : "below"; note = "Asia High"; }
      else if (qf === "asiaL" && sess.asiaL) { target = sess.asiaL; dir = target >= spot ? "above" : "below"; note = "Asia Low"; }
      else if (qf === "ldnH" && sess.ldnH) { target = sess.ldnH; dir = target >= spot ? "above" : "below"; note = "London High"; }
      else if (qf === "ldnL" && sess.ldnL) { target = sess.ldnL; dir = target >= spot ? "above" : "below"; note = "London Low"; }
      else if (qf === "nyH" && sess.nyH) { target = sess.nyH; dir = target >= spot ? "above" : "below"; note = "NY High"; }
      else if (qf === "nyL" && sess.nyL) { target = sess.nyL; dir = target >= spot ? "above" : "below"; note = "NY Low"; }
      if (priceIn) priceIn.value = target.toFixed(4);
      if (dirIn) dirIn.value = dir;
      if (noteIn && note) noteIn.value = note;
    });
  });

  document.querySelectorAll(".alert-sess-all-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const spot = Number(state?.meta?.spotRate || 0);
      const sess = _getDeskSessionLevels();
      const mode = btn.dataset.sess;
      const toAdd = [];
      if (mode === "asia" || mode === "all") {
        if (sess.asiaH) toAdd.push([sess.asiaH, "Asia High"]);
        if (sess.asiaL) toAdd.push([sess.asiaL, "Asia Low"]);
      }
      if (mode === "london" || mode === "all") {
        if (sess.ldnH) toAdd.push([sess.ldnH, "London High"]);
        if (sess.ldnL) toAdd.push([sess.ldnL, "London Low"]);
      }
      if (mode === "ny" || mode === "all") {
        if (sess.nyH) toAdd.push([sess.nyH, "NY High"]);
        if (sess.nyL) toAdd.push([sess.nyL, "NY Low"]);
      }
      let added = 0;
      toAdd.forEach(([lvl, lbl]) => {
        const dir = (spot > 0 && lvl < spot) ? "below" : "above";
        if (_addDeskPriceAlert(lvl, dir, lbl)) added++;
      });
      renderDeskAlertList();
      if (added > 0) {
        showDeskAlertToast("Session-Alarme gesetzt", `${added} neue Session-High/Low-Alarm${added > 1 ? "e" : ""} aktiviert.`);
      }
    });
  });

  if (btnAdd) btnAdd.addEventListener("click", () => {
    const p = parseFloat(priceIn?.value || "");
    if (!Number.isFinite(p) || p < 0.5 || p > 2.0) return;
    _addDeskPriceAlert(p, dirIn?.value === "below" ? "below" : "above", noteIn?.value || "");
    if (noteIn) noteIn.value = "";
    renderDeskAlertList();
    pollLiveSpotForAlerts(true);
  });

  if (btnClear) btnClear.addEventListener("click", () => {
    const kept = _loadDeskAlerts().filter(a => a.active);
    _saveDeskAlerts(kept);
    renderDeskAlertList();
  });

  _syncSessionAlertLabels();
  renderDeskAlertList();
  renderDeskEventSelector();
  seedRecentNewsTape();
  _syncAlertsToDesktopBackend();
  checkDeskAlerts(null, true);
  // Immediately fetch real-time Kraken live spot on boot so spot-rate & distance pips are live
  pollLiveSpotForAlerts(true);

  // Unthrottled Web Worker background ticker (keeps firing every 15s even when user is in TradingView tab!)
  let _tickCount = 0;
  const runAlertTick = () => {
    _tickCount++;
    pollLiveSpotForAlerts(false);
    checkDeskAlerts(null, false);
    if (window.__EURUSD_DESKTOP_APP__ || (_tickCount % 2 === 0)) {
      pollPendingEventResults();
    }
  };

  let workerStarted = false;
  try {
    if (typeof Worker !== "undefined" && typeof Blob !== "undefined") {
      const intervalMs = window.__EURUSD_DESKTOP_APP__ ? 10000 : 15000;
      const wBlob = new Blob([`setInterval(() => postMessage("tick"), ${intervalMs});`], { type: "application/javascript" });
      const wUrl = URL.createObjectURL(wBlob);
      const w = new Worker(wUrl);
      w.onmessage = () => runAlertTick();
      window._deskAlertWorker = w;
      workerStarted = true;
    }
  } catch (_) {}

  if (!workerStarted) {
    setInterval(() => runAlertTick(), window.__EURUSD_DESKTOP_APP__ ? 10000 : 15000);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      pollLiveSpotForAlerts(true);
      pollPendingEventResults();
    }
  });
}

function renderAll() {
  if (!state) return;
  document.getElementById("scenario-banner").classList.toggle("visible", scenarioMode);
  document.getElementById("ecb-rate-edit-wrap").classList.toggle("hidden", !scenarioMode);
  document.getElementById("fed-rate-edit-wrap").classList.toggle("hidden", !scenarioMode);
  document.getElementById("btn-scenario").textContent = scenarioMode ? "Szenario-Modus: Aktiv" : "Szenario-Modus: Aus";
  document.getElementById("btn-scenario").classList.toggle("btn-active", scenarioMode);

  const safeRun = (name, fn) => {
    try { fn(); } catch (err) { console.error(`[renderAll] ${name} failed:`, err); }
  };
  safeRun("renderHero", renderHero);
  safeRun("renderRatePath", renderRatePath);
  safeRun("renderRatesTrio", renderRatesTrio);
  safeRun("renderStfv", renderStfv);
  safeRun("renderFxDesk", renderFxDesk);
  safeRun("renderMtfAnalysis", renderMtfAnalysis);
  safeRun("renderTradeCockpit", renderTradeCockpit);
  safeRun("renderMasterSynthesis", renderMasterSynthesis);
  safeRun("renderEntrySignals", renderEntrySignals);
  safeRun("renderBestOfBriefing", renderBestOfBriefing);
  safeRun("initRiskCalcDefaults", initRiskCalcDefaults);
  safeRun("renderTradeJournal", renderTradeJournal);
  safeRun("renderHistoryCharts", renderHistoryCharts);
  safeRun("renderMacroCompareTables", renderMacroCompareTables);
  safeRun("renderMacro1YImpact", renderMacro1YImpact);
  safeRun("renderMarketPulse", renderMarketPulse);
  safeRun("renderYieldsProChart", renderYieldsProChart);
  safeRun("renderTables", renderTables);
  safeRun("renderNewsTracker", renderNewsTracker);
  safeRun("renderBankReports", renderBankReports);
  safeRun("renderCalendar", renderCalendar);
  safeRun("renderNews", renderNews);
  safeRun("renderWeightsAndSources", renderWeightsAndSources);
  safeRun("initDeskStickyNav", initDeskStickyNav);
  safeRun("updateDeskStickyBar", updateDeskStickyBar);
  safeRun("initDeskAlerts", initDeskAlerts);
  safeRun("initLiveIntradayYields", initLiveIntradayYields);
}

// ============================================================================
// DATA FETCHING & AUTO-REFRESH
// ============================================================================
function setStatus(loading, text) {
  const el = document.getElementById("live-status");
  el.classList.toggle("loading", loading);
  document.getElementById("live-status-text").textContent = text;
}

function resetCountdown(seconds) {
  refreshSecondsLeft = seconds || 600;
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    refreshSecondsLeft = Math.max(0, refreshSecondsLeft - 1);
    const m = String(Math.floor(refreshSecondsLeft / 60)).padStart(2, "0");
    const s = String(refreshSecondsLeft % 60).padStart(2, "0");
    document.getElementById("refresh-countdown").textContent = `${m}:${s}`;
    if (refreshSecondsLeft === 0 && !scenarioMode) {
      loadDashboard(false);
    }
  }, 1000);
}

async function loadDashboard(forceRefresh = false) {
  const btn = document.getElementById("btn-refresh");
  btn.disabled = true;
  setStatus(true, forceRefresh ? "Aktualisiere Live-Quellen…" : "Lade Live-Daten…");

  try {
    const resp = await fetch(forceRefresh ? "/api/refresh" : "/api/dashboard", {
      method: forceRefresh ? "POST" : "GET"
    });
    const data = await resp.json();
    liveSnapshot = JSON.parse(JSON.stringify(data));
    if (!scenarioMode) {
      state = JSON.parse(JSON.stringify(data));
      if (window._liveSpotPrice && window._liveSpotAt && (Date.now() - window._liveSpotAt) < 120000 && state.meta) {
        state.meta.spotRate = window._liveSpotPrice;
      }
      renderAll();
    }

    // If backend is still doing its initial boot refresh, poll once after 3s
    if (!forceRefresh && data.meta && data.meta.isRefreshing) {
      setStatus(true, "Initialer Live-Abruf läuft…");
      setTimeout(() => loadDashboard(false), 3000);
    } else {
      const ok = (data.sources || []).filter(s => s.status === "ok").length;
      setStatus(false, ok > 0 ? `Live (${ok} Quellen aktiv)` : "Aktiv (Basisdaten)");
      resetCountdown(data.meta?.autoRefreshSeconds || 600);
    }
  } catch (err) {
    setStatus(true, "Verbindungsfehler — erneuter Versuch…");
    setTimeout(() => loadDashboard(false), 5000);
  } finally {
    btn.disabled = false;
  }
}

// ============================================================================
// UI EVENTS
// ============================================================================
document.getElementById("btn-refresh").addEventListener("click", () => loadDashboard(true));

document.getElementById("btn-scenario").addEventListener("click", () => {
  scenarioMode = !scenarioMode;
  renderAll();
});

document.getElementById("btn-reset-live").addEventListener("click", () => {
  if (liveSnapshot) {
    state = JSON.parse(JSON.stringify(liveSnapshot));
    renderAll();
  }
});

document.getElementById("btn-theme").addEventListener("click", () => {
  const html = document.documentElement;
  html.dataset.theme = html.dataset.theme === "dark" ? "light" : "dark";
  applyTvChartTheme();
});

document.getElementById("input-ecb-rate").addEventListener("change", (e) => {
  const v = parseFloat(e.target.value);
  if (!Number.isNaN(v)) {
    state.centralBanks.EUR.depositRate = v;
    const ind = state.indicators.find(i => i.id === "eur_rate");
    if (ind) ind.actual = v;
    renderAll();
  }
});

document.getElementById("input-fed-rate").addEventListener("change", (e) => {
  const v = parseFloat(e.target.value);
  if (!Number.isNaN(v)) {
    state.centralBanks.USD.midRate = v;
    const ind = state.indicators.find(i => i.id === "usd_rate");
    if (ind) ind.actual = Number(v.toFixed(2));
    renderAll();
  }
});

document.querySelectorAll(".filter-ccy").forEach(btn => {
  btn.addEventListener("click", () => {
    filterCcy = btn.dataset.ccy;
    document.querySelectorAll(".filter-ccy").forEach(b => b.classList.toggle("btn-active", b.dataset.ccy === filterCcy));
    renderTables();
  });
});

document.querySelectorAll(".filter-sig").forEach(btn => {
  btn.addEventListener("click", () => {
    filterSig = btn.dataset.sig;
    document.querySelectorAll(".filter-sig").forEach(b => b.classList.toggle("btn-active", b.dataset.sig === filterSig));
    renderTables();
  });
});

document.getElementById("cal-ccy").addEventListener("change", renderCalendar);
document.getElementById("cal-impact").addEventListener("change", renderCalendar);
const calTimeFilterEl = document.getElementById("cal-time-filter");
if (calTimeFilterEl) calTimeFilterEl.addEventListener("change", renderCalendar);

document.getElementById("cpi-mode-yoy").addEventListener("click", () => {
  cpiChartMode = "yoy";
  document.getElementById("cpi-mode-yoy").classList.add("active");
  document.getElementById("cpi-mode-mom").classList.remove("active");
  renderHistoryCharts();
});

document.getElementById("cpi-mode-mom").addEventListener("click", () => {
  cpiChartMode = "mom";
  document.getElementById("cpi-mode-mom").classList.add("active");
  document.getElementById("cpi-mode-yoy").classList.remove("active");
  renderHistoryCharts();
});

document.getElementById("nfp-mode-nfp").addEventListener("click", () => {
  nfpChartMode = "nfp";
  document.getElementById("nfp-mode-nfp").classList.add("active");
  document.getElementById("nfp-mode-unemp").classList.remove("active");
  renderHistoryCharts();
});

document.getElementById("nfp-mode-unemp").addEventListener("click", () => {
  nfpChartMode = "unemp";
  document.getElementById("nfp-mode-unemp").classList.add("active");
  document.getElementById("nfp-mode-nfp").classList.remove("active");
  renderHistoryCharts();
});

const exportBtn = document.getElementById("btn-export-html");
const exportModal = document.getElementById("export-modal");
const exportArea = document.getElementById("export-textarea");
const copyStatus = document.getElementById("copy-status");

if (exportBtn && exportModal) {
  exportBtn.addEventListener("click", async () => {
    exportModal.classList.remove("hidden");
    copyStatus.textContent = "Lade Standalone-HTML…";
    try {
      const r = await fetch("./api/standalone-html?t=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const txt = await r.text();
      exportArea.value = txt;
      copyStatus.textContent = `Bereit (${Math.round(txt.length / 1024)} KB) — klicke auf „Kompletten HTML-Code kopieren“.`;
    } catch (err) {
      copyStatus.textContent = `Fehler beim Laden (${err.message}) — bitte Vorschau kurz neu laden und erneut versuchen.`;
    }
  });

  document.getElementById("btn-close-export").addEventListener("click", () => {
    exportModal.classList.add("hidden");
  });

  document.getElementById("btn-copy-html").addEventListener("click", async () => {
    exportArea.focus();
    exportArea.select();
    try {
      await navigator.clipboard.writeText(exportArea.value);
      copyStatus.textContent = "Kopiert! Jetzt einfach auf GitHub (oder in eurusd.html) mit Strg+V einfügen.";
    } catch (_) {
      document.execCommand("copy");
      copyStatus.textContent = "Markiert & kopiert! (Falls nicht kopiert: Strg+C im Textfeld drücken.)";
    }
  });

  const copyGhSetupBtn = document.getElementById("btn-copy-gh-setup");
  if (copyGhSetupBtn) {
    copyGhSetupBtn.addEventListener("click", async () => {
      copyGhSetupBtn.disabled = true;
      const origTxt = copyGhSetupBtn.textContent;
      copyGhSetupBtn.textContent = "Erstelle Setup-Code…";
      copyStatus.textContent = "Lade Auto-Update Setup-Paket (setup_repo.py)…";
      try {
        const r = await fetch("./api/github-setup-script?t=" + Date.now(), { cache: "no-store" });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const txt = await r.text();
        exportArea.value = txt;
        exportArea.focus();
        exportArea.select();
        try {
          await navigator.clipboard.writeText(txt);
          copyStatus.textContent = `Kopiert (${Math.round(txt.length / 1024)} KB)! Jetzt einfach auf „Auf GitHub einfügen (setup_repo.py)“ klicken, Strg+V drücken und committen.`;
        } catch (_) {
          document.execCommand("copy");
          copyStatus.textContent = `Markiert & kopiert (${Math.round(txt.length / 1024)} KB)! Jetzt auf „Auf GitHub einfügen (setup_repo.py)“ klicken & Strg+V drücken.`;
        }
      } catch (err) {
        copyStatus.textContent = "Fehler beim Laden (" + err.message + "). Bitte erneut versuchen.";
      } finally {
        copyGhSetupBtn.textContent = origTxt;
        copyGhSetupBtn.disabled = false;
      }
    });
  }
}

const refreshCandlesBtn = document.getElementById("btn-refresh-candles");
if (refreshCandlesBtn) {
  refreshCandlesBtn.addEventListener("click", () => refreshLiveCandlesDirect());
}

const bindToggle = (id, key) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener("click", () => {
    tvOpts[key] = !tvOpts[key];
    el.classList.toggle("btn-active", tvOpts[key]);
    renderMtfAnalysis();
  });
};
bindToggle("tv-toggle-ema20", "ema20");
bindToggle("tv-toggle-ema50", "ema50");
bindToggle("tv-toggle-sr", "sr");
bindToggle("tv-toggle-ts", "ts");

const tsAllToggleBtn = document.getElementById("tv-toggle-ts-all");
if (tsAllToggleBtn) {
  tsAllToggleBtn.addEventListener("click", () => {
    tvOpts.tsShowAll = !tvOpts.tsShowAll;
    tsAllToggleBtn.classList.toggle("btn-active", tvOpts.tsShowAll);
    renderMtfAnalysis();
  });
}

const alarmBtn = document.getElementById("btn-ts-alarm");
const syncAlarmBtn = () => {
  if (!alarmBtn) return;
  alarmBtn.textContent = tsAlarmEnabled ? "Alarm: Ein" : "Alarm: Aus";
  alarmBtn.classList.toggle("btn-alarm-on", tsAlarmEnabled);
};
syncAlarmBtn();

if (alarmBtn) {
  alarmBtn.addEventListener("click", () => {
    tsAlarmEnabled = !tsAlarmEnabled;
    try { localStorage.setItem("eurusd_ts_alarm", tsAlarmEnabled ? "on" : "off"); } catch (_) {}
    syncAlarmBtn();
    if (tsAlarmEnabled) {
      playTurtleSoupChime("BULL");
      if ("Notification" in window && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
    }
    renderMtfAnalysis();
  });
}

const testAlarmBtn = document.getElementById("btn-ts-test");
if (testAlarmBtn) {
  testAlarmBtn.addEventListener("click", () => {
    if (!state || !state.candles) return;
    const cleanMap = {};
    TF_DEFS.forEach(tf => {
      const r = sanitizeCandles(state.candles.timeframes[tf.key]);
      if (r.length >= 20) cleanMap[tf.key] = r;
    });
    const pools = computeHtfLiquidityPools(cleanMap);
    const curPrice = state.meta?.spotRate || 1.0975;
    const samplePool = pools.find(p => p.id === "PDH") || pools[0] || { id: "PDH", name: "PDH (Vortag Hoch)", price: curPrice + 0.0015 };
    const eurS = computeCurrency("EUR").score100;
    const usdS = computeCurrency("USD").score100;
    const mBias = (eurS - usdS) <= -10 ? "Bearish" : (eurS - usdS) >= 10 ? "Bullish" : "Neutral";
    const mockSweep = {
      id: "test_" + Date.now(),
      tf: activeTimeframe,
      ts: Math.floor(Date.now() / 1000),
      dir: samplePool.side === "SSL" ? "BULL" : "BEAR",
      poolId: samplePool.id,
      poolName: samplePool.name,
      level: samplePool.price,
      sweepExtreme: samplePool.side === "SSL" ? samplePool.price - 0.0004 : samplePool.price + 0.0004,
      close: curPrice,
      isLive: true
    };
    if (tsAlarmEnabled) playTurtleSoupChime(mockSweep.dir);
    renderTurtleSoupStrip(cleanMap, pools, [mockSweep], curPrice, mBias, mockSweep);
  });
}

const zoomChart = (factor) => {
  if (!tvChart) return;
  const ts = tvChart.timeScale();
  const r = ts.getVisibleLogicalRange();
  if (!r) return;
  const span = Math.max(8, (r.to - r.from) * factor);
  ts.setVisibleLogicalRange({ from: r.to - span, to: r.to });
};
const zIn = document.getElementById("tv-zoom-in");
const zOut = document.getElementById("tv-zoom-out");
const zRes = document.getElementById("tv-zoom-reset");
if (zIn) zIn.addEventListener("click", () => zoomChart(0.7));
if (zOut) zOut.addEventListener("click", () => zoomChart(1.4));
if (zRes) zRes.addEventListener("click", () => {
  if (!tvChart) return;
  tvChart.timeScale().fitContent();
  tvChart.priceScale("right").applyOptions({ autoScale: true });
});

// EUR/USD News & Bias Tracker Controls
document.querySelectorAll(".nt-filter-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    newsTrackerFilter = btn.dataset.ntfilter;
    document.querySelectorAll(".nt-filter-btn").forEach(b => b.classList.toggle("btn-active", b.dataset.ntfilter === newsTrackerFilter));
    renderNewsTracker();
  });
});

const refreshNewsBtn = document.getElementById("btn-refresh-news");
if (refreshNewsBtn) {
  refreshNewsBtn.addEventListener("click", async () => {
    refreshNewsBtn.disabled = true;
    const orig = refreshNewsBtn.textContent;
    refreshNewsBtn.textContent = "Lade News…";
    try {
      const r = await fetch("./api/refresh-news", { method: "POST" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (j && j.newsTracker && state) {
        state.newsTracker = j.newsTracker;
        if (liveSnapshot) liveSnapshot.newsTracker = JSON.parse(JSON.stringify(j.newsTracker));
        renderNewsTracker();
        renderTradeCockpit();
        renderBestOfBriefing();
      } else {
        throw new Error("Empty newsTracker");
      }
    } catch (_) {
      const ok = await refreshNewsTrackerDirect(false);
      if (!ok) renderNewsTracker();
    } finally {
      refreshNewsBtn.textContent = orig;
      refreshNewsBtn.disabled = false;
    }
  });
}

// Institutional Bank Reports Controls
document.querySelectorAll(".br-filter-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    bankReportFilter = btn.dataset.brfilter;
    document.querySelectorAll(".br-filter-btn").forEach(b => b.classList.toggle("btn-active", b.dataset.brfilter === bankReportFilter));
    renderBankReports();
  });
});

const refreshBanksBtn = document.getElementById("btn-refresh-banks");
if (refreshBanksBtn) {
  refreshBanksBtn.addEventListener("click", async () => {
    refreshBanksBtn.disabled = true;
    const orig = refreshBanksBtn.textContent;
    refreshBanksBtn.textContent = "Lade Reports…";
    try {
      const r = await fetch("./api/refresh-banks", { method: "POST" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (j && j.bankReports && state) {
        state.bankReports = j.bankReports;
        if (liveSnapshot) liveSnapshot.bankReports = JSON.parse(JSON.stringify(j.bankReports));
        renderBankReports();
        renderTradeCockpit();
        renderBestOfBriefing();
      } else {
        throw new Error("Empty bankReports");
      }
    } catch (_) {
      const ok = await refreshBankReportsDirect(false);
      if (!ok) renderBankReports();
    } finally {
      refreshBanksBtn.textContent = orig;
      refreshBanksBtn.disabled = false;
    }
  });
}

// Short-Term Interest Rate Expectations Controls
const rpInfoBtn = document.getElementById("btn-rp-info");
const rpInfoBox = document.getElementById("rp-info-box");
const rpInfoClose = document.getElementById("btn-rp-info-close");
if (rpInfoBtn && rpInfoBox) {
  const setRpInfoOpen = (open) => {
    rpInfoBox.classList.toggle("hidden", !open);
    rpInfoBtn.setAttribute("aria-expanded", open ? "true" : "false");
  };
  rpInfoBtn.addEventListener("click", () => {
    setRpInfoOpen(rpInfoBox.classList.contains("hidden"));
  });
  if (rpInfoClose) {
    rpInfoClose.addEventListener("click", () => setRpInfoOpen(false));
  }
}

// Zins-Trio Info Box Toggle
const rtInfoBtn = document.getElementById("btn-rt-info");
const rtInfoBox = document.getElementById("rt-info-box");
const rtInfoClose = document.getElementById("btn-rt-info-close");
if (rtInfoBtn && rtInfoBox) {
  const setRtInfoOpen = (open) => {
    rtInfoBox.classList.toggle("hidden", !open);
    rtInfoBtn.setAttribute("aria-expanded", open ? "true" : "false");
  };
  rtInfoBtn.addEventListener("click", () => {
    setRtInfoOpen(rtInfoBox.classList.contains("hidden"));
  });
  if (rtInfoClose) {
    rtInfoClose.addEventListener("click", () => setRtInfoOpen(false));
  }
}

// FX-Desk HY OAS & Policy-Error Info Box Toggle
const fxdPeInfoBtn = document.getElementById("btn-fxd-pe-info");
const fxdPeInfoBox = document.getElementById("fxd-pe-info-box");
const fxdPeInfoClose = document.getElementById("btn-fxd-pe-info-close");
if (fxdPeInfoBtn && fxdPeInfoBox) {
  const setFxdPeInfoOpen = (open) => {
    fxdPeInfoBox.classList.toggle("hidden", !open);
    fxdPeInfoBtn.setAttribute("aria-expanded", open ? "true" : "false");
  };
  fxdPeInfoBtn.addEventListener("click", () => {
    setFxdPeInfoOpen(fxdPeInfoBox.classList.contains("hidden"));
  });
  if (fxdPeInfoClose) {
    fxdPeInfoClose.addEventListener("click", () => setFxdPeInfoOpen(false));
  }
}

const rpHistBtn = document.getElementById("btn-rp-history");
const rpHistBox = document.getElementById("rp-history-box");
const rpHistClose = document.getElementById("btn-rp-history-close");
if (rpHistBtn && rpHistBox) {
  const setRpHistOpen = (open) => {
    rpHistBox.classList.toggle("hidden", !open);
    rpHistBtn.classList.toggle("btn-active", open);
    rpHistBtn.setAttribute("aria-expanded", open ? "true" : "false");
    rpHistBtn.textContent = open ? "6-Tage-Verlauf \u25B4" : "6-Tage-Verlauf \u25BE";
  };
  rpHistBtn.addEventListener("click", () => {
    setRpHistOpen(rpHistBox.classList.contains("hidden"));
  });
  if (rpHistClose) {
    rpHistClose.addEventListener("click", () => setRpHistOpen(false));
  }
}

document.querySelectorAll(".rp-tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    activeRatePathTab = btn.dataset.rptab || "meetings";
    document.querySelectorAll(".rp-tab-btn").forEach(b => b.classList.toggle("btn-active", b.dataset.rptab === activeRatePathTab));
    renderRatePath();
  });
});

document.querySelectorAll(".rt-win-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    activeRatesTrioWin = Number(btn.dataset.rtwin) || 60;
    document.querySelectorAll(".rt-win-btn").forEach(b => b.classList.toggle("btn-active", Number(b.dataset.rtwin) === activeRatesTrioWin));
    renderRatesTrio();
  });
});

// Pro 2Y Bond Yield Chart Controls
document.querySelectorAll(".ypc-sym-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    ypcSym = btn.dataset.ypcsym || "us2y";
    document.querySelectorAll(".ypc-sym-btn").forEach(b => b.classList.toggle("btn-active", b.dataset.ypcsym === ypcSym));
    renderYieldsProChart();
  });
});

document.querySelectorAll(".ypc-tf-btn").forEach(btn => {
  btn.addEventListener("click", async () => {
    ypcTf = btn.dataset.ypctf || "1Y";
    document.querySelectorAll(".ypc-tf-btn").forEach(b => b.classList.toggle("btn-active", b.dataset.ypctf === ypcTf));
    if (_ypcIsIntraday(ypcTf)) {
      renderYieldsProChart();
      await fetchYpcLiveCnbc(ypcTf, false);
      renderYieldsProChart();
    } else {
      renderYieldsProChart();
    }
  });
});

document.querySelectorAll(".ypc-style-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    ypcStyle = btn.dataset.ypcstyle || "candles";
    document.querySelectorAll(".ypc-style-btn").forEach(b => b.classList.toggle("btn-active", b.dataset.ypcstyle === ypcStyle));
    renderYieldsProChart();
  });
});

const ypcLiveBtn = document.getElementById("ypc-btn-live");
if (ypcLiveBtn) {
  ypcLiveBtn.addEventListener("click", async () => {
    const tfToFetch = _ypcIsIntraday(ypcTf) ? ypcTf : "1H";
    await fetchYpcLiveCnbc(tfToFetch, true);
    renderYieldsProChart();
  });
}

const ypcSma20Btn = document.getElementById("ypc-btn-sma20");
if (ypcSma20Btn) {
  ypcSma20Btn.addEventListener("click", () => {
    ypcShowSma20 = !ypcShowSma20;
    ypcSma20Btn.classList.toggle("btn-active", ypcShowSma20);
    renderYieldsProChart();
  });
}

const ypcSma50Btn = document.getElementById("ypc-btn-sma50");
if (ypcSma50Btn) {
  ypcSma50Btn.addEventListener("click", () => {
    ypcShowSma50 = !ypcShowSma50;
    ypcSma50Btn.classList.toggle("btn-active", ypcShowSma50);
    renderYieldsProChart();
  });
}

const ypcHl52Btn = document.getElementById("ypc-btn-hl52");
if (ypcHl52Btn) {
  ypcHl52Btn.addEventListener("click", () => {
    ypcShowHl52 = !ypcShowHl52;
    ypcHl52Btn.classList.toggle("btn-active", ypcShowHl52);
    renderYieldsProChart();
  });
}

const ypcResetBtn = document.getElementById("ypc-btn-reset");
if (ypcResetBtn) {
  ypcResetBtn.addEventListener("click", () => {
    _ypcApplyTimeframeRange();
  });
}

const refreshRatesBtn = document.getElementById("btn-refresh-rates");
if (refreshRatesBtn) {
  refreshRatesBtn.addEventListener("click", async () => {
    refreshRatesBtn.disabled = true;
    const orig = refreshRatesBtn.textContent;
    refreshRatesBtn.textContent = "Lade Zinspfad…";
    try {
      const r = await fetch("./api/refresh-rates", { method: "POST" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (j && j.ratePath && state) {
        state.ratePath = j.ratePath;
        if (liveSnapshot) liveSnapshot.ratePath = JSON.parse(JSON.stringify(j.ratePath));
        renderRatePath();
        renderTradeCockpit();
        renderBestOfBriefing();
      } else {
        throw new Error("Empty ratePath");
      }
    } catch (_) {
      const ok = await refreshRatePathDirect();
      if (!ok) renderRatePath();
    } finally {
      refreshRatesBtn.textContent = orig;
      refreshRatesBtn.disabled = false;
    }
  });
}

// Short-Term Fair Value (STFV) Info 'i' Box & Live Refresh Controls
const stfvInfoBtn = document.getElementById("btn-stfv-info");
const stfvInfoBox = document.getElementById("stfv-info-box");
const stfvInfoClose = document.getElementById("btn-stfv-info-close");
if (stfvInfoBtn && stfvInfoBox) {
  const setStfvInfoOpen = (open) => {
    stfvInfoBox.classList.toggle("hidden", !open);
    stfvInfoBtn.setAttribute("aria-expanded", open ? "true" : "false");
  };
  stfvInfoBtn.addEventListener("click", () => {
    setStfvInfoOpen(stfvInfoBox.classList.contains("hidden"));
  });
  if (stfvInfoClose) {
    stfvInfoClose.addEventListener("click", () => setStfvInfoOpen(false));
  }
}

const stfvHistBtn = document.getElementById("btn-stfv-history");
const stfvHistBox = document.getElementById("stfv-history-box");
const stfvHistClose = document.getElementById("btn-stfv-history-close");
if (stfvHistBtn && stfvHistBox) {
  const setStfvHistOpen = (open) => {
    stfvHistBox.classList.toggle("hidden", !open);
    stfvHistBtn.classList.toggle("btn-active", open);
    stfvHistBtn.setAttribute("aria-expanded", open ? "true" : "false");
    stfvHistBtn.textContent = open ? "6-Tage-Verlauf \u25B4" : "6-Tage-Verlauf \u25BE";
  };
  stfvHistBtn.addEventListener("click", () => {
    setStfvHistOpen(stfvHistBox.classList.contains("hidden"));
  });
  if (stfvHistClose) {
    stfvHistClose.addEventListener("click", () => setStfvHistOpen(false));
  }
}

const refreshStfvBtn = document.getElementById("btn-refresh-stfv");
if (refreshStfvBtn) {
  refreshStfvBtn.addEventListener("click", async () => {
    refreshStfvBtn.disabled = true;
    const orig = refreshStfvBtn.textContent;
    refreshStfvBtn.textContent = "Berechne STFV…";
    try {
      const r = await fetch("./api/refresh-stfv", { method: "POST" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (j && j.fairValue && state) {
        state.fairValue = j.fairValue;
        if (liveSnapshot) liveSnapshot.fairValue = JSON.parse(JSON.stringify(j.fairValue));
        renderStfv();
        renderBestOfBriefing();
      } else {
        throw new Error("Empty fairValue");
      }
    } catch (_) {
      // Static GitHub Pages fallback: refresh live EUR/USD spot and recompute deviation/Z-Score
      await refreshLiveCandlesDirect();
      if (state && state.fairValue) {
        state.fairValue.updated = fmtNowDe();
        renderStfv();
        renderBestOfBriefing();
      }
    } finally {
      refreshStfvBtn.textContent = orig;
      refreshStfvBtn.disabled = false;
    }
  });
}

// Best-Of FX-Desk Deep-Dive Toggle
const bestofDdBtn = document.getElementById("btn-bestof-deepdive");
const bestofDdBox = document.getElementById("bestof-deepdive");
if (bestofDdBtn && bestofDdBox) {
  bestofDdBtn.addEventListener("click", () => {
    const willOpen = bestofDdBox.classList.contains("hidden");
    bestofDdBox.classList.toggle("hidden", !willOpen);
    bestofDdBtn.classList.toggle("btn-active", willOpen);
    bestofDdBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
    bestofDdBtn.textContent = willOpen ? "Desk Deep-Dive: An" : "Desk Deep-Dive: Aus";
  });
}

// Position Size & R:R Calculator Controls
const calcLongBtn = document.getElementById("calc-dir-long");
const calcShortBtn = document.getElementById("calc-dir-short");
if (calcLongBtn) calcLongBtn.addEventListener("click", () => {
  calcDirection = "LONG";
  syncCalcDirButtons();
  fillRiskCalcFromSweep();
  fillRiskCalcTpFromPool();
});
if (calcShortBtn) calcShortBtn.addEventListener("click", () => {
  calcDirection = "SHORT";
  syncCalcDirButtons();
  fillRiskCalcFromSweep();
  fillRiskCalcTpFromPool();
});

["calc-balance", "calc-ccy", "calc-risk-pct", "calc-entry", "calc-sl", "calc-tp"].forEach(id => {
  const el = document.getElementById(id);
  if (el) el.addEventListener("input", recalcRiskCalculator);
  if (el) el.addEventListener("change", recalcRiskCalculator);
});

document.querySelectorAll(".calc-risk-chip").forEach(btn => {
  btn.addEventListener("click", () => {
    const inp = document.getElementById("calc-risk-pct");
    if (inp) inp.value = btn.dataset.risk;
    document.querySelectorAll(".calc-risk-chip").forEach(b => b.classList.toggle("btn-active", b === btn));
    recalcRiskCalculator();
  });
});

const sweepSlBtn = document.getElementById("btn-calc-sweep-sl");
if (sweepSlBtn) sweepSlBtn.addEventListener("click", fillRiskCalcFromSweep);
const htfTpBtn = document.getElementById("btn-calc-htf-tp");
if (htfTpBtn) htfTpBtn.addEventListener("click", fillRiskCalcTpFromPool);

// 1-Click Setup-Journal Controls
const logSetupBtn = document.getElementById("btn-log-setup");
if (logSetupBtn) logSetupBtn.addEventListener("click", logCurrentSetup);
const journalNoteInp = document.getElementById("journal-note-input");
if (journalNoteInp) {
  journalNoteInp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") logCurrentSetup();
  });
}
const journalCsvBtn = document.getElementById("btn-journal-csv");
if (journalCsvBtn) journalCsvBtn.addEventListener("click", exportJournalCsv);
const journalClearBtn = document.getElementById("btn-journal-clear");
if (journalClearBtn) {
  journalClearBtn.addEventListener("click", () => {
    saveJournalEntries([]);
    renderTradeJournal();
  });
}

// ============================================================================
// 6-DIGIT PIN LOCK SCREEN (SALTED SHA-256 HASH — NO PLAINTEXT PIN IN SOURCE)
// ============================================================================
const PIN_SALT = "eurusd-pin-v1::";
const PIN_TARGET_HASH = "19cdc7cdba603db28fac08e37febff3c529aeb4d1746cf103a5bb8ae3eacbc4d";
const PIN_SESSION_KEY = "eurusd_pin_unlocked_v1";
const PIN_LEN = 6;

function _sha256Hex(ascii) {
  const rr = (v, a) => (v >>> a) | (v << (32 - a));
  const maxW = Math.pow(2, 32);
  let res = "";
  const words = [];
  const asciiBitLen = ascii.length * 8;
  const hash = [];
  const k = [];
  let pCount = 0;
  const isComp = {};
  for (let cand = 2; pCount < 64; cand++) {
    if (!isComp[cand]) {
      for (let i = 0; i < 313; i += cand) isComp[i] = cand;
      hash[pCount] = (Math.pow(cand, 0.5) * maxW) | 0;
      k[pCount++] = (Math.pow(cand, 1 / 3) * maxW) | 0;
    }
  }
  ascii += "\x80";
  while ((ascii.length % 64) - 56) ascii += "\x00";
  for (let i = 0; i < ascii.length; i++) {
    const j = ascii.charCodeAt(i);
    words[i >> 2] |= j << (((3 - i) % 4) * 8);
  }
  words[words.length] = (asciiBitLen / maxW) | 0;
  words[words.length] = asciiBitLen;
  for (let j = 0; j < words.length; ) {
    const w = words.slice(j, (j += 16));
    const oldH = hash.slice(0);
    for (let i = 0; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const a = hash[0], e = hash[4];
      const t1 = hash[7] + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + ((e & hash[5]) ^ (~e & hash[6])) + k[i] +
        (w[i] = i < 16 ? w[i] : (w[i - 16] + (rr(w15, 7) ^ rr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rr(w2, 17) ^ rr(w2, 19) ^ (w2 >>> 10))) | 0);
      const t2 = (rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
      hash.unshift((t1 + t2) | 0);
      hash[4] = (hash[4] + t1) | 0;
      hash.pop();
    }
    for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldH[i]) | 0;
  }
  for (let i = 0; i < 8; i++) {
    for (let j = 3; j + 1; j--) {
      const b = (hash[i] >> (j * 8)) & 255;
      res += (b < 16 ? "0" : "") + b.toString(16);
    }
  }
  return res;
}

(function initPinLock() {
  const overlay = document.getElementById("pin-lock-overlay");
  const card = document.getElementById("pin-card");
  const dots = Array.from(document.querySelectorAll("#pin-dots .pin-dot"));
  const errEl = document.getElementById("pin-error");
  const rememberEl = document.getElementById("pin-remember-session");
  const lockBtn = document.getElementById("btn-lock-app");
  if (!overlay) return;

  let buffer = "";
  let failCount = 0;
  let lockedUntil = 0;

  const paintDots = (isErr = false) => {
    dots.forEach((d, idx) => {
      d.classList.toggle("filled", idx < buffer.length && !isErr);
      d.classList.toggle("error", isErr);
    });
  };

  const unlockApp = () => {
    document.body.classList.remove("pin-locked");
    buffer = "";
    failCount = 0;
    if (errEl) errEl.textContent = "";
    paintDots(false);
    // Ensure TradingView charts fit crisp width immediately after unlock
    setTimeout(() => window.dispatchEvent(new Event("resize")), 60);
  };

  const lockApp = () => {
    try { sessionStorage.removeItem(PIN_SESSION_KEY); } catch (_) {}
    buffer = "";
    if (errEl) errEl.textContent = "";
    paintDots(false);
    document.body.classList.add("pin-locked");
  };

  // Restore session unlock if valid
  try {
    if (sessionStorage.getItem(PIN_SESSION_KEY) === PIN_TARGET_HASH) {
      unlockApp();
    }
  } catch (_) {}

  const submitPin = () => {
    if (Date.now() < lockedUntil) return;
    const digest = _sha256Hex(PIN_SALT + buffer);
    if (digest === PIN_TARGET_HASH) {
      if (!rememberEl || rememberEl.checked) {
        try { sessionStorage.setItem(PIN_SESSION_KEY, PIN_TARGET_HASH); } catch (_) {}
      }
      unlockApp();
      return;
    }
    failCount++;
    paintDots(true);
    if (card) {
      card.classList.remove("shake");
      void card.offsetWidth;
      card.classList.add("shake");
    }
    if (failCount >= 5) {
      lockedUntil = Date.now() + 5000;
      if (errEl) errEl.textContent = "Zu viele Fehlversuche — bitte 5 Sekunden warten…";
    } else {
      if (errEl) errEl.textContent = "Falscher PIN — bitte erneut versuchen.";
    }
    setTimeout(() => {
      buffer = "";
      paintDots(false);
    }, 420);
  };

  const handleInput = (key) => {
    if (!document.body.classList.contains("pin-locked")) return;
    if (Date.now() < lockedUntil) return;
    if (key === "clear") {
      buffer = "";
      if (errEl) errEl.textContent = "";
      paintDots(false);
      return;
    }
    if (key === "back") {
      buffer = buffer.slice(0, -1);
      if (errEl) errEl.textContent = "";
      paintDots(false);
      return;
    }
    if (/^\d$/.test(key) && buffer.length < PIN_LEN) {
      buffer += key;
      if (errEl) errEl.textContent = "";
      paintDots(false);
      if (buffer.length === PIN_LEN) {
        setTimeout(submitPin, 90);
      }
    }
  };

  overlay.querySelectorAll(".pin-key").forEach(btn => {
    btn.addEventListener("click", () => handleInput(btn.dataset.key));
  });

  document.addEventListener("keydown", (e) => {
    if (!document.body.classList.contains("pin-locked")) return;
    if (e.key >= "0" && e.key <= "9") {
      e.preventDefault();
      handleInput(e.key);
    } else if (e.key === "Backspace") {
      e.preventDefault();
      handleInput("back");
    } else if (e.key === "Escape") {
      e.preventDefault();
      handleInput("clear");
    } else if (e.key === "Enter" && buffer.length === PIN_LEN) {
      e.preventDefault();
      submitPin();
    }
  });

  if (lockBtn) lockBtn.addEventListener("click", lockApp);
})();

// Auto-start immediately on load — zero manual steps!
// Note: keeps clean interbank Yahoo FX candles initially; refreshes live sanitized spot every 60s
loadDashboard(false);
setInterval(() => refreshLiveCandlesDirect(), 60000);
setInterval(() => updateLiveCockpitClockAndShield(), 1000);
