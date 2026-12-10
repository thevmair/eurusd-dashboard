"""
EUR/USD Pro Trading-Cockpit — Standalone Windows Desktop App

Features:
- Native Windows Edge WebView2 window (persistent localStorage & PIN session)
- Embedded local Python HTTP server (zero CORS restrictions)
- Ultra-fast 10-second live release polling (/api/calendar-live) directly against
  federalreserve.gov, FXStreet, Myfxbook & TradingView (no GitHub Actions delay!)
- Native Windows 10/11 Toast Notifications with colored EUR/USD Bull/Bear icons
- Windows System Tray icon (runs quietly in background when closed) + 1-click Autostart
- Single-instance protection (re-opening the .exe brings the existing window to front)
"""

from __future__ import annotations

import json
import mimetypes
import os
import re
import socket
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

APP_NAME = "EUR/USD Pro Trading-Cockpit"
APP_ID = "EURUSD.TradingCockpit.Desktop"
APP_VERSION = "2026.12.10-r10"
DEFAULT_PORT = 18765


def get_bundle_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS)  # type: ignore[attr-defined]
    return Path(__file__).resolve().parent


def get_user_data_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home())
    d = base / "EURUSD-Dashboard"
    d.mkdir(parents=True, exist_ok=True)
    return d


BUNDLE_DIR = get_bundle_dir()
STATIC_DIR = BUNDLE_DIR / "static"
ASSETS_DIR = BUNDLE_DIR / "assets"
USER_DATA_DIR = get_user_data_dir()
WEBVIEW_STORAGE_DIR = USER_DATA_DIR / "webview2"
WEBVIEW_STORAGE_DIR.mkdir(parents=True, exist_ok=True)

# Import data_service and redirect its cache file into writable %LOCALAPPDATA%
sys.path.insert(0, str(BUNDLE_DIR))
import data_service  # noqa: E402

data_service.CACHE_PATH = USER_DATA_DIR / ".live_cache.json"


# ============================================================================
# Shared Dataset State & Fast Live Calendar Poller
# ============================================================================
_state_lock = threading.RLock()
_current_data: dict[str, Any] = {}
_last_full_refresh: float = 0.0
_last_cal_poll: float = 0.0
_full_refresh_running = False
_webview_window: Any = None
_tray_icon: Any = None
_app_quitting = False
_active_port = DEFAULT_PORT


def _load_seed_dataset() -> dict[str, Any]:
    """Loads cached user snapshot or bundled data.json instantly for zero-lag startup."""
    for p in (data_service.CACHE_PATH, BUNDLE_DIR / "data.json", BUNDLE_DIR / "docs" / "data.json"):
        if p.exists():
            try:
                obj = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(obj, dict) and obj.get("centralBanks") and obj.get("indicators"):
                    return obj
            except Exception:
                pass
    return data_service.load_initial_dataset()


def get_data_snapshot() -> dict[str, Any]:
    with _state_lock:
        if not _current_data:
            _current_data.update(_load_seed_dataset())
        return json.loads(json.dumps(_current_data))


def run_full_refresh() -> dict[str, Any]:
    global _last_full_refresh, _full_refresh_running
    with _state_lock:
        if _full_refresh_running:
            return get_data_snapshot()
        _full_refresh_running = True
    try:
        fresh = data_service.fetch_all_live()
        with _state_lock:
            _current_data.clear()
            _current_data.update(fresh)
            _last_full_refresh = time.time()
        return fresh
    except Exception:
        return get_data_snapshot()
    finally:
        with _state_lock:
            _full_refresh_running = False


def run_fast_calendar_live() -> dict[str, Any]:
    """
    Ultra-fast (~1.5s) live release check directly against federalreserve.gov,
    FXStreet, Myfxbook & TradingView — zero GitHub Actions delay!
    """
    global _last_cal_poll
    now = time.time()
    if now - _last_cal_poll < 4.0:
        snap = get_data_snapshot()
        return {
            "calendar": snap.get("calendar") or [],
            "fomcOfficial": snap.get("fomcOfficial"),
            "centralBanks": snap.get("centralBanks"),
            "meta": snap.get("meta"),
        }
    _last_cal_poll = now

    tasks = {
        "fed_fomc_official": data_service.fetch_federalreserve_fomc_official,
        "fxs_actuals": data_service.fetch_fxstreet_calendar_actuals,
        "myfxbook_actuals": data_service.fetch_myfxbook_calendar_actuals,
        "tv_actuals": data_service.fetch_tradingview_calendar_actuals,
    }
    res: dict[str, Any] = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = {pool.submit(fn): k for k, fn in tasks.items()}
        for fut in as_completed(futs):
            k = futs[fut]
            try:
                v = fut.result()
                if v:
                    res[k] = v
            except Exception:
                pass

    with _state_lock:
        if not _current_data:
            _current_data.update(_load_seed_dataset())

        cal = list(_current_data.get("calendar") or [])
        preserved_actuals: dict[str, str] = {}
        for prev_ev in cal:
            p_key = f"{(prev_ev.get('ccy') or '').upper()}|{(prev_ev.get('sortKey') or '')[:10]}|{(prev_ev.get('title') or '').lower()}"
            p_act = (prev_ev.get("actual") or "").strip()
            if p_act and p_act not in ("Offen", "Vergangen", "—"):
                preserved_actuals[p_key] = p_act

        fed_off = res.get("fed_fomc_official")
        fed_primary_actuals: list[dict[str, Any]] = []
        if isinstance(fed_off, dict):
            _current_data["fomcOfficial"] = fed_off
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
                # Immediately update Fed Target Range if federalreserve.gov just published a new rate
                if fed_off.get("targetLow") is not None:
                    o_low = round(float(fed_off["targetLow"]), 2)
                    o_high = round(float(fed_off["targetHigh"]), 2)
                    o_mid = round((o_low + o_high) / 2.0, 3)
                    cb_usd = _current_data.setdefault("centralBanks", {}).setdefault("USD", {})
                    cb_usd["targetLow"] = o_low
                    cb_usd["targetHigh"] = o_high
                    cb_usd["midRate"] = o_mid

        combined_actuals = (
            fed_primary_actuals
            + (res.get("fxs_actuals") or [])
            + (res.get("myfxbook_actuals") or [])
            + (res.get("tv_actuals") or [])
        )
        if cal and combined_actuals:
            cal = data_service.enrich_calendar_with_actuals(cal, combined_actuals, preserved_actuals=preserved_actuals)

        if isinstance(fed_off, dict) and fed_off.get("dateIso"):
            for ev in cal:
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

        _current_data["calendar"] = cal
        try:
            data_service.CACHE_PATH.write_text(json.dumps(_current_data, indent=2, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass

        return {
            "calendar": cal,
            "fomcOfficial": _current_data.get("fomcOfficial"),
            "centralBanks": _current_data.get("centralBanks"),
            "meta": _current_data.get("meta"),
        }


# ============================================================================
# Native Windows Toast Notifications + Autostart + Window Focus
# ============================================================================
def bring_window_to_front() -> None:
    global _webview_window
    if _webview_window is None:
        return
    try:
        _webview_window.show()
    except Exception:
        pass
    try:
        _webview_window.restore()
    except Exception:
        pass


def send_windows_notification(title: str, body: str, direction: str = "neut", sticky: bool = True) -> bool:
    """Sends a native Windows 10/11 Toast Notification with colored EUR/USD status icon."""
    icon_name = (
        "notif-bull.png" if direction == "bull"
        else "notif-bear.png" if direction == "bear"
        else "notif-neut.png"
    )
    icon_path = ASSETS_DIR / icon_name
    if not icon_path.exists():
        icon_path = ASSETS_DIR / "app-icon.png"

    # Primary: native Windows 10/11 Toast via winotify
    try:
        from winotify import Notification, audio  # type: ignore

        toast = Notification(
            app_id=APP_NAME,
            title=str(title)[:120],
            msg=str(body)[:360],
            duration="long" if sticky else "short",
            icon=str(icon_path) if icon_path.exists() else "",
        )
        toast.set_audio(audio.Default, loop=False)
        toast.show()
        return True
    except Exception:
        pass

    # Fallback: pystray Windows balloon notification
    try:
        if _tray_icon is not None:
            _tray_icon.notify(str(body)[:240], str(title)[:64])
            return True
    except Exception:
        pass
    return False


def is_autostart_enabled() -> bool:
    if sys.platform != "win32":
        return False
    try:
        import winreg  # type: ignore

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Run",
            0,
            winreg.KEY_READ,
        ) as key:
            val, _ = winreg.QueryValueEx(key, "EURUSD_Dashboard")
            return bool(val)
    except Exception:
        return False


def toggle_autostart() -> bool:
    if sys.platform != "win32":
        return False
    try:
        import winreg  # type: ignore

        currently_on = is_autostart_enabled()
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Run",
            0,
            winreg.KEY_SET_VALUE,
        ) as key:
            if currently_on:
                try:
                    winreg.DeleteValue(key, "EURUSD_Dashboard")
                except FileNotFoundError:
                    pass
                return False
            exe_cmd = f'"{sys.executable}"' if getattr(sys, "frozen", False) else f'"{sys.executable}" "{Path(__file__).resolve()}"'
            winreg.SetValueEx(key, "EURUSD_Dashboard", 0, winreg.REG_SZ, exe_cmd)
            return True
    except Exception:
        return False


# ============================================================================
# Embedded Local HTTP Server
# ============================================================================
class DashboardRequestHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return  # Silent in windowed desktop mode

    def _send_json(self, obj: Any, status: int = 200) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(self, raw: bytes, ctype: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self) -> dict[str, Any]:
        try:
            n = int(self.headers.get("Content-Length") or "0")
            if n <= 0 or n > 1_000_000:
                return {}
            return json.loads(self.rfile.read(n).decode("utf-8", errors="ignore"))
        except Exception:
            return {}

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/ping":
            self._send_json({"ok": True, "app": APP_ID, "version": APP_VERSION})
            return

        if path == "/api/focus":
            threading.Thread(target=bring_window_to_front, daemon=True).start()
            self._send_json({"ok": True})
            return

        if path == "/api/shutdown":
            self._send_json({"ok": True})
            def _bye() -> None:
                global _app_quitting
                _app_quitting = True
                time.sleep(0.15)
                try:
                    if _tray_icon is not None:
                        _tray_icon.stop()
                except Exception:
                    pass
                os._exit(0)
            threading.Thread(target=_bye, daemon=True).start()
            return

        if path in ("/api/dashboard", "/data.json"):
            self._send_json(get_data_snapshot())
            return

        if path == "/api/data":
            qs = urllib.parse.parse_qs(parsed.query)
            if qs.get("refresh") == ["1"]:
                self._send_json(run_fast_calendar_live())
            else:
                self._send_json(get_data_snapshot())
            return

        if path == "/api/calendar-live":
            self._send_json(run_fast_calendar_live())
            return

        if path in ("/", "/index.html"):
            idx_path = STATIC_DIR / "index.html"
            if not idx_path.exists():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            html_txt = idx_path.read_text(encoding="utf-8")
            # Inline TradingView Lightweight Charts directly into HTML (zero 404/MIME/WebView2 cache risk!)
            lwc_path = STATIC_DIR / "lightweight-charts.min.js"
            if lwc_path.is_file():
                lwc_js = lwc_path.read_text(encoding="utf-8")
                html_txt = html_txt.replace(
                    '<script src="/static/lightweight-charts.min.js"></script>',
                    f"<script>\n{lwc_js}\n</script>",
                    1,
                )
            else:
                html_txt = html_txt.replace(
                    '<script src="/static/lightweight-charts.min.js"></script>',
                    '<script src="https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.1/dist/lightweight-charts.standalone.production.js"></script>',
                    1,
                )
            # Cache-bust styles.css & app.js per build version so WebView2 never serves stale assets
            html_txt = html_txt.replace(
                'href="/static/styles.css"',
                f'href="/static/styles.css?v={APP_VERSION}"',
            )
            html_txt = html_txt.replace(
                'src="/static/app.js"',
                f'src="/static/app.js?v={APP_VERSION}"',
            )
            inject = f"<script>window.__EURUSD_DESKTOP_APP__ = true; window.__EURUSD_APP_VERSION__ = {json.dumps(APP_VERSION)};</script></head>"
            html_txt = html_txt.replace("</head>", inject, 1)
            self._send_bytes(html_txt.encode("utf-8"), "text/html; charset=utf-8")
            return

        _explicit_mime = {
            ".js": "application/javascript; charset=utf-8",
            ".mjs": "application/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".html": "text/html; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
            ".ico": "image/x-icon",
        }

        if path.startswith("/static/"):
            rel = path[len("/static/"):].lstrip("/")
            target = (STATIC_DIR / rel).resolve()
            if not str(target).startswith(str(STATIC_DIR.resolve())) or not target.is_file():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            ctype = _explicit_mime.get(target.suffix.lower()) or mimetypes.guess_type(str(target))[0]
            self._send_bytes(target.read_bytes(), ctype or "application/octet-stream")
            return

        if path.startswith("/assets/"):
            rel = path[len("/assets/"):].lstrip("/")
            target = (ASSETS_DIR / rel).resolve()
            if not str(target).startswith(str(ASSETS_DIR.resolve())) or not target.is_file():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            ctype = _explicit_mime.get(target.suffix.lower()) or mimetypes.guess_type(str(target))[0]
            self._send_bytes(target.read_bytes(), ctype or "application/octet-stream")
            return

        self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/desktop-notify":
            payload = self._read_json_body()
            title = str(payload.get("title") or "EUR/USD Alarm")
            body = str(payload.get("body") or "")
            direction = str(payload.get("dir") or "neut")
            sticky = bool(payload.get("sticky", True))
            tag = str(payload.get("tag") or "")
            if tag and not tag.startswith("test_"):
                with _alert_prefs_lock:
                    if tag in _notified_tags:
                        self._send_json({"ok": True, "deduped": True})
                        return
                    _notified_tags.add(tag)
            ok = send_windows_notification(title, body, direction=direction, sticky=sticky)
            self._send_json({"ok": ok})
            return

        if path == "/api/alert-prefs":
            payload = self._read_json_body()
            _save_alert_prefs(payload)
            self._send_json({"ok": True})
            return

        if path == "/api/refresh":
            self._send_json(run_full_refresh())
            return

        if path == "/api/refresh-news":
            try:
                tracker = data_service.fetch_eurusd_news_tracker()
                with _state_lock:
                    _current_data["newsTracker"] = tracker
                self._send_json({"ok": True, "newsTracker": tracker})
            except Exception as e:
                self._send_json({"ok": False, "error": str(e)}, status=500)
            return

        if path == "/api/refresh-banks":
            try:
                banks = data_service.fetch_bank_reports()
                with _state_lock:
                    _current_data["bankReports"] = banks
                self._send_json({"ok": True, "bankReports": banks})
            except Exception as e:
                self._send_json({"ok": False, "error": str(e)}, status=500)
            return

        if path in ("/api/refresh-rates", "/api/refresh-stfv"):
            self._send_json(run_full_refresh())
            return

        self.send_error(HTTPStatus.NOT_FOUND)


def _check_existing_instance(port: int) -> bool:
    """If the SAME version of EURUSD-Dashboard is already running, focus it and return True.
    If an OLDER build is still running in the tray, ask it to shut down and let this newer build launch!"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/ping", timeout=0.6) as r:
            obj = json.loads(r.read().decode("utf-8", errors="ignore"))
            if obj.get("app") == APP_ID:
                if obj.get("version") == APP_VERSION:
                    try:
                        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/focus", timeout=0.6)
                    except Exception:
                        pass
                    return True
                # Older version detected on DEFAULT_PORT — request graceful shutdown
                try:
                    urllib.request.urlopen(f"http://127.0.0.1:{port}/api/shutdown", timeout=0.6)
                    time.sleep(0.5)
                except Exception:
                    pass
                return False
    except Exception:
        return False
    return False


def _pick_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        if s.connect_ex(("127.0.0.1", DEFAULT_PORT)) != 0:
            return DEFAULT_PORT
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


ALERT_PREFS_PATH = USER_DATA_DIR / "alert_prefs.json"
_alert_prefs_lock = threading.RLock()
_notified_tags: set[str] = set()
_alert_prefs_mem: dict[str, Any] = {}


def _load_alert_prefs() -> dict[str, Any]:
    with _alert_prefs_lock:
        if not _alert_prefs_mem and ALERT_PREFS_PATH.exists():
            try:
                obj = json.loads(ALERT_PREFS_PATH.read_text(encoding="utf-8"))
                if isinstance(obj, dict):
                    _alert_prefs_mem.update(obj)
            except Exception:
                pass
        cfg = _alert_prefs_mem.get("cfg") if isinstance(_alert_prefs_mem.get("cfg"), dict) else {}
        alerts = _alert_prefs_mem.get("alerts") if isinstance(_alert_prefs_mem.get("alerts"), list) else []
        return {
            "cfg": {
                "event15": cfg.get("event15", True) is not False,
                "results": cfg.get("results", True) is not False,
                "sticky": cfg.get("sticky", True) is not False,
                "selectedEvents": cfg.get("selectedEvents") if isinstance(cfg.get("selectedEvents"), dict) else None,
            },
            "alerts": alerts,
        }


def _save_alert_prefs(payload: dict[str, Any]) -> None:
    with _alert_prefs_lock:
        if isinstance(payload.get("cfg"), dict):
            _alert_prefs_mem["cfg"] = payload["cfg"]
        if isinstance(payload.get("alerts"), list):
            _alert_prefs_mem["alerts"] = payload["alerts"]
        try:
            ALERT_PREFS_PATH.write_text(json.dumps(_alert_prefs_mem, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass


def _cal_ev_key_py(ev: dict[str, Any]) -> str:
    return f"{str(ev.get('sortKey') or '')[:16]}_{str(ev.get('ccy') or '').upper()}_{str(ev.get('title') or '')}"


def _is_ev_watched_py(ev: dict[str, Any], cfg: dict[str, Any]) -> bool:
    sel = cfg.get("selectedEvents")
    k = _cal_ev_key_py(ev)
    if isinstance(sel, dict) and k in sel:
        return bool(sel[k])
    return ev.get("impact") == "High"


def _parse_macro_num_py(raw: Any) -> float | None:
    s = str(raw or "").strip()
    if not s or s in ("—", "-", "Offen", "Vergangen"):
        return None
    m = re.search(r"[-+]?\d+(?:[.,]\d+)?", s)
    if not m:
        return None
    try:
        v = float(m.group(0).replace(",", "."))
    except ValueError:
        return None
    low = s.lower()
    if low.endswith("k"):
        v *= 1e3
    elif low.endswith("m"):
        v *= 1e6
    elif low.endswith("b"):
        v *= 1e9
    return v


def _build_news_notif_py(ev: dict[str, Any]) -> tuple[str, str, str]:
    ccy = str(ev.get("ccy") or "").upper()
    title_raw = str(ev.get("title") or "News").strip()
    title_up = (title_raw if (not ccy or title_raw.upper().startswith(ccy + " ")) else f"{ccy} {title_raw}").upper()
    t_str = f"{ev.get('time') or ''}:00 MEZ" if re.match(r"^\d{1,2}:\d{2}$", str(ev.get("time") or "")) else f"{ev.get('time') or ''} MEZ"
    prev_s = str(ev.get("previous") or "—").strip() or "—"
    cons_s = str(ev.get("forecast") or "—").strip() or "—"
    act_s = str(ev.get("actual") or "").strip()
    se = ev.get("speechEval") if isinstance(ev.get("speechEval"), dict) else None

    direction = "neut"
    why = "IM RAHMEN"
    if act_s and act_s not in ("Offen", "Vergangen", "—"):
        act_v = _parse_macro_num_py(act_s)
        fc_v = _parse_macro_num_py(cons_s)
        pr_v = _parse_macro_num_py(prev_s)
        ref = fc_v if fc_v is not None else pr_v
        if act_v is not None and ref is not None:
            diff = act_v - ref
            tol = max(0.0001, abs(ref) * 0.015)
            if abs(diff) > tol:
                is_inv = bool(re.search(r"unemployment|jobless|claims|arbeitslos|layoff|cuts", title_raw.lower()))
                ccy_bull = (diff < 0) if is_inv else (diff > 0)
                eur_bull = ccy_bull if ccy == "EUR" else (not ccy_bull if ccy == "USD" else None)
                if eur_bull is True:
                    direction = "bull"
                    why = "EUR GESTÄRKT" if ccy == "EUR" else "USD GESCHWÄCHT"
                elif eur_bull is False:
                    direction = "bear"
                    why = "USD GESTÄRKT" if ccy == "USD" else "EUR GESCHWÄCHT"
        imp_tag = "EUR/USD ↑ BULLISH" if direction == "bull" else ("EUR/USD ↓ BEARISH" if direction == "bear" else "EUR/USD → NEUTRAL")
        notif_title = f"{imp_tag} | {title_up}"
        notif_body = f"{t_str} | PREVIOUS: {prev_s} | CONSENSUS: {cons_s} | ACTUAL: {act_s}\nEINFLUSS: {imp_tag} ({why})"
        return notif_title, notif_body, direction

    if se:
        direction = "bull" if se.get("dir") == "BULL" else ("bear" if se.get("dir") == "BEAR" else "neut")
        imp_tag = "EUR/USD ↑ BULLISH" if direction == "bull" else ("EUR/USD ↓ BEARISH" if direction == "bear" else "EUR/USD → NEUTRAL")
        notif_title = f"{imp_tag} | {title_up}"
        notif_body = f"{t_str} | {se.get('tone') or ''}\n{str(se.get('summary') or '')[:180]}"
        return notif_title, notif_body, direction

    return f"EUR/USD NEWS | {title_up}", f"{t_str} | Veröffentlicht", "neut"


def start_background_alert_monitor() -> None:
    """
    Native Python 10s background monitor for News Results, 15m Warnings & Price Alerts.
    Runs completely outside WebView2 so Edge minimizing / tray hiding can NEVER delay popups!
    """
    def _loop() -> None:
        time.sleep(4.0)
        # Baseline historical releases (> 45 min old) on startup so we never spam past events
        boot_snap = get_data_snapshot()
        now_utc = datetime.now(timezone.utc)
        for ev in boot_snap.get("calendar") or []:
            sk = ev.get("sortKey") or ""
            try:
                dt_ev = datetime.fromisoformat(str(sk).replace("Z", "+00:00")).astimezone(timezone.utc)
            except Exception:
                continue
            age_min = (now_utc - dt_ev).total_seconds() / 60.0
            act_s = str(ev.get("actual") or "").strip()
            has_act = bool(act_s and act_s not in ("Offen", "Vergangen", "—"))
            has_se = isinstance(ev.get("speechEval"), dict)
            if age_min > 45.0 and (has_act or has_se):
                with _alert_prefs_lock:
                    _notified_tags.add(f"res_{_cal_ev_key_py(ev)}")

        tick = 0
        while not _app_quitting:
            tick += 1
            try:
                prefs = _load_alert_prefs()
                cfg = prefs["cfg"]
                snap = get_data_snapshot()
                cal = snap.get("calendar") or []
                now_utc = datetime.now(timezone.utc)

                # 1. Check if any watched High/Medium event is right around release (-1..+35 min) without Actual
                need_live_cal = False
                if cfg["results"]:
                    for ev in cal:
                        if ev.get("impact") not in ("High", "Medium") or not _is_ev_watched_py(ev, cfg):
                            continue
                        sk = ev.get("sortKey") or ""
                        try:
                            dt_ev = datetime.fromisoformat(str(sk).replace("Z", "+00:00")).astimezone(timezone.utc)
                        except Exception:
                            continue
                        age_min = (now_utc - dt_ev).total_seconds() / 60.0
                        act_s = str(ev.get("actual") or "").strip()
                        has_act = bool(act_s and act_s not in ("Offen", "Vergangen", "—"))
                        has_se = isinstance(ev.get("speechEval"), dict)
                        if -1.0 <= age_min <= 35.0 and not has_act and not has_se:
                            need_live_cal = True
                            break

                if need_live_cal:
                    fresh = run_fast_calendar_live()
                    cal = fresh.get("calendar") or cal

                # 2. Fire 15-min warnings & newly published results natively on Windows
                for ev in cal:
                    if ev.get("impact") not in ("High", "Medium") or not _is_ev_watched_py(ev, cfg):
                        continue
                    sk = ev.get("sortKey") or ""
                    try:
                        dt_ev = datetime.fromisoformat(str(sk).replace("Z", "+00:00")).astimezone(timezone.utc)
                    except Exception:
                        continue
                    diff_min = (dt_ev - now_utc).total_seconds() / 60.0
                    age_min = -diff_min
                    ev_key = _cal_ev_key_py(ev)

                    if cfg["event15"] and 0.0 < diff_min <= 15.0:
                        pre_tag = f"pre_{ev_key}"
                        with _alert_prefs_lock:
                            already = pre_tag in _notified_tags
                            if not already:
                                _notified_tags.add(pre_tag)
                        if not already:
                            fc_s = f" | CONSENSUS: {ev.get('forecast')}" if (ev.get("forecast") or "—") != "—" else ""
                            pr_s = f" | PREVIOUS: {ev.get('previous')}" if (ev.get("previous") or "—") != "—" else ""
                            send_windows_notification(
                                f"IN {max(1, round(diff_min))} MIN.: {ev.get('ccy')} {ev.get('title')}",
                                f"{ev.get('time') or ''}:00 MEZ{pr_s}{fc_s} — erhöhte EUR/USD-Volatilität erwartet.",
                                direction="neut",
                                sticky=cfg["sticky"],
                            )
                            time.sleep(0.4)

                    if cfg["results"] and -5.0 <= age_min <= 90.0:
                        act_s = str(ev.get("actual") or "").strip()
                        has_act = bool(act_s and act_s not in ("Offen", "Vergangen", "—"))
                        has_se = isinstance(ev.get("speechEval"), dict)
                        if has_act or has_se:
                            res_tag = f"res_{ev_key}"
                            with _alert_prefs_lock:
                                already = res_tag in _notified_tags
                                if not already:
                                    _notified_tags.add(res_tag)
                            if not already:
                                n_title, n_body, n_dir = _build_news_notif_py(ev)
                                send_windows_notification(n_title, n_body, direction=n_dir, sticky=cfg["sticky"])
                                time.sleep(0.45)

                # 3. Native live Kraken price alert check every 20s (zero WebView2 throttling!)
                active_prices = [a for a in prefs["alerts"] if isinstance(a, dict) and a.get("active")]
                if active_prices and (tick % 2 == 0):
                    try:
                        req = urllib.request.Request(
                            f"https://api.kraken.com/0/public/Ticker?pair=EURUSD&t={int(time.time())}",
                            headers={"User-Agent": "EURUSD-Desktop/1.0"},
                        )
                        with urllib.request.urlopen(req, timeout=6) as r:
                            j = json.loads(r.read().decode("utf-8", errors="ignore"))
                        res_d = j.get("result") or {}
                        pair_o = res_d.get("ZEURZUSD") or res_d.get("EURUSD") or (next(iter(res_d.values())) if res_d else None)
                        live_p = float(pair_o["c"][0]) if (pair_o and pair_o.get("c")) else 0.0
                        if 0.5 < live_p < 2.0:
                            for a in active_prices:
                                lvl = float(a.get("price") or 0.0)
                                d_dir = a.get("dir")
                                hit = (d_dir == "above" and live_p >= lvl) or (d_dir == "below" and live_p <= lvl)
                                if hit:
                                    p_tag = f"price_{a.get('id')}"
                                    with _alert_prefs_lock:
                                        already = p_tag in _notified_tags
                                        if not already:
                                            _notified_tags.add(p_tag)
                                    if not already:
                                        a["active"] = False
                                        w_dir = "gestiegen über" if d_dir == "above" else "gefallen unter"
                                        note_s = f" · {a.get('note')}" if a.get("note") else ""
                                        send_windows_notification(
                                            f"EUR/USD Preis-Alarm ({lvl:.4f})",
                                            f"Live-Kurs ist {w_dir} {lvl:.4f} (Aktuell: {live_p:.4f}){note_s}",
                                            direction="bull" if d_dir == "above" else "bear",
                                            sticky=cfg["sticky"],
                                        )
                    except Exception:
                        pass
            except Exception:
                pass

            for _ in range(10):
                if _app_quitting:
                    return
                time.sleep(1.0)

    threading.Thread(target=_loop, daemon=True).start()


def start_background_refresher() -> None:
    def _loop() -> None:
        # Initial live refresh shortly after window opens
        time.sleep(2.5)
        while not _app_quitting:
            try:
                run_full_refresh()
            except Exception:
                pass
            for _ in range(600):  # 10 minutes
                if _app_quitting:
                    return
                time.sleep(1.0)

    threading.Thread(target=_loop, daemon=True).start()


def start_tray_icon(server: ThreadingHTTPServer) -> None:
    global _tray_icon
    try:
        import pystray  # type: ignore
        from PIL import Image  # type: ignore
    except Exception:
        return

    icon_file = ASSETS_DIR / "app-icon.png"
    if icon_file.exists():
        tray_img = Image.open(icon_file)
    else:
        tray_img = Image.new("RGBA", (64, 64), (13, 21, 38, 255))

    def on_open(icon: Any, item: Any) -> None:
        if _webview_window is not None:
            bring_window_to_front()
        else:
            webbrowser.open(f"http://127.0.0.1:{_active_port}/")

    def on_test_popup(icon: Any, item: Any) -> None:
        send_windows_notification(
            "EUR/USD ↑ BULLISH | USD EXISTING HOME SALES TOTAL SAAR NOV",
            "16:00:00 MEZ | PREVIOUS: 3.8M | CONSENSUS: 3.7M | ACTUAL: 3.5M\nEINFLUSS: EUR/USD ↑ BULLISH (USD GESCHWÄCHT)",
            direction="bull",
            sticky=True,
        )

    def on_refresh(icon: Any, item: Any) -> None:
        threading.Thread(target=run_full_refresh, daemon=True).start()

    def on_toggle_autostart(icon: Any, item: Any) -> None:
        enabled = toggle_autostart()
        send_windows_notification(
            "EUR/USD Autostart",
            "Autostart mit Windows aktiviert." if enabled else "Autostart mit Windows deaktiviert.",
            direction="neut",
            sticky=False,
        )

    def on_quit(icon: Any, item: Any) -> None:
        global _app_quitting
        _app_quitting = True
        try:
            icon.stop()
        except Exception:
            pass
        try:
            server.shutdown()
        except Exception:
            pass
        try:
            if _webview_window is not None:
                _webview_window.destroy()
        except Exception:
            pass
        os._exit(0)

    menu = pystray.Menu(
        pystray.MenuItem("Dashboard öffnen", on_open, default=True),
        pystray.MenuItem("Live-Daten aktualisieren", on_refresh),
        pystray.MenuItem("News-Popup testen", on_test_popup),
        pystray.MenuItem("Autostart mit Windows", on_toggle_autostart, checked=lambda item: is_autostart_enabled()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Beenden", on_quit),
    )
    _tray_icon = pystray.Icon("eurusd_dashboard", tray_img, APP_NAME, menu)
    _tray_icon.run_detached()


def main() -> None:
    global _webview_window, _active_port

    if _check_existing_instance(DEFAULT_PORT):
        return

    _active_port = _pick_port()
    with _state_lock:
        _current_data.update(_load_seed_dataset())

    server = ThreadingHTTPServer(("127.0.0.1", _active_port), DashboardRequestHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    start_background_refresher()
    start_background_alert_monitor()
    start_tray_icon(server)

    url = f"http://127.0.0.1:{_active_port}/?v={APP_VERSION}"

    try:
        import webview  # type: ignore

        win = webview.create_window(
            f"{APP_NAME} (v{APP_VERSION})",
            url=url,
            width=1460,
            height=920,
            min_size=(1040, 680),
            background_color="#0b1120",
        )
        _webview_window = win

        def on_closing() -> bool:
            if _app_quitting:
                return True
            try:
                win.hide()
                send_windows_notification(
                    "EUR/USD Cockpit läuft im Hintergrund",
                    "Alarme & Echtzeit-News-Popups bleiben aktiv. Rechtsklick auf das Tray-Icon zum Öffnen oder Beenden.",
                    direction="neut",
                    sticky=False,
                )
            except Exception:
                pass
            return False

        win.events.closing += on_closing
        webview.start(
            gui="edgechromium" if sys.platform == "win32" else None,
            private_mode=False,
            storage_path=str(WEBVIEW_STORAGE_DIR),
        )
    except Exception:
        # Graceful fallback if WebView2 runtime is unavailable
        webbrowser.open(url)
        while not _app_quitting:
            time.sleep(1.0)


if __name__ == "__main__":
    main()
