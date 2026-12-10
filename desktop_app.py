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
import socket
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

APP_NAME = "EUR/USD Pro Trading-Cockpit"
APP_ID = "EURUSD.TradingCockpit.Desktop"
APP_VERSION = "2026.12.10-r4"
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
            ok = send_windows_notification(title, body, direction=direction, sticky=sticky)
            self._send_json({"ok": ok})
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
