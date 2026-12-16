#!/usr/bin/env python3
"""Probe what changes when the help icons shift at 820px (scenario B).

Polls the two rows whose icons shift (功能统计同意时间戳, 匿名功能统计) plus
启用诊断, recording title text, icon x, summary text, every 60ms during the
first render and navigation, so the transition that moves the icons is
visible.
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

_p = _ap.ArgumentParser().parse_args() if False else None
CHECKOUT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/media/vdc/work/code/PR/.orca/worktrees/PR/clownfish")
STATE = Path(f"/tmp/oc-222872-probe-{CHECKOUT.name}")
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 19241
TAG = "head" if "clownfish" in str(CHECKOUT) else "base"
OUT = Path(f"/media/vdc/work/code/PR/aispace/evidence/issue-222872-layout/probe-icon-shift-{TAG}.json")

POLL_JS = r"""
() => {
  const rows = [...document.querySelectorAll('.settings-row')];
  const out = [];
  for (const row of rows) {
    const icon = row.querySelector('.settings-section__help-button');
    if (!icon) continue;
    const t = (row.querySelector('.settings-row__title')?.textContent || '').trim();
    const r = row.getBoundingClientRect();
    const ir = icon.getBoundingClientRect();
    out.push({
      title: t.slice(0, 40),
      iconX: Math.round(ir.x * 100) / 100,
      rowY: Math.round(r.y * 100) / 100,
    });
  }
  return {t: Math.round(performance.now()), lang: document.documentElement.lang || '',
          n: out.length, rows: out, path: location.pathname};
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

    gwlog = Path("/tmp/oc-222872-probe-gateway.log")
    env = dict(os.environ)
    env.update({"OPENCLAW_CONFIG_PATH": str(STATE / "openclaw.json"),
                "OPENCLAW_STATE_DIR": str(STATE),
                "OPENCLAW_DISABLE_TELEMETRY": "1"})
    proc = subprocess.Popen(
        ["node", "openclaw.mjs", "gateway", "run", "--allow-unconfigured",
         "--port", str(PORT)],
        cwd=str(CHECKOUT), env=env, stdout=gwlog.open("wb"),
        stderr=subprocess.STDOUT, start_new_session=True)
    try:
        deadline = time.time() + 150
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=3) as r:
                    if r.status == 200 and '"ok":true' in r.read().decode():
                        break
            except Exception:
                time.sleep(1)
        base_url = f"http://127.0.0.1:{PORT}"
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH") or None,
                args=["--no-sandbox"])
            ctx = browser.new_context(viewport={"width": 820, "height": 1080},
                                      locale="zh-CN")
            page = ctx.new_page()
            page.add_init_script("""
(() => {
  const s = [];
  window.__shifts = s;
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) {
      s.push({value: e.value, t: Math.round(e.startTime),
              sources: (e.sources||[]).map(x => ({
                node: x.node ? (x.node.nodeName +
                  ((x.node.className && typeof x.node.className === 'string')
                    ? '.' + x.node.className.slice(0, 40) : '') +
                  '|' + ((x.node.closest('.settings-row')
                          ?.querySelector('.settings-row__title')?.textContent || '')
                         .trim().slice(0, 20)))
                  : '?'),
                prev: x.previousRect ? [Math.round(x.previousRect.x), Math.round(x.previousRect.y)] : null,
                cur: x.currentRect ? [Math.round(x.currentRect.x), Math.round(x.currentRect.y)] : null}))});
    }
  }).observe({type: 'layout-shift', buffered: true});
})();
""")
            page.goto(f"{base_url}/settings/appearance#token={TOKEN}",
                      wait_until="domcontentloaded", timeout=90_000)
            sel = '.settings-sidebar__item[href="/settings/advanced"]'
            has = False
            for _ in range(120):
                has = page.evaluate("(s) => !!document.querySelector(s)", sel)
                if has:
                    break
                page.wait_for_timeout(250)
            page.wait_for_timeout(1000)
            samples = []
            page.evaluate("(s) => { const el = document.querySelector(s); if (el) el.click(); }", sel)
            for _ in range(200):
                samples.append(page.evaluate(POLL_JS))
                page.wait_for_timeout(60)
            shifts = page.evaluate("() => window.__shifts || []")
            print("url:", page.url)
            OUT.write_text(json.dumps({"samples": samples, "shifts": shifts},
                                      ensure_ascii=False, indent=1))
            print("samples:", len(samples), "shifts:", len(shifts))
            for sh in shifts:
                print(f"  v={sh['value']:.6f} t={sh['t']}")
                for s in sh["sources"]:
                    print(f"    {s['node'][:70]} prev={s['prev']} cur={s['cur']}")
            # also: 打印 iconX 变化轨迹
            prev = None
            for s in samples:
                key = json.dumps(s["rows"], ensure_ascii=False, sort_keys=True)
                if key != prev:
                    print(f"t={s['t']} lang={s['lang']}")
                    for r in s["rows"]:
                        print(f"   {r['title'][:30]:30} iconX={r['iconX']} rowY={r['rowY']}")
                    prev = key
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
