#!/usr/bin/env python3
"""Prove on MAIN that a help icon which survives the English->Chinese title
translation inside the viewport produces the same svg layout-shift entry.

base checkout, 820x1080, navigate appearance -> advanced, scroll the
'必需的工作节点配置' (Cloud worker profiles) row into view while the form is
still in its English state, then let the Chinese translations arrive and
collect the PerformanceObserver layout-shift entries.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

TOKEN = "proof-222872-layout-token"
CHECKOUT = Path(sys.argv[1] if len(sys.argv) > 1 else "/home/0668000710/oc-base")
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 19243
STATE = Path(f"/tmp/oc-222872-iconshift-{CHECKOUT.name}")
TAG = "head" if "clownfish" in str(CHECKOUT) else "base"
OUT = Path(f"/media/vdc/work/code/PR/aispace/evidence/issue-222872-layout/"
           f"icon-shift-scrolled-{TAG}.json")

INIT = r"""
(() => {
  const s = [];
  window.__shifts = s;
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) {
      s.push({value: e.value, t: Math.round(e.startTime * 100) / 100,
              hadRecentInput: !!e.hadRecentInput,
              sources: (e.sources || []).map((x) => ({
                tag: x.node ? x.node.nodeName : '?',
                cls: (x.node && typeof x.node.className === 'string')
                       ? x.node.className.slice(0, 50) : '',
                row: x.node && x.node.closest
                       ? ((x.node.closest('.settings-row')?.querySelector(
                            '.settings-row__title')?.textContent || '').trim().slice(0, 30))
                       : null,
                prev: x.previousRect
                       ? [x.previousRect.x, x.previousRect.y, x.previousRect.width,
                          x.previousRect.height] : null,
                cur: x.currentRect
                       ? [x.currentRect.x, x.currentRect.y, x.currentRect.width,
                          x.currentRect.height] : null}))});
    }
  }).observe({type: 'layout-shift', buffered: true});
})();
"""

POLL = r"""
() => {
  const rows = [...document.querySelectorAll('.settings-row')];
  let hit = null;
  for (const row of rows) {
    const t = (row.querySelector('.settings-row__title')?.textContent || '').trim();
    if (t.startsWith('必需的工作节点配置') || t.startsWith('Cloud worker profiles')) {
      const r = row.getBoundingClientRect();
      hit = {title: t.slice(0, 30), y: Math.round(r.y),
             icon: !!row.querySelector('.settings-section__help-button'),
             iconX: row.querySelector('.settings-section__help-button')
                     ? Math.round(row.querySelector('.settings-section__help-button')
                                  .getBoundingClientRect().x) : null};
      break;
    }
  }
  const cjk = document.querySelector('.settings-row__title');
  return {t: Math.round(performance.now()), hit,
          firstTitle: cjk ? cjk.textContent.trim().slice(0, 20) : null,
          rows: document.querySelectorAll('.settings-row').length};
}
"""


def main() -> int:
    from playwright.sync_api import sync_playwright

    if STATE.exists():
        shutil.rmtree(STATE)
    (STATE / "workspace").mkdir(parents=True)
    config = {
        "gateway": {"mode": "local", "bind": "loopback", "port": PORT,
                    "auth": {"mode": "token", "token": TOKEN},
                    "controlUi": {"enabled": True}},
        "discovery": {"mdns": {"mode": "off"}},
        "agents": {"defaults": {"workspace": str(STATE / "workspace")}},
    }
    (STATE / "openclaw.json").write_text(json.dumps(config, indent=2))
    proc = subprocess.Popen(
        ["node", "openclaw.mjs", "gateway", "run", "--allow-unconfigured",
         "--port", str(PORT)],
        cwd=str(CHECKOUT),
        env={**os.environ,
             "OPENCLAW_CONFIG_PATH": str(STATE / "openclaw.json"),
             "OPENCLAW_STATE_DIR": str(STATE),
             "OPENCLAW_DISABLE_TELEMETRY": "1"},
        stdout=(STATE / "gw.log").open("wb"), stderr=subprocess.STDOUT,
        start_new_session=True)
    try:
        deadline = time.time() + 150
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=3) as r:
                    if r.status == 200 and '"ok":true' in r.read().decode():
                        break
            except Exception:
                time.sleep(1)
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH") or None,
                args=["--no-sandbox"])
            ctx = browser.new_context(viewport={"width": 820, "height": 1080},
                                      locale="zh-CN")
            page = ctx.new_page()
            page.add_init_script(INIT)
            page.goto(f"http://127.0.0.1:{PORT}/settings/appearance#token={TOKEN}",
                      wait_until="domcontentloaded", timeout=90_000)
            sel = '.settings-sidebar__item[href="/settings/advanced"]'
            for _ in range(120):
                if page.evaluate("(s) => !!document.querySelector(s)", sel):
                    break
                page.wait_for_timeout(250)
            page.wait_for_timeout(1000)
            page.evaluate("(s) => document.querySelector(s).click()", sel)
            # wait for the form rows (still English at this point), then scroll
            # the Cloud worker profiles row into view
            for _ in range(240):
                st = page.evaluate(POLL)
                if st["rows"] > 0:
                    break
                page.wait_for_timeout(100)
            english_seen = None
            for _ in range(300):
                st = page.evaluate(POLL)
                if st["hit"]:
                    if st["hit"]["title"].startswith(("Cloud worker", "必需的工作节点")):
                        # scroll it into view if not visible
                        page.evaluate("""() => {
                          const rows = [...document.querySelectorAll('.settings-row')];
                          const row = rows.find(r =>
                            (r.querySelector('.settings-row__title')?.textContent || '')
                              .startsWith('Cloud worker profiles') ||
                            (r.querySelector('.settings-row__title')?.textContent || '')
                              .startsWith('必需的工作节点配置'));
                          if (row) row.scrollIntoView({block: 'center'});
                        }""")
                        st = page.evaluate(POLL)
                        english_seen = dict(st)
                        break
                page.wait_for_timeout(60)
            samples = []
            for _ in range(300):
                samples.append(page.evaluate(POLL))
                page.wait_for_timeout(60)
            shifts = page.evaluate("() => window.__shifts || []")
            OUT.write_text(json.dumps({"englishSeen": english_seen, "samples": samples,
                                       "shifts": shifts}, ensure_ascii=False, indent=1))
            print("english state seen:", english_seen)
            prev = None
            for s in samples:
                if s["hit"] and json.dumps(s["hit"], sort_keys=True) != (json.dumps(prev, sort_keys=True) if prev else None):
                    print(f"t={s['t']} {s['hit']}")
                    prev = s["hit"]
            print("shifts:", len(shifts))
            for sh in shifts:
                if sh["hadRecentInput"]:
                    continue
                print(f"  value={sh['value']:.6f} t={sh['t']}")
                for src in sh["sources"]:
                    print(f"    {src['tag']}.{src['cls'][:30]} row={src['row']} "
                          f"prev={[round(v,2) for v in (src['prev'] or [])[:2]]} "
                          f"cur={[round(v,2) for v in (src['cur'] or [])[:2]]}")
            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
    return 0


if __name__ == "__main__":
    sys.exit(main())
