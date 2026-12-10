#!/usr/bin/env python3
"""
Builds a 100% self-contained standalone HTML page (`docs/index.html`) + `docs/data.json`
for GitHub Pages or direct browser opening (no local server required).
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from data_service import fetch_all_live, load_initial_dataset

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DOCS_DIR = BASE_DIR / "docs"


STANDALONE_FETCH_PATCH = r"""
// Standalone Browser Live Fetch (loads ./data.json on GitHub Pages + live CORS APIs)
const EMBEDDED_SNAPSHOT = __EMBEDDED_DATA_JSON__;

async function fetchDirectCorsUpdates(baseData) {
  const data = JSON.parse(JSON.stringify(baseData));
  const okSources = new Set();

  const parseDeTs = (ts) => {
    const m = String(ts || "").match(/(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return 0;
    return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] || 0)).getTime();
  };

  // 1. Try ./data.json ONLY if it is strictly NEWER than the embedded snapshot (never overwrite fresh standalone exports with an older data.json!)
  try {
    const r = await fetch("./data.json?t=" + Date.now(), { cache: "no-store" });
    if (r.ok) {
      const fresh = await r.json();
      if (fresh && fresh.centralBanks && fresh.indicators) {
        const freshTs = parseDeTs(fresh.meta && fresh.meta.timestamp);
        const embTs = parseDeTs(data.meta && data.meta.timestamp);
        if (freshTs > embTs) {
          const prevEcbSched = data.centralBanks?.EUR?.schedule;
          const prevFedSched = data.centralBanks?.USD?.schedule;
          const prevRp6 = data.ratePath?.last6Days;
          const prevRpRep5d = data.ratePath?.repricing5dHistory;
          const prevRatesTrio = data.ratesTrio;
          const prevFxDesk = data.fxDesk;
          const prevFv6 = data.fairValue?.last6Days;
          const prevY2Long = data.marketContext?.yields?.history2yLong;
          const prevCot = data.marketContext?.cot || {};
          Object.assign(data, fresh);
          if (!data.centralBanks?.EUR?.schedule && prevEcbSched) data.centralBanks.EUR.schedule = prevEcbSched;
          if (!data.centralBanks?.USD?.schedule && prevFedSched) data.centralBanks.USD.schedule = prevFedSched;
          if (data.ratePath && !data.ratePath.last6Days && prevRp6) data.ratePath.last6Days = prevRp6;
          if (data.ratePath && !data.ratePath.repricing5dHistory && prevRpRep5d) data.ratePath.repricing5dHistory = prevRpRep5d;
          if (!data.ratesTrio && prevRatesTrio) data.ratesTrio = prevRatesTrio;
          if (!data.fxDesk && prevFxDesk) data.fxDesk = prevFxDesk;
          if (data.fairValue && !data.fairValue.last6Days && prevFv6) data.fairValue.last6Days = prevFv6;
          if (data.marketContext?.yields && !data.marketContext.yields.history2yLong && prevY2Long) {
            data.marketContext.yields.history2yLong = prevY2Long;
          }
          if (data.marketContext?.cot) {
            if (!data.marketContext.cot.tffLev && prevCot.tffLev) data.marketContext.cot.tffLev = prevCot.tffLev;
            if (!data.marketContext.cot.tffAsset && prevCot.tffAsset) data.marketContext.cot.tffAsset = prevCot.tffAsset;
            if (!data.marketContext.cot.legacy && prevCot.legacy) data.marketContext.cot.legacy = prevCot.legacy;
          }
          okSources.add("auto");
        }
      }
    }
  } catch (_) {}

  // 2. Direct live EUR/USD spot rate from Kraken (NEVER overwrite live spot with yesterday's ECB Frankfurter fix!)
  try {
    const r = await fetch("https://api.kraken.com/0/public/Ticker?pair=EURUSD");
    if (r.ok) {
      const j = await r.json();
      const pairObj = j && j.result && (j.result.ZEURZUSD || j.result.EURUSD || Object.values(j.result)[0]);
      const liveP = pairObj && pairObj.c ? parseFloat(pairObj.c[0]) : NaN;
      if (Number.isFinite(liveP) && liveP > 0.5 && liveP < 2.0) {
        data.meta.spotRate = Number(liveP.toFixed(5));
        window._liveSpotPrice = data.meta.spotRate;
        window._liveSpotAt = Date.now();
        okSources.add("fx");
      }
    }
  } catch (_) {}

  // 2b. Official ECB Reference Rate (Frankfurter) — stored strictly as ecbRefRate, never overwrites live spot
  try {
    const r = await fetch("https://api.frankfurter.app/latest?from=EUR&to=USD");
    if (r.ok) {
      const j = await r.json();
      if (j && j.rates && j.rates.USD) {
        data.meta.ecbRefRate = Number(j.rates.USD);
      }
    }
  } catch (_) {}

  // 3. Direct live ECB Deposit Rate (CORS-enabled)
  try {
    const r = await fetch("https://data-api.ecb.europa.eu/service/data/FM/D.U2.EUR.4F.KR.DFR.LEV?format=csvdata&lastNObservations=2");
    if (r.ok) {
      const lines = (await r.text()).trim().split("\n");
      if (lines.length >= 2) {
        const header = lines[0].split(",");
        const valIdx = header.indexOf("OBS_VALUE");
        const tpIdx = header.indexOf("TIME_PERIOD");
        const lastCols = lines[lines.length - 1].split(",");
        const val = parseFloat(lastCols[valIdx]);
        if (!Number.isNaN(val)) {
          data.centralBanks.EUR.depositRate = Number(val.toFixed(2));
          const ind = data.indicators.find(i => i.id === "eur_rate");
          if (ind) {
            ind.actual = Number(val.toFixed(2));
            if (tpIdx >= 0 && lastCols[tpIdx]) ind.period = lastCols[tpIdx];
          }
          okSources.add("ecb");
        }
      }
    }
  } catch (_) {}

  // 4. Direct live Eurostat EA21 Macro Series: GDP, HICP, Core HICP & Unemployment (native CORS *)
  const parseEurostatJson = (raw) => {
    const idxMap = raw?.dimension?.time?.category?.index || {};
    const vals = raw?.value || {};
    return Object.entries(vals)
      .map(([k, v]) => {
        const period = Object.keys(idxMap).find(p => String(idxMap[p]) === String(k));
        return (period && v !== null && v !== undefined) ? [period, Number(v)] : null;
      })
      .filter(Boolean)
      .sort((a, b) => a[0].localeCompare(b[0]));
  };
  const fmtYmDe = (ym) => {
    const deM = ["Jan","Feb","Mär","Apr","Mai","Jun","Jul","Aug","Sep","Okt","Nov","Dez"];
    const m = String(ym || "").match(/^(\d{4})-(\d{2})/);
    return m ? `${deM[Number(m[2]) - 1]} ${m[1].slice(2)}` : String(ym || "");
  };
  try {
    const [rGdp, rHicp, rCore, rUnemp] = await Promise.all([
      fetch("https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/namq_10_gdp?geo=EA21&s_adj=SCA&na_item=B1GQ&unit=CLV_PCH_PRE&sinceTimePeriod=2025-Q1").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/ei_cphi_m?geo=EA21&unit=RT12&indic=TOTAL&sinceTimePeriod=2026-04").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/ei_cphi_m?geo=EA21&unit=RT12&indic=CP-HI00XEF&sinceTimePeriod=2026-04").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/une_rt_m?geo=EA21&s_adj=SA&age=TOTAL&sex=T&unit=PC_ACT&sinceTimePeriod=2026-04").then(r => r.ok ? r.json() : null).catch(() => null)
    ]);
    if (rGdp) {
      const pairs = parseEurostatJson(rGdp);
      if (pairs.length >= 6) {
        const tail = pairs.slice(-6);
        data.history.gdp.labels = tail.map(([p]) => p.replace(/^20(\d{2})-Q(\d)$/, "Q$2 $1"));
        data.history.gdp.eur = tail.map(([, v]) => Number(v.toFixed(1)));
        const ind = data.indicators.find(i => i.id === "eur_gdp");
        if (ind) {
          ind.actual = Number(tail[tail.length - 1][1].toFixed(1));
          ind.previous = Number(tail[tail.length - 2][1].toFixed(1));
          ind.period = tail[tail.length - 1][0];
        }
        okSources.add("eurostat");
      }
    }
    if (rHicp) {
      const pairs = parseEurostatJson(rHicp);
      if (pairs.length >= 2) {
        const ind = data.indicators.find(i => i.id === "eur_cpi");
        if (ind) {
          ind.actual = Number(pairs[pairs.length - 1][1].toFixed(1));
          ind.previous = Number(pairs[pairs.length - 2][1].toFixed(1));
          ind.period = fmtYmDe(pairs[pairs.length - 1][0]);
        }
        okSources.add("eurostat");
      }
    }
    if (rCore) {
      const pairs = parseEurostatJson(rCore);
      if (pairs.length >= 2) {
        const ind = data.indicators.find(i => i.id === "eur_core_cpi");
        if (ind) {
          ind.actual = Number(pairs[pairs.length - 1][1].toFixed(1));
          ind.previous = Number(pairs[pairs.length - 2][1].toFixed(1));
          ind.period = fmtYmDe(pairs[pairs.length - 1][0]);
        }
      }
    }
    if (rUnemp) {
      const pairs = parseEurostatJson(rUnemp);
      if (pairs.length >= 2) {
        const ind = data.indicators.find(i => i.id === "eur_unemp");
        if (ind) {
          ind.actual = Number(pairs[pairs.length - 1][1].toFixed(1));
          ind.previous = Number(pairs[pairs.length - 2][1].toFixed(1));
          ind.period = fmtYmDe(pairs[pairs.length - 1][0]);
        }
        okSources.add("eurostat");
      }
    }
  } catch (_) {}

  // 5. Direct live ECB 2Y & 10Y AAA Yield Curve (CORS-enabled)
  try {
    const [r2, r10] = await Promise.all([
      fetch("https://data-api.ecb.europa.eu/service/data/YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_2Y?format=csvdata&lastNObservations=2"),
      fetch("https://data-api.ecb.europa.eu/service/data/YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_10Y?format=csvdata&lastNObservations=2")
    ]);
    const parseEcbLast = async (resp) => {
      if (!resp.ok) return null;
      const lines = (await resp.text()).trim().split("\n");
      if (lines.length < 2) return null;
      const hdr = lines[0].split(",");
      const vi = hdr.indexOf("OBS_VALUE");
      const ti = hdr.indexOf("TIME_PERIOD");
      const last = lines[lines.length - 1].split(",");
      const val = parseFloat(last[vi]);
      return Number.isNaN(val) ? null : { val: Number(val.toFixed(2)), date: last[ti] };
    };
    const y2 = await parseEcbLast(r2);
    const y10 = await parseEcbLast(r10);
    if (y2 && data.marketContext && data.marketContext.yields) {
      data.marketContext.yields.de2y = y2.val;
      if (y2.date) data.marketContext.yields.asOf = y2.date;
      okSources.add("ecb_yc");
    }
    if (y10 && data.marketContext && data.marketContext.yields) {
      data.marketContext.yields.de10y = y10.val;
    }
  } catch (_) {}

  // 6. Direct live CFTC 52-Week Euro FX COT: TFF (Leveraged Funds + Asset Manager) & Legacy Non-Commercials (CORS * enabled)
  try {
    const buildCotGroupRows = (rawRows, longK, shortK, dLongK, dShortK) => {
      const byIso = new Map();
      for (const r of rawRows) {
        const iso = String(r.report_date_as_yyyy_mm_dd || "").slice(0, 10);
        if (iso && !byIso.has(iso)) byIso.set(iso, r);
      }
      const ordered = [...byIso.keys()].sort().reverse().map(k => byIso.get(k));
      const parsed = [];
      for (const r of ordered) {
        const iso = String(r.report_date_as_yyyy_mm_dd || "").slice(0, 10);
        const longC = Math.round(Number(r[longK]));
        const shortC = Math.round(Number(r[shortK]));
        if (Number.isNaN(longC) || Number.isNaN(shortC)) continue;
        const tot = (longC + shortC) || 1;
        const longPct = Number(((longC / tot) * 100).toFixed(2));
        const shortPct = Number(((shortC / tot) * 100).toFixed(2));
        const m = iso.match(/(\d{4})-(\d{2})-(\d{2})/);
        const dlRaw = r[dLongK], dsRaw = r[dShortK], doiRaw = r.change_in_open_interest_all;
        parsed.push({
          iso,
          date: m ? `${m[3]}.${m[2]}.${m[1]}` : iso,
          d: m ? `${m[3]}.${m[2]}.` : iso,
          long: longC,
          short: shortC,
          dLong: (dlRaw !== undefined && dlRaw !== null && dlRaw !== "" && dlRaw !== ".") ? Math.round(Number(dlRaw)) : null,
          dShort: (dsRaw !== undefined && dsRaw !== null && dsRaw !== "" && dsRaw !== ".") ? Math.round(Number(dsRaw)) : null,
          longPct,
          shortPct,
          net: longC - shortC,
          openInterest: Math.round(Number(r.open_interest_all || 0)),
          dOi: (doiRaw !== undefined && doiRaw !== null && doiRaw !== "" && doiRaw !== ".") ? Math.round(Number(doiRaw)) : null
        });
      }
      return parsed.map((cur, i) => {
        const prev = parsed[i + 1] || null;
        return {
          ...cur,
          dLong: cur.dLong !== null ? cur.dLong : (prev ? cur.long - prev.long : 0),
          dShort: cur.dShort !== null ? cur.dShort : (prev ? cur.short - prev.short : 0),
          dOi: cur.dOi !== null ? cur.dOi : (prev ? cur.openInterest - prev.openInterest : 0),
          netChangePct: prev ? Number((cur.longPct - prev.longPct).toFixed(2)) : 0,
          dNet: prev ? cur.net - prev.net : 0
        };
      }).slice(0, 52);
    };

    const [tffRows, legRows] = await Promise.all([
      fetch("https://publicreporting.cftc.gov/resource/gpe5-46if.json?cftc_contract_market_code=099741&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=53").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("https://publicreporting.cftc.gov/resource/6dca-aqww.json?cftc_contract_market_code=099741&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=53").then(r => r.ok ? r.json() : null).catch(() => null)
    ]);

    const prevCot = data.marketContext?.cot || {};
    if (Array.isArray(tffRows) && tffRows.length && data.marketContext) {
      const latest = tffRows[0];
      const iso = String(latest.report_date_as_yyyy_mm_dd || "").slice(0, 10);
      const m = iso.match(/(\d{4})-(\d{2})-(\d{2})/);
      const dateDe = m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
      const hist = tffRows.slice(0, 26).reverse().map(x => {
        const xi = String(x.report_date_as_yyyy_mm_dd || "").slice(0, 10);
        const xm = xi.match(/\d{4}-(\d{2})-(\d{2})/);
        return {
          d: xm ? `${xm[2]}.${xm[1]}.` : xi,
          iso: xi,
          lev: Number(((Number(x.lev_money_positions_long) - Number(x.lev_money_positions_short)) / 1000).toFixed(1)),
          am: Number(((Number(x.asset_mgr_positions_long) - Number(x.asset_mgr_positions_short)) / 1000).toFixed(1))
        };
      });
      data.marketContext.cot = {
        ...prevCot,
        date: dateDe,
        openInterest: Number(latest.open_interest_all || 0),
        assetLong: Number(latest.asset_mgr_positions_long || 0),
        assetShort: Number(latest.asset_mgr_positions_short || 0),
        levLong: Number(latest.lev_money_positions_long || 0),
        levShort: Number(latest.lev_money_positions_short || 0),
        history: hist,
        tffLev: buildCotGroupRows(tffRows, "lev_money_positions_long", "lev_money_positions_short", "change_in_lev_money_long", "change_in_lev_money_short"),
        tffAsset: buildCotGroupRows(tffRows, "asset_mgr_positions_long", "asset_mgr_positions_short", "change_in_asset_mgr_long", "change_in_asset_mgr_short")
      };
      okSources.add("cftc");
    }
    if (Array.isArray(legRows) && legRows.length && data.marketContext) {
      data.marketContext.cot = {
        ...(data.marketContext.cot || prevCot),
        legacy: buildCotGroupRows(legRows, "noncomm_positions_long_all", "noncomm_positions_short_all", "change_in_noncomm_long_all", "change_in_noncomm_short_all")
      };
      okSources.add("cftc");
    }
  } catch (_) {}

  if (okSources.size > 0) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    data.meta.timestamp = `${pad(now.getDate())}.${pad(now.getMonth() + 1)}.${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  }
  return { data, liveCount: okSources.size };
}

async function loadDashboard(forceRefresh = false) {
  const btn = document.getElementById("btn-refresh");
  if (btn) btn.disabled = true;
  setStatus(true, forceRefresh ? "Aktualisiere alle Live-Quellen…" : "Lade Live-Daten…");

  // Render embedded snapshot immediately so screen is never blank
  if (!state) {
    liveSnapshot = JSON.parse(JSON.stringify(EMBEDDED_SNAPSHOT));
    state = JSON.parse(JSON.stringify(EMBEDDED_SNAPSHOT));
    renderAll();
  }

  try {
    const { data, liveCount } = await fetchDirectCorsUpdates(state || EMBEDDED_SNAPSHOT);
    liveSnapshot = JSON.parse(JSON.stringify(data));
    if (!scenarioMode) {
      state = JSON.parse(JSON.stringify(data));
      renderAll();
    }
    // Also refresh News Tracker & Bank Reports directly in browser via CORS RSS feeds
    const extra = await Promise.allSettled([
      refreshNewsTrackerDirect(true),
      refreshBankReportsDirect(true),
      refreshRatePathDirect(),
      forceRefresh ? refreshLiveCandlesDirect() : Promise.resolve()
    ]);
    const extraOk = extra.filter(x => x.status === "fulfilled" && x.value).length;
    const totalOk = liveCount + extraOk;
    setStatus(false, totalOk > 0 ? `Live synchronisiert (${totalOk} Browser-Feeds)` : "Aktiv (Stand eingebettet)");
    resetCountdown(600);
  } catch (_) {
    setStatus(false, "Aktiv (Offline-/Cache-Stand)");
    resetCountdown(600);
  } finally {
    if (btn) btn.disabled = false;
  }
}
"""


def build(live: bool = False) -> Path:
    DOCS_DIR.mkdir(parents=True, exist_ok=True)
    data = fetch_all_live() if live else load_initial_dataset()

    # Write docs/data.json
    (DOCS_DIR / "data.json").write_text(
        json.dumps(data, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )

    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    css = (STATIC_DIR / "styles.css").read_text(encoding="utf-8")
    js = (STATIC_DIR / "app.js").read_text(encoding="utf-8")

    # Remove server-only export button from standalone page
    html = html.replace(
        '        <button id="btn-export-html" type="button" class="btn btn-download">Als Standalone-Page öffnen</button>\n',
        "",
    )

    # Remove unused export-modal block from standalone HTML
    modal_start = html.find("    <!-- Standalone Export Modal -->")
    modal_end = html.find("  </main>")
    if modal_start != -1 and modal_end != -1:
        html = html[:modal_start] + html[modal_end:]

    # Point TradingView Lightweight Charts to official jsDelivr CDN for standalone GitHub Pages
    html = html.replace(
        '<script src="/static/lightweight-charts.min.js"></script>',
        '<script src="https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.1/dist/lightweight-charts.standalone.production.js"></script>',
    )

    # Inline CSS
    html = html.replace(
        '<link rel="stylesheet" href="/static/styles.css" />',
        f"<style>\n{css}\n</style>",
    )

    # Keep embedded snapshot compact (last 45 candles EUR/USD, no Multi-Asset Scanner)
    embedded = json.loads(json.dumps(data))
    embedded.pop("scanner", None)
    if isinstance(embedded.get("candles"), dict) and isinstance(embedded["candles"].get("timeframes"), dict):
        for k, rows in list(embedded["candles"]["timeframes"].items()):
            embedded["candles"]["timeframes"][k] = rows[-45:]
    if isinstance(embedded.get("smt"), dict):
        for key in ("dxy", "gbpusd"):
            ref = embedded["smt"].get(key)
            if isinstance(ref, dict) and isinstance(ref.get("timeframes"), dict):
                for k, rows in list(ref["timeframes"].items()):
                    ref["timeframes"][k] = rows[-65:]

    # Replace loadDashboard() with standalone CORS-enabled version
    start_marker = "async function loadDashboard(forceRefresh = false) {"
    end_marker = "// ============================================================================\n// UI EVENTS"
    s_idx = js.index(start_marker)
    e_idx = js.index(end_marker)
    patched_fetch = STANDALONE_FETCH_PATCH.replace(
        "__EMBEDDED_DATA_JSON__",
        json.dumps(embedded, ensure_ascii=False),
    )
    js_standalone = js[:s_idx] + patched_fetch + "\n" + js[e_idx:]

    html = html.replace(
        '<script src="/static/app.js"></script>',
        f"<script>\n{js_standalone}\n</script>",
    )

    out_html = DOCS_DIR / "index.html"
    out_html.write_text(html, encoding="utf-8")
    return out_html


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--live", action="store_true", help="Fetch fresh live feeds before building")
    args = parser.parse_args()
    out = build(live=args.live)
    print(f"Built standalone page: {out} ({out.stat().st_size:,} bytes)")
