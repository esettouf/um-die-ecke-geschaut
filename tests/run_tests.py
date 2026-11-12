#!/usr/bin/env python3
"""Fuehrt alle Tests aus: Python-Unittests und Browser-Tests (headless Edge/Chrome).

    python tests/run_tests.py                 # alles
    python tests/run_tests.py --python-only   # nur Python (Sync, Dev-Server, Daten)
    python tests/run_tests.py --browser-only  # nur Browser (Spiellogik, Multiplayer, Oberflaeche)
    python tests/run_tests.py --grep Raum     # nur Browser-Tests, deren Name den Text enthaelt
    python tests/run_tests.py --show          # Browserfenster sichtbar (Fehlersuche)

Der Browser wird automatisch gefunden (Edge, Chrome, Chromium) oder per --browser/BROWSER gesetzt.
Die Tests laufen gegen einen frischen Dev-Server mit eingebautem Firebase-Ersatz.
Nur Standardbibliothek, Python 3.9+.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import dev_server  # noqa: E402


def find_browser(explicit=None):
    candidates = [explicit, os.environ.get("BROWSER")]
    for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
        if base:
            candidates += [
                os.path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
                os.path.join(base, "Google", "Chrome", "Application", "chrome.exe"),
            ]
    candidates += [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "msedge"):
        candidates.append(shutil.which(name))
    for candidate in candidates:
        if candidate and Path(candidate).exists():
            return candidate
    return None


def run_python_tests():
    print("== Python-Tests ==", flush=True)
    suite = unittest.TestLoader().discover(str(ROOT / "tests" / "py"))
    return unittest.TextTestRunner(verbosity=1).run(suite).wasSuccessful()


def kill_tree(process):
    if process.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(process.pid)], capture_output=True)
    else:
        process.terminate()
        try:
            process.wait(5)
        except subprocess.TimeoutExpired:
            process.kill()


def run_browser_tests(browser, timeout, grep=None, show=False):
    print(f"== Browser-Tests ({Path(browser).name}) ==", flush=True)
    server = dev_server.create_server(ROOT, "127.0.0.1", 0, test_hooks=True, keepalive=0.5)
    server.config_mode = "mock"
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/tests/browser/index.html"
    if grep:
        url += f"?grep={quote(grep)}"
    profile = tempfile.mkdtemp(prefix="udeg-browser-")
    args = [
        browser, f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check", "--window-size=1300,1000",
        "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
        "--disable-extensions", "--disable-sync", "--disable-features=Translate,msEdgeSync",
    ]
    if not show:
        args += ["--headless=new", "--disable-gpu"]
    if os.environ.get("CI") or (hasattr(os, "geteuid") and os.geteuid() == 0):
        args += ["--no-sandbox"]
    process = subprocess.Popen(args + [url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    started = time.time()
    try:
        arrived = server.report_event.wait(timeout)
    finally:
        kill_tree(process)
        server.shutdown()
        server.server_close()
        for _ in range(5):
            shutil.rmtree(profile, ignore_errors=True)
            if not os.path.exists(profile):
                break
            time.sleep(0.5)

    if not arrived:
        print(f"FEHLER: Keine Rueckmeldung des Browsers nach {timeout} s (Browser gestartet? Seite {url})")
        return False
    report = server.reports[-1]
    for result in report["results"]:
        mark = "OK    " if result["ok"] else "FEHLER"
        print(f"  {mark} {result['name']}  ({result.get('ms', 0)} ms)")
        if not result["ok"]:
            print("         " + str(result["error"]).replace("\n", "\n         "))
    print(f"Browser-Tests: {report['total'] - report['failed']} von {report['total']} bestanden "
          f"in {time.time() - started:.1f} s", flush=True)
    return report["failed"] == 0 and report["total"] > 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    parser.add_argument("--python-only", action="store_true")
    parser.add_argument("--browser-only", action="store_true")
    parser.add_argument("--no-browser", action="store_true", help="Browser-Tests ueberspringen")
    parser.add_argument("--browser", help="Pfad zu Edge/Chrome/Chromium")
    parser.add_argument("--grep", help="nur Browser-Tests mit diesem Text im Namen")
    parser.add_argument("--timeout", type=int, default=240, help="Sekunden bis zum Abbruch der Browser-Tests")
    parser.add_argument("--show", action="store_true", help="Browserfenster anzeigen")
    args = parser.parse_args(argv)

    ok = True
    if not args.browser_only:
        ok = run_python_tests() and ok
    if not (args.python_only or args.no_browser):
        browser = find_browser(args.browser)
        if not browser:
            print("FEHLER: Kein Browser gefunden. Edge/Chrome installieren oder --browser PFAD angeben "
                  "(oder --python-only bzw. --no-browser).")
            return 1
        ok = run_browser_tests(browser, args.timeout, args.grep, args.show) and ok
    print("\nERGEBNIS: " + ("alles bestanden" if ok else "FEHLGESCHLAGEN"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
