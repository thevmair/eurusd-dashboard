#!/usr/bin/env python3
"""
Parallel Live Data Service for the EUR/USD Macro & Currency Strength Web App.
Fetches live data concurrently from:
  - ForexFactory Weekly Economic Calendar JSON (EUR & USD)
  - ECB Data Portal REST API (DFR, MRR, MLFR, EUR/USD Reference Rate)
  - Eurostat Dissemination API (Eurozone Q3 GDP QoQ, Industrial PPI)
  - FRED Public CSV Feeds (Fed Funds Target Range, Effective Rate, US GDP, CPI, Core PCE, Unemployment, NFP)
  - CentralBankWatch / ECB-Watch (Market-implied rate hike/hold/cut odds)
  - Federal Reserve & ECB Official Press Release RSS Feeds
"""

from __future__ import annotations

import csv
import html
import io
import json
import math
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any

CACHE_PATH = Path(__file__).resolve().parent / ".live_cache.json"

USER_AGENT = "Mozilla/5.0 (compatible; EURUSD-Macro-App/1.0)"
TIMEOUT_SEC = 10

FF_CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json"
FRED_CSV_BASE = "https://fred.stlouisfed.org/graph/fredgraph.csv?id="
ECB_API_BASE = "https://data-api.ecb.europa.eu/service/data/"
EUROSTAT_BASE = "https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/"
FED_RSS_URL = "https://www.federalreserve.gov/feeds/press_monetary.xml"
ECB_RSS_URL = "https://www.ecb.europa.eu/rss/press.html"
CBW_FED_URL = "https://centralbank.watch/federal-reserve/"
CBW_ECB_URL = "https://centralbank.watch/european-central-bank/"
FOREXLIVE_RSS_URL = "https://www.forexlive.com/feed/news"
INVESTING_FX_RSS_URL = "https://www.investing.com/rss/news_1.rss"
GNEWS_EURUSD_EN_URL = "https://news.google.com/rss/search?q=EUR%2FUSD+OR+ECB+OR+%22Federal+Reserve%22+euro+dollar+when:2d&hl=en-US&gl=US&ceid=US:en"
GNEWS_EURUSD_DE_URL = "https://news.google.com/rss/search?q=EUR%2FUSD+OR+EZB+OR+Fed+Euro+Dollar+when:3d&hl=de&gl=DE&ceid=DE:de"
BANK_REPORT_RSS_1 = (
    "https://news.google.com/rss/search?q="
    + urllib.parse.quote('site:fxstreet.com "Euro:" "US Dollar" when:14d')
    + "&hl=en-US&gl=US&ceid=US:en"
)
BANK_REPORT_RSS_2 = (
    "https://news.google.com/rss/search?q="
    + urllib.parse.quote('site:fxstreet.com ("US Dollar:" OR "Federal Reserve:" OR "ECB:") ("ING" OR "Rabobank" OR "MUFG" OR "Danske Bank" OR "Commerzbank" OR "Nordea" OR "BBH" OR "Scotiabank" OR "TD Securities") when:14d')
    + "&hl=en-US&gl=US&ceid=US:en"
)
BANK_REPORT_RSS_3 = (
    "https://news.google.com/rss/search?q="
    + urllib.parse.quote('("Goldman Sachs" OR "Morgan Stanley" OR "Bank of America" OR "J.P. Morgan" OR "UBS" OR "Citi" OR "Barclays" OR "HSBC" OR "Deutsche Bank") ("EUR/USD" OR "euro" "dollar") when:14d')
    + "&hl=en-US&gl=US&ceid=US:en"
)
ING_THINK_RSS_URL = "https://think.ing.com/rss/"


def http_get_text(url: str, timeout: int = TIMEOUT_SEC, extra_headers: dict[str, str] | None = None) -> str:
    hdrs = {"User-Agent": USER_AGENT}
    if extra_headers:
        hdrs.update(extra_headers)
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def fetch_fred_series(series_id: str, last_n: int = 15) -> list[tuple[str, float]]:
    text = http_get_text(f"{FRED_CSV_BASE}{series_id}")
    rows: list[tuple[str, float]] = []
    reader = csv.reader(io.StringIO(text))
    next(reader, None)
    for row in reader:
        if len(row) >= 2 and row[1] not in ("", "."):
            try:
                rows.append((row[0], float(row[1])))
            except ValueError:
                continue
    return rows[-last_n:]


def fetch_ecb_series(flow_ref: str, key: str, last_n: int = 4) -> list[tuple[str, float]]:
    url = f"{ECB_API_BASE}{flow_ref}/{key}?format=csvdata&lastNObservations={last_n}"
    text = http_get_text(url)
    rows: list[tuple[str, float]] = []
    reader = csv.DictReader(io.StringIO(text))
    for r in reader:
        tp = r.get("TIME_PERIOD")
        val = r.get("OBS_VALUE")
        if tp and val not in (None, ""):
            try:
                rows.append((tp, float(val)))
            except ValueError:
                continue
    return rows


def fetch_ecb_yield_curve_batch(last_n: int = 95) -> dict[str, list[tuple[str, float]]]:
    """Fetches ECB AAA Eurozone 3M, 6M, 1Y, 2Y & 10Y yields in ONE single HTTP call (avoids burst rate limits)."""
    url = f"{ECB_API_BASE}YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_3M+SR_6M+SR_1Y+SR_2Y+SR_10Y?format=csvdata&lastNObservations={last_n}"
    text = ""
    for _ in range(2):
        try:
            text = http_get_text(url, timeout=14)
            if text:
                break
        except Exception:
            continue
    if not text:
        return {}
    key_map = {
        "SR_3M": "eur3m",
        "SR_6M": "eur6m",
        "SR_1Y": "eur1y",
        "SR_2Y": "eur2y",
        "SR_10Y": "eur10y",
    }
    buckets: dict[str, list[tuple[str, float]]] = {v: [] for v in key_map.values()}
    for r in csv.DictReader(io.StringIO(text)):
        dt = r.get("DATA_TYPE_FM") or ""
        tp = r.get("TIME_PERIOD") or ""
        val = r.get("OBS_VALUE")
        mapped = key_map.get(dt)
        if mapped and tp and val not in (None, ""):
            try:
                buckets[mapped].append((tp, float(val)))
            except ValueError:
                continue
    out: dict[str, list[tuple[str, float]]] = {}
    for k, arr in buckets.items():
        arr.sort(key=lambda x: x[0])
        if arr:
            out[k] = arr[-last_n:]
    return out


def fetch_eurostat_latest(query: str) -> list[tuple[str, float]]:
    raw = json.loads(http_get_text(f"{EUROSTAT_BASE}{query}"))
    values = raw.get("value") or {}
    time_dim = raw.get("dimension", {}).get("time", {}).get("category", {}).get("index", {})
    if not values or not time_dim:
        return []
    # Map index position -> period label
    idx_to_period = {int(v): k for k, v in time_dim.items()}
    pairs: list[tuple[str, float]] = []
    for k_str, val in values.items():
        idx = int(k_str)
        if idx in idx_to_period and val is not None:
            pairs.append((idx_to_period[idx], float(val)))
    pairs.sort(key=lambda x: x[0])
    return pairs


def fetch_bls_us_macro() -> dict[str, list[tuple[str, float]]]:
    """Fetches official U.S. Bureau of Labor Statistics (BLS Public API v1) NFP, UNRATE & CPI-U series."""
    yr = datetime.now().year
    payload = json.dumps({
        "seriesid": ["CES0000000001", "LNS14000000", "CUSR0000SA0"],
        "startyear": str(yr - 1),
        "endyear": str(yr),
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://api.bls.gov/publicAPI/v1/timeseries/data/",
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        raw = json.loads(resp.read().decode("utf-8", errors="replace"))
    if raw.get("status") != "REQUEST_SUCCEEDED":
        return {}
    id_map = {
        "CES0000000001": "bls_payems",
        "LNS14000000": "bls_unrate",
        "CUSR0000SA0": "bls_cpi",
    }
    out: dict[str, list[tuple[str, float]]] = {}
    for s in (raw.get("Results") or {}).get("series") or []:
        key = id_map.get(s.get("seriesID") or "")
        if not key:
            continue
        pts: list[tuple[str, float]] = []
        for row in s.get("data") or []:
            p = str(row.get("period") or "")
            if not p.startswith("M") or p == "M13":
                continue
            try:
                pts.append((f"{row['year']}-{p[1:]}", float(row["value"])))
            except (KeyError, ValueError, TypeError):
                continue
        pts.sort(key=lambda x: x[0])
        if pts:
            out[key] = pts[-18:]
    return out


MYFXBOOK_CAL_RSS_URL = "https://www.myfxbook.com/rss/forex-economic-calendar-events"
TV_CAL_URL = "https://economic-calendar.tradingview.com/events"
FXS_CAL_URL = "https://calendar-api.fxstreet.com/en/api/v1/eventDates"

_CAL_COUNTRY_PREFIX = {
    "US": ("USD", "United States "),
    "EU": ("EUR", "Euro Area "),
    "EMU": ("EUR", "Euro Area "),
    "DE": ("EUR", "Germany "),
    "FR": ("EUR", "France "),
    "IT": ("EUR", "Italy "),
    "ES": ("EUR", "Spain "),
}

_NON_NUMERIC_EVENT_KW = (
    "speaks", "speech", "press conference", "testifies", "meeting",
    "election", "holiday", "summit", "minutes", "statement",
)


def _fmt_cal_num(val: Any, unit: str | None = None, scale: str | None = None) -> str:
    """Formats a numeric calendar release with clean scale (K/M/B/T) or % suffix."""
    if val is None or val == "":
        return ""
    try:
        num = float(val)
    except (ValueError, TypeError):
        return str(val).strip()
    sc = (scale or "").strip().upper()
    if sc in ("ZERO", "NONE", "UNITS", ""):
        sc = ""
    u = (unit or "").strip()
    if sc in ("K", "M", "B", "T"):
        if abs(num) >= 100 or num == int(num):
            s = f"{num:.1f}".rstrip("0").rstrip(".")
        else:
            s = f"{num:.2f}".rstrip("0").rstrip(".")
        return f"{s}{sc}"
    if u == "%":
        return f"{num:.1f}%" if round(num, 2) == round(num, 1) else f"{num:.2f}%"
    if num == int(num):
        return f"{num:.1f}"
    return f"{num:.2f}".rstrip("0").rstrip(".")


def _norm_cal_key(title: str) -> str:
    """Normalizes economic calendar titles across ForexFactory, TradingView, FXStreet, and Myfxbook."""
    t = html.unescape(title or "").lower()
    # Strip country prefixes
    for pfx in (
        "united states ", "euro area ", "eurozone ", "germany ", "german ",
        "france ", "french ", "italy ", "italian ", "spain ", "spanish ",
    ):
        if t.startswith(pfx):
            t = t[len(pfx):]
    # Strip common provider prefixes
    t = re.sub(r"^(hcob|s&p global|eia|realclearmarkets/tipp|rcm/tipp|omdia|preliminary|prelim|final|flash)\s+", "", t)
    t = re.sub(r"\((?:eu norm|s\.a\.|n\.s\.a\.|mom|yoy|qoq|m/m|y/y|q/q)\)", " ", t)
    t = re.sub(r"\b(s\.a\.|n\.s\.a\.|real|estimate|index|monthly|paid|1-year|1 year)\b", " ", t)
    t = re.sub(r"\s+", " ", t).strip()

    # Canonicalize common aliases
    repl = [
        ("initial jobless claims", "unemployment claims"),
        ("continuing jobless claims", "continuing claims"),
        ("jobless claims", "unemployment claims"),
        ("challenger job cuts", "challenger job cuts"),
        ("factory orders", "factory orders"),
        ("producer price", "ppi"),
        ("ppi", "ppi"),
        ("core harmonized of consumer prices", "core cpi"),
        ("core harmonised inflation rate", "core cpi"),
        ("core inflation rate", "core cpi"),
        ("core cpi", "core cpi"),
        ("harmonized of consumer prices", "cpi"),
        ("harmonised inflation rate", "cpi"),
        ("consumer price", "cpi"),
        ("inflation rate", "cpi"),
        ("cpi", "cpi"),
        ("import price", "import prices"),
        ("import prices", "import prices"),
        ("retail sales", "retail sales"),
        ("industrial output", "industrial production"),
        ("industrial production", "industrial production"),
        ("gov budget balance", "budget balance"),
        ("government budget balance", "budget balance"),
        ("budget balance", "budget balance"),
        ("adp non-farm employment change", "adp employment change"),
        ("adp employment change", "adp employment change"),
        ("non-farm employment change", "non-farm employment change"),
        ("non farm payrolls", "non-farm employment change"),
        ("nonfarm payrolls", "non-farm employment change"),
        ("average hourly earnings", "average hourly earnings"),
        ("crude oil stocks change", "crude oil inventories"),
        ("crude oil inventories", "crude oil inventories"),
        ("api weekly crude oil stock", "api crude oil"),
        ("api crude oil stock change", "api crude oil"),
        ("api weekly statistical bulletin", "api crude oil"),
        ("natural gas stocks change", "natural gas storage"),
        ("natural gas storage change", "natural gas storage"),
        ("natural gas storage", "natural gas storage"),
        ("michigan consumer sentiment", "uom consumer sentiment"),
        ("uom consumer sentiment", "uom consumer sentiment"),
        ("michigan inflation expectations", "uom inflation expectations"),
        ("uom consumer inflation expectations", "uom inflation expectations"),
        ("uom inflation expectations", "uom inflation expectations"),
        ("economic optimism", "economic optimism"),
        ("total vehicle sales", "total vehicle sales"),
        ("s&p global services pmi", "services pmi"),
        ("s&p global manufacturing pmi", "manufacturing pmi"),
        ("hcob services pmi", "services pmi"),
        ("hcob manufacturing pmi", "manufacturing pmi"),
        ("ism services prices", "ism services prices"),
        ("ism manufacturing prices", "ism manufacturing prices"),
        ("ism services employment", "ism services employment"),
        ("ism manufacturing employment", "ism manufacturing employment"),
        ("ism services new orders", "ism services new orders"),
        ("ism manufacturing new orders", "ism manufacturing new orders"),
        ("ism services pmi", "ism services pmi"),
        ("ism manufacturing pmi", "ism manufacturing pmi"),
        ("fed interest rate decision", "federal funds rate"),
        ("fomc interest rate decision", "federal funds rate"),
        ("federal funds target rate", "federal funds rate"),
        ("federal funds rate", "federal funds rate"),
        ("ecb interest rate decision", "main refinancing rate"),
        ("ecb main refinancing operations rate", "main refinancing rate"),
        ("main refinancing rate", "main refinancing rate"),
        ("interest rate projections - 1st year", "fomc economic projections"),
        ("interest rate projection - 1st yr", "fomc economic projections"),
        ("interest rate projections 1st year", "fomc economic projections"),
        ("interest rate projection 1st yr", "fomc economic projections"),
        ("fomc economic projections", "fomc economic projections"),
        ("existing home sales total saar", "existing home sales"),
        ("existing home sales", "existing home sales"),
        ("core durable goods orders", "core durable goods orders"),
        ("durable goods orders", "durable goods orders"),
        ("core pce price", "core pce price"),
        ("pce price", "pce price"),
        ("gdp growth rate", "gdp"),
        ("jolts job openings", "jolts job openings"),
        ("construction spending", "construction spending"),
        ("chicago pmi", "chicago pmi"),
    ]
    for a, b in repl:
        if t == a or t.startswith(a + " "):
            t = b
            break
    if t == "unemployment":
        t = "unemployment rate"
    t = re.sub(r"\b(m/m|y/y|q/q|mom|yoy|qoq|final|flash|preliminary|prelim)\b", "", t)
    t = re.sub(r"[^a-z0-9]+", " ", t).strip()
    return t


def fetch_tradingview_calendar_actuals() -> list[dict[str, Any]]:
    """Fetches full-week published Actual/Forecast/Previous releases from TradingView's economic calendar."""
    now_utc = datetime.now(timezone.utc)
    t0 = (now_utc - timedelta(days=8)).strftime("%Y-%m-%dT00:00:00.000Z")
    t1 = (now_utc + timedelta(days=3)).strftime("%Y-%m-%dT23:59:59.000Z")
    url = f"{TV_CAL_URL}?from={t0}&to={t1}&countries=US,EU,DE,FR,IT,ES"
    raw_txt = http_get_text(
        url,
        timeout=10,
        extra_headers={
            "Origin": "https://www.tradingview.com",
            "Referer": "https://www.tradingview.com/",
        },
    )
    payload = json.loads(raw_txt)
    out: list[dict[str, Any]] = []
    for ev in payload.get("result") or []:
        ctry = (ev.get("country") or "").upper()
        if ctry not in _CAL_COUNTRY_PREFIX or ev.get("actual") is None:
            continue
        ccy, pfx = _CAL_COUNTRY_PREFIX[ctry]
        try:
            dt_utc = datetime.fromisoformat(str(ev["date"]).replace("Z", "+00:00")).astimezone(timezone.utc)
        except Exception:
            continue
        title = (ev.get("title") or "").strip()
        if not title:
            continue
        if not title.lower().startswith(pfx.lower()):
            title = pfx + title
        act_s = _fmt_cal_num(ev.get("actual"), ev.get("unit"), ev.get("scale"))
        if not act_s:
            continue
        out.append({
            "ccy": ccy,
            "title": title,
            "norm": _norm_cal_key(title),
            "utcDate": dt_utc.strftime("%Y-%m-%d"),
            "utcHour": dt_utc.hour,
            "dtUtc": dt_utc,
            "actual": act_s,
            "forecast": _fmt_cal_num(ev.get("forecast"), ev.get("unit"), ev.get("scale")) or "—",
            "previous": _fmt_cal_num(ev.get("previous"), ev.get("unit"), ev.get("scale")) or "—",
        })
    return out


def fetch_fxstreet_calendar_actuals() -> list[dict[str, Any]]:
    """Fetches full-week published Actual/Consensus/Previous releases from FXStreet's calendar API."""
    now_utc = datetime.now(timezone.utc)
    t0 = (now_utc - timedelta(days=8)).strftime("%Y-%m-%dT00:00:00Z")
    t1 = (now_utc + timedelta(days=3)).strftime("%Y-%m-%dT23:59:59Z")
    url = f"{FXS_CAL_URL}/{t0}/{t1}"
    raw_txt = http_get_text(
        url,
        timeout=10,
        extra_headers={
            "Origin": "https://www.fxstreet.com",
            "Referer": "https://www.fxstreet.com/",
        },
    )
    payload = json.loads(raw_txt)
    out: list[dict[str, Any]] = []
    for ev in payload if isinstance(payload, list) else []:
        ctry = (ev.get("countryCode") or "").upper()
        if ctry not in _CAL_COUNTRY_PREFIX or ev.get("actual") is None:
            continue
        ccy, pfx = _CAL_COUNTRY_PREFIX[ctry]
        try:
            dt_utc = datetime.fromisoformat(str(ev["dateUtc"]).replace("Z", "+00:00")).astimezone(timezone.utc)
        except Exception:
            continue
        title = (ev.get("name") or "").strip()
        if not title:
            continue
        if not title.lower().startswith(pfx.lower()):
            title = pfx + title
        act_s = _fmt_cal_num(ev.get("actual"), ev.get("unit"), ev.get("potency"))
        if not act_s:
            continue
        out.append({
            "ccy": ccy,
            "title": title,
            "norm": _norm_cal_key(title),
            "utcDate": dt_utc.strftime("%Y-%m-%d"),
            "utcHour": dt_utc.hour,
            "dtUtc": dt_utc,
            "actual": act_s,
            "forecast": _fmt_cal_num(ev.get("consensus"), ev.get("unit"), ev.get("potency")) or "—",
            "previous": _fmt_cal_num(ev.get("previous"), ev.get("unit"), ev.get("potency")) or "—",
        })
    return out


def fetch_myfxbook_calendar_actuals() -> list[dict[str, Any]]:
    """Fetches real published Actual/Consensus/Previous calendar releases from Myfxbook RSS."""
    xml_text = http_get_text(MYFXBOOK_CAL_RSS_URL, timeout=10)
    root = ET.fromstring(xml_text)
    out: list[dict[str, Any]] = []
    for item in root.iter():
        if not item.tag.endswith("item"):
            continue
        title = html.unescape((item.findtext("title") or "").strip())
        pub = (item.findtext("pubDate") or "").strip()
        desc = html.unescape(item.findtext("description") or "")
        low_t = title.lower()
        ccy = ""
        if low_t.startswith("united states "):
            ccy = "USD"
        elif any(low_t.startswith(p) for p in ("euro area ", "eurozone ", "germany ", "france ", "italy ", "spain ")):
            ccy = "EUR"
        if not ccy:
            continue
        # Parse HTML table data cells: [Time left, Impact icon, Previous, Consensus, Actual]
        tds = [re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", m)).strip() for m in re.findall(r"<td[^>]*>(.*?)</td>", desc, re.S | re.I)]
        if len(tds) < 5:
            continue
        prev_v = tds[-3]
        cons_v = tds[-2]
        act_v = tds[-1]
        if not act_v or act_v in ("-", "—", "n/a"):
            continue
        try:
            dt = parsedate_to_datetime(pub)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            dt_utc = dt.astimezone(timezone.utc)
        except Exception:
            continue
        out.append({
            "ccy": ccy,
            "title": title,
            "norm": _norm_cal_key(title),
            "utcDate": dt_utc.strftime("%Y-%m-%d"),
            "utcHour": dt_utc.hour,
            "dtUtc": dt_utc,
            "actual": act_v,
            "forecast": cons_v or "—",
            "previous": prev_v or "—",
        })
    return out


FED_MONETARY_RSS_URL = "https://www.federalreserve.gov/feeds/press_monetary.xml"


def _parse_fed_rate_fraction(raw: str) -> float | None:
    """Parses Fed statement rate text like '4', '4-1/4', '3-3/4', '4-1/2', or '4.25' into float."""
    s = (raw or "").strip().replace("–", "-").replace("—", "-")
    if not s:
        return None
    m = re.match(r"^(\d+)(?:[-\s]+(\d+)/(\d+))?$", s)
    if m:
        whole = float(m.group(1))
        if m.group(2) and m.group(3) and float(m.group(3)) != 0:
            whole += float(m.group(2)) / float(m.group(3))
        return round(whole, 3)
    try:
        return round(float(s.replace("%", "")), 3)
    except Exception:
        return None


def fetch_federalreserve_fomc_official() -> dict[str, Any] | None:
    """Fetches the latest official FOMC Statement & Projections directly from federalreserve.gov."""
    xml_text = http_get_text(FED_MONETARY_RSS_URL, timeout=10)
    root = ET.fromstring(xml_text)

    stmt_item = None
    proj_url = ""
    for item in root.iter():
        if not item.tag.endswith("item"):
            continue
        title = html.unescape((item.findtext("title") or "").strip())
        link = (item.findtext("link") or "").strip()
        pub = (item.findtext("pubDate") or "").strip()
        low_t = title.lower()
        if not stmt_item and "issues fomc statement" in low_t and link:
            stmt_item = {"title": title, "link": link, "pubDate": pub}
        elif not proj_url and "economic projections" in low_t and link:
            proj_url = link
        if stmt_item and proj_url:
            break

    if not stmt_item:
        return None

    try:
        dt_pub = parsedate_to_datetime(stmt_item["pubDate"])
        if dt_pub.tzinfo is None:
            dt_pub = dt_pub.replace(tzinfo=timezone.utc)
        dt_utc = dt_pub.astimezone(timezone.utc)
    except Exception:
        dt_utc = datetime.now(timezone.utc)

    page_html = http_get_text(stmt_item["link"], timeout=10)
    m_art = re.search(r'<div[^>]+id="article"[^>]*>(.*?)<div[^>]+class="lastUpdate"', page_html, re.S | re.I)
    body_html = m_art.group(1) if m_art else page_html

    paras: list[str] = []
    for p_raw in re.findall(r"<p[^>]*>(.*?)</p>", body_html, re.S | re.I):
        clean = html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", p_raw))).strip()
        if clean and not clean.lower().startswith("for media inquiries") and not clean.lower().startswith("implementation note"):
            paras.append(clean)

    full_text = " ".join(paras)
    low_full = full_text.lower()

    # Extract target range: e.g. "to 4 to 4-1/4 percent" or "at 3-3/4 to 4 percent"
    target_low: float | None = None
    target_high: float | None = None
    m_rng = re.search(
        r"target range for the federal funds rate[^.]{0,90}?\b(?:to|at)\s+(\d+(?:-\d/\d)?)\s+to\s+(\d+(?:-\d/\d)?)\s+percent",
        low_full,
    )
    if m_rng:
        target_low = _parse_fed_rate_fraction(m_rng.group(1))
        target_high = _parse_fed_rate_fraction(m_rng.group(2))

    # Extract policy action & step size
    action = "maintain"
    step_bps = 0
    if re.search(r"decided to (?:raise|increase)\s+the target range", low_full):
        action = "raise"
    elif re.search(r"decided to (?:lower|reduce|cut)\s+the target range", low_full):
        action = "lower"

    m_step = re.search(r"by\s+(\d/\d|\d+(?:\.\d+)?)\s+percentage point", low_full)
    if m_step:
        st_v = m_step.group(1)
        if "/" in st_v:
            a_s, b_s = st_v.split("/", 1)
            step_bps = int(round((float(a_s) / float(b_s)) * 100))
        else:
            step_bps = int(round(float(st_v) * 100))
    elif action in ("raise", "lower"):
        step_bps = 25

    if action == "raise":
        action_label = f"+{step_bps} bps Zinsanhebung"
    elif action == "lower":
        action_label = f"−{step_bps} bps Zinssenkung"
    else:
        action_label = "Zinspause (Hold)"

    # Extract vote split (e.g. "by a 12-0 vote")
    m_vote = re.search(r"(\d+\s*[-–]\s*\d+)\s+vote", low_full)
    vote_str = m_vote.group(1).replace(" ", "") if m_vote else ""

    # Determine hawkish / dovish tone and EUR/USD impact
    hawk_hits = sum(
        1 for kw in (
            "inflation remains elevated",
            "inflation remains somewhat elevated",
            "strong pace",
            "solid pace",
            "deliver price stability",
            "attentive to inflation risks",
            "additional firming",
        )
        if kw in low_full
    )
    dove_hits = sum(
        1 for kw in (
            "downside risks to employment",
            "labor market has cooled",
            "unemployment rate has moved up",
            "inflation has eased",
            "moving sustainably toward 2 percent",
            "further easing",
        )
        if kw in low_full
    )

    if action == "raise" or (action == "maintain" and hawk_hits > dove_hits):
        tone = "Hawkish Fed"
        eur_dir = "BEAR"
        eur_label = "EUR/USD ↓"
    elif action == "lower" or (action == "maintain" and dove_hits > hawk_hits):
        tone = "Dovish Fed"
        eur_dir = "BULL"
        eur_label = "EUR/USD ↑"
    else:
        tone = "Neutral / Hold"
        eur_dir = "NEUTRAL"
        eur_label = "Neutral →"

    decision_para = next((p for p in paras if "target range for the federal funds rate" in p.lower()), "")
    macro_paras = [
        p for p in paras
        if any(k in p.lower() for k in ("inflation", "economic activity", "labor market", "job gains"))
        and p != decision_para
    ]
    summary_raw = " ".join(macro_paras[:2]) or decision_para
    if len(summary_raw) > 440:
        cut = summary_raw[:440]
        last_dot = cut.rfind(".")
        summary_text = cut[: last_dot + 1] if last_dot > 180 else (cut.rsplit(" ", 1)[0] + "…")
    else:
        summary_text = summary_raw

    date_iso = dt_utc.strftime("%Y-%m-%d")
    date_de = dt_utc.strftime("%d.%m.%Y")
    cet_dt = dt_utc + timedelta(hours=1)
    range_txt = f"{target_low:.2f}–{target_high:.2f}%" if (target_low is not None and target_high is not None) else ""
    mid_rate = round((target_low + target_high) / 2.0, 3) if (target_low is not None and target_high is not None) else None

    # Only attach projections URL if from the same FOMC date
    if proj_url and date_iso.replace("-", "") not in proj_url:
        proj_url = ""

    return {
        "source": "federalreserve.gov",
        "dateIso": date_iso,
        "dateLabel": date_de,
        "timeMez": cet_dt.strftime("%H:%M MEZ"),
        "utcHour": dt_utc.hour,
        "action": action,
        "stepBps": step_bps,
        "actionLabel": action_label,
        "targetLow": target_low,
        "targetHigh": target_high,
        "midRate": mid_rate,
        "rangeText": range_txt,
        "vote": vote_str,
        "tone": tone,
        "eurUsdDir": eur_dir,
        "eurUsdLabel": eur_label,
        "decisionText": decision_para[:320],
        "summaryText": summary_text,
        "statementUrl": stmt_item["link"],
        "projectionsUrl": proj_url,
        "calendarUrl": "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
    }


def _cal_unit_compatible(ff_ref: str, cand_act: str, allow_challenger: bool = False) -> bool:
    """Prevents index-level releases (e.g. CPI Index 104.15) from matching percentage releases (e.g. CPI YoY 3.8%)."""
    ref = (ff_ref or "").strip()
    act = (cand_act or "").strip()
    if not ref or ref == "—" or not act:
        return True
    ref_pct = "%" in ref
    act_pct = "%" in act
    ref_scale = bool(re.search(r"[KMBT]$", ref, re.I))
    act_scale = bool(re.search(r"[KMBT]$", act, re.I))
    if allow_challenger and ref_pct and act_scale:
        return True
    if ref_pct != act_pct:
        return False
    if ref_scale != act_scale:
        return False
    return True


def enrich_calendar_with_actuals(
    events: list[dict[str, str]],
    mfx_rows: list[dict[str, Any]],
    preserved_actuals: dict[str, str] | None = None,
) -> list[dict[str, str]]:
    """Enriches ForexFactory events (live or cached) with real published Actuals from TradingView/FXStreet/Myfxbook."""
    cet_tz = timezone(timedelta(hours=1))
    now_utc = datetime.now(timezone.utc)
    day_names = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]
    matched_mfx_idx: set[int] = set()
    existing_keys: set[str] = set()
    out: list[dict[str, str]] = []

    nat_groups = (
        ("spanish", "spain"),
        ("italian", "italy"),
        ("french", "france"),
        ("german", "germany"),
    )
    de_state_kw = ("saxony", "hesse", "bavaria", "baden", "brandenburg", "north rhine")

    for ev in events:
        item = dict(ev)
        ccy = (item.get("ccy") or "").upper()
        title = item.get("title") or ""
        sort_key = item.get("sortKey") or ""
        dt_utc: datetime | None = None
        try:
            dt_utc = datetime.fromisoformat(sort_key.replace("Z", "+00:00")).astimezone(timezone.utc)
        except Exception:
            dt_utc = None

        ev_key = f"{ccy}|{(sort_key or '')[:10]}|{title.lower()}"
        cur_act = (item.get("actual") or "").strip()
        if cur_act in ("", "Offen", "Vergangen", "—") and preserved_actuals and preserved_actuals.get(ev_key):
            item["actual"] = preserved_actuals[ev_key]
            cur_act = item["actual"]

        is_non_numeric = any(w in title.lower() for w in _NON_NUMERIC_EVENT_KW)
        needs_actual = (not is_non_numeric) and cur_act in ("", "Offen", "Vergangen", "—")
        if needs_actual and dt_utc and mfx_rows:
            ff_norm = _norm_cal_key(title)
            ff_day = dt_utc.strftime("%Y-%m-%d")
            low_ff = title.lower()
            ff_is_yoy = ("y/y" in low_ff or "yoy" in low_ff)
            ff_is_mom = ("m/m" in low_ff or "mom" in low_ff)
            ff_is_qoq = ("q/q" in low_ff or "qoq" in low_ff)
            ff_ref = item.get("forecast") if (item.get("forecast") or "—") != "—" else item.get("previous") or ""
            is_challenger = "challenger job cuts" in low_ff
            is_all_day_cpi = ("prelim cpi" in low_ff and any(w in low_ff for w in ("german", "germany", "italian", "italy")))

            best_i = -1
            best_score = -1
            for idx, mr in enumerate(mfx_rows):
                if mr["ccy"] != ccy or mr["utcDate"] != ff_day:
                    continue
                hour_diff = abs(mr["utcHour"] - dt_utc.hour)
                if hour_diff > (8 if is_all_day_cpi else 2):
                    continue
                low_mr = mr["title"].lower()
                # Skip German federal state CPIs when matching national German CPI
                if any(st in low_mr for st in de_state_kw) and not any(st in low_ff for st in de_state_kw):
                    continue
                # Keep YoY vs MoM vs QoQ strictly separated
                mr_is_yoy = ("yoy" in low_mr or "y/y" in low_mr)
                mr_is_mom = ("mom" in low_mr or "m/m" in low_mr)
                mr_is_qoq = ("qoq" in low_mr or "q/q" in low_mr)
                if ff_is_mom and (mr_is_yoy or mr_is_qoq):
                    continue
                if ff_is_yoy and (mr_is_mom or mr_is_qoq):
                    continue
                if ff_is_qoq and (mr_is_mom or mr_is_yoy):
                    continue
                # Keep country attribution strictly separated (German == Germany, Italian == Italy, etc.)
                if any(
                    any(re.search(rf"\b{k}\b", low_mr) for k in grp) != any(re.search(rf"\b{k}\b", low_ff) for k in grp)
                    for grp in nat_groups
                ):
                    continue
                # Unit consistency guard (prevents index level matching % change)
                if not _cal_unit_compatible(ff_ref, mr["actual"], allow_challenger=is_challenger):
                    continue
                # Sub-component & variant keyword guards
                sub_kw = (
                    "core", "ism", "prices", "new orders", "business activity",
                    "ex transportation", "ex food", "4-week", "4 week", "5-year", "5 year",
                    "private", "government", "composite", "construction", "u6", "u-6",
                    "continuing", "expectations", "sentiment", "current conditions", "quits",
                )
                if any(bool(re.search(rf"\b{re.escape(k)}\b", low_mr)) != bool(re.search(rf"\b{re.escape(k)}\b", low_ff)) for k in sub_kw):
                    continue
                if ("ism" in low_ff or "ism" in low_mr) and (bool(re.search(r"\bemployment\b", low_mr)) != bool(re.search(r"\bemployment\b", low_ff))):
                    continue
                if ("unemployment" in low_ff and "unemployment" in low_mr) and (("change" in low_ff) != ("change" in low_mr)):
                    continue
                if ("manufacturing" in low_ff or "services" in low_ff) and (
                    ("manufacturing" in low_ff) != ("manufacturing" in low_mr)
                    or ("services" in low_ff) != ("services" in low_mr)
                ):
                    continue

                exact = bool(ff_norm and mr["norm"] == ff_norm)
                substr = bool(ff_norm and mr["norm"] and (ff_norm in mr["norm"] or mr["norm"] in ff_norm))
                if not (exact or substr):
                    continue

                score = (100 if exact else 50) - hour_diff * 5
                if ff_is_mom and mr_is_mom:
                    score += 10
                if ff_is_yoy and mr_is_yoy:
                    score += 10
                if ff_is_qoq and mr_is_qoq:
                    score += 10
                if score > best_score:
                    best_score = score
                    best_i = idx

            if best_i >= 0:
                matched_mfx_idx.add(best_i)
                m_row = mfx_rows[best_i]
                item["actual"] = m_row["actual"]
                if (item.get("forecast") or "—") == "—" and m_row["forecast"] != "—":
                    item["forecast"] = m_row["forecast"]
                if (item.get("previous") or "—") == "—" and m_row["previous"] != "—":
                    item["previous"] = m_row["previous"]
                # Align previous unit if Actual is in K/M/B while FF previous was in % (e.g., Challenger Job Cuts)
                if ("%" in str(item.get("previous") or "")) and ("%" not in str(m_row["actual"])) and m_row["previous"] != "—":
                    item["previous"] = m_row["previous"]
                    item["title"] = re.sub(r"\s+y/y$", "", item["title"], flags=re.I)

        # Never leave past events labeled "Offen"
        if (item.get("actual") or "").strip() in ("", "Offen", "Vergangen"):
            is_past = bool(dt_utc and dt_utc < now_utc)
            if is_past:
                item["actual"] = "—" if is_non_numeric else "Vergangen"
            else:
                item["actual"] = "Offen"

        existing_keys.add(ev_key)
        out.append(item)

    # Inject key published US ISM sub-components (Employment, Prices, New Orders) if not already present
    key_sub_titles = ("ism services employment", "ism services prices", "ism services new orders", "ism manufacturing employment", "ism manufacturing prices")
    for idx, mr in enumerate(mfx_rows):
        if idx in matched_mfx_idx:
            continue
        low_t = mr["title"].lower()
        if any(k in low_t for k in key_sub_titles):
            clean_t = re.sub(r"^United States\s+", "", mr["title"]).strip()
            clean_t = re.sub(r"\s+(Index|Paid)$", "", clean_t, flags=re.I).strip()
            dedup_k = f"{mr['ccy']}|{mr['utcDate']}|{clean_t.lower()}"
            if dedup_k in existing_keys:
                continue
            existing_keys.add(dedup_k)
            cet = mr["dtUtc"].astimezone(cet_tz)
            out.append({
                "date": f"{day_names[cet.weekday()]} {cet.strftime('%d.%m')}",
                "time": f"{cet.hour:02d}:{cet.minute:02d}",
                "ccy": mr["ccy"],
                "impact": "Medium",
                "title": clean_t,
                "actual": mr["actual"],
                "forecast": mr["forecast"],
                "previous": mr["previous"],
                "sortKey": mr["dtUtc"].isoformat(),
            })

    out.sort(key=lambda x: x.get("sortKey") or "")
    return out


_SPEECH_EVENT_RE = re.compile(
    r"\b(speaks|speech|press conference|statement|testifies|minutes|symposium|hearing|remarks)\b",
    re.I,
)

_SPEECH_FILLER_RE = re.compile(
    r"\b(ecb|fomc|fed|federal reserve|member|president-designate|president|vice chair|chair|"
    r"treasury|sec|secretary|german|buba|bundesbank|gov|governor|speaks|speech|press|conference|"
    r"statement|testifies|minutes|symposium|hearing|remarks|economic|policy|monetary|eurogroup|"
    r"finance|minister|ministers|meetings|meeting|council|board)\b",
    re.I,
)

_TIER1_SPEECH_SOURCES = (
    "reuters", "bloomberg", "wall street journal", "wsj", "financial times", "ft",
    "cnbc", "fxstreet", "forexlive", "investing", "marketwatch", "barron",
    "associated press", "ap news", "axios", "ecb", "federal reserve", "yahoo finance",
)

# Currency-positive / hawkish rhetoric terms (for USD -> EUR/USD down; for EUR -> EUR/USD up)
_RHETORIC_HAWK_RE = re.compile(
    r"\b(hawkish|rate hike|hikes?|higher for longer|no rush|hold rates?|keep rates?|"
    r"sticky inflation|inflation risk|inflation remains|upside risk|vigilant|tighten|tightening|"
    r"restrictive|resilient|solid growth|stronger economy|overheating|tariff|tariffs|"
    r"strong dollar|supportive of dollar|upside pressure|not ready to cut|pause cuts?)\b",
    re.I,
)

# Currency-negative / dovish rhetoric terms (for USD -> EUR/USD up; for EUR -> EUR/USD down)
_RHETORIC_DOVE_RE = re.compile(
    r"\b(dovish|rate cut|cut rates?|cuts?|easing|lower rates?|cooling inflation|disinflation|"
    r"slowdown|recession|weakening|softening|downside risk|cooling labor|unemployment ris|"
    r"weak dollar|weaker dollar|accommodative|stimulus|room to cut|support growth|sluggish|"
    r"fragile|concerns over growth|below target)\b",
    re.I,
)

# Geopolitical / energy-shock Risk-Off terms (always USD safe-haven supportive -> EUR/USD down)
_RHETORIC_RISKOFF_RE = re.compile(
    r"\b(sanctions?|oil transport|oil shock|energy shock|military|airstrike|escalat\w*|"
    r"war\b|conflict|reckoning|crippled|retaliat\w*|geopolitical risk|safe haven)\b",
    re.I,
)


def _extract_speech_target(title: str, ccy: str) -> tuple[str, str, list[str]]:
    """Returns (speaker_label, google_news_query, required_match_tokens) for a speech/statement event."""
    low = title.lower()
    if "fomc" in low and ("statement" in low or "press conference" in low or "minutes" in low):
        return (
            "FOMC / Powell",
            "(FOMC OR Powell) (Fed OR rates OR inflation OR dollar OR cut OR hold)",
            ["fomc", "powell", "fed"],
        )
    if "ecb" in low and ("press conference" in low or "statement" in low or "minutes" in low):
        return (
            "ECB / Lagarde",
            "(ECB OR Lagarde) (rates OR inflation OR euro OR cut OR hold)",
            ["ecb", "lagarde"],
        )

    cleaned = _SPEECH_FILLER_RE.sub(" ", title)
    cleaned = re.sub(r"[^A-Za-zÄÖÜäöüß\- ]+", " ", cleaned)
    parts = [p.strip("-") for p in cleaned.split() if len(p.strip("-")) >= 3]
    if parts:
        speaker = " ".join(parts[-3:]) if len(parts) >= 2 and parts[-2].lower() in ("de", "van", "von", "di", "la") else parts[-1]
        if len(parts) >= 2 and parts[-2].lower() in ("de", "van", "von", "di", "la") and len(parts) >= 3:
            speaker = " ".join(parts[-3:])
        q_sp = f'"{speaker}"' if " " in speaker else speaker
        ctx = "(dollar OR Fed OR Treasury OR yields OR tariffs OR sanctions OR economy OR rates)" if ccy == "USD" else "(ECB OR euro OR inflation OR rates OR cuts OR economy OR Bundesbank)"
        tokens = [p.lower() for p in speaker.split() if len(p) >= 3]
        return (speaker, f"{q_sp} {ctx}", tokens or [speaker.lower()])

    fallback_ctx = "Federal Reserve dollar rates" if ccy == "USD" else "ECB euro rates"
    return (title[:28], f'"{title}" {fallback_ctx}', [ccy.lower()])


def _measure_event_reaction_pips(dt_utc: datetime, ohlc_1h: list[list[Any]]) -> float | None:
    """Measures actual EUR/USD pip move from event start to ~2 hours later using 1H candles."""
    if not ohlc_1h:
        return None
    ev_ts = int(dt_utc.timestamp())
    # Sort ascending by unix timestamp
    bars = sorted((b for b in ohlc_1h if isinstance(b, (list, tuple)) and len(b) >= 5), key=lambda x: int(x[0]))
    if not bars:
        return None
    if ev_ts < int(bars[0][0]) - 7200 or ev_ts > int(bars[-1][0]) + 3600:
        return None

    # Find candle containing or immediately preceding ev_ts
    idx0 = None
    for i, b in enumerate(bars):
        t = int(b[0])
        if t <= ev_ts < t + 3600:
            idx0 = i
            break
        if t <= ev_ts:
            idx0 = i
    if idx0 is None or (ev_ts - int(bars[idx0][0])) > 7200:
        return None

    p0 = float(bars[idx0][1])  # Open of event hour
    target_ts = ev_ts + 7200
    idx1 = idx0
    for j in range(idx0, len(bars)):
        idx1 = j
        if int(bars[j][0]) >= target_ts:
            break
    p1 = float(bars[idx1][4])  # Close ~2h after event
    if p0 <= 0 or p1 <= 0:
        return None
    return round((p1 - p0) * 10000.0, 1)


def enrich_past_speech_events(
    calendar_items: list[dict[str, Any]],
    existing_news: list[dict[str, Any]] | None = None,
    ohlc_1h: list[list[Any]] | None = None,
    preserved_evals: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Evaluates past speech/statement/press-conference events via live speaker headlines + real EUR/USD +2H reaction."""
    if not calendar_items:
        return calendar_items

    now_utc = datetime.now(timezone.utc)
    preserved_evals = preserved_evals or {}
    existing_news = existing_news or []
    ohlc_1h = ohlc_1h or []

    targets: list[tuple[int, dict[str, Any], datetime, str, str, list[str]]] = []
    for idx, ev in enumerate(calendar_items):
        title = str(ev.get("title") or "")
        ccy = str(ev.get("ccy") or "").upper()
        if ccy not in ("EUR", "USD"):
            continue
        if not _SPEECH_EVENT_RE.search(title):
            continue
        if isinstance(ev.get("speechEval"), dict) and ev["speechEval"].get("source") == "federalreserve.gov":
            continue
        act = str(ev.get("actual") or "").strip()
        if act and act not in ("", "—", "Offen", "Vergangen"):
            continue
        sk = ev.get("sortKey") or ""
        try:
            dt_utc = datetime.fromisoformat(str(sk).replace("Z", "+00:00"))
            if dt_utc.tzinfo is None:
                dt_utc = dt_utc.replace(tzinfo=timezone.utc)
        except Exception:
            continue
        age_sec = (now_utc - dt_utc).total_seconds()
        if age_sec < 900 or age_sec > 10 * 86400:
            continue

        ev_key = f"{ccy}|{sk[:10]}|{title.lower()}"
        # Reuse cached evaluation if event is >48h old and already evaluated
        if age_sec > 48 * 3600 and ev_key in preserved_evals:
            ev["speechEval"] = preserved_evals[ev_key]
            continue

        speaker, query, tokens = _extract_speech_target(title, ccy)
        targets.append((idx, ev, dt_utc, speaker, query, tokens))

    if not targets:
        return calendar_items

    def _eval_one(entry: tuple[int, dict[str, Any], datetime, str, str, list[str]]) -> tuple[int, dict[str, Any] | None]:
        idx, ev, dt_utc, speaker, query, tokens = entry
        ccy = str(ev.get("ccy") or "").upper()
        title = str(ev.get("title") or "")
        candidates: list[dict[str, Any]] = []

        # 1. Check already-fetched live news items
        for it in existing_news:
            h_title = str(it.get("title") or "")
            low_h = h_title.lower()
            if not all(tok in low_h for tok in tokens):
                continue
            candidates.append({
                "title": h_title,
                "source": str(it.get("source") or "News"),
                "url": str(it.get("url") or ""),
                "tier1": any(s in str(it.get("source") or "").lower() for s in _TIER1_SPEECH_SOURCES),
                "hoursDiff": 6.0,
            })

        # 2. Live Google News RSS targeted speaker lookup (±48h around event)
        try:
            q_enc = urllib.parse.quote(f"{query} when:5d")
            url = f"https://news.google.com/rss/search?q={q_enc}&hl=en-US&gl=US&ceid=US:en"
            xml_txt = http_get_text(url, timeout=7)
            root = ET.fromstring(xml_txt)
            for item in root.findall(".//item")[:14]:
                raw_t = html.unescape(item.findtext("title") or "").strip()
                pub_s = (item.findtext("pubDate") or "").strip()
                link = (item.findtext("link") or "").strip()
                if not raw_t:
                    continue
                # Split "Headline - Source"
                src = "News"
                clean_t = raw_t
                if " - " in raw_t:
                    parts = raw_t.rsplit(" - ", 1)
                    if len(parts[1]) <= 40:
                        clean_t, src = parts[0].strip(), parts[1].strip()
                low_t = clean_t.lower()
                if not any(tok in low_t for tok in tokens):
                    continue
                hours_diff = 12.0
                if pub_s:
                    try:
                        pub_dt = parsedate_to_datetime(pub_s)
                        if pub_dt.tzinfo is None:
                            pub_dt = pub_dt.replace(tzinfo=timezone.utc)
                        delta_h = (pub_dt - dt_utc).total_seconds() / 3600.0
                        if delta_h < -16.0 or delta_h > 44.0:
                            continue
                        hours_diff = abs(delta_h)
                    except Exception:
                        pass
                is_t1 = any(s in src.lower() for s in _TIER1_SPEECH_SOURCES)
                candidates.append({
                    "title": clean_t,
                    "source": src,
                    "url": link,
                    "tier1": is_t1,
                    "hoursDiff": hours_diff,
                })
        except Exception:
            pass

        # Deduplicate & rank candidates (Tier-1 + closest timestamp + macro keyword relevance)
        seen_t: set[str] = set()
        ranked: list[dict[str, Any]] = []
        for c in candidates:
            norm = re.sub(r"[^a-z0-9]+", "", c["title"].lower())[:48]
            if not norm or norm in seen_t:
                continue
            seen_t.add(norm)
            has_macro = bool(_RHETORIC_HAWK_RE.search(c["title"]) or _RHETORIC_DOVE_RE.search(c["title"]) or _RHETORIC_RISKOFF_RE.search(c["title"]))
            rank_score = (3.0 if c["tier1"] else 0.0) + (2.5 if has_macro else 0.0) - (c["hoursDiff"] / 18.0)
            ranked.append({**c, "_rank": rank_score})
        ranked.sort(key=lambda x: x["_rank"], reverse=True)
        top_hits = ranked[:6]

        # Score rhetoric across top headlines
        eurusd_score = 0.0
        hawk_hits = 0
        dove_hits = 0
        riskoff_hits = 0
        for i, h in enumerate(top_hits):
            w = 1.4 if i == 0 else (1.1 if i == 1 else 0.8)
            if h["tier1"]:
                w *= 1.15
            txt = h["title"]
            n_hawk = len(_RHETORIC_HAWK_RE.findall(txt))
            n_dove = len(_RHETORIC_DOVE_RE.findall(txt))
            n_roff = len(_RHETORIC_RISKOFF_RE.findall(txt))
            hawk_hits += n_hawk
            dove_hits += n_dove
            riskoff_hits += n_roff
            if ccy == "USD":
                eurusd_score += w * (n_dove - n_hawk - 0.85 * n_roff)
            else:
                eurusd_score += w * (n_hawk - n_dove - 0.7 * n_roff)

        reaction_pips = _measure_event_reaction_pips(dt_utc, ohlc_1h)
        reaction_txt = (
            f"EUR/USD +2H: {reaction_pips:+.0f} Pips" if reaction_pips is not None else ""
        )

        # Synthesize clear EUR/USD verdict (Rhetoric primary, strong +2H market reaction secondary)
        if eurusd_score >= 1.25:
            ev_dir = "BULL"
            label = "EUR/USD ↑ (Positiv)"
            tone = "Dovish (USD ↓)" if ccy == "USD" else "Hawkish (EUR ↑)"
        elif eurusd_score <= -1.25:
            ev_dir = "BEAR"
            label = "EUR/USD ↓ (Negativ)"
            if riskoff_hits > 0 and hawk_hits == 0:
                tone = "Risk-Off / Sanktionen (USD ↑)"
            else:
                tone = "Hawkish (USD ↑)" if ccy == "USD" else "Dovish (EUR ↓)"
        elif reaction_pips is not None and abs(reaction_pips) >= 15.0:
            ev_dir = "BULL" if reaction_pips > 0 else "BEAR"
            label = "EUR/USD ↑ (Marktreaktion)" if reaction_pips > 0 else "EUR/USD ↓ (Marktreaktion)"
            tone = "Rhetorik neutral · Kursimpuls klar"
        else:
            ev_dir = "NEUT"
            label = "Neutral · Kein FX-Impuls"
            tone = "Gemischt / Kein Zins-Signal"

        best = top_hits[0] if top_hits else None
        if not best and reaction_pips is None:
            return (idx, None)

        # Build concise German explanation line
        confirm_note = ""
        if reaction_pips is not None and ev_dir in ("BULL", "BEAR"):
            aligned = (ev_dir == "BULL" and reaction_pips >= 4.0) or (ev_dir == "BEAR" and reaction_pips <= -4.0)
            opposite = (ev_dir == "BULL" and reaction_pips <= -8.0) or (ev_dir == "BEAR" and reaction_pips >= 8.0)
            if aligned:
                confirm_note = " (bestätigt)"
            elif opposite:
                confirm_note = " (Markt gegenläufig)"

        eval_obj = {
            "dir": ev_dir,
            "label": label,
            "tone": tone,
            "speaker": speaker,
            "summary": best["title"] if best else f"Keine direkte FX-Headline zu {speaker} gefunden.",
            "source": best["source"] if best else "1H-Marktreaktion",
            "url": best["url"] if best else "",
            "headlineCount": len(top_hits),
            "rhetoricScore": round(eurusd_score, 2),
            "reactionPips": reaction_pips,
            "reactionText": f"{reaction_txt}{confirm_note}" if reaction_txt else "",
        }
        return (idx, eval_obj)

    with ThreadPoolExecutor(max_workers=min(5, len(targets))) as pool:
        futs = [pool.submit(_eval_one, t) for t in targets]
        for fut in futs:
            try:
                idx, eval_obj = fut.result()
                if eval_obj:
                    calendar_items[idx]["speechEval"] = eval_obj
                else:
                    ev = calendar_items[idx]
                    ev_key = f"{(ev.get('ccy') or '').upper()}|{(ev.get('sortKey') or '')[:10]}|{(ev.get('title') or '').lower()}"
                    if ev_key in preserved_evals:
                        ev["speechEval"] = preserved_evals[ev_key]
            except Exception:
                continue

    return calendar_items


def fetch_forexfactory_calendar() -> list[dict[str, str]]:
    raw = json.loads(http_get_text(FF_CALENDAR_URL))
    cet_tz = timezone(timedelta(hours=1))
    now_utc = datetime.now(timezone.utc)
    day_names = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]
    events: list[dict[str, str]] = []

    for ev in raw:
        ccy = (ev.get("country") or "").upper()
        if ccy not in ("EUR", "USD"):
            continue
        date_str = ev.get("date", "")
        title = html.unescape(ev.get("title") or "")
        day_label, time_label, sort_key = date_str[:10], date_str[11:16], date_str
        dt_utc: datetime | None = None
        try:
            dt = datetime.fromisoformat(date_str.replace("Z", "+00:00"))
            dt_utc = dt.astimezone(timezone.utc)
            cet = dt.astimezone(cet_tz)
            day_label = f"{day_names[cet.weekday()]} {cet.strftime('%d.%m')}"
            time_label = f"{cet.hour:02d}:{cet.minute:02d}"
            sort_key = dt.isoformat()
        except ValueError:
            pass

        actual_val = (ev.get("actual") or "").strip()
        if not actual_val:
            is_past = bool(dt_utc and dt_utc < now_utc)
            is_non_numeric = any(w in title.lower() for w in _NON_NUMERIC_EVENT_KW)
            actual_val = ("—" if is_non_numeric else "Vergangen") if is_past else "Offen"

        events.append({
            "date": day_label,
            "time": time_label or "—",
            "ccy": ccy,
            "impact": ev.get("impact") or "Low",
            "title": title,
            "actual": actual_val,
            "forecast": (ev.get("forecast") or "").strip() or "—",
            "previous": (ev.get("previous") or "").strip() or "—",
            "sortKey": sort_key,
        })

    events.sort(key=lambda x: x["sortKey"])
    return events


def fetch_rss_news(url: str, ccy: str, source_label: str, limit: int = 5) -> list[dict[str, str]]:
    xml_text = http_get_text(url)
    root = ET.fromstring(xml_text)
    items: list[dict[str, str]] = []
    # Support standard RSS <item> and RDF <item>
    for item in root.iter():
        if item.tag.endswith("item"):
            title = ""
            link = ""
            pub = ""
            desc = ""
            for child in item:
                tag = child.tag.split("}")[-1].lower()
                text = (child.text or "").strip()
                if tag == "title":
                    title = html.unescape(text)
                elif tag == "link":
                    link = text
                elif tag in ("pubdate", "date"):
                    pub = text
                elif tag == "description":
                    desc = re.sub(r"<[^>]+>", "", html.unescape(text)).strip()
            if not title:
                continue
            # Clean short date
            date_short = pub[:16]
            m_iso = re.match(r"(\d{4})-(\d{2})-(\d{2})", pub)
            if m_iso:
                date_short = f"{m_iso.group(3)}.{m_iso.group(2)}.{m_iso.group(1)}"
            else:
                m_rfc = re.search(r"(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})", pub)
                if m_rfc:
                    date_short = f"{m_rfc.group(1)} {m_rfc.group(2)} {m_rfc.group(3)}"

            low = (title + " " + desc).lower()
            tone = "Neutral"
            if any(w in low for w in ("raise", "hike", "tighten", "inflation", "higher", "increase")):
                tone = "Hawkish"
            elif any(w in low for w in ("cut", "lower", "ease", "slowdown", "reduce")):
                tone = "Dovish"

            items.append({
                "date": date_short or "Aktuell",
                "ccy": ccy,
                "source": source_label,
                "tone": tone,
                "title": title,
                "detail": desc[:190] + ("…" if len(desc) > 190 else "") if desc else f"Offizielle Mitteilung ({source_label})",
                "url": link,
            })
            if len(items) >= limit:
                break
    return items


def _parse_pub_dt(pub: str) -> tuple[int, str]:
    """Parses RSS RFC-2822 or ISO pubDate into (epoch_sec, 'DD.MM. HH:MM MEZ')."""
    pub = (pub or "").strip()
    dt_obj: datetime | None = None
    if pub:
        try:
            dt_obj = parsedate_to_datetime(pub)
        except Exception:
            pass
        if dt_obj is None:
            for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d"):
                try:
                    dt_obj = datetime.strptime(pub[:19], fmt).replace(tzinfo=timezone.utc)
                    break
                except Exception:
                    continue
    if dt_obj is None:
        return 0, "Aktuell"
    if dt_obj.tzinfo is None:
        dt_obj = dt_obj.replace(tzinfo=timezone.utc)
    cet = dt_obj.astimezone(timezone(timedelta(hours=1)))
    return int(dt_obj.timestamp()), cet.strftime("%d.%m. %H:%M")


def analyze_eurusd_news_item(title: str, desc: str, source: str) -> dict[str, Any] | None:
    """Filters strictly for EUR/USD-relevant news and classifies directional EUR/USD bias."""
    clean_title = re.sub(r"\s+", " ", html.unescape(title or "")).strip()
    clean_desc = re.sub(r"<[^>]+>", " ", html.unescape(desc or ""))
    clean_desc = re.sub(r"\s+", " ", clean_desc).strip()
    low_t = clean_title.lower()
    low_all = f"{low_t} {clean_desc.lower()}"

    # 1. Strict EUR/USD / Eurozone / USD-Fed relevance check (title-weighted so generic digests don't leak in)
    if re.search(r"what are the main events|asia-pacific market news|kosdaq|nikkei|hang seng|shanghai", low_t):
        return None

    is_eurusd_pair = bool(re.search(r"\beur/?usd\b|euro[- ]?(to[- ]?)?dollar|eurokurs|euro.*us dollar", low_t))
    is_eur_ctx = bool(re.search(
        r"\beuro\b|\beurozone\b|\beuro area\b|\becb\b|\bezb\b|\blagarde\b|\bde cos\b|"
        r"\bgermany\b|\bgerman\b|\bdeutschland\b|\bfrance\b|\bfrench\b|\bspain\b|\bspanish\b|\bitaly\b|\bitalian\b|\bifo\b|\bzew\b|\bhvpi\b",
        low_t,
    ))
    is_usd_ctx = bool(re.search(
        r"\busd\b|\bdxy\b|\bu\.?s\.?\s*dollar\b|\bdollar\b|\bgreenback\b|\bfed\b|\bfomc\b|\bfederal reserve\b|\bpowell\b|"
        r"\bu\.?s\.?\s*(cpi|pce|gdp|inflation|jobs|nfp|payroll|yield|treasury|data|economy|tariff)\b|\bsticky pce\b",
        low_t,
    ))
    if not (is_eurusd_pair or is_eur_ctx or is_usd_ctx):
        return None

    # Exclude headlines primarily about other pairs (CAD/GBP/JPY/AUD) when EUR/USD isn't mentioned
    other_pair = bool(re.search(r"\bloonie\b|\bcanadian\b|\bsterling\b|\bpound\b|\bgbp\b|\bbo[je]\b|\bboj\b|\brba\b|\baussie\b|\bkiwi\b|\bchina'?s\b|\bopec\b|\bindia tariff\b", low_t))
    if other_pair and not (is_eurusd_pair or is_eur_ctx):
        return None

    focus = "EUR/USD" if (is_eurusd_pair or (is_eur_ctx and is_usd_ctx)) else ("EUR" if is_eur_ctx else "USD")

    score = 0
    reasons: list[str] = []

    # 2. Direct EUR/USD & Euro movement signals (highest clarity)
    direct_bear_eur = [
        "euro weakens", "euro dips", "euro slips", "euro falls", "euro drops", "euro slides",
        "eur/usd slips", "eur/usd falls", "eur/usd drops", "eur/usd weakens", "eur/usd slides",
        "pressure on the euro", "eur/usd remains under pressure", "bearish bias", "forecast cut",
        "modest downside", "downside against us dollar", "downside risk for euro", "lower eur/usd",
        "euro unter druck", "euro fällt", "euro schwächer", "euro verliert", "abwärtsdruck",
    ]
    direct_bull_eur = [
        "euro rallies", "euro climbs", "euro gains", "euro rises", "euro rebounds", "euro strengthens", "euro surges",
        "eur/usd rallies", "eur/usd climbs", "eur/usd gains", "eur/usd rises", "eur/usd rebounds", "bullish bias",
        "modest upside", "upside against us dollar", "higher eur/usd",
        "euro legt zu", "euro steigt", "euro stärker", "erholung beim euro",
    ]
    if any(p in low_all for p in direct_bear_eur):
        score -= 2
        reasons.append("Direkter Abwärtsdruck auf EUR/USD")
    if any(p in low_all for p in direct_bull_eur):
        score += 2
        reasons.append("Direkter Aufwärtsimpuls für EUR/USD")

    # 3. EUR / Eurozone fundamental signals (strong EUR -> EUR/USD UP, weak EUR -> EUR/USD DOWN)
    if is_eur_ctx:
        # Smart ForexLive numeric surprise check: e.g. "Germany November unemployment change 9k vs 4k expected"
        m_unemp = re.search(r"unemployment[^0-9-]*(-?\d+(?:\.\d+)?)k?\s+vs\.?\s+(-?\d+(?:\.\d+)?)k?", low_t)
        if m_unemp:
            act_u, exp_u = float(m_unemp.group(1)), float(m_unemp.group(2))
            if act_u > exp_u:
                score -= 2
                reasons.append(f"Schwächerer Eurozone-Arbeitsmarkt ({act_u:g} vs {exp_u:g} erw.) → EUR-Druck")
            elif act_u < exp_u:
                score += 2
                reasons.append(f"Stärkerer Eurozone-Arbeitsmarkt ({act_u:g} vs {exp_u:g} erw.) → EUR-Stütze")

        eur_dovish = [
            "comes off the boil", "respite for the ecb", "undershoots", "revised lower",
            "economic woes", "price pressures ease", "inflation eases", "inflation cools", "inflation slows",
            "ecb cut", "ecb rate cut", "dovish ecb", "ezb zinssenkung", "ezb senkt", "rezession",
            "contraction", "slumps", "disappoints", "weaker german", "weaker eurozone",
        ]
        eur_hawkish = [
            "ecb hike", "ecb rate hike", "hawkish ecb", "ezb zinserhöhung", "ezb erhöht",
            "hotter eurozone", "inflation accelerates", "inflation jumps", "inflation surges",
            "gdp beats", "gdp revised higher", "pmi beats", "stronger german", "rebounds sharply",
        ]
        if any(p in low_all for p in eur_dovish):
            score -= 2
            if not any("Eurozone" in r for r in reasons):
                reasons.append("Kühlere Eurozone-Daten / dovishe EZB → Druck auf EUR")
        if any(p in low_all for p in eur_hawkish):
            score += 2
            reasons.append("Starke Eurozone-Daten / hawkishe EZB → Rückenwind für EUR")

    # 4. USD / Fed fundamental signals (strong USD -> EUR/USD DOWN, weak USD -> EUR/USD UP)
    if is_usd_ctx:
        usd_strong = [
            "fed hike", "fed rate hike", "december fed hike", "hawkish fed", "fed zinserhöhung",
            "sticky pce", "hot u.s. data", "hot us data", "u.s. inflation", "us inflation",
            "dollar rally", "dollar rallies", "dollar climbs", "dollar gains", "dollar strengthens", "lifts dollar",
            "yield supremacy", "higher yields", "treasury yields jump", "treasury yields rise",
            "stronger dollar", "dollar surges", "starker dollar", "us-dollar steigt",
        ]
        usd_weak = [
            "dollar drifts lower", "dollar slips", "dollar falls", "dollar weakens", "dollar drops", "dollar slides",
            "dollar reverses", "snap 4-wk winning streak", "snap winning streak", "dollar breather", "dollar pauses",
            "fed cut", "fed rate cut", "dovish fed", "fed zinssenkung", "weaker dollar", "dollar unter druck",
            "yields fall", "yields drop", "us-dollar fällt", "us-dollar schwächer", "soft us data",
        ]
        if any(p in low_all for p in usd_strong):
            score -= 2
            reasons.append("Hawkishe Fed / starker USD-Renditevorteil → drückt EUR/USD")
        if any(p in low_all for p in usd_weak):
            score += 2
            reasons.append("Schwächerer US-Dollar / Entlastung bei USD → stützt EUR/USD")

    score = max(-3, min(3, score))
    if score >= 1:
        bias = "BULLISH"
        bias_label = "EUR/USD Bullish ↑"
    elif score <= -1:
        bias = "BEARISH"
        bias_label = "EUR/USD Bearish ↓"
    else:
        bias = "NEUTRAL"
        bias_label = "Neutral →"

    # Impact classification
    high_kw = ("fed", "fomc", "ecb", "ezb", "cpi", "pce", "inflation", "gdp", "bip", "nfp", "payroll", "unemployment", "rate hike", "rate cut", "yield")
    if abs(score) >= 2 and any(k in low_all for k in high_kw):
        impact = "Hoch"
    elif abs(score) >= 1 or is_eurusd_pair:
        impact = "Mittel"
    else:
        impact = "Niedrig"

    reason_text = " · ".join(reasons[:2]) if reasons else (
        "Marktkommentar ohne klaren Richtungs-Katalysator für EUR/USD"
    )

    return {
        "title": clean_title,
        "source": source,
        "focus": focus,
        "bias": bias,
        "biasLabel": bias_label,
        "score": score,
        "impact": impact,
        "reason": reason_text,
    }


def _fetch_tracker_feed(url: str, default_source: str, limit: int = 18) -> list[dict[str, Any]]:
    xml_text = http_get_text(url, timeout=9)
    root = ET.fromstring(xml_text)
    out: list[dict[str, Any]] = []
    for item in root.findall(".//item")[:limit]:
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        pub = (item.findtext("pubDate") or "").strip()
        desc = (item.findtext("description") or "").strip()
        src_el = item.find("source")
        src_name = (src_el.text.strip() if (src_el is not None and src_el.text) else default_source)

        # Strip trailing " - SourceName" from Google News titles for cleaner display
        if default_source.startswith("Google News") and " - " in title:
            parts = title.rsplit(" - ", 1)
            if len(parts[1]) <= 40:
                title = parts[0].strip()
                if not src_name or src_name.startswith("Google News"):
                    src_name = parts[1].strip()

        analyzed = analyze_eurusd_news_item(title, desc, src_name)
        if not analyzed:
            continue
        ts, date_str = _parse_pub_dt(pub)
        analyzed["url"] = link
        analyzed["date"] = date_str
        analyzed["ts"] = ts
        out.append(analyzed)
    return out


def fetch_eurusd_news_tracker() -> dict[str, Any] | None:
    """Aggregates live EUR/USD-related market news across ForexLive, Investing.com, and Google News with directional EUR/USD bias."""
    feeds = [
        (FOREXLIVE_RSS_URL, "ForexLive", 24),
        (INVESTING_FX_RSS_URL, "Investing.com", 12),
        (GNEWS_EURUSD_EN_URL, "Google News FX", 20),
        (GNEWS_EURUSD_DE_URL, "Google News DE", 12),
    ]
    raw_items: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = [pool.submit(_fetch_tracker_feed, u, s, lim) for u, s, lim in feeds]
        for fut in as_completed(futs):
            try:
                raw_items.extend(fut.result() or [])
            except Exception:
                pass

    if not raw_items:
        return None

    # Deduplicate by normalized headline prefix and sort newest first
    seen: set[str] = set()
    deduped: list[dict[str, Any]] = []
    raw_items.sort(key=lambda x: (x.get("ts", 0), abs(x.get("score", 0))), reverse=True)
    for it in raw_items:
        norm = re.sub(r"[^a-z0-9äöüß]+", "", it["title"].lower())[:48]
        if not norm or norm in seen:
            continue
        seen.add(norm)
        deduped.append(it)
        if len(deduped) >= 18:
            break

    bull_cnt = sum(1 for x in deduped if x["bias"] == "BULLISH")
    bear_cnt = sum(1 for x in deduped if x["bias"] == "BEARISH")
    neut_cnt = sum(1 for x in deduped if x["bias"] == "NEUTRAL")
    net_score = sum(int(x["score"]) for x in deduped)
    total = max(1, len(deduped))
    bull_pct = round((bull_cnt / total) * 100)
    bear_pct = round((bear_cnt / total) * 100)

    if net_score <= -3 or bear_cnt >= bull_cnt + 2:
        overall = "EUR/USD Bearish ↓"
        bias_cls = "weak"
        summary = f"Newsflow drückt EUR/USD abwärts ({bear_cnt} Bearish vs. {bull_cnt} Bullish) — überwiegend EUR-Schwäche bzw. starker USD/Fed-Fokus."
    elif net_score >= 3 or bull_cnt >= bear_cnt + 2:
        overall = "EUR/USD Bullish ↑"
        bias_cls = "strong"
        summary = f"Newsflow stützt EUR/USD aufwärts ({bull_cnt} Bullish vs. {bear_cnt} Bearish) — überwiegend USD-Schwäche bzw. positive EUR-Impulse."
    else:
        overall = "Neutral / Gemischt"
        bias_cls = "neutral"
        summary = f"Ausgeglichener Newsflow ({bull_cnt} Bullish · {neut_cnt} Neutral · {bear_cnt} Bearish) — kurzfristige Impulse abwarten."

    return {
        "updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
        "overallBias": overall,
        "biasCls": bias_cls,
        "netScore": net_score,
        "bullishCount": bull_cnt,
        "bearishCount": bear_cnt,
        "neutralCount": neut_cnt,
        "bullPct": bull_pct,
        "bearPct": bear_pct,
        "summary": summary,
        "items": deduped,
    }


BANK_CATALOG: list[tuple[str, str]] = [
    ("Goldman Sachs", r"\bgoldman\s*sachs\b|\bgoldman\b"),
    ("J.P. Morgan", r"\bj\.?p\.?\s*morgan\b|\bjpmorgan\b"),
    ("Bank of America", r"\bbank of america\b|\bbofa\b"),
    ("Deutsche Bank", r"\bdeutsche bank\b"),
    ("Commerzbank", r"\bcommerzbank\b"),
    ("Danske Bank", r"\bdanske\s*bank\b|\bdanske\b"),
    ("ING", r"\bing\b|\bing\s*think\b"),
    ("UBS", r"\bubs\b"),
    ("HSBC", r"\bhsbc\b"),
    ("Citibank", r"\bcitibank\b|\bcitigroup\b|\bciti\b"),
    ("Morgan Stanley", r"\bmorgan stanley\b"),
    ("Barclays", r"\bbarclays\b"),
    ("Rabobank", r"\brabobank\b"),
    ("MUFG", r"\bmufg\b"),
    ("SocGen", r"\bsocgen\b|\bsoci[eé]t[eé]\s*g[eé]n[eé]rale\b"),
    ("Credit Agricole", r"\bcr[eé]dit\s*agricole\b"),
    ("Scotiabank", r"\bscotiabank\b"),
    ("TD Securities", r"\btd securities\b"),
    ("Wells Fargo", r"\bwells fargo\b"),
    ("Nordea", r"\bnordea\b"),
    ("Nomura", r"\bnomura\b"),
    ("BBH", r"\bbbh\b|\bbrown brothers harriman\b"),
    ("Standard Chartered", r"\bstandard chartered\b"),
    ("UOB", r"\buob\b"),
    ("OCBC", r"\bocbc\b"),
]

_BANK_BLOCKED_SOURCES = (
    "tmgm", "yahoo finance", "credit karma", "smartasset", "upgraded points",
    "efinancialcareers", "quantisnow", "biggo", "modern diplomacy", "wkzo",
    "the dark side",
)
_BANK_TRUSTED_SOURCES = (
    "ing think", "mufg research", "danske bank", "bloomberg", "reuters",
    "fxstreet", "investing.com", "tradingview", "forexlive", "financial times",
    "wsj", "cnbc", "pound sterling live", "exchange rates uk", "actionforex",
    "fxempire",
)


def _detect_bank_name(title: str, source: str) -> str | None:
    comb = f"{title} {source}".lower()
    for name, pat in BANK_CATALOG:
        if re.search(pat, comb, re.I):
            return name
    return None


def analyze_bank_report_item(title: str, desc: str, source: str) -> dict[str, Any] | None:
    """Filters strictly for fresh institutional EUR/USD & FX bank research reports and scores EUR/USD impact."""
    low_src = (source or "").lower()
    if any(b in low_src for b in _BANK_BLOCKED_SOURCES):
        return None

    clean_title = re.sub(r"\s+", " ", html.unescape(title or "")).strip()
    clean_desc = re.sub(r"<[^>]+>", " ", html.unescape(desc or ""))
    clean_desc = re.sub(r"\s+", " ", clean_desc).strip()
    low_t = clean_title.lower()
    low_all = f"{low_t} {clean_desc.lower()}"

    bank = _detect_bank_name(clean_title, source)
    if not bank:
        return None

    # Exclude equity/stock/fund/card/commodity/crypto articles
    if re.search(
        r"\bstock\b|\bshares\b|\bshare price\b|\bearnings\b|\bdividend\b|\bbond fund\b|\bseasonal returns\b|"
        r"\bcredit card\b|\bvisa\b|\bsec form\b|\bform 6-k\b|\bcommodities\b|\bcopper\b|\bgilts\b|"
        r"\bgold price\b|\bsilver price\b|\bcrude oil\b|\bcrypto\b|\bbitcoin\b|\balternative assets\b|"
        r"\bgender lens\b|\bdebt rework\b|\bswitching offers\b|\bromania\b|\bpoland\b|\bkazakhstan\b|\bukraine\b",
        low_t,
    ):
        return None

    # Exclude non-EUR/USD FX pairs (including EUR/CHF, EUR/GBP, EUR/JPY, USD/JPY, USD/INR, USD/SGD, AUD, CAD)
    explicit_eurusd = bool(re.search(r"\beur/?usd\b|euro[- ]?to[- ]?dollar|euro.*against\s+us\s+dollar", low_t))
    non_eurusd_pair = bool(re.search(
        r"\bswiss franc\b|\bchf\b|\bjapanese yen\b|\byen\b|\bjpy\b|\bbritish pound\b|\bsterling\b|\bgbp\b|"
        r"\baustralian dollar\b|\baud\b|\bcanadian dollar\b|\bcad\b|\bnew zealand\b|\bnzd\b|"
        r"\bsingapore dollar\b|\bsgd\b|\bindian rupee\b|\binr\b|\bchinese yuan\b|\bcny\b|\brmb\b|"
        r"\bmexican peso\b|\bmxn\b|\bswedish krona\b|\bsek\b|\bnorwegian krone\b|\bnok\b|"
        r"\bpolish zloty\b|\bpln\b|\bhungarian forint\b|\bhuf\b|\bczech koruna\b|\bczk\b|"
        r"\bturkish lira\b|\btry\b|\bkrw\b|\brbi\b|\brba\b",
        low_t,
    ))
    if non_eurusd_pair and not explicit_eurusd:
        return None

    has_eur_focus = bool(re.search(r"\beur/?usd\b|\beuro\b|\becb\b|\bezb\b|\beurozone\b|\bfrench\b|\bgerman\b", low_t))
    has_usd_focus = bool(re.search(r"\bdxy\b|\bu\.?s\.?\s*dollar\b|\bgreenback\b|\bfederal reserve\b|\bfed\b", low_t))
    if not (has_eur_focus or has_usd_focus):
        return None

    # Extract EUR/USD price target / level if present (e.g., 1.12, 1.0950, 1.08, 1.15)
    target = None
    m_tgt = re.search(r"\b(0\.9\d{1,3}|1\.[0-2]\d{1,3})\b", clean_title)
    if m_tgt:
        try:
            val = float(m_tgt.group(1))
            if 0.95 <= val <= 1.28:
                target = round(val, 4)
        except ValueError:
            pass

    score = 0
    reasons: list[str] = []

    bear_cues = [
        "bearish eur/usd", "eur bearish", "modestly bearish", "downside", "forecast cut",
        "under pressure", "break below", "risks fall", "fall towards", "lower eur/usd",
        "euro to fall", "euro pain", "limited upside", "extends losses", "losses against us dollar",
        "stem losses", "seen near 1.08", "at $1.08", "at 1.08",
        "bullish dxy", "usd bullish", "dollar strength", "yield supremacy", "sinks deeper",
        "gloom", "rating risk", "weakens", "slips", "further euro downside",
        "keeps greenback bid", "keeps dxy elevated", "dollar forecasts raised", "dollar bounce",
        "fed hike expectations", "fed hike outlook", "more rate hikes", "rate hike expectations alive",
        "back-to-back fed hikes", "hawkish fed", "supports greenback", "rate hikes expected",
    ]
    bull_cues = [
        "recovering toward", "rebound", "near-term recovery", "room for a recovery", "euro recovery",
        "bullish eur/usd", "eur bullish", "upside against us dollar",
        "support euro", "support gains against us dollar", "tightening bias", "measured ecb tightening",
        "euro gains", "higher eur/usd", "usd bearish", "dollar weakness", "favor a rebound",
        "weaker jobs outlook", "sees eur/usd at 1.12", "sees eur/usd at 1.13", "sees eur/usd at 1.14", "sees eur/usd at 1.15",
    ]
    range_cues = ["range-bound", "within a range", "stable near", "steady near", "sideways", "priced in", "priced-in", "initial direction"]

    if any(p in low_all for p in bear_cues):
        score -= 2
        reasons.append("Abwärtsrisiko für EUR / starker USD-Fokus")
    if any(p in low_all for p in bull_cues):
        score += 2
        reasons.append("Erholungspotenzial / Fundamentale EUR-Stütze")
    if score == 0 and any(p in low_all for p in range_cues):
        reasons.append("Seitwärts-/Range-Erwartung (EZB/Fed-Pfad eingepreist)")

    # Refine with explicit target vs current EUR/USD (~1.08-1.095)
    if target is not None and score == 0:
        if target >= 1.115:
            score += 1
            reasons.append(f"Kursziel {target:.4f} liegt über aktuellem Spot")
        elif target <= 1.085:
            score -= 1
            reasons.append(f"Kursziel {target:.4f} liegt unter aktuellem Spot")

    if score >= 1:
        bias = "BULLISH"
        bias_label = "EUR/USD Bullish ↑"
        eur_impact = "EUR ↑"
        usd_impact = "USD ↓"
        impact_str = "Hoch" if (score >= 2 or target is not None) else "Mittel"
    elif score <= -1:
        bias = "BEARISH"
        bias_label = "EUR/USD Bearish ↓"
        eur_impact = "EUR ↓"
        usd_impact = "USD ↑"
        impact_str = "Hoch" if (score <= -2 or target is not None) else "Mittel"
    else:
        bias = "NEUTRAL"
        bias_label = "Neutral / Range →"
        eur_impact = "EUR →"
        usd_impact = "USD →"
        impact_str = "Mittel"

    reason_text = " · ".join(reasons[:2]) if reasons else "Institutioneller Makro- & FX-Ausblick auf EUR/USD"
    if target is not None and f"{target:.2f}" not in reason_text:
        reason_text = f"Ziel/Level {target:.4f} · {reason_text}"

    return {
        "bank": bank,
        "title": clean_title,
        "source": source,
        "target": target,
        "bias": bias,
        "biasLabel": bias_label,
        "eurImpact": eur_impact,
        "usdImpact": usd_impact,
        "impact": impact_str,
        "score": max(-3, min(3, score)),
        "reason": reason_text,
        "_trusted": any(t in low_src for t in _BANK_TRUSTED_SOURCES),
        "_eurDirect": bool(explicit_eurusd or has_eur_focus),
    }


def _fetch_bank_feed(url: str, default_source: str, limit: int = 45) -> list[dict[str, Any]]:
    xml_text = http_get_text(url, timeout=7)
    root = ET.fromstring(xml_text)
    now_ts = int(datetime.now(timezone.utc).timestamp())
    max_age_sec = 14 * 86400
    # Channel-level dc:date fallback for feeds like ING Think
    chan_dc_date = ""
    for ch_el in root.findall("./channel/*"):
        if ch_el.tag.endswith("date") and ch_el.text:
            chan_dc_date = ch_el.text.strip()
            break

    out: list[dict[str, Any]] = []
    for item in root.findall(".//item")[:limit]:
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        pub = (item.findtext("pubDate") or "").strip()
        if not pub:
            for el in item:
                if el.tag.endswith("date") and el.text:
                    pub = el.text.strip()
                    break
        if not pub and chan_dc_date:
            pub = chan_dc_date
        desc = (item.findtext("description") or "").strip()
        src_el = item.find("source")
        src_name = (src_el.text.strip() if (src_el is not None and src_el.text) else default_source)

        if default_source.startswith("Google News") and " - " in title:
            parts = title.rsplit(" - ", 1)
            if len(parts[1]) <= 40:
                title = parts[0].strip()
                if not src_name or src_name.startswith("Google News"):
                    src_name = parts[1].strip()

        rec = analyze_bank_report_item(title, desc, src_name)
        if not rec:
            continue
        ts, date_str = _parse_pub_dt(pub)
        # Hard 14-day freshness guard — reject undated or stale reports (e.g. August re-scrapes)
        if ts <= 0 or (now_ts - ts) > max_age_sec or ts > (now_ts + 86400):
            continue
        rec["url"] = link
        rec["date"] = date_str
        rec["ts"] = ts
        out.append(rec)
    return out


def fetch_bank_reports() -> dict[str, Any] | None:
    """Fetches fresh (<14d) institutional Tier-1 bank FX research reports & EUR/USD currency impact consensus."""
    feeds = [
        (BANK_REPORT_RSS_1, "Google News Banks", 65),
        (BANK_REPORT_RSS_2, "Google News Banks", 65),
        (BANK_REPORT_RSS_3, "Google News Banks", 55),
        (ING_THINK_RSS_URL, "ING Think", 15),
        (INVESTING_FX_RSS_URL, "Investing.com", 20),
    ]
    raw_items: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=5) as pool:
        futs = [pool.submit(_fetch_bank_feed, u, s, lim) for u, s, lim in feeds]
        for fut in as_completed(futs):
            try:
                raw_items.extend(fut.result() or [])
            except Exception:
                pass

    if not raw_items:
        return None

    # Deduplicate: prefer trusted primary FX research outlets, direct EUR/USD focus within recent window, then newest
    raw_items.sort(
        key=lambda x: (
            1 if x.get("_trusted") else 0,
            x.get("ts", 0) // (2 * 86400),
            1 if x.get("_eurDirect") else 0,
            abs(x.get("score", 0)),
            x.get("ts", 0),
        ),
        reverse=True,
    )
    seen_titles: set[str] = set()
    bank_counts: dict[str, int] = {}
    deduped: list[dict[str, Any]] = []

    for it in raw_items:
        norm = re.sub(r"[^a-z0-9]+", "", it["title"].lower())[:44]
        if not norm or norm in seen_titles:
            continue
        b = it["bank"]
        if bank_counts.get(b, 0) >= 1:
            continue
        seen_titles.add(norm)
        bank_counts[b] = bank_counts.get(b, 0) + 1
        clean_it = {k: v for k, v in it.items() if not k.startswith("_")}
        deduped.append(clean_it)
        if len(deduped) >= 14:
            break

    # Final chronological sort (newest first) for clean display
    deduped.sort(key=lambda x: x.get("ts", 0), reverse=True)

    bull_cnt = sum(1 for x in deduped if x["bias"] == "BULLISH")
    bear_cnt = sum(1 for x in deduped if x["bias"] == "BEARISH")
    neut_cnt = sum(1 for x in deduped if x["bias"] == "NEUTRAL")
    net_score = sum(int(x["score"]) for x in deduped)
    targets = [x["target"] for x in deduped if isinstance(x.get("target"), (int, float))]
    avg_target = round(sum(targets) / len(targets), 4) if targets else None

    if bear_cnt > bull_cnt and (bear_cnt >= bull_cnt + 2 or net_score <= -3):
        overall = "EUR/USD Bearish ↓"
        bias_cls = "weak"
        summary = f"Institutioneller Banken-Konsens sieht Abwärtsdruck ({bear_cnt} Bearish vs. {bull_cnt} Bullish, {neut_cnt} Range) — überwiegender USD-Vorteil."
    elif bull_cnt > bear_cnt and (bull_cnt >= bear_cnt + 2 or net_score >= 3):
        overall = "EUR/USD Bullish ↑"
        bias_cls = "strong"
        summary = f"Institutioneller Banken-Konsens tendiert aufwärts ({bull_cnt} Bullish vs. {bear_cnt} Bearish, {neut_cnt} Range) — erwartete EUR-Erholung."
    else:
        overall = "Neutral / Geteilt"
        bias_cls = "neutral"
        summary = f"Geteiltes Bankenbild ({bull_cnt} Bullish · {neut_cnt} Range · {bear_cnt} Bearish) — kurzfristige Seitwärtsphase wahrscheinlich."

    return {
        "updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
        "overallBias": overall,
        "biasCls": bias_cls,
        "netScore": net_score,
        "bullishCount": bull_cnt,
        "bearishCount": bear_cnt,
        "neutralCount": neut_cnt,
        "avgTarget": avg_target,
        "banksCount": len(bank_counts),
        "summary": summary,
        "items": deduped,
    }


def _parse_cbw_path_array(page: str, key: str) -> list[dict[str, Any]]:
    """Extracts JS array literals like todayPath:[{...}] from centralbank.watch inline script."""
    m = re.search(rf"{key}:\[(\{{.*?\}})\]", page)
    if not m:
        return []
    raw = "[" + m.group(1) + "]"
    js_json = re.sub(r"(\{|,)\s*([a-zA-Z0-9_]+)\s*:", r'\1"\2":', raw)
    try:
        arr = json.loads(js_json)
        return arr if isinstance(arr, list) else []
    except Exception:
        return []


def _parse_cbw_schedule_rows(page: str) -> list[dict[str, Any]]:
    """Extracts every scheduled meeting row (per-meeting step probability, step bps, implied rate) from centralbank.watch."""
    en_months = {
        "january": (1, "Jan"), "february": (2, "Feb"), "march": (3, "Mär"),
        "april": (4, "Apr"), "may": (5, "Mai"), "june": (6, "Jun"),
        "july": (7, "Jul"), "august": (8, "Aug"), "september": (9, "Sep"),
        "october": (10, "Okt"), "november": (11, "Nov"), "december": (12, "Dez"),
    }
    chunks = re.findall(
        r"<div class=[\"']?cbw-row[\"']?>(.*?)(?=<div class=[\"']?cbw-row[\"']?>|</section>|</div></div></div>)",
        page,
        flags=re.S,
    )
    out: list[dict[str, Any]] = []
    for ch in chunks:
        dm = re.search(r"cbw-row-date[\"']?[^>]*>([^<]+)<", ch)
        pm = re.search(r"cbw-move-pct[\"']?[^>]*>([0-9.]+)%", ch)
        sm = re.search(r"cbw-move-step[\"']?[^>]*>([+\-\u2212]?[0-9.]+)\s*bp", ch)
        rm = re.search(r"cbw-exp-big[\"']?[^>]*>([0-9.]+)%", ch)
        if not (dm and pm and sm and rm):
            continue
        raw_date = html.unescape(dm.group(1)).strip()
        m_dt = re.match(r"([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})", raw_date)
        if m_dt and m_dt.group(1).lower() in en_months:
            mo_num, de_mo = en_months[m_dt.group(1).lower()]
            day_i = int(m_dt.group(2))
            yr_s = m_dt.group(3)
            iso = f"{yr_s}-{mo_num:02d}-{day_i:02d}"
            de_lbl = f"{day_i:02d}. {de_mo} {yr_s[2:]}"
        else:
            iso = raw_date
            de_lbl = raw_date

        step_prob = round(float(pm.group(1)), 1)
        step_bps = round(float(sm.group(1).replace("\u2212", "-")), 1)
        implied_rate = round(float(rm.group(1)), 2)

        hm = re.search(r"higher\s+([0-9.]+)%", ch, re.I)
        fm = re.search(r"same\s+([0-9.]+)%", ch, re.I)
        lm = re.search(r"lower\s+([0-9.]+)%", ch, re.I)
        out.append({
            "iso": iso,
            "dateLabel": de_lbl,
            "rawDate": raw_date,
            "stepProb": step_prob,
            "stepBps": step_bps,
            "direction": "hike" if step_bps >= 0 else "cut",
            "impliedRate": implied_rate,
            "higherPct": round(float(hm.group(1)), 1) if hm else None,
            "samePct": round(float(fm.group(1)), 1) if fm else None,
            "lowerPct": round(float(lm.group(1)), 1) if lm else None,
        })
    return out


def fetch_rate_odds_cbw(url: str) -> dict[str, Any] | None:
    """Extracts live implied rate hike/cut/hold probability and multi-meeting path from centralbank.watch."""
    page = ""
    for _ in range(2):
        try:
            page = http_get_text(url, timeout=12)
            if page:
                break
        except Exception:
            continue
    if not page:
        return None
    m = re.search(
        r"(\d+(?:\.\d+)?)%\s*odds\s*of\s*a\s*rate\s*(hike|cut|hold)(?:[^\"']*?on\s+([A-Za-z]+\s+\d{1,2},\s+\d{4}))?",
        page,
        re.I,
    )
    if not m:
        return None
    pct = float(m.group(1))
    action = m.group(2).lower()
    meeting = m.group(3)
    rem = round(max(0.0, 100.0 - pct), 1)
    if action == "hike":
        probs = {"hike": pct, "hold": rem, "cut": 0.0}
    elif action == "cut":
        probs = {"hike": 0.0, "hold": rem, "cut": pct}
    else:
        probs = {"hike": 0.0, "hold": pct, "cut": rem}

    # All scheduled meetings with per-meeting step probabilities (works for both Fed & ECB)
    schedule = _parse_cbw_schedule_rows(page)

    # Optional multi-meeting OIS/futures implied rate path (ECB exposes todayPath / oneWeekPath / fourWeekPath)
    today_path = _parse_cbw_path_array(page, "todayPath")
    week_path = _parse_cbw_path_array(page, "oneWeekPath")
    month_path = _parse_cbw_path_array(page, "fourWeekPath")
    week_map = {str(x.get("date")): x for x in week_path if isinstance(x, dict)}
    month_map = {str(x.get("date")): x for x in month_path if isinstance(x, dict)}
    meetings: list[dict[str, Any]] = []
    de_months = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"]
    for row in today_path:
        d_str = str(row.get("date") or "")
        dm = re.match(r"(\d{4})-(\d{2})-(\d{2})", d_str)
        lbl = f"{de_months[int(dm.group(2)) - 1]} {dm.group(1)[2:]}" if dm else d_str
        mean_bps = float(row.get("meanChangeBps") or 0.0)
        w_row = week_map.get(d_str) or {}
        m_row = month_map.get(d_str) or {}
        w_bps = float(w_row.get("meanChangeBps")) if w_row.get("meanChangeBps") is not None else mean_bps
        m_bps = float(m_row.get("meanChangeBps")) if m_row.get("meanChangeBps") is not None else mean_bps
        meetings.append({
            "date": d_str,
            "label": lbl,
            "rate": round(float(row.get("rate") or 0.0), 3),
            "deltaBps": round(mean_bps, 1),
            "change1wBps": round(mean_bps - w_bps, 1),
            "change4wBps": round(mean_bps - m_bps, 1),
            "modalBps": int(round(float(row.get("modalChangeBps") or 0))),
            "modalProb": round(float(row.get("modalProbability") or 0.0), 1),
            "prevWeekProb": round(float(w_row.get("modalProbability") or 0.0), 1) if w_row.get("modalProbability") is not None else None,
        })

    return {"probabilities": probs, "meeting": meeting, "meetings": meetings, "schedule": schedule}


def pct_yoy(series: list[tuple[str, float]]) -> tuple[float, float] | None:
    if len(series) < 14:
        return None
    cur_yoy = ((series[-1][1] / series[-13][1]) - 1.0) * 100.0
    prev_yoy = ((series[-2][1] / series[-14][1]) - 1.0) * 100.0
    return round(cur_yoy, 2), round(prev_yoy, 2)


def pct_mom(series: list[tuple[str, float]]) -> tuple[float, float] | None:
    if len(series) < 3:
        return None
    cur_mom = ((series[-1][1] / series[-2][1]) - 1.0) * 100.0
    prev_mom = ((series[-2][1] / series[-3][1]) - 1.0) * 100.0
    return round(cur_mom, 2), round(prev_mom, 2)


def baseline_dataset() -> dict[str, Any]:
    return {
        "meta": {
            "timestamp": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
            "spotRate": 1.0935,
            "ecbRefRate": 1.0935,
            "autoRefreshSeconds": 600,
            "liveMode": True,
        },
        "sources": [],
        "centralBanks": {
            "EUR": {
                "name": "Europäische Zentralbank (EZB)",
                "depositRate": 2.50,
                "mainRefiRate": 2.65,
                "marginalRate": 2.90,
                "nextMeeting": "17. Dez 2026",
                "probabilities": {"hike": 95.0, "hold": 5.0, "cut": 0.0},
            },
            "USD": {
                "name": "Federal Reserve (Fed)",
                "targetLow": 3.75,
                "targetHigh": 4.00,
                "midRate": 3.875,
                "effectiveRate": 3.88,
                "nextMeeting": "09. Dez 2026",
                "probabilities": {"hike": 98.2, "hold": 1.8, "cut": 0.0},
            },
        },
        "weights": {"rates": 35, "inflation": 25, "labor": 20, "growth": 20},
        "indicators": [
            # EUR
            {"id": "eur_rate", "ccy": "EUR", "category": "rates", "name": "EZB Leitzins (Einlagenfazilität)", "period": "Aktuell", "actual": 2.50, "forecast": 2.50, "previous": 2.50, "unit": "%", "direction": "higher_strong", "benchmark": 3.00, "note": "Live EZB DFR · Hauptrefi 2,65%, Spitzenrefi 2,90%"},
            {"id": "eur_hike_prob", "ccy": "EUR", "category": "rates", "name": "ECB-Watch Zinserhöhung (Dez)", "period": "17.12.2026", "actual": 95.0, "forecast": 50.0, "previous": 75.0, "unit": "%", "direction": "prob_hike", "benchmark": 50.0, "note": "Marktpreise für +25 bps auf 2,75%"},
            {"id": "eur_gdp", "ccy": "EUR", "category": "growth", "name": "GDP / BIP Eurozone (QoQ)", "period": "2026-Q3", "actual": 0.4, "forecast": 0.4, "previous": 0.6, "unit": "%", "direction": "higher_strong", "benchmark": 0.4, "note": "Live Eurostat Quartalswachstum (YoY +1,3%)"},
            {"id": "eur_cpi", "ccy": "EUR", "category": "inflation", "name": "CPI / HVPI Gesamt (YoY)", "period": "Nov 26", "actual": 3.7, "forecast": 3.9, "previous": 4.0, "unit": "%", "direction": "higher_strong", "benchmark": 2.0, "note": "Live Eurostat EA21 HVPI (Nov-Flash: 3,7% nach 4,0% — klar über 2%-Ziel)"},
            {"id": "eur_core_cpi", "ccy": "EUR", "category": "inflation", "name": "Core CPI / Kern-HVPI (YoY)", "period": "Nov 26", "actual": 2.4, "forecast": 2.5, "previous": 2.6, "unit": "%", "direction": "higher_strong", "benchmark": 2.0, "note": "Live Eurostat EA21 Kerninflation ohne Energie & Lebensmittel"},
            {"id": "eur_ppi", "ccy": "EUR", "category": "inflation", "name": "PPI / Erzeugerpreise (PCI-Äquiv., MoM)", "period": "Okt 26", "actual": 1.7, "forecast": 1.5, "previous": 1.6, "unit": "%", "direction": "higher_strong", "benchmark": 0.3, "note": "Live Eurostat EA21 Erzeugerpreise · vorgelagerter Preisdruck"},
            {"id": "eur_unemp", "ccy": "EUR", "category": "labor", "name": "Arbeitslosenrate Eurozone", "period": "Okt 26", "actual": 6.6, "forecast": 6.5, "previous": 6.5, "unit": "%", "direction": "lower_strong", "benchmark": 6.2, "note": "Live Eurostat EA21 saisonbereinigt"},
            # USD
            {"id": "usd_rate", "ccy": "USD", "category": "rates", "name": "Fed Leitzins (Mittelwert)", "period": "Aktuell", "actual": 3.88, "forecast": 3.88, "previous": 3.88, "unit": "%", "direction": "higher_strong", "benchmark": 3.00, "note": "Live Target Range 3,75%–4,00% (+138 bps Carry)"},
            {"id": "usd_hike_prob", "ccy": "USD", "category": "rates", "name": "CME FedWatch Zinserhöhung (Dez)", "period": "09.12.2026", "actual": 98.2, "forecast": 50.0, "previous": 82.4, "unit": "%", "direction": "prob_hike", "benchmark": 50.0, "note": "Live Fed-Futures Wahrscheinlichkeit für +25 bps"},
            {"id": "usd_gdp", "ccy": "USD", "category": "growth", "name": "US GDP (QoQ annualisiert)", "period": "2026-Q3", "actual": 4.3, "forecast": 3.4, "previous": 2.2, "unit": "%", "direction": "higher_strong", "benchmark": 2.2, "note": "Live BEA Real GDP (2nd Est.) — stark aufwärts revidiert"},
            {"id": "usd_cpi", "ccy": "USD", "category": "inflation", "name": "US CPI (MoM)", "period": "Okt 26", "actual": 0.35, "forecast": 0.3, "previous": 0.65, "unit": "%", "direction": "higher_strong", "benchmark": 0.2, "note": "Live BLS Verbraucherpreise (CPI-U saisonbereinigt)"},
            {"id": "usd_pce", "ccy": "USD", "category": "inflation", "name": "US Core PCE (PCI, YoY)", "period": "Okt 26", "actual": 3.3, "forecast": 3.2, "previous": 3.1, "unit": "%", "direction": "higher_strong", "benchmark": 2.0, "note": "Live BEA Core PCE — Fed-Hauptinflationsmaß"},
            {"id": "usd_unemp", "ccy": "USD", "category": "labor", "name": "US Arbeitslosenrate", "period": "Nov 26", "actual": 4.0, "forecast": 4.1, "previous": 4.1, "unit": "%", "direction": "lower_strong", "benchmark": 4.3, "note": "Live BLS — gesunken auf 4,0% (trotz schwacher Payrolls)"},
            {"id": "usd_nfp", "ccy": "USD", "category": "labor", "name": "US NFP (Non-Farm Payrolls)", "period": "Nov 26", "actual": -6, "forecast": 90, "previous": 144, "unit": "K", "direction": "higher_strong", "benchmark": 120, "note": "Live BLS monatlicher Stellenaufbau (Nov −6K vs. +90K Erwartung · Okt auf +144K revidiert)"},
        ],
        "history": {
            "cpi": {
                "labels": ["Jun 26", "Jul 26", "Aug 26", "Sep 26", "Okt 26", "Nov 26"],
                "eur": [2.8, 3.0, 3.2, 3.8, 4.0, 3.7],
                "usd": [3.0, 3.0, 3.0, 3.1, 3.3, None],
                "usd_cpi_mom_labels": ["Mai 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Okt 26"],
                "usd_cpi_mom": [0.47, -0.42, 0.07, 0.40, 0.65, 0.35],
            },
            "nfp": {
                "labels": ["Jun 26", "Jul 26", "Aug 26", "Sep 26", "Okt 26", "Nov 26"],
                "usd_nfp": [31, -10, 186, 3, 144, -6],
                "eur_unemp": [6.4, 6.5, 6.5, 6.5, 6.6, None],
                "usd_unemp": [4.2, 4.1, 4.1, 4.2, 4.1, 4.0],
            },
            "gdp": {
                "labels": ["Q2 25", "Q3 25", "Q4 25", "Q1 26", "Q2 26", "Q3 26"],
                "eur": [0.0, 0.3, 0.2, 0.0, 0.6, 0.4],
                "usd": [2.4, 2.6, 2.1, 1.8, 2.2, 4.3],
            },
        },
        "marketContext": {
            "yields": {
                "de2y": 3.02,
                "de2yPrev": 3.03,
                "us2y": 4.60,
                "us2yPrev": 4.70,
                "de10y": 3.31,
                "de10yPrev": 3.32,
                "us10y": 4.86,
                "us10yPrev": 4.93,
                "asOf": "25.11.2026",
            },
            "vix": {
                "value": 28.29,
                "previous": 26.36,
                "asOf": "25.11.2026",
            },
            "pmi": {
                "period": "Nov 2026 (Flash)",
                "eurComposite": 51.7,
                "eurCompositePrev": 51.7,
                "eurManufacturing": 52.9,
                "usdComposite": 54.6,
                "usdCompositePrev": 55.9,
                "usdManufacturing": 54.5,
                "usdServices": 54.7,
            },
            "joblessClaims": {
                "actual": 189,
                "forecast": 200,
                "previous": 202,
                "period": "Woche bis 21.11.2026",
            },
            "cot": {
                "date": "17.11.2026",
                "openInterest": 866032,
                "levLong": 116493,
                "levShort": 193080,
                "assetLong": 484828,
                "assetShort": 337594,
            },
        },
        "calendar": [],
        "news": [],
    }


CFTC_COT_URL = "https://www.cftc.gov/dea/newcot/FinFutWk.txt"
CFTC_COT_API_URL = (
    "https://publicreporting.cftc.gov/resource/gpe5-46if.json?"
    + urllib.parse.urlencode({
        "cftc_contract_market_code": "099741",
        "$order": "report_date_as_yyyy_mm_dd DESC",
        "$limit": 53,
    })
)
CFTC_LEGACY_COT_API_URL = (
    "https://publicreporting.cftc.gov/resource/6dca-aqww.json?"
    + urllib.parse.urlencode({
        "cftc_contract_market_code": "099741",
        "$order": "report_date_as_yyyy_mm_dd DESC",
        "$limit": 53,
    })
)
KRAKEN_OHLC_URL = "https://api.kraken.com/0/public/OHLC"


def _build_cot_group_rows(
    raw_rows: list[dict[str, Any]],
    long_k: str,
    short_k: str,
    dlong_k: str,
    dshort_k: str,
) -> list[dict[str, Any]]:
    """Normalizes CFTC Socrata rows into 52 newest-first weekly positioning rows with WoW deltas and Open Interest."""
    by_iso: dict[str, dict[str, Any]] = {}
    for r in raw_rows:
        iso = str(r.get("report_date_as_yyyy_mm_dd") or "")[:10]
        if iso and iso not in by_iso:
            by_iso[iso] = r
    ordered = [by_iso[k] for k in sorted(by_iso.keys(), reverse=True)]

    parsed: list[dict[str, Any]] = []
    for r in ordered:
        iso = str(r.get("report_date_as_yyyy_mm_dd") or "")[:10]
        try:
            long_c = int(float(r[long_k]))
            short_c = int(float(r[short_k]))
        except (KeyError, ValueError, TypeError):
            continue
        tot = (long_c + short_c) or 1
        long_pct = round((long_c / tot) * 100.0, 2)
        short_pct = round((short_c / tot) * 100.0, 2)
        dl_raw = r.get(dlong_k)
        ds_raw = r.get(dshort_k)
        doi_raw = r.get("change_in_open_interest_all")
        d_long = int(float(dl_raw)) if dl_raw not in (None, "", ".") else None
        d_short = int(float(ds_raw)) if ds_raw not in (None, "", ".") else None
        d_oi = int(float(doi_raw)) if doi_raw not in (None, "", ".") else None
        m = re.match(r"(\d{4})-(\d{2})-(\d{2})", iso)
        date_de = f"{m.group(3)}.{m.group(2)}.{m.group(1)}" if m else iso
        parsed.append({
            "iso": iso,
            "date": date_de,
            "d": _fmt_day_de(iso),
            "long": long_c,
            "short": short_c,
            "dLong": d_long,
            "dShort": d_short,
            "longPct": long_pct,
            "shortPct": short_pct,
            "net": long_c - short_c,
            "openInterest": int(float(r.get("open_interest_all") or 0)),
            "dOi": d_oi,
        })

    out: list[dict[str, Any]] = []
    for i, cur in enumerate(parsed):
        prev = parsed[i + 1] if i + 1 < len(parsed) else None
        if cur["dLong"] is None:
            cur["dLong"] = (cur["long"] - prev["long"]) if prev else 0
        if cur["dShort"] is None:
            cur["dShort"] = (cur["short"] - prev["short"]) if prev else 0
        if cur["dOi"] is None:
            cur["dOi"] = (cur["openInterest"] - prev["openInterest"]) if prev else 0
        cur["netChangePct"] = round(cur["longPct"] - prev["longPct"], 2) if prev else 0.0
        cur["dNet"] = (cur["net"] - prev["net"]) if prev else 0
        out.append(cur)
    return out[:52]


def fetch_cftc_eur_legacy_cot() -> list[dict[str, Any]]:
    """Fetches 52-week CFTC Legacy Futures Only (Non-Commercials / Large Speculators) for EURO FX (CME 099741)."""
    rows = json.loads(http_get_text(CFTC_LEGACY_COT_API_URL, timeout=12))
    if not isinstance(rows, list) or not rows:
        return []
    return _build_cot_group_rows(
        rows,
        "noncomm_positions_long_all",
        "noncomm_positions_short_all",
        "change_in_noncomm_long_all",
        "change_in_noncomm_short_all",
    )


def fetch_cftc_eur_cot() -> dict[str, Any] | None:
    """Fetches 52-week CFTC Traders in Financial Futures (Euro FX - CME 099741) for Leveraged Funds & Asset Managers."""
    try:
        rows = json.loads(http_get_text(CFTC_COT_API_URL, timeout=12))
        if isinstance(rows, list) and rows:
            tff_lev = _build_cot_group_rows(
                rows,
                "lev_money_positions_long",
                "lev_money_positions_short",
                "change_in_lev_money_long",
                "change_in_lev_money_short",
            )
            tff_asset = _build_cot_group_rows(
                rows,
                "asset_mgr_positions_long",
                "asset_mgr_positions_short",
                "change_in_asset_mgr_long",
                "change_in_asset_mgr_short",
            )
            latest = rows[0]
            raw_date = str(latest.get("report_date_as_yyyy_mm_dd") or "")[:10]
            m = re.match(r"(\d{4})-(\d{2})-(\d{2})", raw_date)
            date_de = f"{m.group(3)}.{m.group(2)}.{m.group(1)}" if m else raw_date
            hist: list[dict[str, Any]] = []
            for r in reversed(rows[:26]):
                iso = str(r.get("report_date_as_yyyy_mm_dd") or "")[:10]
                if not iso:
                    continue
                try:
                    lev_net = (int(r["lev_money_positions_long"]) - int(r["lev_money_positions_short"])) / 1000.0
                    am_net = (int(r["asset_mgr_positions_long"]) - int(r["asset_mgr_positions_short"])) / 1000.0
                    hist.append({
                        "d": _fmt_day_de(iso),
                        "iso": iso,
                        "lev": round(lev_net, 1),
                        "am": round(am_net, 1),
                    })
                except Exception:
                    continue
            return {
                "date": date_de,
                "openInterest": int(latest.get("open_interest_all") or 0),
                "assetLong": int(latest.get("asset_mgr_positions_long") or 0),
                "assetShort": int(latest.get("asset_mgr_positions_short") or 0),
                "levLong": int(latest.get("lev_money_positions_long") or 0),
                "levShort": int(latest.get("lev_money_positions_short") or 0),
                "history": hist,
                "tffLev": tff_lev,
                "tffAsset": tff_asset,
            }
    except Exception:
        pass

    # Fallback: latest week snapshot from FinFutWk.txt
    txt = http_get_text(CFTC_COT_URL, timeout=12)
    for line in txt.splitlines():
        if "EURO FX - CHICAGO MERCANTILE EXCHANGE" in line:
            cols = [c.strip().strip('"') for c in next(csv.reader([line]))]
            if len(cols) >= 16:
                raw_date = cols[2]
                m = re.match(r"(\d{4})-(\d{2})-(\d{2})", raw_date)
                date_de = f"{m.group(3)}.{m.group(2)}.{m.group(1)}" if m else raw_date
                return {
                    "date": date_de,
                    "openInterest": int(cols[7]),
                    "assetLong": int(cols[11]),
                    "assetShort": int(cols[12]),
                    "levLong": int(cols[14]),
                    "levShort": int(cols[15]),
                }
    return None


def _sanitize_candles(rows: list[list[float]], precision: int = 5) -> list[list[float]]:
    """Deduplicates, sorts ascending, and clips single-bar flash-wick bad ticks for any price scale."""
    if not rows:
        return []
    by_ts: dict[int, list[float]] = {}
    for r in rows:
        ts, o, h, l, c = int(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4])
        if o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue
        by_ts[ts] = [ts, round(o, precision), round(max(o, h, c), precision), round(min(o, l, c), precision), round(c, precision)]
    ordered = [by_ts[k] for k in sorted(by_ts.keys())]
    if len(ordered) < 5:
        return ordered

    ref_price = ordered[-1][4]
    bodies = sorted(abs(r[4] - r[1]) for r in ordered[-80:])
    med_body = max(ref_price * 0.0004, bodies[len(bodies) // 2])
    max_wick = med_body * 8.0

    cleaned: list[list[float]] = []
    for ts, o, h, l, c in ordered:
        top = max(o, c)
        bot = min(o, c)
        if (h - top) > max_wick:
            h = round(top + med_body * 1.5, precision)
        if (bot - l) > max_wick:
            l = round(bot - med_body * 1.5, precision)
        cleaned.append([ts, o, h, l, c])
    return cleaned


def _aggregate_4h(hourly: list[list[float]]) -> list[list[float]]:
    """Aggregates 1H OHLC candles into clean 4H UTC buckets."""
    buckets: dict[int, list[float]] = {}
    for ts, o, h, l, c in hourly:
        b = (int(ts) // 14400) * 14400
        if b not in buckets:
            buckets[b] = [b, o, h, l, c]
        else:
            cur = buckets[b]
            cur[2] = max(cur[2], h)
            cur[3] = min(cur[3], l)
            cur[4] = c
    return [buckets[k] for k in sorted(buckets.keys())]


def _fetch_yahoo_ohlc(interval: str, rng: str, symbol: str = "EURUSD=X", precision: int = 5) -> list[list[float]]:
    enc_sym = urllib.parse.quote(symbol, safe="")
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{enc_sym}?interval={interval}&range={rng}"
    raw = json.loads(http_get_text(url, timeout=10))
    res = raw["chart"]["result"][0]
    ts_list = res.get("timestamp") or []
    q = res["indicators"]["quote"][0]
    rows: list[list[float]] = []
    for t, o, h, l, c in zip(ts_list, q["open"], q["high"], q["low"], q["close"]):
        if None not in (o, h, l, c):
            rows.append([int(t), float(o), float(h), float(l), float(c)])
    return _sanitize_candles(rows, precision=precision)


SCANNER_ASSETS = [
    {"id": "AUDUSD", "name": "AUD/USD", "category": "FX", "symbol": "AUDUSD=X", "precision": 5, "pipScale": 10000, "unit": "Pips"},
    {"id": "DAX", "name": "DAX (GER40)", "category": "Index", "symbol": "^GDAXI", "precision": 2, "pipScale": 1, "unit": "Pkt"},
    {"id": "NASDAQ", "name": "Nasdaq 100", "category": "Index", "symbol": "NQ=F", "precision": 2, "pipScale": 1, "unit": "Pkt"},
    {"id": "SP500", "name": "S&P 500", "category": "Index", "symbol": "ES=F", "precision": 2, "pipScale": 1, "unit": "Pkt"},
    {"id": "DOW", "name": "Dow Jones", "category": "Index", "symbol": "YM=F", "precision": 2, "pipScale": 1, "unit": "Pkt"},
    {"id": "GOLD", "name": "Gold (XAU/USD)", "category": "Rohstoff", "symbol": "GC=F", "precision": 2, "pipScale": 1, "unit": "$"},
]


def _fetch_single_scanner_asset(meta: dict[str, Any]) -> dict[str, Any] | None:
    sym = meta["symbol"]
    prec = meta["precision"]
    tfs: dict[str, list[list[float]]] = {}
    jobs = [
        ("1W", "1wk", "2y"),
        ("1D", "1d", "6mo"),
        ("1H", "1h", "1mo"),
        ("15M", "15m", "5d"),
    ]
    raw_1h: list[list[float]] = []
    with ThreadPoolExecutor(max_workers=4) as pool:
        fmap = {pool.submit(_fetch_yahoo_ohlc, iv, rng, sym, prec): tf for tf, iv, rng in jobs}
        for fut in as_completed(fmap):
            tf = fmap[fut]
            try:
                rows = fut.result()
                if rows:
                    if tf == "1H":
                        raw_1h = rows
                        tfs["1H"] = rows[-120:]
                    else:
                        tfs[tf] = rows[-120:]
            except Exception:
                pass
    if raw_1h:
        tfs["4H"] = _sanitize_candles(_aggregate_4h(raw_1h), precision=prec)[-120:]
    if not tfs:
        return None
    spot = None
    for pref in ("15M", "1H", "4H", "1D", "1W"):
        if pref in tfs and tfs[pref]:
            spot = tfs[pref][-1][4]
            break
    return {
        "id": meta["id"],
        "name": meta["name"],
        "category": meta["category"],
        "symbol": sym,
        "precision": prec,
        "pipScale": meta["pipScale"],
        "unit": meta["unit"],
        "spot": spot,
        "timeframes": tfs,
    }


def fetch_scanner_ohlc_all() -> dict[str, Any] | None:
    """Fetches live OHLC candlesticks for AUD/USD, DAX, Nasdaq, S&P 500, Dow Jones, and Gold in parallel."""
    assets_out: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        fmap = {pool.submit(_fetch_single_scanner_asset, m): m["id"] for m in SCANNER_ASSETS}
        by_id: dict[str, dict[str, Any]] = {}
        for fut in as_completed(fmap):
            aid = fmap[fut]
            try:
                res = fut.result()
                if res:
                    by_id[aid] = res
            except Exception:
                pass
    for m in SCANNER_ASSETS:
        if m["id"] in by_id:
            assets_out.append(by_id[m["id"]])
    if not assets_out:
        return None
    return {
        "updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
        "assets": assets_out,
    }


def fetch_kraken_ohlc_all() -> dict[str, Any] | None:
    """Fetches clean institutional EUR/USD OHLC candlesticks (W, D, 4H, 1H, 15M) via Yahoo FX with Kraken fallback."""
    out: dict[str, list[list[float]]] = {}
    source_name = "Interbank FX (EURUSD=X)"

    yf_jobs = [
        ("1W", "1wk", "3y"),
        ("1D", "1d", "1y"),
        ("1H", "1h", "2mo"),
        ("15M", "15m", "5d"),
        ("5M", "5m", "2d"),
    ]
    raw_1h: list[list[float]] = []
    with ThreadPoolExecutor(max_workers=5) as pool:
        fmap = {pool.submit(_fetch_yahoo_ohlc, iv, rng, "EURUSD=X", 5): tf for tf, iv, rng in yf_jobs}
        for fut in as_completed(fmap):
            tf = fmap[fut]
            try:
                rows = fut.result()
                if rows:
                    if tf == "1H":
                        raw_1h = rows
                        out["1H"] = rows[-220:]
                    else:
                        out[tf] = rows[-220:]
            except Exception:
                pass

    if raw_1h:
        out["4H"] = _sanitize_candles(_aggregate_4h(raw_1h), precision=5)[-220:]

    # Fallback to sanitized Kraken Spot if any timeframe is missing
    missing = [t for t in [("1W", 10080), ("1D", 1440), ("4H", 240), ("1H", 60), ("15M", 15), ("5M", 5)] if t[0] not in out]
    if missing:
        if not out:
            source_name = "Kraken Spot EUR/USD"
        for tf, iv in missing:
            try:
                raw = json.loads(http_get_text(f"{KRAKEN_OHLC_URL}?pair=EURUSD&interval={iv}", timeout=10))
                res = raw.get("result") or {}
                pk = next((k for k in res.keys() if k != "last"), None)
                if pk:
                    rows = [[int(c[0]), float(c[1]), float(c[2]), float(c[3]), float(c[4])] for c in res[pk]]
                    out[tf] = _sanitize_candles(rows, precision=5)[-220:]
            except Exception:
                pass

    if not out:
        return None

    latest_close = None
    for tf_pref in ("5M", "15M", "1H", "4H", "1D", "1W"):
        if tf_pref in out and out[tf_pref]:
            latest_close = out[tf_pref][-1][4]
            break
    return {
        "source": source_name,
        "updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
        "spot": latest_close,
        "timeframes": out,
    }


def _update_ind(data: dict[str, Any], ind_id: str, actual: float, previous: float | None = None, period: str | None = None) -> None:
    for ind in data["indicators"]:
        if ind["id"] == ind_id:
            ind["actual"] = actual
            if previous is not None:
                ind["previous"] = previous
            if period is not None:
                ind["period"] = period
            break


def _fmt_month_de(iso_date: str) -> str:
    months = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"]
    m = re.match(r"(\d{4})-(\d{2})", iso_date)
    if not m:
        return iso_date
    yr = m.group(1)[2:]
    mo = int(m.group(2))
    return f"{months[mo - 1]} {yr}" if 1 <= mo <= 12 else iso_date


def _fmt_quarter_de(iso_q: str) -> str:
    m_q = re.match(r"(\d{4})-Q(\d)", iso_q)
    if m_q:
        return f"Q{m_q.group(2)} {m_q.group(1)[2:]}"
    m_d = re.match(r"(\d{4})-(\d{2})", iso_q)
    if m_d:
        q = (int(m_d.group(2)) - 1) // 3 + 1
        return f"Q{q} {m_d.group(1)[2:]}"
    return iso_q


def _fetch_fred_bundle() -> dict[str, list[tuple[str, float]]]:
    """Fetches US macro series & 6-period history from FRED."""
    series_spec = [
        ("fred_taru", "DFEDTARU", 3),
        ("fred_tarl", "DFEDTARL", 3),
        ("fred_dff", "DFF", 3),
        ("fred_gdp", "A191RL1Q225SBEA", 6),
        ("fred_cpi", "CPIAUCSL", 19),
        ("fred_pce", "PCEPILFE", 19),
        ("fred_unrate", "UNRATE", 6),
        ("fred_payems", "PAYEMS", 8),
        ("fred_dgs2", "DGS2", 45),
        ("fred_dgs10", "DGS10", 45),
        ("fred_vix", "VIXCLS", 45),
        ("fred_icsa", "ICSA", 3),
        ("fred_ic4wsa", "IC4WSA", 12),
        ("fred_hy_oas", "BAMLH0A0HYM2", 65),
    ]
    out: dict[str, list[tuple[str, float]]] = {}

    cosd = (datetime.now(timezone.utc) - timedelta(days=760)).strftime("%Y-%m-%d")

    def _one(item: tuple[str, str, int]) -> tuple[str, list[tuple[str, float]]]:
        key, sid, n = item
        req = urllib.request.Request(
            f"{FRED_CSV_BASE}{sid}&cosd={cosd}",
            headers={"User-Agent": "EURUSD-Macro-Collector/1.0"},
        )
        with urllib.request.urlopen(req, timeout=12) as resp:
            text = resp.read().decode("utf-8", errors="replace")
        rows: list[tuple[str, float]] = []
        reader = csv.reader(io.StringIO(text))
        next(reader, None)
        for row in reader:
            if len(row) >= 2 and row[1] not in ("", "."):
                try:
                    rows.append((row[0], float(row[1])))
                except ValueError:
                    continue
        return key, rows[-n:]

    with ThreadPoolExecutor(max_workers=3) as pool:
        for fut in as_completed([pool.submit(_one, s) for s in series_spec]):
            try:
                k, pts = fut.result()
                if pts:
                    out[k] = pts
            except Exception:
                pass
    return out


def _fmt_day_de(iso_date: str) -> str:
    m = re.match(r"\d{4}-(\d{2})-(\d{2})", iso_date or "")
    return f"{m.group(2)}.{m.group(1)}." if m else iso_date


def _align_spread_history(
    de_pts: list[tuple[str, float]],
    us_pts: list[tuple[str, float]],
    max_pts: int = 40,
) -> list[dict[str, Any]]:
    """Aligns daily ECB (DE/Eurozone) and FRED (US) yields by date with holiday forward-fill."""
    if not de_pts or not us_pts:
        return []
    de_map = {d: v for d, v in de_pts}
    us_map = {d: v for d, v in us_pts}
    all_dates = sorted(set(de_map.keys()) | set(us_map.keys()))
    out: list[dict[str, Any]] = []
    last_de: float | None = None
    last_us: float | None = None
    for d in all_dates:
        if d in de_map:
            last_de = de_map[d]
        if d in us_map:
            last_us = us_map[d]
        if last_de is not None and last_us is not None:
            out.append({
                "d": _fmt_day_de(d),
                "iso": d,
                "sp": round((last_de - last_us) * 100),
                "de": round(last_de, 2),
                "us": round(last_us, 2),
            })
    return out[-max_pts:]


def fetch_us_treasury_yields(max_pts: int = 50) -> dict[str, list[tuple[str, float]]] | None:
    """Fetches official U.S. Treasury daily 3M, 6M, 1Y, 2Y & 10Y yields (faster & fresher than FRED)."""
    yr = datetime.now().year
    url = (
        f"https://home.treasury.gov/resource-center/data-chart-center/interest-rates/"
        f"daily-treasury-rates.csv/{yr}/all?type=daily_treasury_yield_curve&field_tdr_date_value={yr}&page&_format=csv"
    )
    txt = http_get_text(url, timeout=9)
    col_map = {
        "us3m": "3 Mo",
        "us6m": "6 Mo",
        "us1y": "1 Yr",
        "us2y": "2 Yr",
        "us10y": "10 Yr",
    }
    buckets: dict[str, list[tuple[str, float]]] = {k: [] for k in col_map}
    for row in csv.DictReader(io.StringIO(txt)):
        raw_d = (row.get("Date") or "").strip()
        m = re.match(r"(\d{1,2})/(\d{1,2})/(\d{4})", raw_d)
        if not m:
            continue
        iso = f"{m.group(3)}-{int(m.group(1)):02d}-{int(m.group(2)):02d}"
        for k, col in col_map.items():
            v = (row.get(col) or "").strip()
            if v:
                try:
                    buckets[k].append((iso, float(v)))
                except ValueError:
                    pass
    out: dict[str, list[tuple[str, float]]] = {}
    for k, arr in buckets.items():
        arr.sort(key=lambda x: x[0])
        if arr:
            out[k] = arr[-max_pts:]
    if not out.get("us2y") and not out.get("us10y"):
        return None
    return out


def fetch_nyfed_overnight() -> dict[str, Any] | None:
    """Fetches official NY Fed daily SOFR & EFFR overnight money-market anchors (with 10-day history)."""
    out: dict[str, Any] = {}
    specs = [
        ("sofr", "https://markets.newyorkfed.org/api/rates/secured/sofr/last/10.json"),
        ("effr", "https://markets.newyorkfed.org/api/rates/unsecured/effr/last/10.json"),
    ]
    for key, url in specs:
        try:
            raw = json.loads(http_get_text(url, timeout=7))
            rows = raw.get("refRates") or []
            if rows:
                cur = float(rows[0].get("percentRate"))
                prev5 = float(rows[min(len(rows) - 1, 5)].get("percentRate"))
                out[key] = round(cur, 2)
                out[f"{key}Date"] = str(rows[0].get("effectiveDate") or "")
                out[f"{key}Delta5dBps"] = round((cur - prev5) * 100.0, 1)
                hist = []
                for r in reversed(rows):
                    d_iso = str(r.get("effectiveDate") or "")
                    val = r.get("percentRate")
                    if d_iso and val is not None:
                        hist.append((d_iso, round(float(val), 2)))
                if hist:
                    out[f"{key}History"] = hist
        except Exception:
            pass
    return out if out else None


def fetch_fed_futures_path(current_mid_rate: float = 3.875) -> list[dict[str, Any]]:
    """Fetches live CME 30-Day Fed Funds Futures (ZQ*.CBT) across the next 12 months via Yahoo Finance."""
    month_codes = ["F", "G", "H", "J", "K", "M", "N", "Q", "U", "V", "X", "Z"]
    de_months = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"]
    now = datetime.now()
    # Select 6 rolling anchor months: current, +1M, +3M, +6M, +9M, +12M
    offsets = [0, 1, 3, 6, 9, 12]
    contracts: list[tuple[int, str, str, str]] = []
    for off in offsets:
        total_m = (now.month - 1) + off
        yr = now.year + (total_m // 12)
        mo = (total_m % 12) + 1
        sym = f"ZQ{month_codes[mo - 1]}{str(yr)[2:]}.CBT"
        lbl = f"{de_months[mo - 1]} {str(yr)[2:]}"
        ym = f"{yr}-{mo:02d}"
        contracts.append((off, sym, lbl, ym))

    def _one(item: tuple[int, str, str, str]) -> dict[str, Any] | None:
        off, sym, lbl, ym = item
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym, safe='')}?range=1mo&interval=1d"
        raw = json.loads(http_get_text(url, timeout=6))
        res = (raw.get("chart") or {}).get("result") or []
        if not res:
            return None
        ts = res[0].get("timestamp") or []
        raw_cl = ((res[0].get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
        by_day: dict[str, float] = {}
        closes: list[float] = []
        for t, c in zip(ts, raw_cl):
            if c is None:
                continue
            cf = float(c)
            closes.append(cf)
            if t is not None:
                iso = datetime.fromtimestamp(int(t), timezone.utc).strftime("%Y-%m-%d")
                by_day[iso] = round(100.0 - cf, 3)
        if not closes:
            return None
        daily = sorted(by_day.items(), key=lambda x: x[0])[-22:]
        imp_now = round(100.0 - closes[-1], 3)
        imp_1d = round(100.0 - closes[-2], 3) if len(closes) >= 2 else imp_now
        imp_5d = round(100.0 - closes[max(0, len(closes) - 6)], 3)
        return {
            "offsetM": off,
            "symbol": sym,
            "label": lbl,
            "ym": ym,
            "price": round(closes[-1], 4),
            "rate": imp_now,
            "deltaBps": round((imp_now - current_mid_rate) * 100.0, 1),
            "change1dBps": round((imp_now - imp_1d) * 100.0, 1),
            "change5dBps": round((imp_now - imp_5d) * 100.0, 1),
            "daily": daily,
        }

    rows: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        for fut in as_completed([pool.submit(_one, c) for c in contracts]):
            try:
                r = fut.result()
                if r:
                    rows.append(r)
            except Exception:
                pass
    rows.sort(key=lambda x: x["offsetM"])
    return rows


def build_rate_path_payload(
    ecb_rate: float,
    fed_mid: float,
    ecb_meetings: list[dict[str, Any]],
    fed_meetings: list[dict[str, Any]],
    overnight: dict[str, Any] | None,
    ecb_curve: dict[str, list[tuple[str, float]]],
    us_curve: dict[str, list[tuple[str, float]]],
) -> dict[str, Any]:
    """Assembles the unified short-term interest rate expectations & repricing object."""
    # Recompute Fed deltaBps against live fed_mid
    for m in fed_meetings:
        m["deltaBps"] = round((float(m["rate"]) - fed_mid) * 100.0, 1)

    fed_12m = fed_meetings[-1] if fed_meetings else None
    ecb_12m = ecb_meetings[-1] if ecb_meetings else None

    fed_terminal = round(max([fed_mid] + [float(m["rate"]) for m in fed_meetings]), 2) if fed_meetings else round(fed_mid, 2)
    ecb_terminal = round(max([ecb_rate] + [float(m["rate"]) for m in ecb_meetings]), 2) if ecb_meetings else round(ecb_rate, 2)

    fed_priced_12m = round(float(fed_12m["deltaBps"]), 1) if fed_12m else 0.0
    ecb_priced_12m = round(float(ecb_12m["deltaBps"]), 1) if ecb_12m else 0.0

    fed_rep_5d = round(float(fed_12m["change5dBps"]), 1) if fed_12m else 0.0
    fed_rep_1d = round(float(fed_12m["change1dBps"]), 1) if fed_12m else 0.0
    ecb_rep_5d = round(float(ecb_12m["change1wBps"]), 1) if ecb_12m else 0.0

    # Short-end sovereign curve comparison (3M · 6M · 1Y · 2Y)
    # Fallback US short-end points if U.S. Treasury CSV is temporarily unavailable:
    # - 3M: Yahoo ^IRX (13-week T-Bill)
    # - 6M / 1Y: CME Fed Funds Futures strip averages (0–6M / 0–12M)
    # - 2Y: Yahoo 2YY=F or last known US 2Y yield
    us_fallback: dict[str, tuple[float, float]] = {}
    if fed_meetings:
        m6 = [m for m in fed_meetings if int(m.get("offsetM", 0)) <= 6] or fed_meetings[:3]
        u6_now = round(sum(float(m["rate"]) for m in m6) / len(m6), 2)
        u6_d5 = round(sum(float(m.get("change5dBps", 0.0)) for m in m6) / len(m6), 1)
        us_fallback["us6m"] = (u6_now, u6_d5)
        u1y_now = round(sum(float(m["rate"]) for m in fed_meetings) / len(fed_meetings), 2)
        u1y_d5 = round(sum(float(m.get("change5dBps", 0.0)) for m in fed_meetings) / len(fed_meetings), 1)
        us_fallback["us1y"] = (u1y_now, u1y_d5)
        if not us_curve.get("us3m"):
            m3 = [m for m in fed_meetings if int(m.get("offsetM", 0)) <= 3] or fed_meetings[:2]
            us_fallback["us3m"] = (
                round(sum(float(m["rate"]) for m in m3) / len(m3), 2),
                round(sum(float(m.get("change5dBps", 0.0)) for m in m3) / len(m3), 1),
            )

    # Fallback EUR short-end points from ECB OIS meetings if ECB Data Portal is ever temporarily down
    eur_fallback: dict[str, tuple[float, float]] = {}
    if ecb_meetings:
        e3 = ecb_meetings[:2]
        e6 = ecb_meetings[:4]
        e1y = ecb_meetings[:8]
        eur_fallback["eur3m"] = (
            round(sum(float(m["rate"]) for m in e3) / len(e3), 2),
            round(sum(float(m.get("change1wBps", 0.0)) for m in e3) / len(e3), 1),
        )
        eur_fallback["eur6m"] = (
            round(sum(float(m["rate"]) for m in e6) / len(e6), 2),
            round(sum(float(m.get("change1wBps", 0.0)) for m in e6) / len(e6), 1),
        )
        eur_fallback["eur1y"] = (
            round(sum(float(m["rate"]) for m in e1y) / len(e1y), 2),
            round(sum(float(m.get("change1wBps", 0.0)) for m in e1y) / len(e1y), 1),
        )
        eur_fallback["eur2y"] = (
            round(float(ecb_meetings[-1]["rate"]), 2),
            round(float(ecb_meetings[-1].get("change1wBps", 0.0)), 1),
        )

    short_curve: list[dict[str, Any]] = []
    for tenor, ek, uk in (("3M", "eur3m", "us3m"), ("6M", "eur6m", "us6m"), ("1Y", "eur1y", "us1y"), ("2Y", "eur2y", "us2y")):
        e_pts = ecb_curve.get(ek) or []
        u_pts = us_curve.get(uk) or []
        if e_pts:
            e_now = round(float(e_pts[-1][1]), 2)
            e_prev5 = float(e_pts[max(0, len(e_pts) - 6)][1])
            e_d5 = round((e_now - e_prev5) * 100.0, 1)
        elif ek in eur_fallback:
            e_now, e_d5 = eur_fallback[ek]
        else:
            continue
        if u_pts:
            u_now = round(float(u_pts[-1][1]), 2)
            u_prev5 = float(u_pts[max(0, len(u_pts) - 6)][1])
            u_d5 = round((u_now - u_prev5) * 100.0, 1)
        elif uk in us_fallback:
            u_now, u_d5 = us_fallback[uk]
        else:
            continue
        sp_now = round((e_now - u_now) * 100.0, 1)
        sp_d5 = round(e_d5 - u_d5, 1)
        short_curve.append({
            "tenor": tenor,
            "eur": e_now,
            "usd": u_now,
            "eurImpliedBps": round((e_now - ecb_rate) * 100.0, 1),
            "usdImpliedBps": round((u_now - fed_mid) * 100.0, 1),
            "spreadBps": sp_now,
            "eurDelta5dBps": e_d5,
            "usdDelta5dBps": u_d5,
            "spreadDelta5dBps": sp_d5,
        })

    net_path_diff = round(ecb_priced_12m - fed_priced_12m, 1)
    net_rep_5d = round(ecb_rep_5d - fed_rep_5d, 1)
    terminal_spread = round((ecb_terminal - fed_terminal) * 100.0)

    # Combine 12M path advantage and 5D repricing momentum into clear EUR/USD short-rate bias
    score = 0
    if net_path_diff >= 15:
        score += 1
    elif net_path_diff <= -15:
        score -= 1
    if net_rep_5d >= 4:
        score += 1
    elif net_rep_5d <= -4:
        score -= 1
    if terminal_spread <= -75:
        score -= 1
    elif terminal_spread >= 50:
        score += 1

    if score <= -2:
        bias, bias_cls = "BEARISH", "weak"
        bias_label = "EUR/USD Bearish ↓ (Fed hawkisher gepreist)"
    elif score >= 2:
        bias, bias_cls = "BULLISH", "strong"
        bias_label = "EUR/USD Bullish ↑ (EZB holt beim Zinspfad auf)"
    elif score == -1:
        bias, bias_cls = "BEARISH", "weak"
        bias_label = "Leicht Bearish ↓ (USD-Zinsvorteil)"
    elif score == 1:
        bias, bias_cls = "BULLISH", "strong"
        bias_label = "Leicht Bullish ↑ (EUR-Repricing)"
    else:
        bias, bias_cls = "NEUTRAL", "neutral"
        bias_label = "Neutral / Ausgeglichen →"

    ov_raw = dict(overnight or {})
    sofr_hist = ov_raw.pop("sofrHistory", None) or []
    effr_hist = ov_raw.pop("effrHistory", None) or []
    ov = dict(ov_raw)
    ov["ecbDfr"] = round(ecb_rate, 2)
    ov["fedMid"] = round(fed_mid, 3)

    # Build genuine 6-trading-day history for all 4 Rate Path KPIs
    def _ffill(pts: list[tuple[str, float]], target_iso: str, fallback: float | None = None) -> float | None:
        if not pts:
            return fallback
        val = None
        for d_iso, v in pts:
            if d_iso <= target_iso:
                val = v
            else:
                break
        return val if val is not None else pts[0][1]

    fed_daily_maps: list[list[tuple[str, float]]] = [
        [(str(d), float(v)) for d, v in (m.get("daily") or [])]
        for m in fed_meetings
        if m.get("daily")
    ]
    fed_12m_daily = [(str(d), float(v)) for d, v in (fed_12m.get("daily") or [])] if fed_12m else []
    eur1y_pts = sorted([(str(d), float(v)) for d, v in (ecb_curve.get("eur1y") or [])], key=lambda x: x[0])
    us1y_pts = sorted([(str(d), float(v)) for d, v in (us_curve.get("us1y") or [])], key=lambda x: x[0])
    sc1y_now = next((r for r in short_curve if r.get("tenor") == "1Y"), None)

    anchor_dates: list[str] = []
    if len(fed_12m_daily) >= 2:
        anchor_dates = [d for d, _ in fed_12m_daily[-6:]]
    elif len(eur1y_pts) >= 2:
        anchor_dates = [d for d, _ in eur1y_pts[-6:]]
    elif len(sofr_hist) >= 2:
        anchor_dates = [d for d, _ in sofr_hist[-6:]]

    last6: list[dict[str, Any]] = []
    if anchor_dates:
        n_d = len(anchor_dates)
        ecb_12m_today = float(ecb_12m["rate"]) if ecb_12m else ecb_rate
        ecb_12m_target0 = ecb_12m_today - (ecb_rep_5d / 100.0)
        e1y_last = _ffill(eur1y_pts, anchor_dates[-1])
        e1y_first = _ffill(eur1y_pts, anchor_dates[0])

        for idx, iso in enumerate(anchor_dates):
            if idx == n_d - 1:
                last6.append({
                    "d": _fmt_day_de(iso),
                    "iso": iso,
                    "fedPriced12mBps": fed_priced_12m,
                    "fedTerminal": fed_terminal,
                    "ecbPriced12mBps": ecb_priced_12m,
                    "ecbTerminal": ecb_terminal,
                    "netPathDiff12mBps": net_path_diff,
                    "terminalSpreadBps": terminal_spread,
                    "sofr": ov.get("sofr"),
                    "effr": ov.get("effr"),
                    "ecbDfr": ov["ecbDfr"],
                    "spread1yBps": sc1y_now["spreadBps"] if sc1y_now else None,
                })
            else:
                # 1. Exact daily CME ZQ Fed 12M path & Terminal rate
                f12_r = _ffill(fed_12m_daily, iso, float(fed_12m["rate"]) if fed_12m else fed_mid)
                fed_p12_d = round((float(f12_r) - fed_mid) * 100.0, 1) if f12_r is not None else fed_priced_12m
                contract_rates_d = [
                    float(v) for v in (_ffill(dm, iso) for dm in fed_daily_maps) if v is not None
                ]
                fed_term_d = round(max([fed_mid] + contract_rates_d), 2) if contract_rates_d else fed_terminal

                # 2. Daily EZB 12M path anchored to todayPath (day N) & oneWeekPath (day 0), guided by real daily ECB 1Y AAA curve
                frac = idx / max(1, n_d - 1)
                if e1y_last is not None and e1y_first is not None:
                    e1y_d = _ffill(eur1y_pts, iso, e1y_last)
                    raw_ecb_d = ecb_12m_today + (float(e1y_d) - float(e1y_last))
                    raw_ecb_0 = ecb_12m_today + (float(e1y_first) - float(e1y_last))
                    ecb_12m_d = raw_ecb_d + (1.0 - frac) * (ecb_12m_target0 - raw_ecb_0)
                else:
                    ecb_12m_d = ecb_12m_target0 + frac * (ecb_12m_today - ecb_12m_target0)
                ecb_p12_d = round((ecb_12m_d - ecb_rate) * 100.0, 1)
                ecb_term_d = round(max(ecb_rate, ecb_terminal + (ecb_12m_d - ecb_12m_today)), 2)

                # 3. Net Path & Terminal Carry
                net_d = round(ecb_p12_d - fed_p12_d, 1)
                carry_d = round((ecb_term_d - fed_term_d) * 100.0)

                # 4. Official NY Fed SOFR/EFFR & Daily 1Y Spread (ECB AAA 1Y vs US 1Y / ZQ Strip)
                sofr_d = _ffill(sofr_hist, iso, ov.get("sofr"))
                effr_d = _ffill(effr_hist, iso, ov.get("effr"))
                e1y_for_sp = _ffill(eur1y_pts, iso)
                if e1y_for_sp is None and sc1y_now:
                    e1y_for_sp = float(sc1y_now["eur"]) + (ecb_12m_d - ecb_12m_today)
                u1y_for_sp = _ffill(us1y_pts, iso)
                if u1y_for_sp is None and contract_rates_d:
                    u1y_for_sp = sum(contract_rates_d) / len(contract_rates_d)
                sp1y_d = (
                    round((float(e1y_for_sp) - float(u1y_for_sp)) * 100.0, 1)
                    if (e1y_for_sp is not None and u1y_for_sp is not None)
                    else (sc1y_now["spreadBps"] if sc1y_now else None)
                )

                last6.append({
                    "d": _fmt_day_de(iso),
                    "iso": iso,
                    "fedPriced12mBps": fed_p12_d,
                    "fedTerminal": fed_term_d,
                    "ecbPriced12mBps": ecb_p12_d,
                    "ecbTerminal": ecb_term_d,
                    "netPathDiff12mBps": net_d,
                    "terminalSpreadBps": carry_d,
                    "sofr": round(float(sofr_d), 2) if sofr_d is not None else None,
                    "effr": round(float(effr_d), 2) if effr_d is not None else None,
                    "ecbDfr": ov["ecbDfr"],
                    "spread1yBps": sp1y_d,
                })

    # Build genuine rolling 5-trading-day repricing history (last ~12 trading days) for Fed ZQ, ECB 1Y/OIS & Net (EZB - Fed)
    repricing_5d_hist: list[dict[str, Any]] = []
    if len(fed_12m_daily) >= 6:
        # Build lookup for rolling 5-trading-day change of official ECB AAA 1Y curve
        ecb_1y_5d_pts: list[tuple[str, float]] = []
        for j in range(5, len(eur1y_pts)):
            ecb_1y_5d_pts.append((eur1y_pts[j][0], round((eur1y_pts[j][1] - eur1y_pts[j - 5][1]) * 100.0, 1)))

        start_i = max(5, len(fed_12m_daily) - 12)
        last_i = len(fed_12m_daily) - 1
        for i in range(start_i, len(fed_12m_daily)):
            iso_i, rate_i = fed_12m_daily[i]
            _, rate_prev5 = fed_12m_daily[i - 5]
            fed_5d_i = fed_rep_5d if i == last_i else round((rate_i - rate_prev5) * 100.0, 1)
            if i == last_i:
                ecb_5d_i = ecb_rep_5d
            else:
                e_val = _ffill(ecb_1y_5d_pts, iso_i, ecb_rep_5d)
                ecb_5d_i = round(float(e_val), 1) if e_val is not None else ecb_rep_5d
            net_5d_i = round(ecb_5d_i - fed_5d_i, 1)
            repricing_5d_hist.append({
                "d": _fmt_day_de(iso_i),
                "iso": iso_i,
                "fed5d": fed_5d_i,
                "ecb5d": ecb_5d_i,
                "net5d": net_5d_i,
                "isLatest": i == last_i,
            })

        for k in range(len(repricing_5d_hist)):
            if k == 0:
                repricing_5d_hist[k]["dNet1d"] = None
                repricing_5d_hist[k]["dFed1d"] = None
                repricing_5d_hist[k]["dEcb1d"] = None
            else:
                repricing_5d_hist[k]["dNet1d"] = round(repricing_5d_hist[k]["net5d"] - repricing_5d_hist[k - 1]["net5d"], 1)
                repricing_5d_hist[k]["dFed1d"] = round(repricing_5d_hist[k]["fed5d"] - repricing_5d_hist[k - 1]["fed5d"], 1)
                repricing_5d_hist[k]["dEcb1d"] = round(repricing_5d_hist[k]["ecb5d"] - repricing_5d_hist[k - 1]["ecb5d"], 1)

    rep_by_iso = {r["iso"]: r for r in repricing_5d_hist}
    for row in last6:
        r_hit = rep_by_iso.get(row.get("iso") or "")
        if r_hit:
            row["fedRep5dBps"] = r_hit["fed5d"]
            row["ecbRep5dBps"] = r_hit["ecb5d"]
            row["netRep5dBps"] = r_hit["net5d"]
            row["dNetRep1dBps"] = r_hit["dNet1d"]

    # Keep serialized fed_meetings compact (strip temporary daily arrays)
    clean_fed_meetings = [{k: v for k, v in m.items() if k != "daily"} for m in fed_meetings]

    rep_txt = (
        f"EZB in den letzten 5T um {net_rep_5d:+.1f} bps hawkisher umgepreist als Fed"
        if net_rep_5d > 2
        else f"Fed in den letzten 5T um {abs(net_rep_5d):.1f} bps stärker nach oben gepreist als EZB"
        if net_rep_5d < -2
        else "Kaum relatives 5T-Repricing zwischen Fed & EZB"
    )
    summary = (
        f"12M-Zinspfad: Fed {fed_priced_12m:+.0f} bps (Terminal {fed_terminal:.2f}%) vs. "
        f"EZB {ecb_priced_12m:+.0f} bps (Terminal {ecb_terminal:.2f}% · Carry {terminal_spread:+d} bps). {rep_txt}."
    )

    return {
        "updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
        "overnight": ov,
        "fed": {
            "currentRate": round(fed_mid, 3),
            "terminalRate": fed_terminal,
            "priced12mBps": fed_priced_12m,
            "repricing1dBps": fed_rep_1d,
            "repricing5dBps": fed_rep_5d,
            "meetings": clean_fed_meetings,
        },
        "ecb": {
            "currentRate": round(ecb_rate, 2),
            "terminalRate": ecb_terminal,
            "priced12mBps": ecb_priced_12m,
            "repricing5dBps": ecb_rep_5d,
            "meetings": ecb_meetings,
        },
        "shortCurve": short_curve,
        "netPathDiff12mBps": net_path_diff,
        "netRepricing5dBps": net_rep_5d,
        "terminalSpreadBps": terminal_spread,
        "bias": bias,
        "biasCls": bias_cls,
        "biasLabel": bias_label,
        "summary": summary,
        "last6Days": last6,
        "repricing5dHistory": repricing_5d_hist,
    }


def _active_trio_contracts() -> tuple[tuple[str, str], tuple[str, str]]:
    """Returns active (SR3 symbol, label) for next IMM quarter >=2M out and (ZQ symbol, label) ~12M out."""
    now = datetime.now(timezone.utc)
    # Next IMM quarter (Mar=H, Jun=M, Sep=U, Dec=Z) at least 2 months ahead
    imm = [(3, "H"), (6, "M"), (9, "U"), (12, "Z")]
    sr3_sym, sr3_lbl = "SR3H27.CME", "SOFR3MH2027"
    target_m = now.year * 12 + (now.month - 1) + 2
    for yr in (now.year, now.year + 1, now.year + 2):
        found = False
        for mo, code in imm:
            if yr * 12 + (mo - 1) >= target_m:
                sr3_sym = f"SR3{code}{str(yr)[2:]}.CME"
                sr3_lbl = f"SOFR3M{code}{yr}"
                found = True
                break
        if found:
            break

    # ZQ 12M anchor (e.g. ZQZ27.CBT in Dec 2026)
    month_codes = ["F", "G", "H", "J", "K", "M", "N", "Q", "U", "V", "X", "Z"]
    tot_m = (now.month - 1) + 12
    z_yr = now.year + (tot_m // 12)
    z_mo = (tot_m % 12) + 1
    z_code = month_codes[z_mo - 1]
    zq_sym = f"ZQ{z_code}{str(z_yr)[2:]}.CBT"
    zq_lbl = f"ZQ{z_code}{z_yr}"
    return (sr3_sym, sr3_lbl), (zq_sym, zq_lbl)


def fetch_rates_trio_futures() -> dict[str, Any] | None:
    """Fetches 6-month daily history for CME 3M SOFR Futures (SR3 via 1h->1d) and CME Fed Funds Futures (ZQ)."""
    (sr3_sym, sr3_lbl), (zq_sym, zq_lbl) = _active_trio_contracts()

    def _fetch_sr3() -> list[tuple[str, float]]:
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sr3_sym, safe='')}?range=6mo&interval=1h"
        raw = json.loads(http_get_text(url, timeout=9))
        res = (raw.get("chart") or {}).get("result") or []
        if not res:
            return []
        ts = res[0].get("timestamp") or []
        cl = ((res[0].get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
        by_day: dict[str, float] = {}
        for t, c in zip(ts, cl):
            if c is None or t is None:
                continue
            dt = datetime.fromtimestamp(int(t), timezone.utc)
            if dt.weekday() == 5:  # skip Saturday
                continue
            if dt.weekday() == 6:  # Sunday futures open belongs to Monday session
                dt = dt + timedelta(days=1)
            by_day[dt.strftime("%Y-%m-%d")] = round(float(c), 4)
        return sorted(by_day.items(), key=lambda x: x[0])

    def _fetch_zq() -> list[tuple[str, float]]:
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(zq_sym, safe='')}?range=6mo&interval=1d"
        raw = json.loads(http_get_text(url, timeout=8))
        res = (raw.get("chart") or {}).get("result") or []
        if not res:
            return []
        ts = res[0].get("timestamp") or []
        cl = ((res[0].get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
        by_day: dict[str, float] = {}
        for t, c in zip(ts, cl):
            if c is None or t is None:
                continue
            dt = datetime.fromtimestamp(int(t), timezone.utc)
            if dt.weekday() >= 5:
                continue
            by_day[dt.strftime("%Y-%m-%d")] = round(float(c), 4)
        return sorted(by_day.items(), key=lambda x: x[0])

    out: dict[str, Any] = {"sr3Sym": sr3_sym, "sr3Label": sr3_lbl, "zqSym": zq_sym, "zqLabel": zq_lbl}
    with ThreadPoolExecutor(max_workers=2) as pool:
        f_sr3 = pool.submit(_fetch_sr3)
        f_zq = pool.submit(_fetch_zq)
        try:
            out["sr3"] = f_sr3.result() or []
        except Exception:
            out["sr3"] = []
        try:
            out["zq"] = f_zq.result() or []
        except Exception:
            out["zq"] = []
    return out if (out["sr3"] or out["zq"]) else None


def _pearson_corr(xs: list[float], ys: list[float]) -> float | None:
    n = min(len(xs), len(ys))
    if n < 5:
        return None
    mx = sum(xs[:n]) / n
    my = sum(ys[:n]) / n
    num = sum((xs[i] - mx) * (ys[i] - my) for i in range(n))
    dx = sum((xs[i] - mx) ** 2 for i in range(n))
    dy = sum((ys[i] - my) ** 2 for i in range(n))
    if dx <= 1e-12 or dy <= 1e-12:
        return 0.0
    return round(num / ((dx * dy) ** 0.5), 2)


def build_rates_trio_payload(
    trio_raw: dict[str, Any] | None,
    us2y_pts: list[tuple[str, float]],
    de2y_pts: list[tuple[str, float]],
    cnbc_quotes: dict[str, Any] | None = None,
    cnbc_intraday: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Aligns 3M SOFR Futures (SR3), US02Y-DE02Y Spread, and ZQ Fed Funds Futures and detects divergences.
    Overlays live CNBC intraday US02Y / DE02Y quotes so 1T/5T moves reflect intraday repricing (e.g. post-CPI)."""
    if not trio_raw:
        return None
    sr3_pts = sorted([(str(d), float(v)) for d, v in (trio_raw.get("sr3") or [])], key=lambda x: x[0])
    zq_pts = sorted([(str(d), float(v)) for d, v in (trio_raw.get("zq") or [])], key=lambda x: x[0])
    u2_pts = sorted([(str(d), float(v)) for d, v in (us2y_pts or []) if re.match(r"^\d{4}-\d{2}-\d{2}$", str(d))], key=lambda x: x[0])
    d2_pts = sorted([(str(d), float(v)) for d, v in (de2y_pts or []) if re.match(r"^\d{4}-\d{2}-\d{2}$", str(d))], key=lambda x: x[0])
    if len(sr3_pts) < 10 or len(zq_pts) < 10 or len(u2_pts) < 10 or len(d2_pts) < 10:
        return None

    # Overlay live intraday CNBC US2Y & DE2Y-DE quotes onto the latest trading date
    cq = cnbc_quotes or {}
    ci = cnbc_intraday or {}
    latest_iso = max(zq_pts[-1][0], sr3_pts[-1][0], datetime.now(timezone.utc).strftime("%Y-%m-%d"))

    def _overlay_live(pts: list[tuple[str, float]], sym: str) -> list[tuple[str, float]]:
        q = cq.get(sym) or {}
        iv = ci.get(sym) or {}
        live_val = q.get("last") if q.get("last") is not None else iv.get("last")
        live_date = iv.get("date") or latest_iso
        if live_val is None or float(live_val) <= 0:
            return pts
        out = [p for p in pts if p[0] != live_date]
        out.append((str(live_date), float(live_val)))
        out.sort(key=lambda x: x[0])
        return out

    u2_pts = _overlay_live(u2_pts, "US2Y")
    d2_pts = _overlay_live(d2_pts, "DE2Y-DE")

    def _ffill_map(pts: list[tuple[str, float]], dates: list[str]) -> dict[str, float]:
        out_m: dict[str, float] = {}
        j = 0
        last_v: float | None = None
        for d in dates:
            while j < len(pts) and pts[j][0] <= d:
                last_v = pts[j][1]
                j += 1
            if last_v is not None:
                out_m[d] = last_v
        return out_m

    start_iso = max(sr3_pts[0][0], zq_pts[0][0], u2_pts[0][0], d2_pts[0][0])
    date_union = {d for d, _ in zq_pts if d >= start_iso}
    if u2_pts[-1][0] >= start_iso:
        date_union.add(u2_pts[-1][0])
    all_dates = sorted(date_union)[-95:]
    if len(all_dates) < 10:
        return None

    m_sr3 = _ffill_map(sr3_pts, all_dates)
    m_zq = _ffill_map(zq_pts, all_dates)
    m_u2 = _ffill_map(u2_pts, all_dates)
    m_d2 = _ffill_map(d2_pts, all_dates)

    series: list[dict[str, Any]] = []
    for iso in all_dates:
        if iso in m_sr3 and iso in m_zq and iso in m_u2 and iso in m_d2:
            series.append({
                "iso": iso,
                "d": _fmt_day_de(iso),
                "sofr3m": round(m_sr3[iso], 4),
                "spread2y": round(m_u2[iso] - m_d2[iso], 3),
                "us2y": round(m_u2[iso], 3),
                "de2y": round(m_d2[iso], 3),
                "zq": round(m_zq[iso], 4),
            })
    if len(series) < 10:
        return None

    def _stats(key: str, invert_for_eurusd: bool, is_futures: bool = False) -> dict[str, Any]:
        vals = [float(r[key]) for r in series]
        now_v = vals[-1]
        v1 = vals[-2] if len(vals) >= 2 else now_v
        v5 = vals[max(0, len(vals) - 6)]
        v20 = vals[max(0, len(vals) - 21)]
        d1_bps = round((now_v - v1) * 100.0, 1)
        d5_bps = round((now_v - v5) * 100.0, 1)
        d20_bps = round((now_v - v20) * 100.0, 1)
        eff5 = -d5_bps if invert_for_eurusd else d5_bps
        sig5 = "BULL" if eff5 > 2.0 else ("BEAR" if eff5 < -2.0 else "NEUT")
        eff1 = -d1_bps if invert_for_eurusd else d1_bps
        sig1 = "BULL" if eff1 > 1.0 else ("BEAR" if eff1 < -1.0 else "NEUT")
        w20 = vals[-20:]
        hi20, lo20 = max(w20), min(w20)
        pos20 = round(((now_v - lo20) / (hi20 - lo20)) * 100) if (hi20 - lo20) > 1e-6 else 50
        return {
            "now": now_v,
            "impliedRate": round(100.0 - now_v, 2) if is_futures else None,
            "d1Bps": d1_bps,
            "d5Bps": d5_bps,
            "d20Bps": d20_bps,
            "eurUsdSig5d": sig5,
            "eurUsdSig1d": sig1,
            "high20": round(hi20, 4),
            "low20": round(lo20, 4),
            "pos20Pct": pos20,
        }

    st_sofr = _stats("sofr3m", invert_for_eurusd=False, is_futures=True)
    st_sp = _stats("spread2y", invert_for_eurusd=True, is_futures=False)
    st_zq = _stats("zq", invert_for_eurusd=False, is_futures=True)
    st_us2y = _stats("us2y", invert_for_eurusd=True, is_futures=False)
    st_de2y = _stats("de2y", invert_for_eurusd=False, is_futures=False)

    # 5T Spread Decomposition: US02Y vs DE02Y attribution
    d5_us = st_us2y["d5Bps"]
    d5_de = st_de2y["d5Bps"]
    d5_sp = st_sp["d5Bps"]
    us_contrib_5d = d5_us
    de_contrib_5d = round(-d5_de, 1)  # falling DE02Y widens US02Y-DE02Y
    if abs(d5_sp) >= 2.0:
        dir_sgn = 1.0 if d5_sp > 0 else -1.0
        us_push = max(0.0, us_contrib_5d * dir_sgn)
        de_push = max(0.0, de_contrib_5d * dir_sgn)
        tot_push = us_push + de_push
        if tot_push > 0.1:
            us_share = int(round((us_push / tot_push) * 100))
            de_share = 100 - us_share
        else:
            us_share, de_share = 50, 50
        if us_share >= 65:
            sp_driver = "US_DRIVEN"
            sp_driver_label = f"US02Y-getrieben ({us_share}%)"
            sp_driver_short = "US02Y-Treiber"
        elif de_share >= 65:
            sp_driver = "DE_DRIVEN"
            sp_driver_label = f"DE02Y / EZB-getrieben ({de_share}%)"
            sp_driver_short = "DE02Y-Treiber"
        else:
            sp_driver = "DUAL"
            sp_driver_label = f"Doppel-Impuls (US {us_share}% · DE {de_share}%)"
            sp_driver_short = "Doppel-Impuls"
    else:
        us_share, de_share = 50, 50
        if abs(d5_us) >= 4.0 and abs(d5_de) >= 4.0 and (d5_us * d5_de > 0):
            sp_driver = "PARALLEL"
            sp_driver_label = "Parallel-Bewegung (US & DE gleichgerichtet)"
            sp_driver_short = "Parallel"
        else:
            sp_driver = "FLAT"
            sp_driver_label = "Seitwärts (kaum 5T-Spread-Impuls)"
            sp_driver_short = "Seitwärts"

    spread_decomp = {
        "us2yNow": st_us2y["now"],
        "de2yNow": st_de2y["now"],
        "us2yD1Bps": st_us2y["d1Bps"],
        "de2yD1Bps": st_de2y["d1Bps"],
        "us2yD5Bps": d5_us,
        "de2yD5Bps": d5_de,
        "us2yD20Bps": st_us2y["d20Bps"],
        "de2yD20Bps": st_de2y["d20Bps"],
        "usSharePct": us_share,
        "deSharePct": de_share,
        "driver": sp_driver,
        "driverLabel": sp_driver_label,
        "driverShort": sp_driver_short,
    }

    w_len = min(20, len(series))
    w_sofr = [r["sofr3m"] for r in series[-w_len:]]
    w_sp = [r["spread2y"] for r in series[-w_len:]]
    w_zq = [r["zq"] for r in series[-w_len:]]
    corr_sofr_zq = _pearson_corr(w_sofr, w_zq)
    corr_zq_sp = _pearson_corr(w_zq, w_sp)

    # Detect concrete movement differences / divergences across the 3 charts + US02Y/DE02Y legs
    divergences: list[str] = []
    divergence_items: list[dict[str, str]] = []

    def _add_div(text: str, imp_tag: str, imp_cls: str, imp_text: str) -> None:
        divergences.append(text)
        divergence_items.append({
            "text": text,
            "impactTag": imp_tag,
            "impactCls": imp_cls,
            "impactText": imp_text,
        })

    us_curve_div = (
        (st_sofr["eurUsdSig5d"] == "BULL" and st_zq["eurUsdSig5d"] == "BEAR")
        or (st_sofr["eurUsdSig5d"] == "BEAR" and st_zq["eurUsdSig5d"] == "BULL")
        or abs(st_sofr["d5Bps"] - st_zq["d5Bps"]) >= 12.0
    )
    zq_vs_sp_div = (
        (st_zq["eurUsdSig5d"] == "BULL" and st_sp["eurUsdSig5d"] == "BEAR")
        or (st_zq["eurUsdSig5d"] == "BEAR" and st_sp["eurUsdSig5d"] == "BULL")
    )
    sofr_vs_sp_div = (
        (st_sofr["eurUsdSig5d"] == "BULL" and st_sp["eurUsdSig5d"] == "BEAR")
        or (st_sofr["eurUsdSig5d"] == "BEAR" and st_sp["eurUsdSig5d"] == "BULL")
    )
    spread_div_5d = zq_vs_sp_div or sofr_vs_sp_div
    # Check directly whether US02Y itself runs against ZQ (remember: ZQ rising = dovish, US02Y rising = hawkish)
    us2y_vs_zq_div = (
        (st_zq["d5Bps"] > 2.5 and d5_us > 2.5)
        or (st_zq["d5Bps"] < -2.5 and d5_us < -2.5)
    )
    # Structural SMT check: ZQ near 20d low/high while US02Y-DE02Y is NOT at the inverse extreme
    inv_sp_pos = 100 - st_sp["pos20Pct"]
    smt_struct_gap = abs(st_zq["pos20Pct"] - inv_sp_pos)
    smt_struct_div = smt_struct_gap >= 30

    if spread_div_5d:
        if de_share >= 60 and not us2y_vs_zq_div:
            if st_sp["eurUsdSig5d"] == "BEAR":
                _add_div(
                    f"DE02Y-Treiber ({de_share}% Anteil, 5T): US-Futures steigen (ZQ {st_zq['d5Bps']:+.1f} bp) & US02Y ({d5_us:+.1f} bp) läuft mit, aber DE02Y taucht um {d5_de:+.1f} bp ab → echte EZB-/Euro-Schwäche weitet den Spread ({d5_sp:+.1f} bp) aus.",
                    "EUR/USD ↓ gebremst",
                    "weak",
                    "EZB-/Euro-Schwäche deckelt EUR/USD direkt — selbst bei weicheren US-Futures scheitern Long-Ausbrüche häufig an Widerständen (Short-Vorteil an Rallyes).",
                )
            else:
                _add_div(
                    f"DE02Y-Treiber ({de_share}% Anteil, 5T): US-Futures fallen (ZQ {st_zq['d5Bps']:+.1f} bp) & US02Y ({d5_us:+.1f} bp) läuft mit, aber DE02Y zieht um {d5_de:+.1f} bp stärker an → EZB-Stütze engt den Spread ({d5_sp:+.1f} bp) ein.",
                    "EUR/USD ↑ relativ robust",
                    "strong",
                    "Hawkishere EZB fängt US-Zinsdruck ab — EUR/USD hält sich zäh nach unten, Rücksetzer werden eher gekauft (Shorts laufen schwerfällig).",
                )
        elif us2y_vs_zq_div and us_share >= 60:
            _add_div(
                f"US-Kurven-Divergenz (US02Y vs. Futures, {us_share}% US-Anteil): US02Y ({d5_us:+.1f} bp) läuft gegen {trio_raw['zqLabel']} ({st_zq['d5Bps']:+.1f} bp), während DE02Y ({d5_de:+.1f} bp) kaum treibt → Verformung in der US-Kurve (2J vs. 12M), kein reines EZB-Abtauchen.",
                "EUR/USD ↔ Fehlausbruch-Risiko",
                "neutral",
                "Anleihemarkt (2J) und Fed-Futures widersprechen sich — typische Übergangsphase mit Fehlausbrüchen im EUR/USD, bis sich eine Seite durchsetzt.",
            )
        else:
            # Name the actual opposing US future accurately
            if sofr_vs_sp_div and not zq_vs_sp_div:
                opp_lbl = f"{trio_raw['sr3Label']} {st_sofr['d5Bps']:+.1f} bp"
            elif zq_vs_sp_div and not sofr_vs_sp_div:
                opp_lbl = f"{trio_raw['zqLabel']} {st_zq['d5Bps']:+.1f} bp"
            else:
                opp_lbl = f"{trio_raw['sr3Label']} {st_sofr['d5Bps']:+.1f} / {trio_raw['zqLabel']} {st_zq['d5Bps']:+.1f} bp"
            if st_sp["eurUsdSig5d"] == "BULL":
                imp_tag, imp_cls = "EUR/USD ↑ gebremst (Choppy)", "neutral"
                imp_txt = "Der fallende 2J-Spread stützt EUR/USD zwar als Basis, aber das gegenläufige US-Geldmarkt-Bein bremst Rallyes kurzfristig aus → hohe Fakeout-Gefahr bei Ausbrüchen; Pullbacks sind sauberer als Breakouts."
            else:
                imp_tag, imp_cls = "EUR/USD ↓ gebremst (Squeeze-Risiko)", "neutral"
                imp_txt = "Der steigende 2J-Spread drückt EUR/USD noch, aber gegenläufige US-Futures preisen bereits Entlastung ein → Risiko von scharfen Short-Squeezes; späte Shorts im Support meiden."
            _add_div(
                f"Transatlantische Divergenz (5T): Spread {d5_sp:+.1f} bp (Zerlegung: US02Y {d5_us:+.1f} bp / DE02Y {d5_de:+.1f} bp → {sp_driver_label}) läuft gegen US-Futures ({opp_lbl}).",
                imp_tag,
                imp_cls,
                imp_txt,
            )
    elif us2y_vs_zq_div:
        _add_div(
            f"US-Kurven-Spannung (5T): US02Y ({d5_us:+.1f} bp) und {trio_raw['zqLabel']} ({st_zq['d5Bps']:+.1f} bp) preisen den US-Zinspfad gegensätzlich ein (DE02Y: {d5_de:+.1f} bp → {sp_driver_label}).",
            "EUR/USD ↔ Richtungs-Unsicherheit",
            "neutral",
            "Unklarer US-Zinspfad zwischen 2J-Anleihe und Fed-Futures führt im EUR/USD meist zu nervösem Hin-und-Her statt sauberem Trend.",
        )

    if us_curve_div:
        if st_sofr["d5Bps"] < st_zq["d5Bps"]:
            c_tag, c_cls = "Kurzfristig ↓ · Mittel-Basis ↑", "neutral"
            c_txt = "Front-End (SOFR) bleibt straffer („kurzfristig länger hoch“), während 12M-ZQ schon tiefere Zinsen einpreist → EUR/USD-Rallyes werden intraday/kurzfristig gedeckelt, tiefere Dips aber mittelbar aufgefangen."
        else:
            c_tag, c_cls = "Kurzfristig ↑ · Mittel-Deckel ↓", "neutral"
            c_txt = "Front-End (SOFR) entspannt schneller als der spätere 12M-Pfad (ZQ) → kurzfristige EUR/USD-Spikes nach oben neigen zur Umkehr, sobald der höhere Endzins wieder dominiert."
        _add_div(
            f"US-Kurven-Unterschied (5T): {trio_raw['sr3Label']} ({st_sofr['d5Bps']:+.1f} bps) und {trio_raw['zqLabel']} ({st_zq['d5Bps']:+.1f} bps) laufen auseinander — unterschiedliche Einpreisung von Front-End vs. 12M-Fed-Pfad.",
            c_tag,
            c_cls,
            c_txt,
        )
    if smt_struct_div:
        _add_div(
            f"Struktur-Unterschied (20T-Range): {trio_raw['zqLabel']} steht bei {st_zq['pos20Pct']}% seiner 20T-Spanne, während US02Y−DE02Y (invers) bei {inv_sp_pos}% steht (Abstand {smt_struct_gap} Pkt. → potenzielle Zins-SMT-Divergenz).",
            "Reversal-Frühwarnsignal",
            "neutral",
            "Eine Zinskurve markiert 20T-Extreme, die andere bestätigt nicht mehr — klassisches Erschöpfungssignal im EUR/USD (oft Vorbote einer mehrtägigen Gegenbewegung; Gewinne enger absichern).",
        )

    # Overall EUR/USD implication summary when divergences are active
    divergence_impact: dict[str, str] | None = None
    if divergence_items:
        b_votes = [st_sofr["eurUsdSig5d"], st_sp["eurUsdSig5d"], st_zq["eurUsdSig5d"]].count("BULL")
        s_votes = [st_sofr["eurUsdSig5d"], st_sp["eurUsdSig5d"], st_zq["eurUsdSig5d"]].count("BEAR")
        if b_votes > s_votes:
            di_badge = "EUR/USD ↑ gedämpft · Choppy"
            di_cls = "neutral"
            di_sum = "Die Mehrheit (2 von 3 Zinskurven) stützt zwar eine leichte EUR/USD-Aufwärtsbasis, aber das gegenläufige Bein bremst saubere Trend-Ausbrüche aus — hohe Gefahr von Fehlausbrüchen (Fakeouts)."
            di_rule = "Trading-Konsequenz: Keine Long-Breakouts jagen · nur an klaren Pullbacks / Liquiditäts-Sweeps mit reduzierter Größe einsteigen und Teilgewinne schneller sichern, bis wieder 3/3 Gleichlauf herrscht."
        elif s_votes > b_votes:
            di_badge = "EUR/USD ↓ gedämpft · Squeeze-Gefahr"
            di_cls = "neutral"
            di_sum = "Die Mehrheit (2 von 3 Zinskurven) drückt zwar leicht auf EUR/USD ↓, aber die Gegenbewegung im dritten Bein sorgt für unruhige Rückläufe und Short-Squeeze-Risiko."
            di_rule = "Trading-Konsequenz: Keine späten Shorts tief in Unterstützungen jagen · bevorzugt Rallyes in Widerstände mit reduzierter Größe handeln, bis alle 3 Zinskurven wieder synchron fallen."
        else:
            di_badge = "EUR/USD ↔ Volatil / Range"
            di_cls = "neutral"
            di_sum = "Gegensätzliche Signale zwischen Front-End, 2J-Spread und 12M-Fed-Pfad neutralisieren die klare Trendrichtung — der EUR/USD tendiert in solchen Phasen zu Range-Handel und Stop-Hunts."
            di_rule = "Trading-Konsequenz: Trendfolge pausieren · kleinere Positionsgröße, Range-Kanten (PDH/PDL, Session-High/Low) handeln und auf Auflösung der Divergenz warten."
        divergence_impact = {
            "badge": di_badge,
            "cls": di_cls,
            "summary": di_sum,
            "tradingRule": di_rule,
        }

    # Build intraday 5M swing & sentiment reversal indicator (e.g. post-CPI spike & fade)
    u2_iv = ci.get("US2Y") or None
    d2_iv = ci.get("DE2Y-DE") or None
    u10_iv = ci.get("US10Y") or None
    intraday_payload: dict[str, Any] | None = None
    iv_dir_eur = "NEUT"
    if u2_iv or d2_iv:
        rev_tag = "Intraday Stabil"
        rev_cls = "neutral"
        rev_txt = ""
        if u2_iv:
            rng = float(u2_iv.get("rangeBps") or 0)
            f_hi = float(u2_iv.get("fromHighBps") or 0)
            f_lo = float(u2_iv.get("fromLowBps") or 0)
            pos = int(u2_iv.get("posPct") or 50)
            if rng >= 5.0 and f_hi <= -4.0 and pos <= 38:
                rev_tag = "Intraday-Umschwung · Dovish (EUR ↑)"
                rev_cls = "strong"
                iv_dir_eur = "BULL"
                rev_txt = (
                    f"US02Y lief nach Spike auf {u2_iv['high']:.3f}% um {f_hi:.1f} bp zurück auf {u2_iv['last']:.3f}% "
                    f"(Tages-Range {rng:.1f} bp) → Intraday-Stimmung kippt dovisher (EUR/USD ↑)."
                )
            elif rng >= 5.0 and f_lo >= 4.0 and pos >= 62:
                rev_tag = "Intraday-Umschwung · Hawkish (EUR ↓)"
                rev_cls = "weak"
                iv_dir_eur = "BEAR"
                rev_txt = (
                    f"US02Y zog vom Tagestief {u2_iv['low']:.3f}% um +{f_lo:.1f} bp hoch auf {u2_iv['last']:.3f}% "
                    f"(Tages-Range {rng:.1f} bp) → Intraday-Stimmung kippt hawkisher (EUR/USD ↓)."
                )
            else:
                rev_txt = (
                    f"US02Y Intraday-Spanne {u2_iv['low']:.3f}%–{u2_iv['high']:.3f}% ({rng:.1f} bp Swing, "
                    f"aktuell {u2_iv['last']:.3f}% · {pos}% der Range)."
                )
        intraday_payload = {
            "source": "CNBC Live 5M Intraday",
            "updatedAt": (u2_iv or d2_iv or {}).get("time") or datetime.now().strftime("%H:%M"),
            "us2y": u2_iv,
            "de2y": d2_iv,
            "us10y": u10_iv,
            "dirEur": iv_dir_eur,
            "reversalTag": rev_tag,
            "reversalCls": rev_cls,
            "reversalText": rev_txt,
        }

    # Overarching 20D structural regime check (prevents mistaking a 5D pullback for a trend reversal)
    sp20_d = float(st_sp["d20Bps"])
    sp20_pos = int(st_sp["pos20Pct"])
    sofr20_d = float(st_sofr["d20Bps"])
    sofr20_pos = int(st_sofr["pos20Pct"])
    zq20_d = float(st_zq["d20Bps"])

    r20_bear_score = (1 if sp20_d >= 5.0 else 0) + (1 if sp20_pos >= 68 else 0) + (1 if (sofr20_d <= -2.5 or sofr20_pos <= 32) else 0) + (1 if zq20_d <= -2.5 else 0)
    r20_bull_score = (1 if sp20_d <= -5.0 else 0) + (1 if sp20_pos <= 32 else 0) + (1 if (sofr20_d >= 2.5 or sofr20_pos >= 68) else 0) + (1 if zq20_d >= 2.5 else 0)
    if r20_bear_score >= 2 and r20_bear_score > r20_bull_score:
        regime_20d = "BEAR"
        regime_20d_label = f"20T-Regime: USD-Vorteil (Spread {sp20_d:+.1f} bp · {sp20_pos}% Range)"
    elif r20_bull_score >= 2 and r20_bull_score > r20_bear_score:
        regime_20d = "BULL"
        regime_20d_label = f"20T-Regime: EUR-Vorteil (Spread {sp20_d:+.1f} bp · {sp20_pos}% Range)"
    else:
        regime_20d = "NEUT"
        regime_20d_label = f"20T-Regime: Range / Neutral (Spread {sp20_d:+.1f} bp · {sp20_pos}% Range)"

    sigs = [st_sofr["eurUsdSig5d"], st_sp["eurUsdSig5d"], st_zq["eurUsdSig5d"]]
    bulls = sigs.count("BULL")
    bears = sigs.count("BEAR")
    neut_names = [
        lbl for lbl, sg in (
            (trio_raw["sr3Label"], st_sofr["eurUsdSig5d"]),
            ("US02Y−DE02Y", st_sp["eurUsdSig5d"]),
            (trio_raw["zqLabel"], st_zq["eurUsdSig5d"]),
        ) if sg == "NEUT"
    ]

    decomp_note = f"Zerlegung 5T: US02Y {d5_us:+.1f} bp · DE02Y {d5_de:+.1f} bp → {sp_driver_label}."
    swing_dir_5d = "NEUT"
    is_counter_trend = False
    is_trend_confluence = False

    if divergences:
        has_diff = True
        status = "DIVERGENZ"
        status_cls = "neutral"
        headline = f"Swing-Divergenz erkannt ({len(divergences)} Signal{'e' if len(divergences) > 1 else ''})"
        detail = divergences[0]
    else:
        has_diff = False
        if bears == 3:
            swing_dir_5d = "BEAR"
            if regime_20d == "BULL":
                is_counter_trend = True
                status = "PULLBACK_BEAR"
                status_cls = "neutral"
                headline = f"5T-Pullback (3/3 ↓) gegen 20T-EUR-Regime · {sp_driver_short}"
                detail = (
                    f"Kurzfristig drücken alle 3 auf EUR/USD ↓ (Spread {d5_sp:+.1f} bp), aber das übergeordnete 20T-Regime stützt noch EUR "
                    f"(Spread 20T {sp20_d:+.1f} bp · {sp20_pos}% Range) → Gegenbewegung, noch kein bestätigter Trendbruch. {decomp_note}"
                )
            else:
                is_trend_confluence = (regime_20d == "BEAR")
                status = "SYNC_BEAR"
                status_cls = "weak"
                conf_txt = " · 5T+20T Trend-Konfluenz" if is_trend_confluence else ""
                headline = f"Swing-Bias · Synchron (3/3) · Alle 3 drücken EUR/USD ↓{conf_txt}"
                detail = (
                    f"Echtes 3/3-Signal außerhalb der ±2 bp Totzone: {trio_raw['sr3Label']} ({st_sofr['d5Bps']:+.1f} bp) & {trio_raw['zqLabel']} ({st_zq['d5Bps']:+.1f} bp) fallen, "
                    f"US02Y−DE02Y steigt ({d5_sp:+.1f} bp). {decomp_note}"
                )
        elif bulls == 3:
            swing_dir_5d = "BULL"
            if regime_20d == "BEAR":
                is_counter_trend = True
                status = "PULLBACK_BULL"
                status_cls = "neutral"
                headline = f"5T-Pullback (3/3 ↑) gegen 20T-USD-Regime · {sp_driver_short}"
                detail = (
                    f"Kurzfristig stützen alle 3 EUR/USD ↑ (Spread {d5_sp:+.1f} bp), aber das übergeordnete 20T-Regime bleibt klar USD-stark "
                    f"(Spread 20T {sp20_d:+.1f} bp · {sp20_pos}% Range) → taktischer Pullback, kein bestätigter Trendwechsel. {decomp_note}"
                )
            else:
                is_trend_confluence = (regime_20d == "BULL")
                status = "SYNC_BULL"
                status_cls = "strong"
                conf_txt = " · 5T+20T Trend-Konfluenz" if is_trend_confluence else ""
                headline = f"Swing-Bias · Synchron (3/3) · Alle 3 stützen EUR/USD ↑{conf_txt}"
                detail = (
                    f"Echtes 3/3-Signal außerhalb der ±2 bp Totzone: {trio_raw['sr3Label']} ({st_sofr['d5Bps']:+.1f} bp) & {trio_raw['zqLabel']} ({st_zq['d5Bps']:+.1f} bp) steigen, "
                    f"US02Y−DE02Y fällt ({d5_sp:+.1f} bp). {decomp_note}"
                )
        elif bulls == 2:
            swing_dir_5d = "BULL"
            is_counter_trend = (regime_20d == "BEAR")
            status = "PARTIAL_BULL"
            status_cls = "neutral"
            neut_txt = ", ".join(neut_names) if neut_names else "1 Bein"
            ct_txt = " · gegen 20T-USD-Regime!" if is_counter_trend else ""
            headline = f"Teil-Signal (2/3 · Swing ↑) · {neut_txt} neutral (Deadband){ct_txt}"
            detail = (
                f"Kein volles 3/3-Signal: {neut_txt} liegt innerhalb der ±2.0 bp Totzone (Spread 5T {d5_sp:+.1f} bp). "
                + (f"Achtung: Strukturell läuft das 20T-Regime gegen EUR/USD ({regime_20d_label}) → nur kurzfristiger 5T-Pullback. " if is_counter_trend else "")
                + decomp_note
            )
        elif bears == 2:
            swing_dir_5d = "BEAR"
            is_counter_trend = (regime_20d == "BULL")
            status = "PARTIAL_BEAR"
            status_cls = "neutral"
            neut_txt = ", ".join(neut_names) if neut_names else "1 Bein"
            ct_txt = " · gegen 20T-EUR-Regime!" if is_counter_trend else ""
            headline = f"Teil-Signal (2/3 · Swing ↓) · {neut_txt} neutral (Deadband){ct_txt}"
            detail = (
                f"Kein volles 3/3-Signal: {neut_txt} liegt innerhalb der ±2.0 bp Totzone (Spread 5T {d5_sp:+.1f} bp). "
                + (f"Achtung: Strukturell läuft das 20T-Regime pro EUR/USD ({regime_20d_label}) → nur kurzfristiger 5T-Pullback. " if is_counter_trend else "")
                + decomp_note
            )
        else:
            status = "SYNC_FLAT"
            status_cls = "neutral"
            headline = f"Swing-Bias · Neutral / Seitwärts (Deadband) · {sp_driver_short}"
            detail = f"Alle 3 Zinskurven bewegen sich innerhalb der Totzone — aktuell kein belastbarer 5T-Zinsimpuls. {decomp_note}"

    # Swing (2027 contracts) vs. Intraday (5M US02Y) horizon conflict check
    intraday_conflict = (
        (swing_dir_5d == "BULL" and iv_dir_eur == "BEAR")
        or (swing_dir_5d == "BEAR" and iv_dir_eur == "BULL")
    )
    if intraday_conflict:
        timing_note = (
            "⚠ Intraday-vs.-Swing-Konflikt: Akute 5M-US02Y-Bewegung läuft gegen den 5T-Swing-Bias der 2027-Futures — "
            "an News-Tagen nicht blind gegen das kurze Ende handeln!"
        )
    else:
        timing_note = (
            f"Horizont-Trennung: {trio_raw['sr3Label']} & {trio_raw['zqLabel']} (2027) liefern den Swing-Bias (3–15T) · "
            "für Intraday-Timing an CPI-/NFP-Tagen die Live-5M-US02Y-Range nutzen."
        )

    return {
        "updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
        "sr3Label": trio_raw["sr3Label"],
        "sr3Sym": trio_raw["sr3Sym"],
        "zqLabel": trio_raw["zqLabel"],
        "zqSym": trio_raw["zqSym"],
        "spreadLabel": "US02Y-DE02Y",
        "hasDifference": has_diff,
        "status": status,
        "statusCls": status_cls,
        "headline": headline,
        "detail": detail,
        "divergences": divergences,
        "divergenceItems": divergence_items,
        "divergenceImpact": divergence_impact,
        "corrSofrZq20d": corr_sofr_zq,
        "corrZqSpread20d": corr_zq_sp,
        "spreadDecomp": spread_decomp,
        "intraday": intraday_payload,
        "regime20d": {
            "dir": regime_20d,
            "label": regime_20d_label,
            "isCounterTrend": is_counter_trend,
            "isTrendConfluence": is_trend_confluence,
            "bullVotes5d": bulls,
            "bearVotes5d": bears,
        },
        "horizonMeta": {
            "swingLabel": "Swing-Bias (5T/20T · 2027-Futures)",
            "intradayConflict": intraday_conflict,
            "timingNote": timing_note,
        },
        "stats": {
            "sofr3m": st_sofr,
            "spread2y": st_sp,
            "zq": st_zq,
            "us2y": st_us2y,
            "de2y": st_de2y,
        },
        "series": series,
    }


def fetch_yields_2y_long_history(years: int = 5) -> dict[str, Any] | None:
    """Fetches multi-year (~5Y) daily OHLC & recent 1H intraday OHLC for US 2Y and DE 2Y (CNBC free feed + UST/ECB fallback)."""
    now_utc = datetime.now(timezone.utc)
    cur_yr = now_utc.year
    start_yr = max(2020, cur_yr - max(1, years) + 1)
    end_str = (now_utc + timedelta(days=2)).strftime("%Y%m%d000000")
    start_1d = f"{start_yr}0101000000"
    start_1h = (now_utc - timedelta(days=38)).strftime("%Y%m%d000000")

    def _fetch_cnbc_bars(sym: str, interval: str, start_s: str, is_intraday: bool) -> list[list[Any]]:
        url = f"https://ts-api.cnbc.com/harmony/app/bars/{urllib.parse.quote(sym, safe='')}/{interval}/{start_s}/{end_str}/adjusted/EST5EDT.json"
        raw = json.loads(http_get_text(url, timeout=11))
        bars = (raw.get("barData") or {}).get("priceBars") or []
        by_key: dict[Any, list[Any]] = {}
        for b in bars:
            try:
                o = round(float(b["open"]), 4)
                h = round(float(b["high"]), 4)
                l = round(float(b["low"]), 4)
                c = round(float(b["close"]), 4)
            except (KeyError, TypeError, ValueError):
                continue
            if is_intraday:
                ms = b.get("tradeTimeinMills")
                if not ms:
                    continue
                t_key = int(int(ms) // 1000)
                by_key[t_key] = [t_key, o, h, l, c]
            else:
                tt = str(b.get("tradeTime") or "")
                if len(tt) < 8:
                    continue
                iso = f"{tt[0:4]}-{tt[4:6]}-{tt[6:8]}"
                by_key[iso] = [iso, o, h, l, c]
        return [by_key[k] for k in sorted(by_key.keys())]

    def _fetch_ust_yr(yr: int) -> list[tuple[str, float]]:
        url = (
            f"https://home.treasury.gov/resource-center/data-chart-center/interest-rates/"
            f"daily-treasury-rates.csv/{yr}/all?type=daily_treasury_yield_curve&field_tdr_date_value={yr}&page&_format=csv"
        )
        txt = http_get_text(url, timeout=11)
        out: list[tuple[str, float]] = []
        for row in csv.DictReader(io.StringIO(txt)):
            d = (row.get("Date") or "").strip()
            v = (row.get("2 Yr") or "").strip()
            if "/" not in d or not v:
                continue
            parts = d.split("/")
            if len(parts) != 3:
                continue
            try:
                iso = f"{parts[2]}-{parts[0].zfill(2)}-{parts[1].zfill(2)}"
                out.append((iso, round(float(v), 3)))
            except ValueError:
                continue
        return out

    def _fetch_ecb_de2y() -> list[tuple[str, float]]:
        url = (
            f"https://data-api.ecb.europa.eu/service/data/YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_2Y"
            f"?format=csvdata&startPeriod={start_yr - 1}-12-01"
        )
        txt = http_get_text(url, timeout=12)
        out: list[tuple[str, float]] = []
        for row in csv.DictReader(io.StringIO(txt)):
            d = (row.get("TIME_PERIOD") or "").strip()
            v = (row.get("OBS_VALUE") or "").strip()
            if len(d) != 10 or not v:
                continue
            try:
                out.append((d, round(float(v), 3)))
            except ValueError:
                continue
        return out

    us_1d: list[list[Any]] = []
    de_1d: list[list[Any]] = []
    us_1h: list[list[Any]] = []
    de_1h: list[list[Any]] = []

    with ThreadPoolExecutor(max_workers=4) as pool:
        f_u1d = pool.submit(_fetch_cnbc_bars, "US2Y", "1D", start_1d, False)
        f_d1d = pool.submit(_fetch_cnbc_bars, "DE2Y-DE", "1D", start_1d, False)
        f_u1h = pool.submit(_fetch_cnbc_bars, "US2Y", "1H", start_1h, True)
        f_d1h = pool.submit(_fetch_cnbc_bars, "DE2Y-DE", "1H", start_1h, True)
        for fut, target in ((f_u1d, "u1d"), (f_d1d, "d1d"), (f_u1h, "u1h"), (f_d1h, "d1h")):
            try:
                res = fut.result() or []
            except Exception:
                res = []
            if target == "u1d":
                us_1d = res
            elif target == "d1d":
                de_1d = res
            elif target == "u1h":
                us_1h = res[-240:]
            else:
                de_1h = res[-240:]

    # Fallback to official US Treasury & ECB close series if CNBC 1D ever fails
    if len(us_1d) < 20 or len(de_1d) < 20:
        with ThreadPoolExecutor(max_workers=6) as pool:
            if len(us_1d) < 20:
                f_ust = [pool.submit(_fetch_ust_yr, yr) for yr in range(start_yr, cur_yr + 1)]
                u_map: dict[str, float] = {}
                for fut in f_ust:
                    try:
                        for iso, val in fut.result():
                            u_map[iso] = val
                    except Exception:
                        continue
                us_1d = [[d, v, v, v, v] for d, v in sorted(u_map.items())]
            if len(de_1d) < 20:
                try:
                    d_pts = sorted(_fetch_ecb_de2y(), key=lambda x: x[0])
                    de_1d = [[d, v, v, v, v] for d, v in d_pts]
                except Exception:
                    pass

    if len(us_1d) < 20 or len(de_1d) < 20:
        return None

    us_map = {r[0]: r[4] for r in us_1d}
    de_map = {r[0]: r[4] for r in de_1d}
    first_common = max(us_1d[0][0], de_1d[0][0])
    all_dates = sorted(d for d in (set(us_map.keys()) | set(de_map.keys())) if d >= first_common)

    rows: list[list[Any]] = []
    last_us: float | None = None
    last_de: float | None = None
    for d in all_dates:
        if d in us_map:
            last_us = us_map[d]
        if d in de_map:
            last_de = de_map[d]
        if last_us is not None and last_de is not None:
            rows.append([d, round(last_us, 4), round(last_de, 4)])

    if len(rows) < 20:
        return None

    return {
        "asOf": rows[-1][0],
        "source": "CNBC Live OHLC (US2Y & DE2Y-DE)",
        "count": len(rows),
        "rows": rows,
        "usOhlc1d": us_1d,
        "deOhlc1d": de_1d,
        "usOhlc1h": us_1h,
        "deOhlc1h": de_1h,
    }


def fetch_fx_desk_bundle() -> dict[str, Any]:
    """Fetches live FX-Desk feeds in parallel: EUR crosses & commodities (Yahoo), EU sovereign spreads (CNBC), US TIPS real yields (US Treasury), and multi-broker retail sentiment (FXSSI)."""
    now_utc = datetime.now(timezone.utc)
    cur_yr = now_utc.year
    end_s = (now_utc + timedelta(days=2)).strftime("%Y%m%d000000")
    start_s = (now_utc - timedelta(days=45)).strftime("%Y%m%d000000")

    def _fetch_yf_pair(sym: str) -> dict[str, Any] | None:
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym, safe='')}?range=1mo&interval=1d"
        raw = json.loads(http_get_text(url, timeout=7))
        res = (raw.get("chart") or {}).get("result") or []
        if not res:
            return None
        cl = [float(c) for c in (((res[0].get("indicators") or {}).get("quote") or [{}])[0].get("close") or []) if c is not None]
        if len(cl) < 2:
            return None
        last = cl[-1]
        prev1 = cl[-2]
        prev5 = cl[max(0, len(cl) - 6)]
        d1_pct = round(((last - prev1) / prev1) * 100.0, 2) if prev1 else 0.0
        d5_pct = round(((last - prev5) / prev5) * 100.0, 2) if prev5 else 0.0
        return {"last": round(last, 4), "prev1": round(prev1, 4), "prev5": round(prev5, 4), "d1Pct": d1_pct, "d5Pct": d5_pct}

    def _fetch_cnbc_quotes() -> dict[str, dict[str, float]]:
        url = (
            "https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol"
            "?symbols=US2Y|US10Y|DE2Y-DE|DE10Y-DE|IT10Y-IT|FR10Y-FR&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json"
        )
        raw = json.loads(http_get_text(url, timeout=8))
        out: dict[str, dict[str, float]] = {}
        for q in (raw.get("FormattedQuoteResult") or {}).get("FormattedQuote") or []:
            sym = q.get("symbol") or ""
            try:
                last = float(str(q.get("last") or "").replace("%", "").replace("+", "").strip())
            except ValueError:
                continue
            try:
                prev = float(str(q.get("previous_day_closing") or "").replace("%", "").replace("+", "").strip())
            except ValueError:
                prev = last
            out[sym] = {"last": round(last, 4), "prev": round(prev, 4), "d1Bps": round((last - prev) * 100.0, 1)}
        return out

    def _fetch_cnbc_1d_closes(sym: str) -> list[tuple[str, float]]:
        url = f"https://ts-api.cnbc.com/harmony/app/bars/{urllib.parse.quote(sym, safe='')}/1D/{start_s}/{end_s}/adjusted/EST5EDT.json"
        raw = json.loads(http_get_text(url, timeout=8))
        bars = (raw.get("barData") or {}).get("priceBars") or []
        by_d: dict[str, float] = {}
        for b in bars:
            tt = str(b.get("tradeTime") or "")
            if len(tt) < 8:
                continue
            try:
                by_d[f"{tt[0:4]}-{tt[4:6]}-{tt[6:8]}"] = round(float(b["close"]), 4)
            except (KeyError, TypeError, ValueError):
                continue
        return sorted(by_d.items(), key=lambda x: x[0])

    def _fetch_ust_real_yields() -> list[dict[str, Any]]:
        url = (
            f"https://home.treasury.gov/resource-center/data-chart-center/interest-rates/"
            f"daily-treasury-rates.csv/{cur_yr}/all?type=daily_treasury_real_yield_curve&field_tdr_date_value={cur_yr}&page&_format=csv"
        )
        txt = http_get_text(url, timeout=9)
        rows: list[dict[str, Any]] = []
        for r in csv.DictReader(io.StringIO(txt)):
            d = (r.get("Date") or "").strip()
            v10 = (r.get("10 YR") or "").strip()
            if "/" not in d or not v10:
                continue
            parts = d.split("/")
            if len(parts) != 3:
                continue
            try:
                iso = f"{parts[2]}-{parts[0].zfill(2)}-{parts[1].zfill(2)}"
                row = {"iso": iso, "y10": round(float(v10), 2)}
                for col, key in (("5 YR", "y5"), ("30 YR", "y30")):
                    val_s = (r.get(col) or "").strip()
                    if val_s:
                        row[key] = round(float(val_s), 2)
                rows.append(row)
            except ValueError:
                continue
        rows.sort(key=lambda x: x["iso"])
        return rows[-40:]

    def _fetch_fxssi_retail() -> dict[str, Any] | None:
        raw = json.loads(http_get_text("https://c.fxssi.com/api/current-ratios", timeout=7))
        eur = (raw.get("pairs") or {}).get("EURUSD")
        titles = raw.get("broker_titles") or {}
        if not isinstance(eur, dict):
            return None
        brokers: list[dict[str, Any]] = []
        for k, v in eur.items():
            if k in ("average", "oip"):
                continue
            try:
                pct = round(float(v), 1)
            except (TypeError, ValueError):
                continue
            if 0.0 <= pct <= 100.0:
                brokers.append({"id": k, "name": str(titles.get(k) or k), "longPct": pct})
        brokers.sort(key=lambda x: x["longPct"], reverse=True)
        try:
            avg_long = round(float(eur.get("average")), 1)
        except (TypeError, ValueError):
            avg_long = round(sum(b["longPct"] for b in brokers) / max(1, len(brokers)), 1)
        return {"longPct": avg_long, "shortPct": round(100.0 - avg_long, 1), "brokers": brokers}

    def _fetch_tv_ism_sub() -> dict[str, Any]:
        t0 = (now_utc - timedelta(days=50)).strftime("%Y-%m-%dT00:00:00.000Z")
        t1 = now_utc.strftime("%Y-%m-%dT23:59:59.000Z")
        url = f"{TV_CAL_URL}?from={t0}&to={t1}&countries=US"
        raw = json.loads(
            http_get_text(
                url,
                timeout=9,
                extra_headers={
                    "Origin": "https://www.tradingview.com",
                    "Referer": "https://www.tradingview.com/",
                },
            )
        )
        res_map: dict[str, dict[str, Any]] = {}
        for ev in raw.get("result") or []:
            act = ev.get("actual")
            if act is None:
                continue
            t_low = (ev.get("title") or "").strip().lower()
            dt_iso = str(ev.get("date") or "")[:10]
            key = None
            if "ism manufacturing new orders" in t_low:
                key = "mfgOrders"
            elif "ism manufacturing prices" in t_low:
                key = "mfgPrices"
            elif "ism services new orders" in t_low:
                key = "srvOrders"
            elif "ism services prices" in t_low:
                key = "srvPrices"
            if not key:
                continue
            try:
                val = round(float(act), 1)
                prev_v = round(float(ev["previous"]), 1) if ev.get("previous") is not None else None
            except (TypeError, ValueError):
                continue
            if key not in res_map or dt_iso >= res_map[key]["date"]:
                res_map[key] = {"val": val, "prev": prev_v, "date": dt_iso}
        return res_map

    yf_syms = {
        "eurgbp": "EURGBP=X",
        "eurjpy": "EURJPY=X",
        "eurchf": "EURCHF=X",
        "dxy": "DX-Y.NYB",
        "sx5e": "^STOXX50E",
        "spx": "^GSPC",
        "brent": "BZ=F",
        "ttf": "TTF=F",
        "gold": "GC=F",
        "move": "^MOVE",
    }
    cnbc_hist_syms = ("US2Y", "US10Y", "DE2Y-DE", "DE10Y-DE", "IT10Y-IT", "FR10Y-FR")

    def _fetch_cnbc_intraday_5m(sym: str) -> dict[str, Any] | None:
        s5 = (now_utc - timedelta(days=2)).strftime("%Y%m%d000000")
        e5 = (now_utc + timedelta(days=1)).strftime("%Y%m%d235959")
        url = f"https://ts-api.cnbc.com/harmony/app/bars/{urllib.parse.quote(sym, safe='')}/5M/{s5}/{e5}/adjusted/EST5EDT.json"
        try:
            raw = json.loads(http_get_text(url, timeout=8))
            bars = (raw.get("barData") or {}).get("priceBars") or []
            if not bars:
                return None
            last_day = str(bars[-1].get("tradeTime") or "")[:8]
            day_bars = [b for b in bars if str(b.get("tradeTime") or "").startswith(last_day)]
            if not day_bars:
                return None
            highs = [float(b["high"]) for b in day_bars if b.get("high") not in (None, "")]
            lows = [float(b["low"]) for b in day_bars if b.get("low") not in (None, "")]
            if not highs or not lows:
                return None
            op = float(day_bars[0].get("open") or day_bars[0].get("close"))
            cl = float(day_bars[-1].get("close"))
            hi = max(highs)
            lo = min(lows)
            rng_bps = round((hi - lo) * 100.0, 1)
            from_hi_bps = round((cl - hi) * 100.0, 1)
            from_lo_bps = round((cl - lo) * 100.0, 1)
            pos_pct = int(round(((cl - lo) / (hi - lo)) * 100)) if (hi - lo) > 1e-6 else 50
            t_raw = str(day_bars[-1].get("tradeTime") or "")
            t_hhmm = f"{t_raw[8:10]}:{t_raw[10:12]}" if len(t_raw) >= 12 else ""
            d_iso = f"{last_day[0:4]}-{last_day[4:6]}-{last_day[6:8]}" if len(last_day) == 8 else now_utc.strftime("%Y-%m-%d")
            return {
                "date": d_iso,
                "time": t_hhmm,
                "open": round(op, 4),
                "high": round(hi, 4),
                "low": round(lo, 4),
                "last": round(cl, 4),
                "rangeBps": rng_bps,
                "fromHighBps": from_hi_bps,
                "fromLowBps": from_lo_bps,
                "posPct": pos_pct,
                "bars": len(day_bars),
            }
        except Exception:
            return None

    out: dict[str, Any] = {
        "yf": {}, "cnbcQuotes": {}, "cnbcHist": {}, "cnbcIntraday": {}, "ustReal": [], "retail": None,
        "hyOas": [], "ic4wsa": [], "ismSub": {},
    }
    with ThreadPoolExecutor(max_workers=14) as pool:
        f_yf = {k: pool.submit(_fetch_yf_pair, sym) for k, sym in yf_syms.items()}
        f_cq = pool.submit(_fetch_cnbc_quotes)
        f_ch = {sym: pool.submit(_fetch_cnbc_1d_closes, sym) for sym in cnbc_hist_syms}
        f_ci = {sym: pool.submit(_fetch_cnbc_intraday_5m, sym) for sym in ("US2Y", "DE2Y-DE", "US10Y")}
        f_real = pool.submit(_fetch_ust_real_yields)
        f_ret = pool.submit(_fetch_fxssi_retail)
        f_ism = pool.submit(_fetch_tv_ism_sub)

        for k, fut in f_yf.items():
            try:
                val = fut.result()
                if val:
                    out["yf"][k] = val
            except Exception:
                pass
        try:
            out["cnbcQuotes"] = f_cq.result() or {}
        except Exception:
            pass
        for sym, fut in f_ch.items():
            try:
                pts = fut.result() or []
                if pts:
                    out["cnbcHist"][sym] = pts
            except Exception:
                pass
        for sym, fut in f_ci.items():
            try:
                iv = fut.result()
                if iv:
                    out["cnbcIntraday"][sym] = iv
            except Exception:
                pass
        try:
            out["ustReal"] = f_real.result() or []
        except Exception:
            pass
        try:
            out["retail"] = f_ret.result()
        except Exception:
            pass
        try:
            out["ismSub"] = f_ism.result() or {}
        except Exception:
            pass

    return out


def build_fx_desk_payload(
    raw: dict[str, Any] | None,
    ohlc_1d: list[list[Any]] | None = None,
    calendar_items: list[dict[str, Any]] | None = None,
    spot_rate: float | None = None,
) -> dict[str, Any] | None:
    """Builds the unified institutional FX-Desk payload (Crosses, EU Risk & Energy, Real Yields & 2s10s, Retail Contrarian & Volatility Range)."""
    if not raw:
        return None
    yf = raw.get("yf") or {}
    cq = raw.get("cnbcQuotes") or {}
    ch = raw.get("cnbcHist") or {}
    ust_real = raw.get("ustReal") or []
    retail_raw = raw.get("retail")

    # 1. EUR-Cross & Cross-Asset Matrix
    cross_items: list[dict[str, Any]] = []
    cross_defs = [
        ("eurgbp", "EUR/GBP", 4, "", "EUR vs. Pfund"),
        ("eurjpy", "EUR/JPY", 2, "", "EUR vs. Yen (Risk)"),
        ("eurchf", "EUR/CHF", 4, "", "EUR vs. Franken"),
        ("dxy", "DXY (Dollar)", 2, "", "US-Dollar-Index"),
        ("sx5e", "Euro Stoxx 50", 0, "", "EU-Aktien"),
        ("spx", "S&P 500", 0, "", "US-Aktien"),
        ("gold", "Gold (XAU)", 0, "$", "Safe-Haven / Realzins"),
    ]
    for k, label, dec, unit, desc in cross_defs:
        q = yf.get(k)
        if not q:
            continue
        d5 = float(q["d5Pct"])
        if k == "dxy":
            eur_sig = "BULL" if d5 <= -0.25 else ("BEAR" if d5 >= 0.25 else "NEUT")
        elif k in ("eurgbp", "eurjpy", "eurchf"):
            eur_sig = "BULL" if d5 >= 0.20 else ("BEAR" if d5 <= -0.20 else "NEUT")
        elif k == "gold":
            eur_sig = "BULL" if d5 >= 1.0 else ("BEAR" if d5 <= -1.0 else "NEUT")
        else:
            eur_sig = "NEUT"
        cross_items.append({
            "key": k,
            "label": label,
            "desc": desc,
            "last": q["last"],
            "decimals": dec,
            "unit": unit,
            "d1Pct": q["d1Pct"],
            "d5Pct": d5,
            "eurSig": eur_sig,
        })

    # Determine whether current 5T move is broad EUR strength/weakness or pure USD/DXY driven
    eur_cross_5d = [yf[k]["d5Pct"] for k in ("eurgbp", "eurjpy", "eurchf") if k in yf]
    up_cnt = sum(1 for v in eur_cross_5d if v >= 0.18)
    dn_cnt = sum(1 for v in eur_cross_5d if v <= -0.18)
    dxy_5d = float((yf.get("dxy") or {}).get("d5Pct") or 0.0)
    if up_cnt >= 2 and dn_cnt == 0:
        cross_verdict = "EUR_STRENGTH"
        cross_verdict_cls = "strong"
        cross_verdict_label = "Echte EUR-Stärke (breit über Crosses)"
        cross_verdict_detail = f"{up_cnt}/3 EUR-Crosses steigen auf 5T-Sicht (DXY 5T: {dxy_5d:+.2f}%) → breit abgestützte Euro-Nachfrage."
    elif dn_cnt >= 2 and up_cnt == 0:
        cross_verdict = "EUR_WEAKNESS"
        cross_verdict_cls = "weak"
        cross_verdict_label = "Echte EUR-Schwäche (breit über Crosses)"
        cross_verdict_detail = f"{dn_cnt}/3 EUR-Crosses fallen auf 5T-Sicht (DXY 5T: {dxy_5d:+.2f}%) → eigenständige Euro-Schwäche."
    elif abs(dxy_5d) >= 0.35:
        cross_verdict = "USD_DRIVEN"
        cross_verdict_cls = "weak" if dxy_5d > 0 else "strong"
        cross_verdict_label = f"Reiner USD-Treiber (DXY {dxy_5d:+.2f}%)"
        cross_verdict_detail = "EUR-Crosses laufen uneinheitlich — EUR/USD wird aktuell primär über die US-Dollar-Seite (DXY) bewegt."
    else:
        cross_verdict = "MIXED"
        cross_verdict_cls = "neutral"
        cross_verdict_label = "Gemischt / Selektive Cross-Flows"
        cross_verdict_detail = f"Weder einseitiger EUR- noch DXY-Impuls (DXY 5T: {dxy_5d:+.2f}%)."

    sx5e_vs_spx_5d = None
    if "sx5e" in yf and "spx" in yf:
        sx5e_vs_spx_5d = round(float(yf["sx5e"]["d5Pct"]) - float(yf["spx"]["d5Pct"]), 2)

    # 2. Europe Risk (BTP-Bund & OAT-Bund 10Y) & Energy (TTF Gas & Brent)
    def _hist_delta_5d(sym: str, fallback_last: float | None = None) -> tuple[float | None, float | None]:
        pts = ch.get(sym) or []
        if len(pts) >= 6:
            return pts[-1][1], round((pts[-1][1] - pts[-6][1]) * 100.0, 1)
        if pts:
            return pts[-1][1], round((pts[-1][1] - pts[0][1]) * 100.0, 1)
        return fallback_last, None

    def _pair_spread_bps(num_sym: str, den_sym: str) -> dict[str, Any] | None:
        qn = cq.get(num_sym)
        qd = cq.get(den_sym)
        hn = ch.get(num_sym) or []
        hd = ch.get(den_sym) or []
        if not qn or not qd:
            if not hn or not hd:
                return None
            n_now, d_now = hn[-1][1], hd[-1][1]
            n_prev, d_prev = (hn[-2][1] if len(hn) >= 2 else n_now), (hd[-2][1] if len(hd) >= 2 else d_now)
        else:
            n_now, d_now = qn["last"], qd["last"]
            n_prev, d_prev = qn["prev"], qd["prev"]
        sp_now = round((n_now - d_now) * 100.0, 1)
        sp_d1 = round(((n_now - d_now) - (n_prev - d_prev)) * 100.0, 1)
        sp_d5 = None
        if len(hn) >= 6 and len(hd) >= 6:
            n_map = dict(hn)
            d_map = dict(hd)
            common = sorted(set(n_map.keys()) & set(d_map.keys()))
            if len(common) >= 6:
                sp_5ago = (n_map[common[-6]] - d_map[common[-6]]) * 100.0
                sp_d5 = round(sp_now - sp_5ago, 1)
        return {
            "bps": sp_now,
            "d1Bps": sp_d1,
            "d5Bps": sp_d5,
            "legA": round(n_now, 2),
            "legB": round(d_now, 2),
        }

    btp_bund = _pair_spread_bps("IT10Y-IT", "DE10Y-DE")
    oat_bund = _pair_spread_bps("FR10Y-FR", "DE10Y-DE")
    ttf_q = yf.get("ttf")
    brent_q = yf.get("brent")

    eu_stress_flags: list[str] = []
    if oat_bund and oat_bund["bps"] >= 95:
        eu_stress_flags.append(f"OAT–Bund erhöht ({oat_bund['bps']:.0f} bp)")
    if btp_bund and btp_bund["bps"] >= 135:
        eu_stress_flags.append(f"BTP–Bund Stress ({btp_bund['bps']:.0f} bp)")
    if ttf_q and ttf_q["last"] >= 55:
        eu_stress_flags.append(f"TTF Gas hoch (€{ttf_q['last']:.1f})")
    if brent_q and brent_q["last"] >= 85:
        eu_stress_flags.append(f"Brent hoch (${brent_q['last']:.1f})")

    if len(eu_stress_flags) >= 2:
        eu_risk_cls = "weak"
        eu_risk_label = "EUR-Belastung (Energie / Peripherie)"
    elif len(eu_stress_flags) == 1:
        eu_risk_cls = "neutral"
        eu_risk_label = "Erhöhte Wachsamkeit"
    else:
        eu_risk_cls = "strong"
        eu_risk_label = "Entspannt (kein EU-Stress)"

    # 3. Real Yields (US 10Y TIPS vs Breakeven) & 2s10s Curve Steepness
    us10_now = (cq.get("US10Y") or {}).get("last")
    if us10_now is None and ch.get("US10Y"):
        us10_now = ch["US10Y"][-1][1]
    _, us10_d5 = _hist_delta_5d("US10Y", us10_now)
    _, us2_d5 = _hist_delta_5d("US2Y")
    _, de10_d5 = _hist_delta_5d("DE10Y-DE")
    _, de2_d5 = _hist_delta_5d("DE2Y-DE")

    real10_now = ust_real[-1]["y10"] if ust_real else None
    real10_prev = ust_real[-2]["y10"] if len(ust_real) >= 2 else real10_now
    real10_5ago = ust_real[max(0, len(ust_real) - 6)]["y10"] if ust_real else None
    real10_d1 = round((real10_now - real10_prev) * 100.0, 1) if (real10_now is not None and real10_prev is not None) else None
    real10_d5 = round((real10_now - real10_5ago) * 100.0, 1) if (real10_now is not None and real10_5ago is not None) else None
    real5_now = ust_real[-1].get("y5") if ust_real else None
    real30_now = ust_real[-1].get("y30") if ust_real else None

    be10_now = round(us10_now - real10_now, 2) if (us10_now is not None and real10_now is not None) else None
    be10_d5 = round(us10_d5 - real10_d5, 1) if (us10_d5 is not None and real10_d5 is not None) else None

    if real10_d5 is not None and abs(real10_d5) >= 3.0:
        if real10_d5 > 0:
            real_verdict = "Realzins steigt → Stark USD (EUR/USD ↓)"
            real_cls = "weak"
        else:
            real_verdict = "Realzins fällt → USD-Entlastung (EUR/USD ↑)"
            real_cls = "strong"
    elif be10_d5 is not None and abs(be10_d5) >= 4.0:
        real_verdict = "Primär Inflationserwartung (Breakeven) → schwächerer USD-Effekt"
        real_cls = "neutral"
    else:
        real_verdict = "US Realzins stabil (5T)"
        real_cls = "neutral"

    def _curve_regime(sp_d5: float | None, long_d5: float | None, short_d5: float | None = None) -> tuple[str, str]:
        if sp_d5 is None or abs(sp_d5) < 2.0:
            return "STABLE", "Kurve stabil"
        if sp_d5 > 0:
            if short_d5 is not None and short_d5 < 0 and (long_d5 is None or abs(short_d5) >= abs(long_d5)):
                return "BULL_STEEP", "Bull Steepener"
            if long_d5 is not None and long_d5 > 0:
                return "BEAR_STEEP", "Bear Steepener"
            return "BULL_STEEP", "Bull Steepener"
        # sp_d5 < 0 (flattening)
        if short_d5 is not None and short_d5 > 0 and (long_d5 is None or short_d5 >= abs(long_d5)):
            return "BEAR_FLAT", "Bear Flattener"
        if long_d5 is not None and long_d5 < 0:
            return "BULL_FLAT", "Bull Flattener"
        return "BEAR_FLAT", "Bear Flattener"

    us_2s10s = _pair_spread_bps("US10Y", "US2Y")
    if us_2s10s:
        reg_key, reg_lbl = _curve_regime(us_2s10s.get("d5Bps"), us10_d5, us2_d5)
        us_2s10s["regimeKey"] = reg_key
        us_2s10s["regime"] = reg_lbl
        us_2s10s["us10D5Bps"] = us10_d5
        us_2s10s["us2D5Bps"] = us2_d5

        # Aligned daily US10Y - US02Y spread history (bps)
        h10_map = dict(ch.get("US10Y") or [])
        h2_map = dict(ch.get("US2Y") or [])
        common_d = sorted(set(h10_map.keys()) & set(h2_map.keys()))
        sp_hist = [
            {
                "iso": d_iso,
                "d": f"{d_iso[8:10]}.{d_iso[5:7]}",
                "bps": round((h10_map[d_iso] - h2_map[d_iso]) * 100.0, 1),
                "us10": round(h10_map[d_iso], 2),
                "us2": round(h2_map[d_iso], 2),
            }
            for d_iso in common_d[-45:]
        ]
        # Append/align live intraday point if quote is fresher
        if sp_hist:
            sp_hist[-1]["bps"] = us_2s10s["bps"]
            sp_hist[-1]["us10"] = us_2s10s["legA"]
            sp_hist[-1]["us2"] = us_2s10s["legB"]
            bps_arr = [x["bps"] for x in sp_hist]
            us_2s10s["minBps"] = min(bps_arr)
            us_2s10s["maxBps"] = max(bps_arr)
            us_2s10s["d20Bps"] = round(us_2s10s["bps"] - sp_hist[max(0, len(sp_hist) - 21)]["bps"], 1)
            us_2s10s["history"] = sp_hist

        sp_bps = float(us_2s10s["bps"])
        us_2s10s["inverted"] = sp_bps < 0.0
        if sp_bps < 0.0:
            us_2s10s["shapeLabel"] = "Invertiert (< 0 bp · Rezessionswarnung)"
        elif sp_bps < 20.0:
            us_2s10s["shapeLabel"] = "Flach (0–20 bp · Spätzyklus)"
        elif sp_bps < 60.0:
            us_2s10s["shapeLabel"] = "Normal positiv (20–60 bp)"
        else:
            us_2s10s["shapeLabel"] = "Steil (> 60 bp · Wachstum / Pivot)"

        # Explicit EUR/USD impact interpretation by regime + inversion status
        if reg_key == "BULL_STEEP":
            us_2s10s["eurUsdCls"] = "strong"
            us_2s10s["eurUsdTag"] = "EUR/USD ↑ BULLISH"
            us_2s10s["eurUsdMeaning"] = (
                "Bull Steepener (US02Y fällt schneller als US10Y): Der Markt preist Fed-Zinssenkungen ein — "
                "der US-Zinsvorteil am kurzen Ende schmilzt rasch ab. Historisch das stärkste Kurven-Signal für steigende EUR/USD-Kurse."
            )
        elif reg_key == "BEAR_FLAT":
            us_2s10s["eurUsdCls"] = "weak"
            us_2s10s["eurUsdTag"] = "EUR/USD ↓ BEARISH"
            us_2s10s["eurUsdMeaning"] = (
                "Bear Flattener (US02Y steigt schneller als US10Y): Klassische hawkische Fed-Neubepreisung ('Higher for Longer') — "
                "der kurze US-Zinsvorteil wächst und drückt EUR/USD strukturell abwärts."
            )
        elif reg_key == "BEAR_STEEP":
            us_2s10s["eurUsdCls"] = "neutral"
            us_2s10s["eurUsdTag"] = "EUR/USD ↔ VOLATIL / GEMISCHT"
            us_2s10s["eurUsdMeaning"] = (
                "Bear Steepener (US10Y steigt schneller als US02Y): Getrieben von Inflations-, Laufzeitprämien- oder US-Defizitsorgen. "
                "Steigt dabei der US-Realzins (TIPS), stützt das den USD (EUR/USD ↓); überwiegt Fiskal-Misstrauen, profitiert EUR/USD ↑."
            )
        elif reg_key == "BULL_FLAT":
            us_2s10s["eurUsdCls"] = "weak" if sp_bps < 20.0 else "neutral"
            us_2s10s["eurUsdTag"] = "EUR/USD ↓/→ LEICHT BEARISH"
            us_2s10s["eurUsdMeaning"] = (
                "Bull Flattener (US10Y fällt schneller als US02Y): Konjunktur-Abkühlung & Safe-Haven-Käufe am langen Ende, "
                "während die Fed das kurze Ende (US02Y) noch oben hält. Solange US02Y nicht mitfällt, bleibt der USD-Carry-Vorteil intakt (EUR/USD gebremst)."
            )
        else:
            if sp_bps < 0.0:
                us_2s10s["eurUsdCls"] = "weak"
                us_2s10s["eurUsdTag"] = "EUR/USD ↓ (INVERTIERT)"
                us_2s10s["eurUsdMeaning"] = (
                    "Invertierte US-Kurve (US02Y > US10Y): Restriktive Geldpolitik stützt den USD über hohen Carry — "
                    "erst ein scharfes Aufsteilen aus der Inversion (Bull Steepening) signalisiert die große EUR/USD-Trendwende nach oben."
                )
            else:
                us_2s10s["eurUsdCls"] = "neutral"
                us_2s10s["eurUsdTag"] = "EUR/USD → NEUTRAL"
                us_2s10s["eurUsdMeaning"] = (
                    "US 2s10s Kurve aktuell stabil (5T-Bewegung < 2 bp) — kein eigenständiger Kurven-Impuls; "
                    "Richtung wird primär über US02Y−DE02Y Spread und Makro-Releases gesteuert."
                )

    de_2s10s = _pair_spread_bps("DE10Y-DE", "DE2Y-DE")
    if de_2s10s:
        _, de_reg_lbl = _curve_regime(de_2s10s.get("d5Bps"), de10_d5, de2_d5)
        de_2s10s["regime"] = de_reg_lbl

    # 4A. Retail Sentiment Contrarian (FXSSI Multi-Broker)
    retail_out = None
    if retail_raw:
        lp = float(retail_raw["longPct"])
        if lp >= 62.0:
            r_sig = "CONTRARIAN_BEAR"
            r_cls = "weak"
            r_lbl = f"Contrarian Bearish ({lp:.1f}% Long)"
            r_note = "Breite Retail-Mehrheit ist Long EUR/USD → historisch oft Gegenwind für Long-Breakouts."
        elif lp <= 38.0:
            r_sig = "CONTRARIAN_BULL"
            r_cls = "strong"
            r_lbl = f"Contrarian Bullish ({lp:.1f}% Long)"
            r_note = "Breite Retail-Mehrheit ist Short EUR/USD → Short-Squeeze-Potenzial nach oben."
        else:
            r_sig = "NEUTRAL"
            r_cls = "neutral"
            r_lbl = f"Ausgeglichen ({lp:.1f}% Long)"
            r_note = "Keine extreme Retail-Positionierung — aktuell kein starkes Kontrasignal."
        retail_out = {
            "longPct": lp,
            "shortPct": retail_raw["shortPct"],
            "signal": r_sig,
            "cls": r_cls,
            "label": r_lbl,
            "note": r_note,
            "brokers": retail_raw["brokers"][:6],
        }

    # 4B. Volatility Regime & Expected Daily/Weekly Range (from 1D EUR/USD candles + upcoming High-Impact calendar events)
    vol_out = None
    bars_1d = sorted((b for b in (ohlc_1d or []) if isinstance(b, (list, tuple)) and len(b) >= 5), key=lambda x: int(x[0]))
    if len(bars_1d) >= 15:
        closes = [float(b[4]) for b in bars_1d if float(b[4]) > 0]
        rets = [math.log(closes[i] / closes[i - 1]) for i in range(1, len(closes))]

        def _ann_vol(arr: list[float]) -> float:
            if len(arr) < 3:
                return 0.0
            m = sum(arr) / len(arr)
            var = sum((x - m) ** 2 for x in arr) / max(1, len(arr) - 1)
            return round((var ** 0.5) * (252.0 ** 0.5) * 100.0, 2)

        rv10 = _ann_vol(rets[-10:])
        rv20 = _ann_vol(rets[-20:])
        rv60 = _ann_vol(rets[-60:]) if len(rets) >= 30 else rv20
        ratio = (rv10 / rv60) if rv60 > 0.1 else 1.0
        if ratio >= 1.18:
            v_reg, v_cls, v_lbl = "EXPANSION", "weak", "Vola-Expansion"
        elif ratio <= 0.82:
            v_reg, v_cls, v_lbl = "COMPRESSION", "strong", "Vola-Kompression (Breakout-Gefahr)"
        else:
            v_reg, v_cls, v_lbl = "NORMAL", "neutral", "Normales Vola-Regime"

        # Count upcoming High-Impact events in the next 5 days for event volatility uplift
        now_dt = datetime.now(timezone.utc)
        hi_upcoming: list[str] = []
        for ev in calendar_items or []:
            if ev.get("impact") != "High":
                continue
            sk = ev.get("sortKey") or ""
            try:
                dt = datetime.fromisoformat(str(sk).replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                dh = (dt - now_dt).total_seconds() / 3600.0
                if 0 <= dh <= 120:
                    hi_upcoming.append(str(ev.get("title") or ""))
            except Exception:
                continue

        ev_mult = 1.16 if len(hi_upcoming) >= 2 else (1.08 if len(hi_upcoming) == 1 else 1.0)
        ref_spot = float(spot_rate or closes[-1])
        base_vol = max(rv10, rv20) if v_reg == "EXPANSION" else (0.5 * rv10 + 0.5 * rv20)
        day_pips = round(ref_spot * (base_vol / 100.0) / (252.0 ** 0.5) * 10000.0)
        week_pips = round(day_pips * (5.0 ** 0.5) * ev_mult)
        vol_out = {
            "rv10Pct": rv10,
            "rv20Pct": rv20,
            "rv60Pct": rv60,
            "regime": v_reg,
            "cls": v_cls,
            "label": v_lbl,
            "dailyRangePips": day_pips,
            "weeklyRangePips": week_pips,
            "weekLow": round(ref_spot - week_pips / 10000.0, 4),
            "weekHigh": round(ref_spot + week_pips / 10000.0, 4),
            "highImpactCount": len(hi_upcoming),
            "nextHighEvent": hi_upcoming[0] if hi_upcoming else None,
            "eventUpliftPct": round((ev_mult - 1.0) * 100),
        }

    # 5. US High-Yield-Spread (ICE BofA HY OAS · FRED BAMLH0A0HYM2)
    hy_pts = raw.get("hyOas") or []
    hy_oas_out: dict[str, Any] | None = None
    if hy_pts:
        hy_last_iso, hy_last_pct = hy_pts[-1]
        hy_bps = round(float(hy_last_pct) * 100.0, 1)
        hy_prev1 = round(float(hy_pts[-2][1]) * 100.0, 1) if len(hy_pts) >= 2 else hy_bps
        hy_prev5 = round(float(hy_pts[max(0, len(hy_pts) - 6)][1]) * 100.0, 1)
        hy_prev20 = round(float(hy_pts[max(0, len(hy_pts) - 21)][1]) * 100.0, 1)
        hy_d1 = round(hy_bps - hy_prev1, 1)
        hy_d5 = round(hy_bps - hy_prev5, 1)
        hy_d20 = round(hy_bps - hy_prev20, 1)
        tail60 = hy_pts[-60:]
        bps_vals = [round(float(v) * 100.0, 1) for _, v in tail60]
        if hy_bps >= 450.0 or hy_d5 >= 40.0:
            hy_reg, hy_cls, hy_lbl = "STRESS", "weak", "Kreditstress"
            hy_note = f"HY OAS bei {hy_bps:.0f} bps (5T: {hy_d5:+.0f} bps) — spürbarer US-Kreditstress: Phase 1 USD-Flucht (EUR/USD ↓), bei anhaltendem Stress Zwang zu Fed-Cuts (EUR/USD ↑)."
        elif hy_bps >= 380.0 or hy_d5 >= 20.0:
            hy_reg, hy_cls, hy_lbl = "ELEVATED", "neutral", "Erhöhte Wachsamkeit"
            hy_note = f"HY OAS bei {hy_bps:.0f} bps (5T: {hy_d5:+.0f} bps) — leichte Spread-Ausweitung beobachten, noch kein akuter Kredit-Kollaps."
        else:
            hy_reg, hy_cls, hy_lbl = "CALM", "strong", "Ruhig (Risk-On)"
            hy_note = f"HY OAS bei {hy_bps:.0f} bps (5T: {hy_d5:+.0f} bps) — US-Kreditmärkte entspannt, Zinsdifferenz (US02Y−DE02Y) bleibt ungestörter Haupttreiber."
        hy_oas_out = {
            "bps": hy_bps,
            "pct": round(float(hy_last_pct), 2),
            "asOf": hy_last_iso,
            "d1Bps": hy_d1,
            "d5Bps": hy_d5,
            "d20Bps": hy_d20,
            "min60Bps": min(bps_vals) if bps_vals else hy_bps,
            "max60Bps": max(bps_vals) if bps_vals else hy_bps,
            "regime": hy_reg,
            "cls": hy_cls,
            "label": hy_lbl,
            "note": hy_note,
            "history": [{"d": f"{iso[8:10]}.{iso[5:7]}", "iso": iso, "bps": round(float(v) * 100.0, 1)} for iso, v in tail60],
        }

    # 6. Fed Policy-Error 3-Punkte-Ampel (ISM Stagflation · Initial Claims 4W > 240k · Bull Steepening)
    ism_sub = raw.get("ismSub") or {}
    mfg_ord = ism_sub.get("mfgOrders")
    mfg_prc = ism_sub.get("mfgPrices")
    srv_ord = ism_sub.get("srvOrders")
    srv_prc = ism_sub.get("srvPrices")
    ord_v = float(mfg_ord["val"]) if mfg_ord else None
    prc_v = float(mfg_prc["val"]) if mfg_prc else None
    ism_hit = bool(ord_v is not None and prc_v is not None and ord_v < 48.0 and prc_v > 60.0)
    ism_watch = (not ism_hit) and bool((prc_v is not None and prc_v > 60.0) or (ord_v is not None and ord_v < 50.0))

    ic_pts = raw.get("ic4wsa") or []
    ic_val_k = round(float(ic_pts[-1][1]) / 1000.0, 1) if ic_pts else None
    ic_prev4_k = round(float(ic_pts[max(0, len(ic_pts) - 5)][1]) / 1000.0, 1) if ic_pts else ic_val_k
    ic_d4_k = round(ic_val_k - ic_prev4_k, 1) if (ic_val_k is not None and ic_prev4_k is not None) else None
    ic_as_of = ic_pts[-1][0] if ic_pts else None
    ic_hit = bool(ic_val_k is not None and ic_val_k > 240.0)
    ic_watch = (not ic_hit) and bool(ic_val_k is not None and ic_val_k >= 225.0)

    u2_hist = ch.get("US2Y") or []
    u10_hist = ch.get("US10Y") or []
    u2_now = float(cq["US2Y"]["last"]) if "US2Y" in cq else (float(u2_hist[-1][1]) if u2_hist else None)
    u10_now = float(cq["US10Y"]["last"]) if "US10Y" in cq else (float(u10_hist[-1][1]) if u10_hist else None)
    u2_10ago = float(u2_hist[max(0, len(u2_hist) - 11)][1]) if len(u2_hist) >= 2 else u2_now
    u10_10ago = float(u10_hist[max(0, len(u10_hist) - 11)][1]) if len(u10_hist) >= 2 else u10_now
    u2_d10 = round((u2_now - u2_10ago) * 100.0, 1) if (u2_now is not None and u2_10ago is not None) else None
    u10_d10 = round((u10_now - u10_10ago) * 100.0, 1) if (u10_now is not None and u10_10ago is not None) else None
    s210_now = round((u10_now - u2_now) * 100.0, 1) if (u10_now is not None and u2_now is not None) else None
    s210_10ago = round((u10_10ago - u2_10ago) * 100.0, 1) if (u10_10ago is not None and u2_10ago is not None) else None
    s210_d10 = round(s210_now - s210_10ago, 1) if (s210_now is not None and s210_10ago is not None) else None

    steep_level_hit = bool(u2_now is not None and u10_now is not None and u2_now < 4.50 and u10_now > 4.80)
    steep_dyn_hit = bool(u2_d10 is not None and s210_d10 is not None and u2_d10 <= -20.0 and s210_d10 >= 15.0)
    steep_hit = steep_level_hit or steep_dyn_hit
    steep_watch = (not steep_hit) and bool(
        (u2_now is not None and u10_now is not None and u2_now < 4.65 and u10_now > 4.80)
        or (u2_d10 is not None and s210_d10 is not None and u2_d10 <= -12.0 and s210_d10 >= 10.0)
    )

    pe_hits = int(ism_hit) + int(ic_hit) + int(steep_hit)
    pe_watches = int(ism_watch) + int(ic_watch) + int(steep_watch)
    if pe_hits >= 2:
        pe_cls, pe_lbl = "weak", f"{pe_hits}/3 · Policy-Error-Alarm"
        pe_verdict = "Mind. 2 von 3 Policy-Error-Signalen aktiv — erhöhte Gefahr eines abrupten Fed-Pivot-Repricings (USD-Regimewechsel prüfen!)."
    elif pe_hits == 1:
        pe_cls, pe_lbl = "neutral", "1/3 · Policy-Error Frühwarnung"
        pe_verdict = "1 von 3 Kriterien ausgelöst — genau beobachten, ob Arbeitsmarkt (Claims) oder 2Y-Kurve nachziehen."
    elif pe_watches >= 1:
        pe_cls, pe_lbl = "strong", "0/3 · Kein Policy Error (Beobachten)"
        pe_verdict = "Keines der 3 Policy-Error-Kriterien erfüllt — Teilsignal (z. B. hohe ISM Prices Paid) bestätigt vorerst hawkische Fed-Basis."
    else:
        pe_cls, pe_lbl = "strong", "0/3 · Kein Policy Error"
        pe_verdict = "Alle 3 Kriterien im grünen Bereich — keine akute Stagflations- oder Policy-Error-Falle erkennbar."

    policy_err_out = {
        "hits": pe_hits,
        "watches": pe_watches,
        "cls": pe_cls,
        "label": pe_lbl,
        "verdict": pe_verdict,
        "ism": {
            "hit": ism_hit,
            "watch": ism_watch,
            "orders": ord_v,
            "ordersPrev": mfg_ord.get("prev") if mfg_ord else None,
            "prices": prc_v,
            "pricesPrev": mfg_prc.get("prev") if mfg_prc else None,
            "asOf": (mfg_ord or mfg_prc or {}).get("date"),
            "srvOrders": srv_ord.get("val") if srv_ord else None,
            "srvPrices": srv_prc.get("val") if srv_prc else None,
            "srvAsOf": (srv_ord or srv_prc or {}).get("date"),
        },
        "claims": {
            "hit": ic_hit,
            "watch": ic_watch,
            "valK": ic_val_k,
            "d4wK": ic_d4_k,
            "asOf": ic_as_of,
            "thresholdK": 240.0,
        },
        "steep": {
            "hit": steep_hit,
            "watch": steep_watch,
            "levelHit": steep_level_hit,
            "dynHit": steep_dyn_hit,
            "us2y": round(u2_now, 2) if u2_now is not None else None,
            "us10y": round(u10_now, 2) if u10_now is not None else None,
            "us2yD10Bps": u2_d10,
            "us10yD10Bps": u10_d10,
            "s2s10sBps": s210_now,
            "s2s10sD10Bps": s210_d10,
        },
    }

    return {
        "updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
        "crosses": {
            "verdict": cross_verdict,
            "verdictCls": cross_verdict_cls,
            "verdictLabel": cross_verdict_label,
            "verdictDetail": cross_verdict_detail,
            "sx5eVsSpx5d": sx5e_vs_spx_5d,
            "items": cross_items,
        },
        "euRisk": {
            "cls": eu_risk_cls,
            "label": eu_risk_label,
            "flags": eu_stress_flags,
            "btpBund": btp_bund,
            "oatBund": oat_bund,
            "ttf": ttf_q,
            "brent": brent_q,
        },
        "realCurve": {
            "asOf": ust_real[-1]["iso"] if ust_real else None,
            "us10Nom": round(us10_now, 2) if us10_now is not None else None,
            "us10Real": real10_now,
            "us10RealD1Bps": real10_d1,
            "us10RealD5Bps": real10_d5,
            "us5Real": real5_now,
            "us30Real": real30_now,
            "us10Breakeven": be10_now,
            "us10BreakevenD5Bps": be10_d5,
            "verdict": real_verdict,
            "verdictCls": real_cls,
            "us2s10s": us_2s10s,
            "de2s10s": de_2s10s,
        },
        "retailSentiment": retail_out,
        "volatility": vol_out,
        "hyOas": hy_oas_out,
        "policyError": policy_err_out,
    }


def fetch_rate_path_live(ecb_rate: float = 2.50, fed_mid: float = 3.875) -> dict[str, Any] | None:
    """Fast standalone refresh for short-term interest rate expectations (Fed Futures, ECB Path, SOFR, 3M-2Y)."""
    tasks = {
        "cbw_ecb": lambda: fetch_rate_odds_cbw(CBW_ECB_URL),
        "fed_futures": lambda: fetch_fed_futures_path(fed_mid),
        "nyfed": lambda: fetch_nyfed_overnight(),
        "us_treasury": lambda: fetch_us_treasury_yields(15),
        "yahoo_irx": lambda: fetch_yahoo_daily_close("^IRX", "1mo", 15),
        "yahoo_2yy": lambda: fetch_yahoo_daily_close("2YY=F", "1mo", 15),
        "ecb_yc_batch": lambda: fetch_ecb_yield_curve_batch(15),
    }
    res: dict[str, Any] = {}
    with ThreadPoolExecutor(max_workers=7) as pool:
        fmap = {pool.submit(fn): k for k, fn in tasks.items()}
        for fut in as_completed(fmap):
            try:
                val = fut.result()
                if val:
                    res[fmap[fut]] = val
            except Exception:
                pass
    ecb_meetings = (res.get("cbw_ecb") or {}).get("meetings") or []
    fed_meetings = res.get("fed_futures") or []
    us_c = dict(res.get("us_treasury") or {})
    if not us_c.get("us3m") and res.get("yahoo_irx"):
        us_c["us3m"] = res["yahoo_irx"]
    if not us_c.get("us2y") and res.get("yahoo_2yy"):
        us_c["us2y"] = res["yahoo_2yy"]
    ecb_c = dict(res.get("ecb_yc_batch") or {})
    if not ecb_c.get("eur1y"):
        try:
            e1y_single = fetch_ecb_series("YC", "B.U2.EUR.4F.G_N_A.SV_C_YM.SR_1Y", 15)
            if e1y_single:
                ecb_c["eur1y"] = e1y_single
        except Exception:
            pass
    if not ecb_meetings and not fed_meetings and not us_c:
        return None
    return build_rate_path_payload(ecb_rate, fed_mid, ecb_meetings, fed_meetings, res.get("nyfed"), ecb_c, us_c)


def fetch_yahoo_daily_close(symbol: str, rng: str = "3mo", max_pts: int = 50, decimals: int = 2) -> list[tuple[str, float]]:
    """Fetches daily closing series (e.g. ^VIX, EURUSD=X) from Yahoo Finance chart API."""
    qsym = urllib.parse.quote(symbol, safe="")
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{qsym}?interval=1d&range={rng}"
    raw = json.loads(http_get_text(url, timeout=8))
    res = (raw.get("chart") or {}).get("result") or []
    if not res:
        return []
    ts = res[0].get("timestamp") or []
    cl = ((res[0].get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
    by_day: dict[str, float] = {}
    for t, c in zip(ts, cl):
        if t is None or c is None:
            continue
        iso = datetime.fromtimestamp(int(t), timezone.utc).strftime("%Y-%m-%d")
        by_day[iso] = round(float(c), decimals)
    pts = sorted(by_day.items(), key=lambda x: x[0])
    return pts[-max_pts:]


def _solve_ols(X: list[list[float]], y: list[float]) -> list[float]:
    """Pure-Python Ridge-stabilized OLS solver via Gauss-Jordan elimination (zero dependencies)."""
    k = len(X[0])
    n = len(X)
    xtx = [[sum(X[i][a] * X[i][b] for i in range(n)) for b in range(k)] for a in range(k)]
    for a in range(1, k):
        xtx[a][a] += 1e-6
    xty = [sum(X[i][a] * y[i] for i in range(n)) for a in range(k)]
    aug = [xtx[i] + [xty[i]] for i in range(k)]
    for col in range(k):
        piv = max(range(col, k), key=lambda r: abs(aug[r][col]))
        aug[col], aug[piv] = aug[piv], aug[col]
        div = aug[col][col] or 1e-12
        aug[col] = [v / div for v in aug[col]]
        for r in range(k):
            if r != col:
                fac = aug[r][col]
                aug[r] = [aug[r][c] - fac * aug[col][c] for c in range(k + 1)]
    return [aug[i][k] for i in range(k)]


def fetch_stfv_inputs() -> dict[str, list[tuple[str, float]]]:
    """Fetches 6-month daily series needed for the 90-day OLS EUR/USD Short-Term Fair Value model."""
    specs = [
        ("eurusd", "EURUSD=X", 5),
        ("stoxx", "^STOXX50E", 2),
        ("spx", "^GSPC", 2),
        ("brent", "BZ=F", 2),
        ("irx", "^IRX", 3),
        ("fvx", "^FVX", 3),
    ]
    out: dict[str, list[tuple[str, float]]] = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        fmap = {pool.submit(fetch_yahoo_daily_close, sym, "6mo", 140, dec): key for key, sym, dec in specs}
        for fut in as_completed(fmap):
            try:
                pts = fut.result()
                if pts:
                    out[fmap[fut]] = pts
            except Exception:
                pass
    return out


def compute_stfv_model(
    stfv_inputs: dict[str, list[tuple[str, float]]],
    ecb_2y_pts: list[tuple[str, float]],
    us_2y_pts: list[tuple[str, float]],
    vix_pts: list[tuple[str, float]],
    live_spot: float | None = None,
) -> dict[str, Any] | None:
    """Computes a 90-day rolling OLS EUR/USD Short-Term Fair Value (STFV) model with Z-Score & R²."""
    eur_m = {d: v for d, v in (stfv_inputs.get("eurusd") or [])}
    stx_m = {d: v for d, v in (stfv_inputs.get("stoxx") or [])}
    spx_m = {d: v for d, v in (stfv_inputs.get("spx") or [])}
    oil_m = {d: v for d, v in (stfv_inputs.get("brent") or [])}
    irx_m = {d: v for d, v in (stfv_inputs.get("irx") or [])}
    fvx_m = {d: v for d, v in (stfv_inputs.get("fvx") or [])}
    de2_m = {d: v for d, v in (ecb_2y_pts or [])}
    us2_m = {d: v for d, v in (us_2y_pts or [])}
    vix_m = {d: v for d, v in (vix_pts or [])}

    if not eur_m or not de2_m or not stx_m or not spx_m or not oil_m or not vix_m:
        return None

    use_direct_us2 = len(us2_m) >= 40
    all_dates = sorted(eur_m.keys())
    rows: list[tuple[str, float, float, float, float, float, float, float, float]] = []
    last: dict[str, float] = {}
    for d in all_dates:
        for k, mp in (
            ("eur", eur_m), ("stx", stx_m), ("spx", spx_m),
            ("oil", oil_m), ("vix", vix_m), ("de2", de2_m),
            ("us2", us2_m), ("irx", irx_m), ("fvx", fvx_m),
        ):
            if d in mp:
                last[k] = mp[d]
        if not all(k in last for k in ("eur", "stx", "spx", "oil", "vix", "de2")):
            continue
        if use_direct_us2 and "us2" in last:
            us2_val = last["us2"]
        elif "irx" in last and "fvx" in last:
            us2_val = 0.45 * last["irx"] + 0.55 * last["fvx"]
        else:
            continue
        if last["stx"] <= 0 or last["spx"] <= 0 or last["oil"] <= 0 or last["vix"] <= 0:
            continue
        sp2 = last["de2"] - us2_val
        eq_ratio = last["stx"] / last["spx"]
        rows.append((
            d,
            last["eur"],
            sp2,
            math.log(eq_ratio),
            math.log(last["oil"]),
            math.log(last["vix"]),
            eq_ratio,
            last["oil"],
            last["vix"],
        ))

    if len(rows) < 35:
        return None

    def _fit_window(sub_rows: list[tuple[str, float, float, float, float, float, float, float, float]]):
        m = len(sub_rows)
        f_mat = [[r[2], r[3], r[4], r[5]] for r in sub_rows]
        f_means = [sum(f[j] for f in f_mat) / m for j in range(4)]
        f_stds = [math.sqrt(sum((f[j] - f_means[j]) ** 2 for f in f_mat) / m) or 1.0 for j in range(4)]
        X_m = [[1.0] + [(f[j] - f_means[j]) / f_stds[j] for j in range(4)] for f in f_mat]
        y_m = [r[1] for r in sub_rows]
        b_m = _solve_ols(X_m, y_m)
        yh_m = [sum(X_m[i][j] * b_m[j] for j in range(5)) for i in range(m)]
        res_m = [y_m[i] - yh_m[i] for i in range(m)]
        ym = sum(y_m) / m
        st = sum((yi - ym) ** 2 for yi in y_m)
        sr = sum(ri ** 2 for ri in res_m)
        r2_m = max(0.0, min(0.999, 1.0 - sr / st)) if st > 0 else 0.0
        sig_m = math.sqrt(sr / max(1, m - 5))
        return b_m, yh_m, res_m, r2_m, sig_m, y_m

    win = rows[-90:]
    n = len(win)
    beta, yhat, res, r2, sigma, y = _fit_window(win)
    sigma_pips = round(sigma * 10000.0, 1)

    fv_now = round(yhat[-1], 4)
    spot_now = round(float(live_spot) if (live_spot and live_spot > 0.5) else y[-1], 4)
    diff_pips = round((spot_now - fv_now) * 10000.0, 1)
    diff_pct = round(((spot_now - fv_now) / fv_now) * 100.0, 2) if fv_now else 0.0
    z_now = round((spot_now - fv_now) / sigma, 2) if sigma > 0 else 0.0

    if r2 >= 0.60:
        r2_qual, r2_cls = "Hoch", "strong"
    elif r2 >= 0.40:
        r2_qual, r2_cls = "Mittel", "neutral"
    else:
        r2_qual, r2_cls = "Niedrig", "weak"

    if z_now <= -1.5:
        valuation, val_cls = "STARK UNTERBEWERTET", "strong"
    elif z_now <= -0.8:
        valuation, val_cls = "LEICHT UNTERBEWERTET", "strong"
    elif z_now >= 1.5:
        valuation, val_cls = "STARK ÜBERBEWERTET", "weak"
    elif z_now >= 0.8:
        valuation, val_cls = "LEICHT ÜBERBEWERTET", "weak"
    else:
        valuation, val_cls = "FAIR BEWERTET", "neutral"

    if r2 < 0.40:
        action_hint = f"Geringe Modellgüte (R² {r2:.2f}) — Regime-Wechsel/Sonderfaktoren dominieren. Fair Value nur als Hintergrund nutzen, Chart-Technik priorisieren."
    elif z_now <= -1.5:
        action_hint = f"EUR/USD handelt {abs(diff_pips):.0f} Pips ({z_now:+.2f}σ) unter dem Fair Value ({fv_now:.4f}) — Short-Chasen vermeiden! Auf SSL-Turtle-Soup oder Bullish-SMT-Reversal achten."
    elif z_now >= 1.5:
        action_hint = f"EUR/USD handelt +{diff_pips:.0f} Pips ({z_now:+.2f}σ) über dem Fair Value ({fv_now:.4f}) — Long-Chasen vermeiden! Auf BSL-Sweep oder Bearish-Reversal achten."
    elif z_now <= -0.8:
        action_hint = f"Leichter Abschlag zum Fair Value ({fv_now:.4f}, {z_now:+.2f}σ) — Short-Setups nur an klaren Widerständen/Sweeps, gutes R:R für Gegenbewegungen."
    elif z_now >= 0.8:
        action_hint = f"Leichter Aufschlag zum Fair Value ({fv_now:.4f}, {z_now:+.2f}σ) — Long-Setups nur nach sauberem Pullback."
    else:
        action_hint = f"Spot ({spot_now:.4f}) liegt im Einklang mit dem Fair Value ({fv_now:.4f}, {z_now:+.2f}σ) — keine statistische Übertreibung, Trend- & Konfluenz-Richtung folgen."

    # Driver breakdown (standardized betas = Pips impact per +1σ driver shift)
    abs_betas = [abs(beta[j]) for j in range(1, 5)]
    sum_abs = sum(abs_betas) or 1.0
    prev5_idx = max(0, n - 6)
    driver_specs = [
        (
            "spread2y",
            "DE–US 2Y-Zinsspread",
            f"{win[-1][2] * 100:+.0f} bps",
            f"{(win[-1][2] - win[prev5_idx][2]) * 100:+.1f} bps (5T)",
            beta[1],
            abs_betas[0],
        ),
        (
            "equities",
            "Aktien-Ratio (Euro Stoxx / S&P)",
            f"{win[-1][6]:.3f}",
            f"{((win[-1][6] / win[prev5_idx][6]) - 1.0) * 100:+.2f}% (5T)",
            beta[2],
            abs_betas[1],
        ),
        (
            "brent",
            "Brent Rohöl (Terms of Trade)",
            f"${win[-1][7]:.2f}",
            f"{((win[-1][7] / win[prev5_idx][7]) - 1.0) * 100:+.2f}% (5T)",
            beta[3],
            abs_betas[2],
        ),
        (
            "vix",
            "CBOE VIX (Risikoaversion)",
            f"{win[-1][8]:.1f}",
            f"{win[-1][8] - win[prev5_idx][8]:+.1f} Pkt. (5T)",
            beta[4],
            abs_betas[3],
        ),
    ]
    drivers: list[dict[str, Any]] = []
    for key, name, cur_lbl, d5_lbl, b_val, b_abs in driver_specs:
        b_pips = round(b_val * 10000.0, 1)
        w_pct = round((b_abs / sum_abs) * 100.0, 1)
        drivers.append({
            "key": key,
            "name": name,
            "current": cur_lbl,
            "delta5d": d5_lbl,
            "betaPips": b_pips,
            "weightPct": w_pct,
            "effect": "EUR/USD ↑ bei Anstieg" if b_pips >= 0 else "EUR/USD ↓ bei Anstieg",
        })
    drivers.sort(key=lambda x: abs(x["betaPips"]), reverse=True)

    hist_tail = min(65, n)
    history: list[dict[str, Any]] = []
    for i in range(n - hist_tail, n):
        fv_i = yhat[i]
        history.append({
            "d": _fmt_day_de(win[i][0]),
            "iso": win[i][0],
            "spot": round(y[i], 4),
            "fv": round(fv_i, 4),
            "upper": round(fv_i + 1.5 * sigma, 4),
            "lower": round(fv_i - 1.5 * sigma, 4),
            "z": round(res[i] / sigma, 2) if sigma > 0 else 0.0,
        })

    # True rolling 90-day OLS snapshot for each of the last 6 trading days
    last6: list[dict[str, Any]] = []
    start_end_idx = max(35, len(rows) - 5)
    for end_idx in range(start_end_idx, len(rows) + 1):
        if end_idx == len(rows):
            last6.append({
                "d": _fmt_day_de(win[-1][0]),
                "iso": win[-1][0],
                "spot": spot_now,
                "fv": fv_now,
                "diffPips": diff_pips,
                "diffPct": diff_pct,
                "z": z_now,
                "sigmaPips": sigma_pips,
                "lower": round(fv_now - 1.5 * sigma, 4),
                "upper": round(fv_now + 1.5 * sigma, 4),
                "r2": round(r2, 3),
                "r2Quality": r2_qual,
            })
        else:
            sub = rows[max(0, end_idx - 90):end_idx]
            _, yh_k, _, r2_k, sig_k, y_k = _fit_window(sub)
            fv_k = round(yh_k[-1], 4)
            sp_k = round(y_k[-1], 4)
            dp_k = round((sp_k - fv_k) * 10000.0, 1)
            dpct_k = round(((sp_k - fv_k) / fv_k) * 100.0, 2) if fv_k else 0.0
            z_k = round((sp_k - fv_k) / sig_k, 2) if sig_k > 0 else 0.0
            r2_q_k = "Hoch" if r2_k >= 0.60 else ("Mittel" if r2_k >= 0.40 else "Niedrig")
            last6.append({
                "d": _fmt_day_de(sub[-1][0]),
                "iso": sub[-1][0],
                "spot": sp_k,
                "fv": fv_k,
                "diffPips": dp_k,
                "diffPct": dpct_k,
                "z": z_k,
                "sigmaPips": round(sig_k * 10000.0, 1),
                "lower": round(fv_k - 1.5 * sig_k, 4),
                "upper": round(fv_k + 1.5 * sig_k, 4),
                "r2": round(r2_k, 3),
                "r2Quality": r2_q_k,
            })

    return {
        "updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S"),
        "windowDays": n,
        "us2ySource": "US 2Y Treasury" if use_direct_us2 else "US Short-End Kurve (^IRX/^FVX)",
        "r2": round(r2, 3),
        "r2Quality": r2_qual,
        "r2Cls": r2_cls,
        "spot": spot_now,
        "fairValue": fv_now,
        "diffPips": diff_pips,
        "diffPct": diff_pct,
        "zScore": z_now,
        "sigmaPips": sigma_pips,
        "bandUpper15": round(fv_now + 1.5 * sigma, 4),
        "bandLower15": round(fv_now - 1.5 * sigma, 4),
        "valuation": valuation,
        "valCls": val_cls,
        "actionHint": action_hint,
        "drivers": drivers,
        "history": history,
        "last6Days": last6,
    }


def fetch_stfv_live(live_spot: float | None = None) -> dict[str, Any] | None:
    """Fast standalone refresh for the 90-day OLS EUR/USD Short-Term Fair Value model."""
    tasks = {
        "stfv_inputs": lambda: fetch_stfv_inputs(),
        "ecb_2y": lambda: fetch_ecb_series("YC", "B.U2.EUR.4F.G_N_A.SV_C_YM.SR_2Y", 95),
        "us_treasury": lambda: fetch_us_treasury_yields(100),
        "vix": lambda: fetch_yahoo_daily_close("^VIX", "6mo", 140),
    }
    res: dict[str, Any] = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        fmap = {pool.submit(fn): k for k, fn in tasks.items()}
        for fut in as_completed(fmap):
            try:
                val = fut.result()
                if val:
                    res[fmap[fut]] = val
            except Exception:
                pass
    return compute_stfv_model(
        res.get("stfv_inputs") or {},
        res.get("ecb_2y") or [],
        (res.get("us_treasury") or {}).get("us2y") or [],
        res.get("vix") or [],
        live_spot=live_spot,
    )


def fetch_smt_reference_ohlc() -> dict[str, Any] | None:
    """Fetches live DXY (DX-Y.NYB) & GBP/USD (GBPUSD=X) 15M/1H OHLC for EUR/USD SMT divergence detection."""
    specs = [
        ("dxy", "DX-Y.NYB", 3),
        ("gbpusd", "GBPUSD=X", 5),
    ]
    out: dict[str, Any] = {"updated": datetime.now().strftime("%d.%m.%Y %H:%M:%S")}

    def _one(key: str, sym: str, prec: int) -> tuple[str, dict[str, Any] | None]:
        tfs: dict[str, list[list[float]]] = {}
        for tf, iv, rng in (("15M", "15m", "5d"), ("1H", "1h", "1mo")):
            try:
                rows = _fetch_yahoo_ohlc(iv, rng, sym, prec)
                if rows:
                    tfs[tf] = rows[-120:]
            except Exception:
                pass
        if not tfs:
            return key, None
        ref = tfs.get("15M") or tfs.get("1H") or []
        spot = ref[-1][4]
        prev = ref[-25][4] if len(ref) >= 25 else ref[0][4]
        chg_pct = round(((spot - prev) / prev) * 100.0, 2) if prev else 0.0
        return key, {"symbol": sym, "precision": prec, "spot": spot, "changePct": chg_pct, "timeframes": tfs}

    with ThreadPoolExecutor(max_workers=2) as pool:
        for fut in as_completed([pool.submit(_one, k, s, p) for k, s, p in specs]):
            try:
                k, res = fut.result()
                if res:
                    out[k] = res
            except Exception:
                pass
    return out if ("dxy" in out or "gbpusd" in out) else None


def fetch_macro_1y_history_bundle() -> dict[str, Any] | None:
    """Fetches 12-month US & EU macro releases from TradingView Economic Calendar
    (6 parallel 62-day chunks to avoid the 2000-row API cap) and aligns them with
    Yahoo Finance EURUSD=X daily OHLC bars to produce:
      1) Side-by-side EUR vs. USD comparison tables for GDP, CPI, PCE, NFP, PPI, Retail Sales
         with explicit EUR/USD impact column on the right.
      2) A 12-month chronological Event -> EUR/USD Reaction archive (actual vs forecast,
         expected FX direction, release-day pips, intraday range pips, T+2 follow-through, hit/miss).
    """
    now_utc = datetime.now(timezone.utc)
    today_iso = now_utc.strftime("%Y-%m-%d")
    today_dt = datetime.strptime(today_iso, "%Y-%m-%d")

    tv_headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Origin": "https://www.tradingview.com",
        "Referer": "https://www.tradingview.com/",
        "Accept": "application/json",
    }

    def _fetch_tv_chunk(days_start: int, days_end: int) -> list[dict[str, Any]]:
        d1 = (now_utc - timedelta(days=days_start)).strftime("%Y-%m-%dT00:00:00.000Z")
        d2 = (now_utc - timedelta(days=days_end)).strftime("%Y-%m-%dT23:59:59.000Z")
        url = f"https://economic-calendar.tradingview.com/events?from={d1}&to={d2}&countries=US,EU"
        try:
            req = urllib.request.Request(url, headers=tv_headers)
            with urllib.request.urlopen(req, timeout=14) as resp:
                payload = json.loads(resp.read().decode("utf-8", errors="ignore"))
                res = payload.get("result")
                return res if isinstance(res, list) else []
        except Exception:
            return []

    def _fetch_eurusd_daily() -> list[dict[str, Any]]:
        url = "https://query1.finance.yahoo.com/v8/finance/chart/EURUSD=X?range=2y&interval=1d"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": tv_headers["User-Agent"]})
            with urllib.request.urlopen(req, timeout=14) as resp:
                payload = json.loads(resp.read().decode("utf-8", errors="ignore"))
            chart = (payload.get("chart") or {}).get("result") or []
            if not chart:
                return []
            res0 = chart[0]
            ts_list = res0.get("timestamp") or []
            quote = ((res0.get("indicators") or {}).get("quote") or [{}])[0]
            opens = quote.get("open") or []
            highs = quote.get("high") or []
            lows = quote.get("low") or []
            closes = quote.get("close") or []
            bars: list[dict[str, Any]] = []
            seen_d: set[str] = set()
            for i, ts in enumerate(ts_list):
                if i >= len(closes) or closes[i] is None:
                    continue
                d_iso = datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d")
                if d_iso in seen_d:
                    continue
                seen_d.add(d_iso)
                o = opens[i] if i < len(opens) and opens[i] is not None else closes[i]
                h = highs[i] if i < len(highs) and highs[i] is not None else closes[i]
                l = lows[i] if i < len(lows) and lows[i] is not None else closes[i]
                c = closes[i]
                bars.append({"date": d_iso, "o": float(o), "h": float(h), "l": float(l), "c": float(c)})
            bars.sort(key=lambda x: x["date"])
            return bars
        except Exception:
            return []

    def _fetch_ecb_ref_rates() -> list[tuple[str, float]]:
        start_iso_ecb = (now_utc - timedelta(days=405)).strftime("%Y-%m-%d")
        url = f"{ECB_API_BASE}EXR/D.USD.EUR.SP00.A?startPeriod={start_iso_ecb}&format=csvdata"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": tv_headers["User-Agent"]})
            with urllib.request.urlopen(req, timeout=14) as resp:
                txt = resp.read().decode("utf-8", errors="ignore")
            out_r: list[tuple[str, float]] = []
            for row in csv.DictReader(io.StringIO(txt)):
                tp = (row.get("TIME_PERIOD") or "").strip()
                ov = (row.get("OBS_VALUE") or "").strip()
                if len(tp) == 10 and ov:
                    try:
                        out_r.append((tp, float(ov)))
                    except Exception:
                        pass
            out_r.sort(key=lambda x: x[0])
            return out_r
        except Exception:
            return []

    chunks = [(375, 313), (312, 250), (249, 187), (186, 124), (123, 62), (61, 0)]
    raw_events: list[dict[str, Any]] = []
    fx_bars: list[dict[str, Any]] = []
    ecb_ref_rates: list[tuple[str, float]] = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        f_fx = pool.submit(_fetch_eurusd_daily)
        f_ecb = pool.submit(_fetch_ecb_ref_rates)
        f_chunks = [pool.submit(_fetch_tv_chunk, a, b) for a, b in chunks]
        for fut in f_chunks:
            try:
                raw_events.extend(fut.result() or [])
            except Exception:
                pass
        try:
            fx_bars = f_fx.result() or []
        except Exception:
            fx_bars = []
        try:
            ecb_ref_rates = f_ecb.result() or []
        except Exception:
            ecb_ref_rates = []

    if not raw_events:
        return None

    # Deduplicate by TradingView event id and keep only released values up to today
    seen_ids: set[str] = set()
    events: list[dict[str, Any]] = []
    for ev in raw_events:
        eid = str(ev.get("id") or "")
        if not eid or eid in seen_ids:
            continue
        if ev.get("actual") is None:
            continue
        dt_str = str(ev.get("date") or "")[:10]
        if len(dt_str) != 10 or dt_str > today_iso:
            continue
        seen_ids.add(eid)
        events.append(ev)

    if not events:
        return None

    # Build fast EUR/USD daily lookup by ISO date (with next trading day fallback)
    fx_idx_by_date: dict[str, int] = {b["date"]: i for i, b in enumerate(fx_bars)}
    fx_dates = [b["date"] for b in fx_bars]

    def _lookup_fx_reaction(date_iso: str) -> dict[str, Any]:
        if not fx_bars:
            return {"dayPips": None, "rangePips": None, "t2Pips": None, "close": None}
        idx = fx_idx_by_date.get(date_iso)
        if idx is None:
            # Find first trading day >= date_iso (within 4 days)
            for i, d in enumerate(fx_dates):
                if d >= date_iso:
                    try:
                        diff_d = (datetime.strptime(d, "%Y-%m-%d") - datetime.strptime(date_iso, "%Y-%m-%d")).days
                        if diff_d <= 4:
                            idx = i
                    except Exception:
                        pass
                    break
        if idx is None:
            return {"dayPips": None, "rangePips": None, "t2Pips": None, "close": None}
        bar = fx_bars[idx]
        prev_c = fx_bars[idx - 1]["c"] if idx > 0 else bar["o"]
        day_pips = round((bar["c"] - prev_c) * 10000.0, 1)
        range_pips = round((bar["h"] - bar["l"]) * 10000.0, 1)
        t2_idx = min(idx + 2, len(fx_bars) - 1)
        t2_pips = round((fx_bars[t2_idx]["c"] - prev_c) * 10000.0, 1) if t2_idx > idx else None
        return {
            "dayPips": day_pips,
            "rangePips": range_pips,
            "t2Pips": t2_pips,
            "close": round(bar["c"], 4),
        }

    # Month / Quarter period parser
    _MON_MAP = {
        "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
        "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
    }
    _MON_DE = {
        1: "Jan", 2: "Feb", 3: "Mär", 4: "Apr", 5: "Mai", 6: "Jun",
        7: "Jul", 8: "Aug", 9: "Sep", 10: "Okt", 11: "Nov", 12: "Dez",
    }

    def _parse_period(raw_period: Any, fallback_date: str) -> tuple[str, str]:
        p = str(raw_period or "").strip()
        # Quarterly: "Q3 2026"
        mq = re.match(r"^Q([1-4])\s+(\d{4})$", p, re.I)
        if mq:
            q, yr = int(mq.group(1)), int(mq.group(2))
            return f"{yr}-Q{q}", f"Q{q} {str(yr)[2:]}"
        # Monthly: "Nov. 2026" or "Nov 2026"
        mm = re.match(r"^([A-Za-z]{3})\.?\s+(\d{4})$", p)
        if mm:
            m_num = _MON_MAP.get(mm.group(1).lower())
            yr = int(mm.group(2))
            if m_num:
                return f"{yr}-{m_num:02d}", f"{_MON_DE[m_num]} {str(yr)[2:]}"
        # Fallback to release date month
        try:
            dt = datetime.strptime(fallback_date[:10], "%Y-%m-%d")
            return f"{dt.year}-{dt.month:02d}", f"{_MON_DE[dt.month]} {str(dt.year)[2:]}"
        except Exception:
            return fallback_date[:7], p or fallback_date[:7]

    def _num(val: Any) -> float | None:
        if val is None or val == "":
            return None
        try:
            return float(val)
        except Exception:
            return None

    def _fmt_val(val: float | None, kind: str) -> str:
        if val is None:
            return "—"
        if kind == "k":
            sign = "+" if val > 0 else ""
            if abs(val) >= 1000:
                return f"{sign}{val/1000.0:.0f}K"
            return f"{sign}{val:.0f}K"
        if kind == "pct_signed":
            sign = "+" if val > 0 else ""
            return f"{sign}{val:.1f}%"
        if kind == "pct2":
            return f"{val:.2f}%"
        return f"{val:.1f}%"

    # ------------------------------------------------------------------
    # PART A: Side-by-side EUR vs. USD Comparison Tables (6 Categories)
    # ------------------------------------------------------------------
    # Maps: cat -> side ("eur" | "usd") -> periodKey -> best record (higher priority wins)
    cmp_store: dict[str, dict[str, dict[str, dict[str, Any]]]] = {
        cat: {"eur": {}, "usd": {}} for cat in ("gdp", "cpi", "pce", "nfp", "ppi", "retail")
    }
    us_unemp_by_period: dict[str, float] = {}
    us_unemp_rec_by_period: dict[str, dict[str, Any]] = {}

    def _put_cmp(cat: str, side: str, pkey: str, plbl: str, rec: dict[str, Any], prio: int) -> None:
        existing = cmp_store[cat][side].get(pkey)
        if existing is None or prio > existing["_prio"] or (prio == existing["_prio"] and rec["date"] >= existing["date"]):
            rec["_prio"] = prio
            rec["periodLabel"] = plbl
            cmp_store[cat][side][pkey] = rec

    for ev in events:
        c = str(ev.get("country") or "").upper()
        t = str(ev.get("title") or "").strip()
        tl = t.lower()
        dt = str(ev.get("date") or "")[:10]
        act = _num(ev.get("actual"))
        fcst = _num(ev.get("forecast"))
        prev = _num(ev.get("previous"))
        if act is None:
            continue
        pkey, plbl = _parse_period(ev.get("period"), dt)
        rec = {"val": act, "fcst": fcst, "prev": prev, "date": dt, "tag": ""}

        if c == "EU":
            if tl == "gdp growth rate qoq 3rd est":
                rec["tag"] = "Final"
                _put_cmp("gdp", "eur", pkey, plbl, rec, 3)
            elif tl == "gdp growth rate qoq 2nd est":
                rec["tag"] = "2. Sch."
                _put_cmp("gdp", "eur", pkey, plbl, rec, 2)
            elif tl == "gdp growth rate qoq flash":
                rec["tag"] = "Flash"
                _put_cmp("gdp", "eur", pkey, plbl, rec, 1)
            elif tl == "inflation rate yoy final":
                rec["tag"] = "Final"
                _put_cmp("cpi", "eur", pkey, plbl, rec, 2)
            elif tl == "inflation rate yoy flash":
                rec["tag"] = "Flash"
                _put_cmp("cpi", "eur", pkey, plbl, rec, 1)
            elif tl == "core inflation rate yoy final":
                rec["tag"] = "Final"
                _put_cmp("pce", "eur", pkey, plbl, rec, 2)
            elif tl == "core inflation rate yoy flash":
                rec["tag"] = "Flash"
                _put_cmp("pce", "eur", pkey, plbl, rec, 1)
            elif tl == "unemployment rate":
                rec["tag"] = "ALQ"
                _put_cmp("nfp", "eur", pkey, plbl, rec, 2)
            elif tl == "ppi mom":
                _put_cmp("ppi", "eur", pkey, plbl, rec, 2)
            elif tl == "retail sales mom":
                _put_cmp("retail", "eur", pkey, plbl, rec, 2)

        elif c == "US":
            if tl == "gdp growth rate qoq final":
                rec["tag"] = "Final"
                _put_cmp("gdp", "usd", pkey, plbl, rec, 3)
            elif tl == "gdp growth rate qoq 2nd est":
                rec["tag"] = "2. Sch."
                _put_cmp("gdp", "usd", pkey, plbl, rec, 2)
            elif tl == "gdp growth rate qoq adv":
                rec["tag"] = "Adv"
                _put_cmp("gdp", "usd", pkey, plbl, rec, 1)
            elif tl == "inflation rate yoy":
                _put_cmp("cpi", "usd", pkey, plbl, rec, 2)
            elif tl == "core pce price index yoy":
                _put_cmp("pce", "usd", pkey, plbl, rec, 2)
            elif tl == "non farm payrolls":
                _put_cmp("nfp", "usd", pkey, plbl, rec, 2)
            elif tl == "unemployment rate":
                us_unemp_by_period[pkey] = act
                us_unemp_rec_by_period[pkey] = dict(rec, periodLabel=plbl)
            elif tl == "ppi mom":
                _put_cmp("ppi", "usd", pkey, plbl, rec, 2)
            elif tl == "retail sales mom":
                _put_cmp("retail", "usd", pkey, plbl, rec, 2)

    def _eval_cmp_impact(cat: str, eur_r: dict[str, Any] | None, usd_r: dict[str, Any] | None, pkey: str) -> tuple[str, str, str]:
        ev_val = eur_r["val"] if eur_r else None
        uv_val = usd_r["val"] if usd_r else None

        if cat == "gdp":
            # Compare Eurozone annualized (~QoQ*4) vs US QoQ annualized
            if ev_val is not None and uv_val is not None:
                eur_ann = ev_val * 4.0
                diff = eur_ann - uv_val
                if diff >= 0.6:
                    return "bull", "EUR/USD ↑", f"EU stärker (~{eur_ann:+.1f}% vs {uv_val:+.1f}%)"
                if diff <= -0.6:
                    return "bear", "EUR/USD ↓", f"US schneller ({uv_val:+.1f}% vs ~{eur_ann:+.1f}%)"
                return "neutral", "Neutral →", "Wachstum ausgeglichen"
            if uv_val is not None and usd_r and usd_r.get("fcst") is not None:
                sur = uv_val - usd_r["fcst"]
                if sur >= 0.2:
                    return "bear", "EUR/USD ↓", f"US Beat ({sur:+.1f} Pp)"
                if sur <= -0.2:
                    return "bull", "EUR/USD ↑", f"US Miss ({sur:+.1f} Pp)"
            if ev_val is not None and eur_r and eur_r.get("fcst") is not None:
                sur = ev_val - eur_r["fcst"]
                if sur >= 0.1:
                    return "bull", "EUR/USD ↑", f"EU Beat ({sur:+.1f} Pp)"
                if sur <= -0.1:
                    return "bear", "EUR/USD ↓", f"EU Miss ({sur:+.1f} Pp)"
            return "neutral", "Neutral →", "Einzelwert"

        if cat in ("cpi", "pce"):
            # Higher inflation => more hawkish CB => currency stronger
            if ev_val is not None and uv_val is not None:
                diff = ev_val - uv_val
                if diff >= 0.25:
                    return "bull", "EUR/USD ↑", f"EU heißer ({diff:+.1f} Pp · EZB hawkish)"
                if diff <= -0.25:
                    return "bear", "EUR/USD ↓", f"US heißer ({-diff:+.1f} Pp · Fed hawkish)"
                # Check surprise tie-breaker when levels are close
                e_sur = (ev_val - eur_r["fcst"]) if (eur_r and eur_r.get("fcst") is not None) else 0.0
                u_sur = (uv_val - usd_r["fcst"]) if (usd_r and usd_r.get("fcst") is not None) else 0.0
                if e_sur - u_sur >= 0.15:
                    reason = "EU über Progn." if e_sur >= 0.1 else "US unter Progn."
                    return "bull", "EUR/USD ↑", reason
                if u_sur - e_sur >= 0.15:
                    reason = "US über Progn." if u_sur >= 0.1 else "EU unter Progn."
                    return "bear", "EUR/USD ↓", reason
                return "neutral", "Neutral →", "Inflations-Spread eng"
            if ev_val is not None and eur_r and eur_r.get("fcst") is not None:
                sur = ev_val - eur_r["fcst"]
                if sur >= 0.1:
                    return "bull", "EUR/USD ↑", f"EU über Progn. ({sur:+.1f})"
                if sur <= -0.1:
                    return "bear", "EUR/USD ↓", f"EU unter Progn. ({sur:+.1f})"
            if uv_val is not None and usd_r and usd_r.get("fcst") is not None:
                sur = uv_val - usd_r["fcst"]
                if sur >= 0.1:
                    return "bear", "EUR/USD ↓", f"US über Progn. ({sur:+.1f})"
                if sur <= -0.1:
                    return "bull", "EUR/USD ↑", f"US unter Progn. ({sur:+.1f})"
            return "neutral", "Neutral →", "Ausgeglichen"

        if cat == "nfp":
            # US NFP dominates EUR/USD reaction; EU unemployment adds context
            if uv_val is not None:
                u_fcst = usd_r.get("fcst") if usd_r else None
                sur = (uv_val - u_fcst) if u_fcst is not None else None
                if (sur is not None and sur <= -25) or uv_val < 70:
                    note = f"US NFP schwach ({uv_val:+.0f}K)" if sur is None else f"US Miss ({sur:+.0f}K)"
                    return "bull", "EUR/USD ↑", note
                if (sur is not None and sur >= 25) or uv_val >= 165:
                    note = f"US NFP stark ({uv_val:+.0f}K)" if sur is None else f"US Beat ({sur:+.0f}K)"
                    return "bear", "EUR/USD ↓", note
                return "neutral", "Neutral →", "US NFP im Rahmen"
            if ev_val is not None and eur_r and eur_r.get("prev") is not None:
                d_eu = ev_val - eur_r["prev"]
                if d_eu >= 0.1:
                    return "bear", "EUR/USD ↓", f"EU ALQ steigt ({d_eu:+.1f} Pp)"
                if d_eu <= -0.1:
                    return "bull", "EUR/USD ↑", f"EU ALQ sinkt ({d_eu:+.1f} Pp)"
            return "neutral", "Neutral →", "Stabil"

        if cat in ("ppi", "retail"):
            if ev_val is not None and uv_val is not None:
                diff = ev_val - uv_val
                if diff >= 0.3:
                    lbl = "EU Preisdruck höher" if cat == "ppi" else "EU Konsum stärker"
                    return "bull", "EUR/USD ↑", f"{lbl} ({diff:+.1f} Pp)"
                if diff <= -0.3:
                    lbl = "US Preisdruck höher" if cat == "ppi" else "US Konsum stärker"
                    return "bear", "EUR/USD ↓", f"{lbl} ({-diff:+.1f} Pp)"
                return "neutral", "Neutral →", "EU & US im Gleichlauf"
            if uv_val is not None and usd_r and usd_r.get("fcst") is not None:
                sur = uv_val - usd_r["fcst"]
                if sur >= 0.2:
                    return "bear", "EUR/USD ↓", f"US Beat ({sur:+.1f} Pp)"
                if sur <= -0.2:
                    return "bull", "EUR/USD ↑", f"US Miss ({sur:+.1f} Pp)"
            if ev_val is not None and eur_r and eur_r.get("fcst") is not None:
                sur = ev_val - eur_r["fcst"]
                if sur >= 0.2:
                    return "bull", "EUR/USD ↑", f"EU Beat ({sur:+.1f} Pp)"
                if sur <= -0.2:
                    return "bear", "EUR/USD ↓", f"EU Miss ({sur:+.1f} Pp)"
            return "neutral", "Neutral →", "Ausgeglichen"

        return "neutral", "Neutral →", "—"

    table_meta = [
        ("gdp", "GDP / BIP", "Europa QoQ % vs. USA QoQ ann. %", "Europa (QoQ)", "USA (QoQ ann.)", 6),
        ("cpi", "CPI / Inflation", "Eurozone HVPI YoY % vs. USA CPI YoY %", "Europa (HVPI YoY)", "USA (CPI YoY)", 12),
        ("pce", "PCE / Kerninflation", "Eurozone Core HVPI YoY % vs. USA Core PCE YoY %", "Europa (Core YoY)", "USA (Core PCE)", 12),
        ("nfp", "NFP & Arbeitsmarkt", "Eurozone ALQ % vs. USA NFP (K) & ALQ %", "Europa (ALQ %)", "USA (NFP · ALQ)", 12),
        ("ppi", "PPI / Erzeugerpreise", "Eurozone PPI MoM % vs. USA PPI MoM %", "Europa (PPI MoM)", "USA (PPI MoM)", 12),
        ("retail", "Retail Sales / Konsum", "Eurozone Einzelhandel MoM % vs. USA MoM %", "Europa (MoM)", "USA (MoM)", 12),
    ]

    comparison_tables: list[dict[str, Any]] = []
    for cat, title, subtitle, eur_col, usd_col, max_rows in table_meta:
        eur_map = cmp_store[cat]["eur"]
        usd_map = cmp_store[cat]["usd"]
        all_keys = sorted(set(eur_map.keys()) | set(usd_map.keys()), reverse=True)[:max_rows]
        rows: list[dict[str, Any]] = []
        bull_cnt = 0
        bear_cnt = 0
        for pkey in all_keys:
            er = eur_map.get(pkey)
            ur = usd_map.get(pkey)
            plbl = (er or ur or {}).get("periodLabel") or pkey
            if cat == "gdp":
                eur_str = _fmt_val(er["val"], "pct_signed") if er else "—"
                usd_str = _fmt_val(ur["val"], "pct_signed") if ur else "—"
            elif cat in ("cpi", "pce"):
                eur_str = _fmt_val(er["val"], "pct") if er else "—"
                usd_str = _fmt_val(ur["val"], "pct") if ur else "—"
            elif cat == "nfp":
                eur_str = _fmt_val(er["val"], "pct") if er else "—"
                if ur:
                    u_alq = us_unemp_by_period.get(pkey)
                    usd_str = f"{_fmt_val(ur['val'], 'k')} · {u_alq:.1f}%" if u_alq is not None else _fmt_val(ur["val"], "k")
                else:
                    usd_str = "—"
            else:  # ppi, retail
                eur_str = _fmt_val(er["val"], "pct_signed") if er else "—"
                usd_str = _fmt_val(ur["val"], "pct_signed") if ur else "—"

            eur_sub = ""
            if er:
                if er.get("fcst") is not None:
                    eur_sub = f"Prog. {_fmt_val(er['fcst'], 'pct_signed' if cat in ('gdp', 'ppi', 'retail') else 'pct')}"
                elif er.get("tag"):
                    eur_sub = er["tag"]
            usd_sub = ""
            if ur:
                if ur.get("fcst") is not None:
                    fkind = "k" if cat == "nfp" else ("pct_signed" if cat in ("gdp", "ppi", "retail") else "pct")
                    usd_sub = f"Prog. {_fmt_val(ur['fcst'], fkind)}"
                elif ur.get("tag"):
                    usd_sub = ur["tag"]

            imp_dir, imp_lbl, imp_note = _eval_cmp_impact(cat, er, ur, pkey)
            if imp_dir == "bull":
                bull_cnt += 1
            elif imp_dir == "bear":
                bear_cnt += 1

            rows.append({
                "periodKey": pkey,
                "period": plbl,
                "eurStr": eur_str,
                "eurSub": eur_sub,
                "usdStr": usd_str,
                "usdSub": usd_sub,
                "eurUsdDir": imp_dir,
                "eurUsdLabel": imp_lbl,
                "reason": imp_note,
            })

        latest_dir = rows[0]["eurUsdDir"] if rows else "neutral"
        latest_lbl = rows[0]["eurUsdLabel"] if rows else "Neutral →"
        comparison_tables.append({
            "id": cat,
            "title": title,
            "subtitle": subtitle,
            "eurCol": eur_col,
            "usdCol": usd_col,
            "latestDir": latest_dir,
            "latestLabel": latest_lbl,
            "bullCount": bull_cnt,
            "bearCount": bear_cnt,
            "rows": rows,
        })

    # ------------------------------------------------------------------
    # PART B: 12-Month Historical Event -> Real EUR/USD Reaction Archive
    # ------------------------------------------------------------------
    # Exact high-impact release allowlist (country, lower_title) -> (cat, display_name, fmt_kind, lower_is_strong)
    event_specs: dict[tuple[str, str], tuple[str, str, str, bool]] = {
        # US high-impact
        ("US", "non farm payrolls"): ("NFP", "US Non-Farm Payrolls (NFP)", "k", False),
        ("US", "unemployment rate"): ("NFP", "US Arbeitslosenquote", "pct", True),
        ("US", "inflation rate yoy"): ("CPI", "US CPI Inflation (YoY)", "pct", False),
        ("US", "core inflation rate yoy"): ("CPI", "US Core CPI (YoY)", "pct", False),
        ("US", "core pce price index yoy"): ("PCE", "US Core PCE (YoY)", "pct", False),
        ("US", "ppi mom"): ("PPI", "US PPI Erzeugerpreise (MoM)", "pct_signed", False),
        ("US", "retail sales mom"): ("RETAIL", "US Einzelhandel (MoM)", "pct_signed", False),
        ("US", "gdp growth rate qoq adv"): ("GDP", "US BIP QoQ (Advance)", "pct_signed", False),
        ("US", "gdp growth rate qoq 2nd est"): ("GDP", "US BIP QoQ (2. Schätz.)", "pct_signed", False),
        ("US", "interest rate"): ("CB", "Fed FOMC Zinsentscheid", "pct2", False),
        # EU high-impact
        ("EU", "inflation rate yoy flash"): ("CPI", "EU HVPI Inflation YoY (Flash)", "pct", False),
        ("EU", "core inflation rate yoy flash"): ("PCE", "EU Core HVPI YoY (Flash)", "pct", False),
        ("EU", "ppi mom"): ("PPI", "EU PPI Erzeugerpreise (MoM)", "pct_signed", False),
        ("EU", "retail sales mom"): ("RETAIL", "EU Einzelhandel (MoM)", "pct_signed", False),
        ("EU", "gdp growth rate qoq flash"): ("GDP", "EU BIP QoQ (Flash)", "pct_signed", False),
        ("EU", "unemployment rate"): ("NFP", "EU Arbeitslosenquote", "pct", True),
        ("EU", "ecb interest rate decision"): ("CB", "EZB Zinsentscheid", "pct2", False),
    }

    reactions: list[dict[str, Any]] = []
    seen_ev_sig: set[tuple[str, str, str]] = set()
    for ev in events:
        c = str(ev.get("country") or "").upper()
        tl = str(ev.get("title") or "").strip().lower()
        ind = str(ev.get("indicator") or "").strip().lower()
        spec = event_specs.get((c, tl))
        if not spec:
            continue
        # For US "interest rate", ensure it is the FOMC Fed Funds Target Rate
        if c == "US" and tl == "interest rate" and "fomc" not in ind and "fed funds" not in ind:
            continue
        cat, disp_title, fkind, lower_is_strong = spec
        dt_iso = str(ev.get("date") or "")[:10]
        sig = (dt_iso, c, disp_title)
        if sig in seen_ev_sig:
            continue
        seen_ev_sig.add(sig)

        act = _num(ev.get("actual"))
        fcst = _num(ev.get("forecast"))
        prev = _num(ev.get("previous"))
        if act is None:
            continue

        try:
            dt_obj = datetime.strptime(dt_iso, "%Y-%m-%d")
            days_ago = max(0, (today_dt - dt_obj).days)
            date_de = dt_obj.strftime("%d.%m.%Y")
        except Exception:
            days_ago = 0
            date_de = dt_iso

        if days_ago > 370:
            continue

        # Determine surprise vs forecast (or vs previous for CB / missing forecast)
        ref = fcst if fcst is not None else prev
        tol = 5.0 if fkind == "k" else (0.04 if fkind == "pct2" else 0.04)
        surprise = "inline"
        if ref is not None:
            delta = act - ref
            if delta > tol:
                surprise = "beat"
            elif delta < -tol:
                surprise = "miss"
        # For Central Bank rate decisions, an actual Hike/Cut vs previous still carries directional signal
        if cat == "CB" and surprise == "inline" and prev is not None:
            if act - prev > 0.04:
                surprise = "beat"
            elif act - prev < -0.04:
                surprise = "miss"

        # Expected EUR/USD direction from textbook macro transmission
        ccy = "USD" if c == "US" else "EUR"
        expected_dir = "neutral"
        if surprise in ("beat", "miss"):
            is_bull_for_ccy = (surprise == "beat") if not lower_is_strong else (surprise == "miss")
            if ccy == "EUR":
                expected_dir = "bull" if is_bull_for_ccy else "bear"
            else:
                expected_dir = "bear" if is_bull_for_ccy else "bull"

        exp_label = "EUR/USD ↑" if expected_dir == "bull" else ("EUR/USD ↓" if expected_dir == "bear" else "Neutral →")
        fx_rx = _lookup_fx_reaction(dt_iso)
        day_pips = fx_rx["dayPips"]
        range_pips = fx_rx["rangePips"]
        t2_pips = fx_rx["t2Pips"]

        actual_dir = "flat"
        if day_pips is not None:
            if day_pips >= 6.0:
                actual_dir = "bull"
            elif day_pips <= -6.0:
                actual_dir = "bear"

        matched: bool | None = None
        if expected_dir in ("bull", "bear") and day_pips is not None and abs(day_pips) >= 5.0:
            matched = (expected_dir == "bull" and day_pips > 0) or (expected_dir == "bear" and day_pips < 0)

        _, plbl = _parse_period(ev.get("period"), dt_iso)
        reactions.append({
            "dateIso": dt_iso,
            "dateDe": date_de,
            "daysAgo": days_ago,
            "ccy": ccy,
            "cat": cat,
            "title": disp_title,
            "period": plbl,
            "prevStr": _fmt_val(prev, fkind),
            "fcstStr": _fmt_val(fcst, fkind),
            "actStr": _fmt_val(act, fkind),
            "surprise": surprise,
            "expectedDir": expected_dir,
            "expectedLabel": exp_label,
            "dayPips": day_pips,
            "rangePips": range_pips,
            "t2Pips": t2_pips,
            "actualDir": actual_dir,
            "matched": matched,
        })

    reactions.sort(key=lambda r: (r["dateIso"], r["ccy"]), reverse=True)

    # ------------------------------------------------------------------
    # PART C: Transposed Region Matrices (EURO first, then DXY)
    # Columns = chronological months (oldest -> newest)
    # Rows = macro indicators (CPI, Core/PCE, NFP/ALQ, PPI, Retail, GDP)
    # Far-right column = EUR/USD impact of the LATEST released value only
    # ------------------------------------------------------------------
    all_month_keys: set[str] = set()
    for cat_m in ("cpi", "pce", "nfp", "ppi", "retail"):
        for side_m in ("eur", "usd"):
            for k in cmp_store[cat_m][side_m].keys():
                if re.match(r"^\d{4}-\d{2}$", k):
                    all_month_keys.add(k)
    sorted_months = sorted(all_month_keys)[-12:]
    months_meta: list[dict[str, str]] = []
    for mk in sorted_months:
        try:
            yy, mm = mk.split("-")
            months_meta.append({"key": mk, "label": f"{_MON_DE[int(mm)]} {yy[2:]}"})
        except Exception:
            months_meta.append({"key": mk, "label": mk})

    _Q_TO_MM = {"1": "03", "2": "06", "3": "09", "4": "12"}

    def _eval_single_region_cell(
        region: str,
        val: float,
        fcst: float | None,
        prev: float | None,
        fkind: str,
        lower_is_strong: bool,
    ) -> tuple[str, str, str, str]:
        """Returns (surprise, eurUsdDir, eurUsdLabel, reason) for one region's data point."""
        tol = 5.0 if fkind == "k" else 0.04
        surprise = "inline"
        basis = "fcst"
        delta = 0.0
        if fcst is not None:
            delta = val - fcst
            if delta > tol:
                surprise = "beat"
            elif delta < -tol:
                surprise = "miss"
        elif prev is not None:
            basis = "prev"
            delta = val - prev
            if delta > tol:
                surprise = "beat"
            elif delta < -tol:
                surprise = "miss"

        # If inline with forecast, check subtle trend vs previous
        if surprise == "inline" and fcst is not None and prev is not None:
            d_prev = val - prev
            if abs(d_prev) > tol * 2.0:
                basis = "trend"
                delta = d_prev
                surprise = "beat" if d_prev > 0 else "miss"

        if surprise == "inline":
            return "inline", "neutral", "Neutral →", "Im Rahmen der Prognose"

        is_bull_for_region = (surprise == "beat") if not lower_is_strong else (surprise == "miss")
        if region == "eur":
            eur_dir = "bull" if is_bull_for_region else "bear"
        else:  # dxy / usd
            eur_dir = "bear" if is_bull_for_region else "bull"

        eur_lbl = "EUR/USD ↑" if eur_dir == "bull" else "EUR/USD ↓"
        d_str = _fmt_val(delta, "k" if fkind == "k" else "pct_signed")
        if basis == "fcst":
            cmp_txt = f"über Prog. ({d_str})" if delta > 0 else f"unter Prog. ({d_str})"
        elif basis == "trend":
            cmp_txt = f"Inline · Trend {d_str} vs. Vorm."
        else:
            cmp_txt = f"{d_str} vs. Vormonat"

        if region == "eur":
            fx_hint = "EUR stark" if is_bull_for_region else "EUR schwach"
        else:
            fx_hint = "DXY stark" if is_bull_for_region else "DXY schwach"
        return surprise, eur_dir, eur_lbl, f"{fx_hint} · {cmp_txt}"

    def _build_matrix_rows(region: str, specs: list[tuple[str, str, str, dict[str, dict[str, Any]], str, bool, bool]]) -> list[dict[str, Any]]:
        out_rows: list[dict[str, Any]] = []
        month_set = set(sorted_months)
        for rid, rlabel, runit, rec_map, fkind, lower_is_strong, is_quarterly in specs:
            cells: dict[str, dict[str, Any]] = {}
            latest_mk = ""
            latest_cell: dict[str, Any] | None = None

            for pkey, rec in sorted(rec_map.items()):
                mk = pkey
                q_tag = ""
                if is_quarterly:
                    mq = re.match(r"^(\d{4})-Q([1-4])$", pkey)
                    if not mq:
                        continue
                    mk = f"{mq.group(1)}-{_Q_TO_MM[mq.group(2)]}"
                    q_tag = f"Q{mq.group(2)}"
                if mk not in month_set:
                    continue

                val = rec["val"]
                fcst = rec.get("fcst")
                prev = rec.get("prev")
                dt_iso = str(rec.get("date") or "")[:10]
                try:
                    dt_de = datetime.strptime(dt_iso, "%Y-%m-%d").strftime("%d.%m.%Y")
                except Exception:
                    dt_de = dt_iso

                sur, ed, elbl, rsn = _eval_single_region_cell(region, val, fcst, prev, fkind, lower_is_strong)
                fx_rx = _lookup_fx_reaction(dt_iso) if len(dt_iso) == 10 else {"dayPips": None, "rangePips": None}
                cell = {
                    "val": val,
                    "str": _fmt_val(val, fkind),
                    "fcstStr": _fmt_val(fcst, fkind),
                    "prevStr": _fmt_val(prev, fkind),
                    "dateIso": dt_iso,
                    "dateDe": dt_de,
                    "period": rec.get("periodLabel") or mk,
                    "qTag": q_tag,
                    "surprise": sur,
                    "eurUsdDir": ed,
                    "eurUsdLabel": elbl,
                    "reason": rsn,
                    "dayPips": fx_rx.get("dayPips"),
                    "rangePips": fx_rx.get("rangePips"),
                }
                cells[mk] = cell
                if mk >= latest_mk:
                    latest_mk = mk
                    latest_cell = cell

            out_rows.append({
                "id": rid,
                "label": rlabel,
                "unit": runit,
                "isQuarterly": is_quarterly,
                "latestMonthKey": latest_mk,
                "latestPeriod": latest_cell["period"] if latest_cell else "—",
                "latestStr": latest_cell["str"] if latest_cell else "—",
                "eurUsdDir": latest_cell["eurUsdDir"] if latest_cell else "neutral",
                "eurUsdLabel": latest_cell["eurUsdLabel"] if latest_cell else "Neutral →",
                "reason": latest_cell["reason"] if latest_cell else "Keine Daten",
                "cells": cells,
            })
        return out_rows

    eur_matrix_rows = _build_matrix_rows("eur", [
        ("cpi", "CPI (HVPI YoY)", "%", cmp_store["cpi"]["eur"], "pct", False, False),
        ("pce", "Core CPI (Kern YoY)", "%", cmp_store["pce"]["eur"], "pct", False, False),
        ("ppi", "PPI (Erzeuger MoM)", "%", cmp_store["ppi"]["eur"], "pct_signed", False, False),
        ("retail", "Retail Sales (MoM)", "%", cmp_store["retail"]["eur"], "pct_signed", False, False),
        ("unemp", "Arbeitslosenquote", "%", cmp_store["nfp"]["eur"], "pct", True, False),
        ("gdp", "GDP / BIP (QoQ)", "%", cmp_store["gdp"]["eur"], "pct_signed", False, True),
    ])

    dxy_matrix_rows = _build_matrix_rows("dxy", [
        ("cpi", "CPI (Inflation YoY)", "%", cmp_store["cpi"]["usd"], "pct", False, False),
        ("pce", "Core PCE (YoY)", "%", cmp_store["pce"]["usd"], "pct", False, False),
        ("nfp", "NFP (Stellen K)", "K", cmp_store["nfp"]["usd"], "k", False, False),
        ("unemp", "Arbeitslosenquote", "%", us_unemp_rec_by_period, "pct", True, False),
        ("ppi", "PPI (Erzeuger MoM)", "%", cmp_store["ppi"]["usd"], "pct_signed", False, False),
        ("retail", "Retail Sales (MoM)", "%", cmp_store["retail"]["usd"], "pct_signed", False, False),
        ("gdp", "GDP / BIP (QoQ ann.)", "%", cmp_store["gdp"]["usd"], "pct_signed", False, True),
    ])

    # ------------------------------------------------------------------
    # PART D: Side-by-Side USA & Eurozone Archive measured on official
    # ECB EUR/USD Reference Rate Windows (14:15 Europe/Vienna fixing)
    # ------------------------------------------------------------------
    try:
        from zoneinfo import ZoneInfo
        _TZ_VIENNA = ZoneInfo("Europe/Vienna")
    except Exception:
        _TZ_VIENNA = timezone(timedelta(hours=1))

    # Precompute ECB fixing timestamps in Europe/Vienna (14:15 local time each ECB business day)
    ecb_fixings: list[tuple[datetime, str, float]] = []
    for d_iso, rate_v in ecb_ref_rates:
        try:
            y_i, m_i, d_i = int(d_iso[0:4]), int(d_iso[5:7]), int(d_iso[8:10])
            fix_dt = datetime(y_i, m_i, d_i, 14, 15, 0, tzinfo=_TZ_VIENNA)
            ecb_fixings.append((fix_dt, d_iso, rate_v))
        except Exception:
            pass
    ecb_fixings.sort(key=lambda x: x[0])

    def _lookup_ecb_window(rel_vienna: datetime) -> dict[str, Any]:
        if len(ecb_fixings) < 2:
            return {"pips": None, "pct": None, "winKey": "", "winLabel": ""}
        before_idx = -1
        after_idx = -1
        for i, (fdt, _, _) in enumerate(ecb_fixings):
            if fdt < rel_vienna:
                before_idx = i
            elif fdt > rel_vienna:
                after_idx = i
                break
        if before_idx < 0 or after_idx < 0:
            return {"pips": None, "pct": None, "winKey": "", "winLabel": ""}
        _, b_iso, b_rate = ecb_fixings[before_idx]
        _, a_iso, a_rate = ecb_fixings[after_idx]
        pips = round((a_rate - b_rate) * 10000.0, 1)
        pct = round(((a_rate / b_rate) - 1.0) * 100.0, 2) if b_rate else 0.0
        win_lbl = f"{b_iso[8:10]}.{b_iso[5:7]}. bis {a_iso[8:10]}.{a_iso[5:7]}."
        return {
            "pips": pips,
            "pct": pct,
            "winKey": f"{b_iso}_{a_iso}",
            "winLabel": win_lbl,
        }

    _MON_DE_LONG = {
        "jan": "Jan.", "feb": "Feb.", "mar": "Mär.", "apr": "Apr.", "may": "Mai", "jun": "Jun.",
        "jul": "Jul.", "aug": "Aug.", "sep": "Sep.", "oct": "Okt.", "nov": "Nov.", "dec": "Dez.",
    }

    def _fmt_period_de_full(raw_p: Any, fallback_iso: str) -> str:
        p = str(raw_p or "").strip()
        mq = re.match(r"^Q([1-4])\s+(\d{4})$", p, re.I)
        if mq:
            return f"Q{mq.group(1)} {mq.group(2)}"
        mm = re.match(r"^([A-Za-z]{3})\.?\s+(\d{4})$", p)
        if mm:
            m_de = _MON_DE_LONG.get(mm.group(1).lower())
            if m_de:
                return f"{m_de} {mm.group(2)}"
        try:
            dt = datetime.strptime(fallback_iso[:10], "%Y-%m-%d")
            m_de = ["", "Jan.", "Feb.", "Mär.", "Apr.", "Mai", "Jun.", "Jul.", "Aug.", "Sep.", "Okt.", "Nov.", "Dez."][dt.month]
            return f"{m_de} {dt.year}"
        except Exception:
            return p or fallback_iso[:7]

    def _fmt_de_num(val: float | None, mode: str) -> str:
        if val is None:
            return "—"
        if mode == "jobs":
            # TradingView NFP is in thousands (e.g. -6 => -6 000, 165 => +165 000)
            n = int(round(val * 1000))
            sgn = "+" if n > 0 else ("−" if n < 0 else "")
            digits = f"{abs(n):,}".replace(",", " ")
            return f"{sgn}{digits}"
        if mode == "pct_signed":
            sgn = "+" if val > 0 else ("−" if val < 0 else "")
            return f"{sgn}{abs(val):.1f} %".replace(".", ",")
        # unsigned / standard pct (keep minus if negative)
        sgn = "−" if val < 0 else ""
        return f"{sgn}{abs(val):.1f} %".replace(".", ",")

    def _parse_tv_vienna(raw_date: Any) -> datetime | None:
        s = str(raw_date or "").strip()
        if not s:
            return None
        try:
            if s.endswith("Z"):
                s = s[:-1] + "+00:00"
            dt_u = datetime.fromisoformat(s)
            if dt_u.tzinfo is None:
                dt_u = dt_u.replace(tzinfo=timezone.utc)
            return dt_u.astimezone(_TZ_VIENNA)
        except Exception:
            return None

    # Exact specs matching USA & Eurozone tables
    # key: (country, lower_title) -> (region, ind_key, ind_label, subtitle, unit_lbl, fmt_mode, url)
    _SPLIT_SPECS: dict[tuple[str, str], tuple[str, str, str, str, str, str, str]] = {
        # USA
        ("US", "inflation rate yoy"): ("usa", "CPI", "CPI", "", "J/J", "pct", "https://www.bls.gov/cpi/"),
        ("US", "inflation rate mom"): ("usa", "CPI_MOM", "CPI", "", "M/M", "pct_signed", "https://www.bls.gov/cpi/"),
        ("US", "unemployment rate"): ("usa", "Arbeitslosenquote", "Arbeitslosenquote", "", "Niveau", "pct", "https://www.bls.gov/cps/"),
        ("US", "non farm payrolls"): ("usa", "NFP", "NFP", "", "Stellen", "jobs", "https://www.bls.gov/ces/"),
        ("US", "core pce price index mom"): ("usa", "Kern-PCE", "Kern-PCE", "", "M/M", "pct", "https://www.bea.gov/data/personal-consumption-expenditures-price-index"),
        ("US", "gdp growth rate qoq adv"): ("usa", "BIP (GDP)", "BIP (GDP)", "Erste Schätzung", "Q/Q annualisiert", "pct", "https://www.bea.gov/data/gdp/gross-domestic-product"),
        ("US", "gdp growth rate qoq 2nd est"): ("usa", "BIP (GDP)", "BIP (GDP)", "Zweite Schätzung", "Q/Q annualisiert", "pct", "https://www.bea.gov/data/gdp/gross-domestic-product"),
        ("US", "gdp growth rate qoq final"): ("usa", "BIP (GDP)", "BIP (GDP)", "Endwert", "Q/Q annualisiert", "pct", "https://www.bea.gov/data/gdp/gross-domestic-product"),
        ("US", "ppi mom"): ("usa", "PPI", "PPI", "", "M/M", "pct", "https://www.bls.gov/ppi/"),
        ("US", "retail sales mom"): ("usa", "Einzelhandel", "Einzelhandel", "", "M/M", "pct", "https://www.census.gov/retail/sales.html"),
        # Eurozone
        ("EU", "gdp growth rate qoq flash"): ("eurozone", "BIP (GDP)", "BIP (GDP)", "Schnellschätzung", "Q/Q", "pct", "https://ec.europa.eu/eurostat/web/national-accounts"),
        ("EU", "gdp growth rate qoq 2nd est"): ("eurozone", "BIP (GDP)", "BIP (GDP)", "Zweite Schätzung", "Q/Q", "pct", "https://ec.europa.eu/eurostat/web/national-accounts"),
        ("EU", "gdp growth rate qoq 3rd est"): ("eurozone", "BIP (GDP)", "BIP (GDP)", "Schätzung/Revision", "Q/Q", "pct", "https://ec.europa.eu/eurostat/web/national-accounts"),
        ("EU", "employment change qoq prel"): ("eurozone", "Beschäftigung", "Beschäftigung", "Schnellschätzung", "Q/Q", "pct", "https://ec.europa.eu/eurostat/web/labour-market"),
        ("EU", "employment change qoq final"): ("eurozone", "Beschäftigung", "Beschäftigung", "Schätzung/Revision", "Q/Q", "pct", "https://ec.europa.eu/eurostat/web/labour-market"),
        ("EU", "retail sales mom"): ("eurozone", "Einzelhandel", "Einzelhandel", "", "M/M", "pct", "https://ec.europa.eu/eurostat/web/short-term-business-statistics"),
        ("EU", "ppi mom"): ("eurozone", "PPI", "PPI", "", "M/M", "pct", "https://ec.europa.eu/eurostat/web/short-term-business-statistics"),
        ("EU", "unemployment rate"): ("eurozone", "Arbeitslosenquote", "Arbeitslosenquote", "", "Niveau", "pct", "https://ec.europa.eu/eurostat/web/labour-market"),
        ("EU", "inflation rate yoy flash"): ("eurozone", "HVPI (CPI)", "HVPI (CPI)", "Schnellschätzung", "J/J", "pct", "https://ec.europa.eu/eurostat/web/hicp"),
        ("EU", "inflation rate yoy final"): ("eurozone", "HVPI (CPI)", "HVPI (CPI)", "Endwert", "J/J", "pct", "https://ec.europa.eu/eurostat/web/hicp"),
        ("EU", "industrial production mom"): ("eurozone", "Industrieproduktion", "Industrieproduktion", "", "M/M", "pct", "https://ec.europa.eu/eurostat/web/short-term-business-statistics"),
    }

    # Pre-index US CPI MoM by release date so CPI YoY + MoM merge cleanly into one row (and MoM-only rows still appear!)
    us_cpi_mom_by_date: dict[str, tuple[float, float | None, str, datetime]] = {}
    us_cpi_yoy_dates: set[str] = set()
    for ev in events:
        if str(ev.get("country") or "").upper() == "US":
            tl = str(ev.get("title") or "").strip().lower()
            v_dt = _parse_tv_vienna(ev.get("date"))
            act_v = _num(ev.get("actual"))
            fcst_v = _num(ev.get("forecast"))
            if v_dt and act_v is not None:
                d_key = v_dt.strftime("%Y-%m-%d")
                if tl == "inflation rate mom":
                    us_cpi_mom_by_date[d_key] = (act_v, fcst_v, _fmt_period_de_full(ev.get("period"), d_key), v_dt)
                elif tl == "inflation rate yoy":
                    us_cpi_yoy_dates.add(d_key)

    split_rows_all: list[dict[str, Any]] = []
    seen_split_keys: set[tuple[str, str, str, str]] = set()

    for ev in events:
        c = str(ev.get("country") or "").upper()
        tl = str(ev.get("title") or "").strip().lower()
        spec = _SPLIT_SPECS.get((c, tl))
        if not spec:
            continue
        region, ind_key, ind_label, sub_lbl, unit_lbl, fmt_mode, src_url = spec
        v_dt = _parse_tv_vienna(ev.get("date"))
        act_v = _num(ev.get("actual"))
        fcst_v = _num(ev.get("forecast"))
        if v_dt is None or act_v is None:
            continue
        d_iso = v_dt.strftime("%Y-%m-%d")
        # Skip standalone CPI_MOM when CPI YoY exists on the same date (we merge MoM under YoY)
        fcst1_str, fcst2_str = "—", ""
        surprise_flag = "inline"
        tol_s = 5.0 if fmt_mode == "jobs" else 0.04
        if fcst_v is not None:
            if act_v - fcst_v > tol_s:
                surprise_flag = "beat"
            elif act_v - fcst_v < -tol_s:
                surprise_flag = "miss"

        if ind_key == "CPI_MOM":
            if d_iso in us_cpi_yoy_dates:
                continue
            # MoM-only CPI release (e.g. Oct 2026 where YoY wasn't published)
            ind_key = "CPI"
            sub_lbl = "Jahresrate laut BLS nicht verfügbar"
            val1_str, unit1_str = "—", ""
            val2_str, unit2_str = _fmt_de_num(act_v, "pct_signed"), "M/M"
            fcst1_str = "—"
            fcst2_str = _fmt_de_num(fcst_v, "pct_signed") if fcst_v is not None else "—"
        else:
            val1_str = _fmt_de_num(act_v, fmt_mode)
            unit1_str = unit_lbl
            fcst1_str = _fmt_de_num(fcst_v, fmt_mode) if fcst_v is not None else "—"
            val2_str, unit2_str = "", ""
            if region == "usa" and ind_key == "CPI" and d_iso in us_cpi_mom_by_date:
                mom_v, mom_f = us_cpi_mom_by_date[d_iso][0], us_cpi_mom_by_date[d_iso][1]
                val2_str = _fmt_de_num(mom_v, "pct_signed")
                unit2_str = "M/M"
                fcst2_str = _fmt_de_num(mom_f, "pct_signed") if mom_f is not None else "—"

        dedup_sig = (region, d_iso, ind_key, sub_lbl)
        if dedup_sig in seen_split_keys:
            continue
        seen_split_keys.add(dedup_sig)

        ecb_w = _lookup_ecb_window(v_dt)
        if ecb_w["pips"] is None:
            continue

        split_rows_all.append({
            "region": region,
            "sortTs": int(v_dt.timestamp()),
            "dateDe": v_dt.strftime("%d.%m.%Y"),
            "timeVienna": v_dt.strftime("%H:%M Wien"),
            "indKey": ind_key,
            "label": ind_label,
            "sub": sub_lbl,
            "url": src_url,
            "period": _fmt_period_de_full(ev.get("period"), d_iso),
            "fcst1": fcst1_str,
            "fcst2": fcst2_str,
            "val1": val1_str,
            "unit1": unit1_str,
            "val2": val2_str,
            "unit2": unit2_str,
            "surprise": surprise_flag,
            "pips": ecb_w["pips"],
            "pct": ecb_w["pct"],
            "winKey": ecb_w["winKey"],
            "winLabel": ecb_w["winLabel"],
        })

    # Count releases per ECB window across ALL regions to flag "weitere Termine"
    win_counts: dict[str, int] = {}
    for row in split_rows_all:
        wk = row["winKey"]
        if wk:
            win_counts[wk] = win_counts.get(wk, 0) + 1
    for row in split_rows_all:
        row["multiInWindow"] = win_counts.get(row["winKey"], 0) > 1
        row.pop("winKey", None)

    usa_split = sorted([r for r in split_rows_all if r["region"] == "usa"], key=lambda x: (x["sortTs"], x["label"]), reverse=True)
    eu_split = sorted([r for r in split_rows_all if r["region"] == "eurozone"], key=lambda x: (x["sortTs"], x["label"]), reverse=True)
    for r in usa_split:
        r.pop("region", None)
        r.pop("sortTs", None)
    for r in eu_split:
        r.pop("region", None)
        r.pop("sortTs", None)

    return {
        "asOf": today_dt.strftime("%d.%m.%Y"),
        "source": "TradingView Economic Calendar (US & EU) · EZB-Referenzkurs (EXR/D.USD.EUR.SP00.A)",
        "comparisonTables": comparison_tables,
        "regionMatrices": {
            "months": months_meta,
            "eur": eur_matrix_rows,
            "dxy": dxy_matrix_rows,
        },
        "ecbSplitArchive": {
            "usa": usa_split,
            "eurozone": eu_split,
        },
        "eventReactions": reactions,
    }


def build_macro_cycle_payload(data: dict[str, Any], fx_raw: dict[str, Any] | None = None) -> dict[str, Any]:
    """Computes live 4-Quadrant Economic Cycle coordinates (Growth vs. Inflation)
    for both USA and Eurozone using live macro, yield-curve, credit & volatility feeds:
      Quad #1: Aufschwung (Expansion ↑, Disinflation ←)
      Quad #2: Boom / Reflation (Expansion ↑, Inflation →)
      Quad #3: Abschwung / Stagflation (Kontraktion ↓, Inflation →)
      Quad #4: Rezession / Deflation (Kontraktion ↓, Disinflation ←)
    """
    mc = data.get("marketContext") or {}
    pmi = mc.get("pmi") or {}
    vix_obj = mc.get("vix") or {}
    fxd = data.get("fxDesk") or {}
    pe = fxd.get("policyError") or {}
    ism = pe.get("ism") or {}
    claims = pe.get("claims") or {}
    steep = pe.get("steep") or {}
    hy = fxd.get("hyOas") or {}
    yc = ((fxd.get("realCurve") or {}).get("us2s10s")) or {}
    rm = (data.get("macroHistory1Y") or {}).get("regionMatrices") or {}

    def _clamp(v: float, lo: float = -92.0, hi: float = 92.0) -> float:
        return round(max(lo, min(hi, v)), 1)

    def _latest_and_prev_from_matrix(region: str, row_id: str) -> tuple[float | None, float | None]:
        rows = rm.get(region) or []
        for row in rows:
            if row.get("id") == row_id:
                cells = row.get("cells") or {}
                keys = sorted(cells.keys())
                if not keys:
                    return None, None
                v_last = cells[keys[-1]].get("val")
                v_prev = cells[keys[-4]].get("val") if len(keys) >= 4 else (cells[keys[0]].get("val") if len(keys) >= 2 else None)
                return (float(v_last) if v_last is not None else None), (float(v_prev) if v_prev is not None else None)
        return None, None

    # ---- Pull live US inputs ----
    us_gdp, us_gdp_prev = _latest_and_prev_from_matrix("dxy", "gdp")
    us_cpi, us_cpi_prev = _latest_and_prev_from_matrix("dxy", "cpi")
    us_pce, us_pce_prev = _latest_and_prev_from_matrix("dxy", "pce")
    us_nfp, _ = _latest_and_prev_from_matrix("dxy", "nfp")
    us_ret, _ = _latest_and_prev_from_matrix("dxy", "retail")
    us_pmi = pmi.get("usdComposite")
    us_pmi_prev = pmi.get("usdCompositePrev")
    ism_orders = ism.get("orders")
    ism_prices = ism.get("prices")
    ism_srv_prices = ism.get("srvPrices")
    claims_k = claims.get("valK")
    hy_bps = hy.get("bps")
    vix_val = vix_obj.get("value")
    vix_prev = vix_obj.get("previous")
    vix_hist = vix_obj.get("history") or []
    vix_5d_ago = vix_hist[-6]["v"] if len(vix_hist) >= 6 else vix_prev
    vix_d5 = round(float(vix_val) - float(vix_5d_ago), 2) if (vix_val is not None and vix_5d_ago is not None) else None

    move_obj = ((fx_raw or {}).get("yf") or {}).get("move") or {}
    move_val = move_obj.get("last")
    move_d5_pct = move_obj.get("d5Pct")

    us2y = yc.get("legB") or steep.get("us2y")
    us10y = yc.get("legA") or steep.get("us10y")
    s2s10s_bps = yc.get("bps") if yc.get("bps") is not None else steep.get("s2s10sBps")
    us2y_d5 = yc.get("us2D5Bps") if yc.get("us2D5Bps") is not None else steep.get("us2yD10Bps")
    us10y_d5 = yc.get("us10D5Bps") if yc.get("us10D5Bps") is not None else steep.get("us10yD10Bps")
    yc_regime_key = yc.get("regimeKey") or ""
    yc_regime_lbl = yc.get("regime") or "—"

    # ---- Compute US Growth Score (y in [-100, +100]) ----
    us_g_pts: list[float] = []
    if us_gdp is not None:
        # 2.0% is neutral trend; 4%+ strong boom; <0.5% contraction
        us_g_pts.append((us_gdp - 1.8) * 18.0)
    if us_pmi is not None:
        us_g_pts.append((float(us_pmi) - 50.0) * 9.0)
    if ism_orders is not None:
        us_g_pts.append((float(ism_orders) - 50.0) * 7.5)
    if claims_k is not None:
        # <200k strong (+45), 240k neutral-weak (-15), >280k recession (-75)
        us_g_pts.append((230.0 - float(claims_k)) * 1.1)
    if us_nfp is not None:
        # Drag slightly if latest NFP dipped negative
        us_g_pts.append(max(-45.0, min(45.0, (us_nfp - 80.0) * 0.35)))
    if hy_bps is not None:
        if float(hy_bps) > 450:
            us_g_pts.append(-50.0)
        elif float(hy_bps) > 380:
            us_g_pts.append(-15.0)
        else:
            us_g_pts.append(20.0)
    us_y = _clamp(sum(us_g_pts) / len(us_g_pts)) if us_g_pts else 20.0

    # ---- Compute US Inflation Score (x in [-100, +100]) ----
    us_i_pts: list[float] = []
    if us_pce is not None:
        lvl = (us_pce - 2.3) * 38.0
        mom = ((us_pce - us_pce_prev) * 45.0) if us_pce_prev is not None else 0.0
        us_i_pts.append(lvl + mom)
    if us_cpi is not None:
        lvl = (us_cpi - 2.4) * 32.0
        mom = ((us_cpi - us_cpi_prev) * 35.0) if us_cpi_prev is not None else 0.0
        us_i_pts.append(lvl + mom)
    if ism_prices is not None:
        us_i_pts.append((float(ism_prices) - 55.0) * 3.5)
    if ism_srv_prices is not None:
        us_i_pts.append((float(ism_srv_prices) - 55.0) * 3.0)
    us_x = _clamp(sum(us_i_pts) / len(us_i_pts)) if us_i_pts else 35.0

    # ---- Pull live Eurozone inputs ----
    eu_gdp, eu_gdp_prev = _latest_and_prev_from_matrix("eur", "gdp")
    eu_cpi, eu_cpi_prev = _latest_and_prev_from_matrix("eur", "cpi")
    eu_core, eu_core_prev = _latest_and_prev_from_matrix("eur", "pce")
    eu_ppi, _ = _latest_and_prev_from_matrix("eur", "ppi")
    eu_unemp, eu_unemp_prev = _latest_and_prev_from_matrix("eur", "unemp")
    eu_pmi = pmi.get("eurComposite")

    # ---- Compute Eurozone Growth Score (y) ----
    eu_g_pts: list[float] = []
    if eu_gdp is not None:
        lvl = (eu_gdp - 0.35) * 65.0
        mom = ((eu_gdp - eu_gdp_prev) * 55.0) if eu_gdp_prev is not None else 0.0
        eu_g_pts.append(lvl + mom)
    if eu_pmi is not None:
        eu_g_pts.append((float(eu_pmi) - 51.5) * 14.0)
    if eu_unemp is not None and eu_unemp_prev is not None:
        # Rising unemployment drags growth score down
        eu_g_pts.append((eu_unemp_prev - eu_unemp) * 110.0)
    eu_y = _clamp(sum(eu_g_pts) / len(eu_g_pts)) if eu_g_pts else -10.0

    # ---- Compute Eurozone Inflation Score (x) ----
    eu_i_pts: list[float] = []
    if eu_cpi is not None:
        lvl = (eu_cpi - 2.3) * 34.0
        mom = ((eu_cpi - eu_cpi_prev) * 28.0) if eu_cpi_prev is not None else 0.0
        eu_i_pts.append(lvl + mom)
    if eu_core is not None:
        lvl = (eu_core - 2.2) * 36.0
        mom = ((eu_core - eu_core_prev) * 35.0) if eu_core_prev is not None else 0.0
        eu_i_pts.append(lvl + mom)
    if eu_ppi is not None:
        eu_i_pts.append(max(-50.0, min(65.0, eu_ppi * 22.0)))
    eu_x = _clamp(sum(eu_i_pts) / len(eu_i_pts)) if eu_i_pts else 30.0

    def _classify_quad(x: float, y: float) -> int:
        if y >= 0 and x < 0:
            return 1
        if y >= 0 and x >= 0:
            return 2
        if y < 0 and x >= 0:
            return 3
        return 4

    us_quad = _classify_quad(us_x, us_y)
    eu_quad = _classify_quad(eu_x, eu_y)

    # Detect nuanced transition phase for USA
    us_late_cycle_flags = 0
    if yc_regime_key == "BEAR_FLAT" or (us2y_d5 is not None and us10y_d5 is not None and us2y_d5 > us10y_d5 and us2y_d5 > 4):
        us_late_cycle_flags += 1
    if vix_val is not None and float(vix_val) >= 21.0:
        us_late_cycle_flags += 1
    if us_nfp is not None and us_nfp < 50:
        us_late_cycle_flags += 1
    if us_pmi is not None and us_pmi_prev is not None and float(us_pmi) < float(us_pmi_prev):
        us_late_cycle_flags += 1

    quad_names = {1: "Quad #1 · Aufschwung", 2: "Quad #2 · Boom", 3: "Quad #3 · Abschwung", 4: "Quad #4 · Rezession"}
    us_phase = quad_names[us_quad]
    if us_quad == 2 and us_late_cycle_flags >= 2:
        us_phase = "Spätes Quad #2 (Boom) → Kante Quad #3"
    elif us_quad == 3 and us_y > -20:
        us_phase = "Quad #3 · Früher Abschwung (Stagflation)"

    eu_phase = quad_names[eu_quad]
    if eu_quad == 3 and eu_y > -20:
        eu_phase = "Eingang Quad #3 (Abschwung / Stagflation)"
    elif eu_quad == 2 and eu_y < 18:
        eu_phase = "Spätes Quad #2 → Eingang Quad #3"

    # EUR/USD cycle bias & concrete diagnosis
    if us_quad == 2 and us_late_cycle_flags >= 2:
        fx_bias_cls = "weak"
        fx_bias_tag = "EUR/USD ↓ Gegenwind (USD-Vorteil)"
        diagnosis = (
            f"Die USA stehen im späten Quad #2 (Boom) direkt an der Kante zu Quad #3: Wachstum hält noch "
            f"(BIP {us_gdp:+.1f}% · ISM Orders {ism_orders or '—'} · Claims {claims_k or '—'}k), aber steigende Inflation "
            f"(Core PCE {us_pce or '—'}% · CPI {us_cpi or '—'}%) zwingt die Fed zu hohen kurzen Zinsen (US02Y {us2y or '—'}%). "
            f"Solange das US-Wachstum nicht bricht (Policy-Error {pe.get('hits', 0)}/3), bleibt der USD im Vorteil — "
            f"während Europa bereits an der Schwelle zu Quad #3 (langsameres Wachstum bei hoher Inflation) steht."
        )
    elif us_quad == 1:
        fx_bias_cls = "strong"
        fx_bias_tag = "EUR/USD ↑ Rückenwind (Risk-On)"
        diagnosis = (
            "Goldilocks-Umfeld (Quad #1): Wachstum zieht an, während der Inflationsdruck fällt. "
            "Notenbanken können entspannt bleiben, Risk-On-Kapital fließt aus dem US-Dollar heraus in zyklische Assets und den Euro."
        )
    elif us_quad == 2:
        fx_bias_cls = "neutral"
        fx_bias_tag = "EUR/USD ↔ Zinsdifferenz entscheidet"
        diagnosis = (
            "Reflations-/Boom-Phase (Quad #2): Wachstum und Inflation laufen parallel nach oben. "
            "Entscheidend für EUR/USD ist, ob die Fed (US02Y) oder die EZB (DE02Y) aggressiver strafft."
        )
    elif us_quad == 3:
        fx_bias_cls = "weak"
        fx_bias_tag = "EUR/USD ↓ / Volatil (Stagflation)"
        diagnosis = (
            "Stagflations-Phase (Quad #3): Wachstum schwächt sich ab, während Inflation weiter drückt — Notenbanken stecken in der Zwickmühle. "
            "Hohe kurze Zinsen und nervöse Risikoassets stützen zunächst den USD, bis ein klarer US-Wachstumsbruch Fed-Senkungen erzwingt."
        )
    else:
        fx_bias_cls = "strong"
        fx_bias_tag = "EUR/USD ↑ nach Panik (Fed-Cuts)"
        diagnosis = (
            "Rezessions-/Deflations-Phase (Quad #4): Wachstum und Inflation fallen gemeinsam. "
            "Nach einem möglichen ersten Safe-Haven-USD-Spike stürzen die US02Y-Renditen durch Fed-Zinssenkungen ab → starker struktureller EUR/USD-Rückenwind."
        )

    # Full structured playbook for all 4 Quads (matching the reference framework)
    quads_playbook = [
        {
            "id": 1,
            "code": "Quad #1",
            "name": "Aufschwung",
            "tag": "Goldilocks · High Beta (β)",
            "macro": "Wachstum zieht an ↑ · Inflationsdruck fällt ↓",
            "cb": "Notenbank: Neutral / entspannt",
            "curve": "2Y stabil/leicht ↓ · 10Y leicht ↑ (Bull/Healthy Steepening)",
            "vol": "VIX ↓ (fallend) · MOVE ↓ (ruhig)",
            "longAssets": "Aktien (Tech XLK, Zykliker XLY, Industrie XLI, Materials XLB), Unternehmensanleihen",
            "shortAssets": "US-Dollar (USD ↓), Staatsanleihen, Defensives (Utilities XLU, Staples XLP)",
            "eurUsdTag": "EUR/USD ↑ Bullish",
            "eurUsdCls": "strong",
            "eurUsdImpl": "Beste Phase für EUR/USD-Longs: Fallende US-Inflation nimmt Druck von der Fed, Risk-On-Kapital fließt aus dem sicheren USD in Europa & zyklische Währungen.",
        },
        {
            "id": 2,
            "code": "Quad #2",
            "name": "Boom",
            "tag": "Reflation · High Beta (β)",
            "macro": "Wachstum zieht an ↑ · Inflationsdruck steigt ↑",
            "cb": "Notenbank: Hawkish (Zinsen oben / Straffung)",
            "curve": "2Y ↑ & 10Y ↑ (spät: 2Y ↑↑ schneller = Bear Flattening)",
            "vol": "VIX ↓ bis neutral · MOVE neutral bis anziehend",
            "longAssets": "Aktien (Tech XLK, Industrie XLI, Energie XLE, Finanzen XLF), Rohstoffe, High-Yield / Corp. Bonds",
            "shortAssets": "Staatsanleihen (Kurse ↓ / Renditen ↑), Utilities (XLU), Staples (XLP)",
            "eurUsdTag": "Früh: ↑ · Spät-Boom: EUR/USD ↓",
            "eurUsdCls": "weak",
            "eurUsdImpl": "Zweigeteilt: Im frühen Boom hilft Risk-On dem EUR. Im späten Boom (aktuell!) zwingt steigende Inflation die Fed zu hohen 2Y-Renditen (Bear Flattening) → klarer USD-Vorteil & Gegenwind für EUR/USD.",
        },
        {
            "id": 3,
            "code": "Quad #3",
            "name": "Abschwung",
            "tag": "Stagflation · Low Beta (β)",
            "macro": "Wachstum sinkt ↓ · Inflationsdruck steigt weiter ↑",
            "cb": "Notenbank: Zwickmühle („Fucked“ — kann nicht senken)",
            "curve": "2Y klebt hoch ↑ (straffe Fed) · 10Y schwächer → flach/invertiert",
            "vol": "VIX ↑ (nervös) · MOVE ↑ (Bond-Stress)",
            "longAssets": "Rohstoffe / Energie (XLE), Defensives (Utilities XLU, Staples XLP, Healthcare XLV), Cash aufbauen",
            "shortAssets": "Zyklische Aktien (XLY, XLK, Materials XLB), Unternehmensanleihen (Spreads weiten sich)",
            "eurUsdTag": "EUR/USD ↓ / Volatil",
            "eurUsdCls": "weak",
            "eurUsdImpl": "Gefährlich für EUR-Longs: Hohe US-Kurzfristzinsen + Risk-Off stützen den USD, während energie-/exportabhängige Eurozone stärker leidet. Erst ein echter US-Policy-Error (Claims >240k, ISM <48) leitet die Wende ein.",
        },
        {
            "id": 4,
            "code": "Quad #4",
            "name": "Rezession",
            "tag": "Deflation · Low Beta (β)",
            "macro": "Wachstum sinkt ↓ · Inflationsdruck fällt ↓",
            "cb": "Notenbank: Dovish (aggressive Zinssenkungen)",
            "curve": "2Y ↓↓ stürzt ab · 10Y ↓ (Bull Steepening!)",
            "vol": "VIX hoch/Peak (neutral bis fallend) · MOVE ↓ nach Panik",
            "longAssets": "Cash, Staatsanleihen (Kurse ↑↑), Defensives (Staples XLP, Healthcare XLV, Utilities XLU), USD (nur Phase 1)",
            "shortAssets": "Aktien (Tech XLK, Zykliker XLY, Finanzen XLF), Rohstoffe, High-Yield-Anleihen",
            "eurUsdTag": "Erst ↓ (Panik), dann EUR/USD ↑↑",
            "eurUsdCls": "strong",
            "eurUsdImpl": "Zwei Phasen: Im akuten Crash sucht Kapital kurzzeitig USD-Cash (EUR/USD ↓). Sobald die Fed aber panisch die Zinsen senkt und US02Y kollabiert (Bull Steepening), startet der große strukturelle EUR/USD-Aufwärtstrend.",
        },
    ]

    return {
        "asOf": datetime.now(timezone.utc).strftime("%d.%m.%Y"),
        "usa": {
            "x": us_x,
            "y": us_y,
            "quad": us_quad,
            "phaseLabel": us_phase,
            "lateCycleFlags": us_late_cycle_flags,
            "summary": f"BIP {us_gdp:+.1f}% · Core PCE {us_pce:.1f}% · PMI {us_pmi or '—'}" if (us_gdp is not None and us_pce is not None) else f"PMI {us_pmi or '—'} · CPI {us_cpi or '—'}%",
        },
        "eur": {
            "x": eu_x,
            "y": eu_y,
            "quad": eu_quad,
            "phaseLabel": eu_phase,
            "summary": f"BIP {eu_gdp:+.1f}% · HVPI {eu_cpi:.1f}% · PMI {eu_pmi or '—'}" if (eu_gdp is not None and eu_cpi is not None) else f"PMI {eu_pmi or '—'} · HVPI {eu_cpi or '—'}%",
        },
        "fxBiasTag": fx_bias_tag,
        "fxBiasCls": fx_bias_cls,
        "diagnosis": diagnosis,
        "signals": {
            "us2y": us2y,
            "us10y": us10y,
            "s2s10sBps": s2s10s_bps,
            "us2yD5Bps": us2y_d5,
            "us10yD5Bps": us10y_d5,
            "ycRegime": yc_regime_lbl,
            "vix": vix_val,
            "vixD5": vix_d5,
            "move": round(float(move_val), 2) if move_val is not None else None,
            "moveD5Pct": move_d5_pct,
            "hyOasBps": hy_bps,
            "peHits": pe.get("hits", 0),
        },
        "quads": quads_playbook,
    }


def load_initial_dataset() -> dict[str, Any]:
    """Loads last persisted live snapshot if available, backfilling any new schema keys."""
    base = baseline_dataset()
    candidates = [
        CACHE_PATH,
        CACHE_PATH.parent / "data.json",
        CACHE_PATH.parent / "docs" / "data.json",
    ]
    for path in candidates:
        if path.exists():
            try:
                cached = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(cached, dict) and cached.get("centralBanks") and cached.get("indicators"):
                    if "history" not in cached:
                        cached["history"] = base["history"]
                    if "marketContext" not in cached:
                        cached["marketContext"] = base["marketContext"]
                    return cached
            except Exception:
                continue
    return base


def fetch_all_live() -> dict[str, Any]:
    """Fetches all live feeds in parallel using a ThreadPoolExecutor and merges them cleanly."""
    data = load_initial_dataset()
    source_status: list[dict[str, str]] = []

    tasks = {
        "forexfactory": lambda: fetch_forexfactory_calendar(),
        "fed_fomc_official": lambda: fetch_federalreserve_fomc_official(),
        "tv_actuals": lambda: fetch_tradingview_calendar_actuals(),
        "fxs_actuals": lambda: fetch_fxstreet_calendar_actuals(),
        "myfxbook_actuals": lambda: fetch_myfxbook_calendar_actuals(),
        "ecb_dfr": lambda: fetch_ecb_series("FM", "D.U2.EUR.4F.KR.DFR.LEV", 4),
        "ecb_mrr": lambda: fetch_ecb_series("FM", "D.U2.EUR.4F.KR.MRR_FR.LEV", 4),
        "ecb_mlfr": lambda: fetch_ecb_series("FM", "D.U2.EUR.4F.KR.MLFR.LEV", 4),
        "ecb_eurusd": lambda: fetch_ecb_series("EXR", "D.USD.EUR.SP00.A", 4),
        "ecb_yc_batch": lambda: fetch_ecb_yield_curve_batch(95),
        "us_treasury": lambda: fetch_us_treasury_yields(100),
        "yahoo_irx": lambda: fetch_yahoo_daily_close("^IRX", "1mo", 15),
        "yahoo_2yy": lambda: fetch_yahoo_daily_close("2YY=F", "1mo", 15),
        "yahoo_tnx": lambda: fetch_yahoo_daily_close("^TNX", "3mo", 50),
        "fed_futures": lambda: fetch_fed_futures_path(float(data["centralBanks"]["USD"]["midRate"])),
        "rates_trio_raw": lambda: fetch_rates_trio_futures(),
        "yields_2y_long": lambda: fetch_yields_2y_long_history(5),
        "fx_desk_raw": lambda: fetch_fx_desk_bundle(),
        "macro_1y_raw": lambda: fetch_macro_1y_history_bundle(),
        "nyfed_overnight": lambda: fetch_nyfed_overnight(),
        "yahoo_vix": lambda: fetch_yahoo_daily_close("^VIX", "6mo", 140),
        "stfv_inputs": lambda: fetch_stfv_inputs(),
        "eurostat_gdp": lambda: fetch_eurostat_latest("namq_10_gdp?geo=EA21&s_adj=SCA&na_item=B1GQ&unit=CLV_PCH_PRE&sinceTimePeriod=2025-Q1"),
        "eurostat_unemp": lambda: fetch_eurostat_latest("une_rt_m?geo=EA21&s_adj=SA&age=TOTAL&sex=T&unit=PC_ACT&sinceTimePeriod=2026-04"),
        "eurostat_hicp": lambda: fetch_eurostat_latest("ei_cphi_m?geo=EA21&unit=RT12&indic=TOTAL&sinceTimePeriod=2026-04"),
        "eurostat_core_hicp": lambda: fetch_eurostat_latest("ei_cphi_m?geo=EA21&unit=RT12&indic=CP-HI00XEF&sinceTimePeriod=2026-04"),
        "eurostat_ppi": lambda: fetch_eurostat_latest("sts_inppd_m?geo=EA21&nace_r2=B-E36&s_adj=NSA&unit=PCH_PRE&sinceTimePeriod=2026-06"),
        "bls_us_macro": lambda: fetch_bls_us_macro(),
        "cftc_cot": lambda: fetch_cftc_eur_cot(),
        "cftc_legacy": lambda: fetch_cftc_eur_legacy_cot(),
        "kraken_ohlc": lambda: fetch_kraken_ohlc_all(),
        "smt_ohlc": lambda: fetch_smt_reference_ohlc(),
        "fred_bundle": lambda: _fetch_fred_bundle(),
        "cbw_fed": lambda: fetch_rate_odds_cbw(CBW_FED_URL),
        "cbw_ecb": lambda: fetch_rate_odds_cbw(CBW_ECB_URL),
        "fed_rss": lambda: fetch_rss_news(FED_RSS_URL, "USD", "Federal Reserve", 5),
        "ecb_rss": lambda: fetch_rss_news(ECB_RSS_URL, "EUR", "EZB", 5),
        "news_tracker": lambda: fetch_eurusd_news_tracker(),
        "bank_reports": lambda: fetch_bank_reports(),
    }

    results: dict[str, Any] = {}
    with ThreadPoolExecutor(max_workers=12) as pool:
        future_map = {pool.submit(fn): name for name, fn in tasks.items()}
        for fut in as_completed(future_map):
            name = future_map[fut]
            try:
                res = fut.result()
                if res:
                    if name in ("fred_bundle", "bls_us_macro") and isinstance(res, dict):
                        results.update(res)
                    elif name == "ecb_yc_batch" and isinstance(res, dict):
                        for src_k, dst_k in (
                            ("eur3m", "ecb_yc_3m"),
                            ("eur6m", "ecb_yc_6m"),
                            ("eur1y", "ecb_yc_1y"),
                            ("eur2y", "ecb_yc_2y"),
                            ("eur10y", "ecb_yc_10y"),
                        ):
                            if res.get(src_k):
                                results[dst_k] = res[src_k]
                    else:
                        results[name] = res
                    source_status.append({"name": name, "status": "ok"})
                else:
                    source_status.append({"name": name, "status": "warn"})
            except Exception:
                source_status.append({"name": name, "status": "warn"})

    # Preserve already-captured actuals & speech evaluations from previous snapshot so past releases never revert
    preserved_actuals: dict[str, str] = {}
    preserved_speech_evals: dict[str, dict[str, Any]] = {}
    for prev_ev in data.get("calendar") or []:
        p_key = f"{(prev_ev.get('ccy') or '').upper()}|{(prev_ev.get('sortKey') or '')[:10]}|{(prev_ev.get('title') or '').lower()}"
        p_act = (prev_ev.get("actual") or "").strip()
        if p_act and p_act not in ("Offen", "Vergangen", "—"):
            preserved_actuals[p_key] = p_act
        if isinstance(prev_ev.get("speechEval"), dict):
            preserved_speech_evals[p_key] = prev_ev["speechEval"]

    # Official federalreserve.gov FOMC primary source (Statement, Target Range, Vote & Projections)
    fed_off = results.get("fed_fomc_official")
    fed_primary_actuals: list[dict[str, Any]] = []
    if isinstance(fed_off, dict):
        data["fomcOfficial"] = fed_off
        if fed_off.get("targetHigh") is not None and fed_off.get("dateIso"):
            fed_primary_actuals.append({
                "ccy": "USD",
                "title": "United States Federal Funds Rate",
                "norm": "federal funds rate",
                "utcDate": fed_off["dateIso"],
                "utcHour": int(fed_off.get("utcHour") or 19),
                "dtUtc": datetime.now(timezone.utc),
                "actual": f"{float(fed_off['targetHigh']):.2f}%",
                "forecast": "—",
                "previous": "—",
            })

    # Merge ForexFactory Calendar and enrich with live published Actuals (federalreserve.gov first, then TV/FXS/Mfx)
    if "forexfactory" in results:
        data["calendar"] = results["forexfactory"]
    if data.get("calendar"):
        combined_actuals = (
            fed_primary_actuals
            + (results.get("tv_actuals") or [])
            + (results.get("fxs_actuals") or [])
            + (results.get("myfxbook_actuals") or [])
        )
        data["calendar"] = enrich_calendar_with_actuals(
            data["calendar"],
            combined_actuals,
            preserved_actuals=preserved_actuals,
        )
        # Directly attach official federalreserve.gov FOMC Statement evaluation to the matching calendar row
        if isinstance(fed_off, dict) and fed_off.get("dateIso"):
            for ev in data["calendar"]:
                if (ev.get("ccy") or "").upper() == "USD" and "fomc statement" in (ev.get("title") or "").lower():
                    if (ev.get("sortKey") or "")[:10] == fed_off["dateIso"]:
                        vote_part = f" · Vote {fed_off['vote']}" if fed_off.get("vote") else ""
                        rng_part = f" ({fed_off['rangeText']})" if fed_off.get("rangeText") else ""
                        ev["speechEval"] = {
                            "dir": fed_off.get("eurUsdDir", "NEUTRAL"),
                            "label": fed_off.get("eurUsdLabel", "Neutral →"),
                            "tone": f"{fed_off.get('tone', 'FOMC')} · {fed_off.get('actionLabel', '')}{rng_part}{vote_part}".strip(),
                            "summary": fed_off.get("summaryText") or fed_off.get("decisionText") or "",
                            "source": "federalreserve.gov",
                            "url": fed_off.get("statementUrl") or fed_off.get("calendarUrl") or "",
                        }

    # Merge ECB Rates & EUR/USD
    if "ecb_dfr" in results:
        p, v = results["ecb_dfr"][-1]
        prev = results["ecb_dfr"][-2][1] if len(results["ecb_dfr"]) >= 2 else v
        data["centralBanks"]["EUR"]["depositRate"] = round(v, 2)
        _update_ind(data, "eur_rate", round(v, 2), round(prev, 2), p)
    if "ecb_mrr" in results:
        data["centralBanks"]["EUR"]["mainRefiRate"] = round(results["ecb_mrr"][-1][1], 2)
    if "ecb_mlfr" in results:
        data["centralBanks"]["EUR"]["marginalRate"] = round(results["ecb_mlfr"][-1][1], 2)
    if "ecb_eurusd" in results:
        fx = round(results["ecb_eurusd"][-1][1], 4)
        data["meta"]["spotRate"] = fx
        data["meta"]["ecbRefRate"] = fx

    # Merge Live Multi-Timeframe Candlesticks (Weekly, Daily, 4H, 1H, 15M)
    if "kraken_ohlc" in results:
        data["candles"] = results["kraken_ohlc"]
        if results["kraken_ohlc"].get("spot"):
            data["meta"]["spotRate"] = round(float(results["kraken_ohlc"]["spot"]), 5)

    data.pop("scanner", None)

    # Merge ECB 2Y & 10Y AAA Eurozone Yield Curve
    mc = data["marketContext"]
    if "ecb_yc_2y" in results:
        pts = results["ecb_yc_2y"]
        mc["yields"]["de2y"] = round(pts[-1][1], 2)
        if len(pts) >= 2:
            mc["yields"]["de2yPrev"] = round(pts[-2][1], 2)
        mc["yields"]["asOf"] = pts[-1][0]
    if "ecb_yc_10y" in results:
        pts = results["ecb_yc_10y"]
        mc["yields"]["de10y"] = round(pts[-1][1], 2)
        if len(pts) >= 2:
            mc["yields"]["de10yPrev"] = round(pts[-2][1], 2)

    # Merge CFTC COT Euro FX Positioning (TFF + Legacy Non-Commercials)
    prev_cot_legacy = (mc.get("cot") or {}).get("legacy") or []
    if "cftc_cot" in results:
        mc["cot"] = results["cftc_cot"]
    if "cftc_legacy" in results:
        mc.setdefault("cot", {})["legacy"] = results["cftc_legacy"]
    elif prev_cot_legacy:
        mc.setdefault("cot", {})["legacy"] = prev_cot_legacy

    # Merge Eurostat GDP (+ 6-quarter history), Unemployment & PPI (EA21)
    if "eurostat_gdp" in results:
        pts = results["eurostat_gdp"]
        p, v = pts[-1]
        prev = pts[-2][1] if len(pts) >= 2 else v
        _update_ind(data, "eur_gdp", round(v, 1), round(prev, 1), p)
        if len(pts) >= 6:
            tail = pts[-6:]
            data["history"]["gdp"]["labels"] = [_fmt_quarter_de(x[0]) for x in tail]
            data["history"]["gdp"]["eur"] = [round(x[1], 1) for x in tail]
    if "eurostat_unemp" in results:
        pts = results["eurostat_unemp"]
        p, v = pts[-1]
        prev = pts[-2][1] if len(pts) >= 2 else v
        _update_ind(data, "eur_unemp", round(v, 1), round(prev, 1), _fmt_month_de(p))
    if "eurostat_hicp" in results:
        pts = results["eurostat_hicp"]
        p, v = pts[-1]
        prev = pts[-2][1] if len(pts) >= 2 else v
        _update_ind(data, "eur_cpi", round(v, 1), round(prev, 1), _fmt_month_de(p))
    if "eurostat_core_hicp" in results:
        pts = results["eurostat_core_hicp"]
        p, v = pts[-1]
        prev = pts[-2][1] if len(pts) >= 2 else v
        _update_ind(data, "eur_core_cpi", round(v, 1), round(prev, 1), _fmt_month_de(p))
    if "eurostat_ppi" in results:
        pts = results["eurostat_ppi"]
        p, v = pts[-1]
        prev = pts[-2][1] if len(pts) >= 2 else v
        _update_ind(data, "eur_ppi", round(v, 1), round(prev, 1), _fmt_month_de(p))

    # Merge FRED US Series
    fred_taru_date = ""
    if "fred_tarl" in results and "fred_taru" in results:
        low = results["fred_tarl"][-1][1]
        high = results["fred_taru"][-1][1]
        fred_taru_date = str(results["fred_taru"][-1][0] or "")
        mid = round((low + high) / 2.0, 3)
        data["centralBanks"]["USD"]["targetLow"] = round(low, 2)
        data["centralBanks"]["USD"]["targetHigh"] = round(high, 2)
        data["centralBanks"]["USD"]["midRate"] = mid
        _update_ind(data, "usd_rate", round(mid, 2), period=fred_taru_date)

    # Prefer official federalreserve.gov FOMC Statement target range immediately on FOMC day (FRED lags by 1 business day)
    if (
        isinstance(fed_off, dict)
        and fed_off.get("targetLow") is not None
        and fed_off.get("targetHigh") is not None
        and fed_off.get("dateIso")
        and (not fred_taru_date or str(fed_off["dateIso"]) >= fred_taru_date)
    ):
        o_low = round(float(fed_off["targetLow"]), 2)
        o_high = round(float(fed_off["targetHigh"]), 2)
        o_mid = round((o_low + o_high) / 2.0, 3)
        prev_mid = float(data["centralBanks"]["USD"].get("midRate") or o_mid)
        data["centralBanks"]["USD"]["targetLow"] = o_low
        data["centralBanks"]["USD"]["targetHigh"] = o_high
        data["centralBanks"]["USD"]["midRate"] = o_mid
        _update_ind(
            data,
            "usd_rate",
            round(o_mid, 2),
            previous=round(prev_mid, 2) if abs(prev_mid - o_mid) >= 0.01 else None,
            period=str(fed_off["dateIso"]),
        )

    if "fred_dff" in results:
        data["centralBanks"]["USD"]["effectiveRate"] = round(results["fred_dff"][-1][1], 2)

    us2y_pts = (results.get("us_treasury") or {}).get("us2y") or results.get("fred_dgs2")
    if us2y_pts:
        mc["yields"]["us2y"] = round(us2y_pts[-1][1], 2)
        if len(us2y_pts) >= 2:
            mc["yields"]["us2yPrev"] = round(us2y_pts[-2][1], 2)
        mc["yields"]["asOf"] = us2y_pts[-1][0]
        if "ecb_yc_2y" in results:
            mc["yields"]["history2y"] = _align_spread_history(results["ecb_yc_2y"], us2y_pts, 40)
    elif results.get("yahoo_2yy"):
        # Sync live CME 2Y Yield Futures into Market Pulse so all panels show the exact same US 2Y
        y2_iso, y2_val = results["yahoo_2yy"][-1]
        y2_val = round(float(y2_val), 2)
        hist2 = mc["yields"].get("history2y") or []
        prev_u2 = float(hist2[-1]["us"]) if hist2 else float(mc["yields"].get("us2y") or y2_val)
        if prev_u2 != y2_val:
            mc["yields"]["us2yPrev"] = round(prev_u2, 2)
        mc["yields"]["us2y"] = y2_val
        mc["yields"]["asOf"] = y2_iso
        if hist2 and isinstance(mc["yields"].get("de2y"), (int, float)):
            de2_now = float(mc["yields"]["de2y"])
            pt_new = {"d": _fmt_day_de(y2_iso), "iso": y2_iso, "sp": round((de2_now - y2_val) * 100), "de": round(de2_now, 2), "us": y2_val}
            if hist2[-1].get("iso") == y2_iso:
                hist2[-1] = pt_new
            else:
                hist2.append(pt_new)
                mc["yields"]["history2y"] = hist2[-40:]

    us10y_pts = (results.get("us_treasury") or {}).get("us10y") or results.get("fred_dgs10") or results.get("yahoo_tnx")
    if us10y_pts:
        mc["yields"]["us10y"] = round(us10y_pts[-1][1], 2)
        if len(us10y_pts) >= 2:
            mc["yields"]["us10yPrev"] = round(us10y_pts[-2][1], 2)
        if "ecb_yc_10y" in results:
            mc["yields"]["history10y"] = _align_spread_history(results["ecb_yc_10y"], us10y_pts, 40)

    if results.get("yields_2y_long"):
        mc["yields"]["history2yLong"] = results["yields_2y_long"]

    vix_pts = results.get("yahoo_vix") or results.get("fred_vix")
    if vix_pts:
        mc["vix"]["value"] = round(vix_pts[-1][1], 2)
        if len(vix_pts) >= 2:
            mc["vix"]["previous"] = round(vix_pts[-2][1], 2)
        mc["vix"]["asOf"] = vix_pts[-1][0]
        mc["vix"]["history"] = [
            {"d": _fmt_day_de(d), "iso": d, "v": round(v, 2)}
            for d, v in vix_pts[-40:]
        ]

    if "fred_icsa" in results:
        pts = results["fred_icsa"]
        mc["joblessClaims"]["actual"] = round(pts[-1][1] / 1000.0)
        if len(pts) >= 2:
            mc["joblessClaims"]["previous"] = round(pts[-2][1] / 1000.0)
        mc["joblessClaims"]["period"] = pts[-1][0]
    else:
        # Sync latest published Initial Jobless Claims from enriched calendar if FRED ICSA timed out
        for ev in reversed(data.get("calendar") or []):
            if ev.get("ccy") == "USD" and "unemployment claims" in (ev.get("title") or "").lower():
                act_s = str(ev.get("actual") or "")
                m_a = re.search(r"(\d+(?:\.\d+)?)\s*[kK]", act_s)
                if m_a:
                    mc["joblessClaims"]["actual"] = round(float(m_a.group(1)))
                    m_p = re.search(r"(\d+(?:\.\d+)?)\s*[kK]", str(ev.get("previous") or ""))
                    if m_p:
                        mc["joblessClaims"]["previous"] = round(float(m_p.group(1)))
                    mc["joblessClaims"]["period"] = str(ev.get("sortKey") or "")[:10]
                    break

    if "fred_gdp" in results:
        pts = results["fred_gdp"]
        prev = pts[-2][1] if len(pts) >= 2 else pts[-1][1]
        _update_ind(data, "usd_gdp", round(pts[-1][1], 1), round(prev, 1), pts[-1][0])
        if len(pts) >= 6:
            data["history"]["gdp"]["usd"] = [round(x[1], 1) for x in pts[-6:]]

    cpi_us_pts = results.get("bls_cpi") or results.get("fred_cpi")
    if cpi_us_pts:
        mom = pct_mom(cpi_us_pts)
        if mom:
            _update_ind(data, "usd_cpi", round(mom[0], 2), round(mom[1], 2), _fmt_month_de(cpi_us_pts[-1][0]))
        if len(cpi_us_pts) >= 7:
            moms = [round(((cpi_us_pts[i][1] / cpi_us_pts[i - 1][1]) - 1.0) * 100.0, 2) for i in range(len(cpi_us_pts) - 6, len(cpi_us_pts))]
            data["history"]["cpi"]["usd_cpi_mom"] = moms
            data["history"]["cpi"]["usd_cpi_mom_labels"] = [_fmt_month_de(cpi_us_pts[i][0]) for i in range(len(cpi_us_pts) - 6, len(cpi_us_pts))]

    # Calendar-month-aligned 6M CPI YoY history (Eurostat EA21 HICP vs. BEA/FRED Core PCE)
    eur_hicp_map = {str(p)[:7]: round(float(v), 1) for p, v in (results.get("eurostat_hicp") or [])}
    usd_pce_map: dict[str, float] = {
        "2026-05": 2.9, "2026-06": 3.0, "2026-07": 3.0, "2026-08": 3.0, "2026-09": 3.1, "2026-10": 3.3,
    }
    if "fred_pce" in results:
        pts = results["fred_pce"]
        yoy = pct_yoy(pts)
        if yoy:
            _update_ind(data, "usd_pce", round(yoy[0], 2), round(yoy[1], 2), _fmt_month_de(pts[-1][0]))
        if len(pts) >= 13:
            for i in range(12, len(pts)):
                usd_pce_map[str(pts[i][0])[:7]] = round(((pts[i][1] / pts[i - 12][1]) - 1.0) * 100.0, 1)
    if eur_hicp_map:
        cpi_months = sorted(set(eur_hicp_map.keys()) | set(usd_pce_map.keys()))[-6:]
        data["history"]["cpi"]["labels"] = [_fmt_month_de(m) for m in cpi_months]
        data["history"]["cpi"]["eur"] = [eur_hicp_map.get(m) for m in cpi_months]
        data["history"]["cpi"]["usd"] = [usd_pce_map.get(m) for m in cpi_months]

    # Calendar-month-aligned 6M Labor history (Official BLS NFP & UNRATE + Eurostat EA21 Unemployment)
    unrate_us_pts = results.get("bls_unrate") or results.get("fred_unrate")
    payems_us_pts = results.get("bls_payems") or results.get("fred_payems")
    eur_unemp_pts = results.get("eurostat_unemp") or []

    usd_unemp_map = {str(p)[:7]: round(float(v), 1) for p, v in (unrate_us_pts or [])}
    eur_unemp_map = {str(p)[:7]: round(float(v), 1) for p, v in eur_unemp_pts}
    usd_nfp_map: dict[str, int] = {}

    if unrate_us_pts:
        prev = unrate_us_pts[-2][1] if len(unrate_us_pts) >= 2 else unrate_us_pts[-1][1]
        _update_ind(data, "usd_unemp", round(unrate_us_pts[-1][1], 1), round(prev, 1), _fmt_month_de(unrate_us_pts[-1][0]))

    if payems_us_pts and len(payems_us_pts) >= 3:
        cur_nfp = round(payems_us_pts[-1][1] - payems_us_pts[-2][1])
        prev_nfp = round(payems_us_pts[-2][1] - payems_us_pts[-3][1])
        _update_ind(data, "usd_nfp", cur_nfp, prev_nfp, _fmt_month_de(payems_us_pts[-1][0]))
        for i in range(1, len(payems_us_pts)):
            usd_nfp_map[str(payems_us_pts[i][0])[:7]] = round(payems_us_pts[i][1] - payems_us_pts[i - 1][1])

    if usd_unemp_map or eur_unemp_map or usd_nfp_map:
        labor_months = sorted(set(usd_unemp_map.keys()) | set(eur_unemp_map.keys()) | set(usd_nfp_map.keys()))[-6:]
        data["history"]["nfp"]["labels"] = [_fmt_month_de(m) for m in labor_months]
        if usd_nfp_map:
            data["history"]["nfp"]["usd_nfp"] = [usd_nfp_map.get(m) for m in labor_months]
        if eur_unemp_map:
            data["history"]["nfp"]["eur_unemp"] = [eur_unemp_map.get(m) for m in labor_months]
        if usd_unemp_map:
            data["history"]["nfp"]["usd_unemp"] = [usd_unemp_map.get(m) for m in labor_months]

    # Merge Live Fed / ECB Rate Probabilities
    if "cbw_fed" in results:
        odds = results["cbw_fed"]
        probs_use = dict(odds["probabilities"])
        meet_use = odds.get("meeting") or ""
        sched_use = list(odds.get("schedule") or [])
        # Once federalreserve.gov publishes today's FOMC statement, roll headline probabilities to the next future meeting
        if isinstance(fed_off, dict) and fed_off.get("dateIso") and sched_use:
            fed_iso = str(fed_off["dateIso"])
            try:
                m_dt = datetime.strptime(meet_use, "%B %d, %Y").strftime("%Y-%m-%d") if meet_use else ""
            except Exception:
                m_dt = ""
            if m_dt and m_dt <= fed_iso:
                nxt = next((s for s in sched_use if str(s.get("iso") or "") > fed_iso), None)
                if nxt:
                    meet_use = nxt.get("rawDate") or nxt.get("dateLabel") or meet_use
                    sp = round(float(nxt.get("stepProb") or 0.0), 1)
                    if nxt.get("direction") == "hike":
                        probs_use = {"hike": sp, "hold": round(max(0.0, 100.0 - sp), 1), "cut": 0.0}
                    elif nxt.get("direction") == "cut":
                        probs_use = {"hike": 0.0, "hold": round(max(0.0, 100.0 - sp), 1), "cut": sp}
                    else:
                        probs_use = {"hike": 0.0, "hold": 100.0, "cut": 0.0}
        data["centralBanks"]["USD"]["probabilities"] = probs_use
        if meet_use:
            data["centralBanks"]["USD"]["nextMeeting"] = meet_use
        if sched_use:
            data["centralBanks"]["USD"]["schedule"] = sched_use
        p_hike = probs_use["hike"]
        p_cut = probs_use["cut"]
        eff_prob = p_hike if p_hike >= p_cut else round(100.0 - p_cut, 1)
        _update_ind(data, "usd_hike_prob", round(eff_prob, 1))

    if "cbw_ecb" in results:
        odds = results["cbw_ecb"]
        data["centralBanks"]["EUR"]["probabilities"] = odds["probabilities"]
        if odds.get("meeting"):
            data["centralBanks"]["EUR"]["nextMeeting"] = odds["meeting"]
        if odds.get("schedule"):
            data["centralBanks"]["EUR"]["schedule"] = odds["schedule"]
        p_hike = odds["probabilities"]["hike"]
        p_cut = odds["probabilities"]["cut"]
        eff_prob = p_hike if p_hike >= p_cut else round(100.0 - p_cut, 1)
        ecb_prev_prob = (odds.get("meetings") or [{}])[0].get("prevWeekProb")
        _update_ind(data, "eur_hike_prob", round(eff_prob, 1), round(float(ecb_prev_prob), 1) if ecb_prev_prob is not None else None)

    # Build unified Short-Term Interest Rate Expectations & Repricing (Fed Futures · ECB OIS · SOFR · 3M–2Y)
    prev_rp = data.get("ratePath") or {}
    ecb_meetings_live = (results.get("cbw_ecb") or {}).get("meetings") or (prev_rp.get("ecb") or {}).get("meetings") or []
    fed_meetings_live = results.get("fed_futures") or (prev_rp.get("fed") or {}).get("meetings") or []
    us_tr_curve = dict(results.get("us_treasury") or {})
    if not us_tr_curve.get("us3m") and results.get("yahoo_irx"):
        us_tr_curve["us3m"] = results["yahoo_irx"]
    if not us_tr_curve.get("us2y"):
        hist2_pts = [(h["iso"], float(h["us"])) for h in (mc["yields"].get("history2y") or []) if h.get("iso") and h.get("us") is not None]
        if len(hist2_pts) >= 2:
            us_tr_curve["us2y"] = hist2_pts[-15:]
        elif results.get("yahoo_2yy"):
            us_tr_curve["us2y"] = results["yahoo_2yy"]
        elif results.get("fred_dgs2"):
            us_tr_curve["us2y"] = results["fred_dgs2"]
        elif isinstance(mc.get("yields", {}).get("us2y"), (int, float)):
            u2_cur = float(mc["yields"]["us2y"])
            u2_prev = float(mc["yields"].get("us2yPrev") or u2_cur)
            us_tr_curve["us2y"] = [("prev", u2_prev), ("now", u2_cur)]
    ecb_short_curve = {
        "eur3m": results.get("ecb_yc_3m") or [],
        "eur6m": results.get("ecb_yc_6m") or [],
        "eur1y": results.get("ecb_yc_1y") or [],
        "eur2y": results.get("ecb_yc_2y") or [],
    }
    if ecb_meetings_live or fed_meetings_live or us_tr_curve:
        data["ratePath"] = build_rate_path_payload(
            float(data["centralBanks"]["EUR"]["depositRate"]),
            float(data["centralBanks"]["USD"]["midRate"]),
            ecb_meetings_live,
            fed_meetings_live,
            results.get("nyfed_overnight") or prev_rp.get("overnight"),
            ecb_short_curve,
            us_tr_curve,
        )

    # Build 3-Pane Synchronized Rates Trio (SOFR 3M · US02Y-DE02Y · ZQ Fed Funds) + Divergence Check + Live Intraday
    _fx_raw_trio = results.get("fx_desk_raw") or {}
    trio_payload = build_rates_trio_payload(
        results.get("rates_trio_raw"),
        (results.get("us_treasury") or {}).get("us2y") or results.get("fred_dgs2") or [],
        results.get("ecb_yc_2y") or [],
        cnbc_quotes=_fx_raw_trio.get("cnbcQuotes"),
        cnbc_intraday=_fx_raw_trio.get("cnbcIntraday"),
    )
    if trio_payload:
        data["ratesTrio"] = trio_payload

    # Compute 90-Day Rolling OLS EUR/USD Short-Term Fair Value (STFV)
    stfv_model = compute_stfv_model(
        results.get("stfv_inputs") or {},
        results.get("ecb_yc_2y") or [],
        (results.get("us_treasury") or {}).get("us2y") or results.get("fred_dgs2") or [],
        results.get("yahoo_vix") or results.get("fred_vix") or [],
        live_spot=data.get("meta", {}).get("spotRate"),
    )
    if stfv_model:
        data["fairValue"] = stfv_model

    # Merge Live Fed + ECB RSS News (interleaved)
    combined_news: list[dict[str, str]] = []
    fed_news = results.get("fed_rss") or []
    ecb_news = results.get("ecb_rss") or []
    for i in range(max(len(fed_news), len(ecb_news))):
        if i < len(fed_news):
            combined_news.append(fed_news[i])
        if i < len(ecb_news):
            combined_news.append(ecb_news[i])
    if combined_news:
        data["news"] = combined_news[:10]

    # Merge EUR/USD News & Directional Bias Tracker
    if "news_tracker" in results:
        data["newsTracker"] = results["news_tracker"]

    # Merge Institutional Bank FX Reports & Currency Impacts
    if "bank_reports" in results:
        data["bankReports"] = results["bank_reports"]

    # Merge DXY & GBP/USD Reference Candles for SMT Divergence
    if "smt_ohlc" in results:
        data["smt"] = results["smt_ohlc"]

    # Post-event evaluation of past speeches, press conferences & statements (live headlines + real +2H EUR/USD reaction)
    if data.get("calendar"):
        all_news_pool = list((data.get("newsTracker") or {}).get("items") or []) + list(data.get("news") or [])
        ohlc_1h = ((data.get("candles") or {}).get("timeframes") or {}).get("1H") or []
        data["calendar"] = enrich_past_speech_events(
            data["calendar"],
            existing_news=all_news_pool,
            ohlc_1h=ohlc_1h,
            preserved_evals=preserved_speech_evals,
        )

    # Build Institutional FX-Desk Panel (EUR Crosses, BTP/OAT-Bund & Energy, US TIPS & 2s10s, Retail Sentiment & Vola)
    fx_raw = results.get("fx_desk_raw")
    if isinstance(fx_raw, dict):
        if not fx_raw.get("hyOas") and results.get("fred_hy_oas"):
            fx_raw["hyOas"] = results["fred_hy_oas"]
        if not fx_raw.get("ic4wsa") and results.get("fred_ic4wsa"):
            fx_raw["ic4wsa"] = results["fred_ic4wsa"]
    prev_hy_oas = (data.get("fxDesk") or {}).get("hyOas")
    prev_pe_claims = ((data.get("fxDesk") or {}).get("policyError") or {}).get("claims")
    fx_desk_payload = build_fx_desk_payload(
        fx_raw,
        ohlc_1d=((data.get("candles") or {}).get("timeframes") or {}).get("1D") or [],
        calendar_items=data.get("calendar") or [],
        spot_rate=data.get("meta", {}).get("spotRate"),
    )
    if fx_desk_payload:
        if not fx_desk_payload.get("hyOas") and prev_hy_oas:
            fx_desk_payload["hyOas"] = prev_hy_oas
        pe_cur = fx_desk_payload.get("policyError")
        if isinstance(pe_cur, dict) and (pe_cur.get("claims") or {}).get("valK") is None and prev_pe_claims and prev_pe_claims.get("valK") is not None:
            pe_cur["claims"] = prev_pe_claims
        data["fxDesk"] = fx_desk_payload

    macro_1y = results.get("macro_1y_raw")
    if isinstance(macro_1y, dict) and macro_1y.get("comparisonTables"):
        data["macroHistory1Y"] = macro_1y

    if isinstance(data.get("fxDesk"), dict):
        try:
            data["fxDesk"]["macroCycle"] = build_macro_cycle_payload(data, fx_raw)
        except Exception:
            pass

    # Friendly source summary badges
    def group_ok(*keys: str, has_cached: bool = False) -> str:
        return "ok" if (any(k in results for k in keys) or has_cached) else "warn"

    ff_ok = group_ok("forexfactory", has_cached=bool(data.get("calendar")))
    fred_ok = group_ok("fred_taru", "fred_gdp", "fred_pce", "fred_payems", "fred_dgs2", "fred_vix", has_cached=CACHE_PATH.exists())
    nt_count = len((data.get("newsTracker") or {}).get("items", []))
    br_count = len((data.get("bankReports") or {}).get("items", []))
    data["sources"] = [
        {"label": "EUR/USD Live Candles (W/D/4H/1H/15M)", "status": group_ok("kraken_ohlc", has_cached=bool(data.get("candles")))},
        {"label": "DXY & GBP/USD SMT-Feed", "status": group_ok("smt_ohlc", has_cached=bool((data.get("smt") or {}).get("dxy")))},
        {"label": f"EUR/USD News-Tracker ({nt_count} Artikel)", "status": group_ok("news_tracker", has_cached=nt_count > 0)},
        {"label": f"Bankreports ({br_count} Reports)", "status": group_ok("bank_reports", has_cached=br_count > 0)},
        {"label": f"ForexFactory ({len(data['calendar'])} Events)", "status": ff_ok},
        {"label": "EZB Rates & Short-End Curve", "status": group_ok("ecb_dfr", "ecb_eurusd", "ecb_yc_2y", "ecb_yc_3m")},
        {"label": "FRED (Fed/BLS/BEA/VIX)", "status": fred_ok},
        {"label": "Eurostat API", "status": group_ok("eurostat_gdp")},
        {"label": "CFTC COT EUR Futures", "status": group_ok("cftc_cot", has_cached=bool(mc.get("cot")))},
        {"label": "Fed Funds Futures & EZB Zinspfad", "status": group_ok("fed_futures", "cbw_ecb", "nyfed_overnight", has_cached=bool(data.get("ratePath")))},
        {"label": "Fed & EZB News RSS", "status": group_ok("fed_rss", "ecb_rss", has_cached=bool(data.get("news")))},
    ]
    data["meta"]["timestamp"] = datetime.now().strftime("%d.%m.%Y %H:%M:%S")

    try:
        CACHE_PATH.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass
    return data
