#!/usr/bin/env python3
"""Re-capture the head 400px wrapped-no-help row screenshot.

The original run's wrap screenshot was byte-identical to the scenario-A
screenshot: `page.locator('.settings-row', has_text=title).first` matched an
already-visible row, so `scroll_into_view_if_needed()` scrolled nothing and
the shot showed the top of the page instead of the wrapped row.

This script locates the row by its `.settings-row__title` text, scrolls it
into view, verifies the row title and geometry after the scroll, and takes
both a viewport screenshot and a row-only crop.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

TOKEN = "proof-222872-layout-token"
HEIGHT = 1080
ADVANCED = "/settings/advanced"

CHECKOUT = Path("/media/vdc/work/code/PR/.orca/worktrees/PR/clownfish")
OUTDIR = Path("/media/vdc/work/code/PR/aispace/evidence/issue-222872-layout")
STATE = Path("/tmp/oc-layout-222872-headwrap2")
PORT = 19240

WRAP_PROBE_JS = r"""
() => {
  const els = new Set([
    ...document.querySelectorAll('.config-field__summary'),
    ...document.querySelectorAll('.config-field__summary--clamped'),
    ...document.querySelectorAll('.settings-row__desc'),
  ]);
  const out = [];
  for (const el of els) {
    if (el.getAttribute('aria-hidden') === 'true') continue;
    const row = el.closest('.settings-row');
    if (!row) continue;
    const help = row.querySelector('.config-field-help, .settings-section__help-button');
    if (help) continue;
    const cs = getComputedStyle(el);
    const lineHeight = parseFloat(cs.lineHeight) || 0;
    const text = (el.textContent || '').trim();
    const truncated = el.scrollHeight > el.clientHeight + 2;
    const lines = lineHeight ? Math.round(el.clientHeight / lineHeight) : 0;
    out.push({
      title: (row.querySelector('.settings-row__title')?.textContent || '').trim().slice(0, 80),
      fullLen: text.length,
      scrollH: el.scrollHeight,
      clientH: el.clientHeight,
      lineHeight,
      lines,
      truncated,
      cls: el.className,
      text: text.slice(0, 160),
    });
  }
  out.sort((a, b) => (b.fullLen - a.fullLen) || (b.lines - a.lines));
  return {rows: out, lang: document.documentElement.lang || '', path: location.pathname};
}
"""

VERIFY_ROW_JS = """
(title) => {
  const rows = [...document.querySelectorAll('.settings-row')];
  const row = rows.find(r =>
    ((r.querySelector('.settings-row__title')?.textContent || '').trim() === title));
  if (!row) return null;
  const r = row.getBoundingClientRect();
  const desc = row.querySelector('.config-field__summary, .settings-row__desc');
  let d = null;
  if (desc) {
    const cs = getComputedStyle(desc);
    const lh = parseFloat(cs.lineHeight) || 0;
    d = {
      scrollH: desc.scrollHeight, clientH: desc.clientHeight,
      truncated: desc.scrollHeight > desc.clientHeight + 2,
      lines: lh ? Math.round(desc.clientHeight / lh) : 0,
      hasHelpInRow: !!row.querySelector('.config-field-help, .settings-section__help-button'),
    };
  }
  return {
    title: (row.querySelector('.settings-row__title')?.textContent || '').trim(),
    rect: {x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)},
    viewport: {w: window.innerWidth, h: window.innerHeight},
    visible: r.top >= 0 && r.bottom <= window.innerHeight,
    desc: d,
  };
}
"""


def main() -> int:
    import os
    import time

    from playwright.sync_api import sync_playwright

    if STATE.exists():
        shutil.rmtree(STATE)
    (STATE / "workspace").mkdir(parents=True)
    config = {
        "gateway": {
            "mode": "local", "bind": "loopback", "port": PORT,
            "auth": {"mode": "token", "token": TOKEN},
            "controlUi": {"enabled": True},
        },
        "discovery": {"mdns": {"mode": "off"}},
        "agents": {"defaults": {"workspace": str(STATE / "workspace")}},
    }
    (STATE / "openclaw.json").write_text(json.dumps(config, indent=2))

    gwlog = OUTDIR / "gateway-headwrap2.log"
    env = dict(os.environ)
    env.update({
        "OPENCLAW_CONFIG_PATH": str(STATE / "openclaw.json"),
        "OPENCLAW_STATE_DIR": str(STATE),
        "OPENCLAW_DISABLE_TELEMETRY": "1",
    })
    handle = gwlog.open("wb")
    proc = subprocess.Popen(
        ["node", "openclaw.mjs", "gateway", "run", "--allow-unconfigured",
         "--port", str(PORT)],
        cwd=str(CHECKOUT), env=env, stdout=handle, stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    try:
        deadline = time.time() + 150
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=3) as r:
                    if r.status == 200 and '"ok":true' in r.read().decode().replace(" ", ""):
                        break
            except Exception:
                pass
            time.sleep(1)
        else:
            print("gateway not healthy")
            return 1
        print("gateway healthy")

        base_url = f"http://127.0.0.1:{PORT}"
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH") or None,
                args=["--no-sandbox"])
            ctx = browser.new_context(
                viewport={"width": 400, "height": HEIGHT}, locale="zh-CN",
                device_scale_factor=2)
            page = ctx.new_page()
            page.goto(f"{base_url}{ADVANCED}#token={TOKEN}",
                      wait_until="domcontentloaded", timeout=90_000)
            # wait for the config form to arrive and settle (same shape as the
            # original run: counts stable for ~1.5 s, then +3 s settle)
            key = None
            stable = 0
            for _ in range(240):
                cur = page.evaluate(
                    "() => ({r: document.querySelectorAll('.settings-row').length,"
                    " s: document.querySelectorAll('.config-field__summary,"
                    " .config-field__summary--clamped, .settings-row__desc').length,"
                    " h: document.querySelectorAll('.settings-section__help-button').length})")
                k = (cur["r"], cur["s"], cur["h"])
                if k == key and cur["r"] > 0 and cur["s"] > 0:
                    stable += 1
                    if stable >= 6:
                        break
                else:
                    stable = 0
                key = k
                page.wait_for_timeout(250)
            page.wait_for_timeout(3000)

            probe = page.evaluate(WRAP_PROBE_JS)
            wrapped = [r for r in probe["rows"] if not r["truncated"] and r["lines"] >= 2]
            print(f"lang={probe['lang']} path={probe['path']} "
                  f"candidates={len(probe['rows'])} wrappedNoHelp={len(wrapped)}")
            if not wrapped:
                print(json.dumps(probe["rows"][:8], ensure_ascii=False, indent=2))
                return 1
            target = wrapped[0]
            print("target:", json.dumps(target, ensure_ascii=False))

            title_loc = page.locator(".settings-row__title", has_text=target["title"]).first
            title_loc.scroll_into_view_if_needed()
            page.wait_for_timeout(400)
            verify = page.evaluate(VERIFY_ROW_JS, target["title"])
            print("verify:", json.dumps(verify, ensure_ascii=False))
            if not verify or not verify["visible"]:
                print("row not visible after scroll")
                return 1

            shot = OUTDIR / "headwrap2-400-wrapped-no-help.png"
            page.screenshot(path=str(shot), full_page=False)
            # row-only crop for a legible close-up
            rect = verify["rect"]
            crop = OUTDIR / "headwrap2-400-wrapped-no-help-row.png"
            page.screenshot(path=str(crop),
                           clip={"x": 0, "y": rect["y"], "width": 400,
                                 "height": min(rect["h"], HEIGHT - rect["y"])})
            print(f"shot={shot}")
            print(f"crop={crop}")
            result = {"target": target, "verify": verify,
                      "candidates": probe["rows"][:12],
                      "wrappedNoHelp": wrapped[:5], "lang": probe["lang"],
                      "path": probe["path"]}
            (OUTDIR / "headwrap2-wrap-probe.json").write_text(
                json.dumps(result, ensure_ascii=False, indent=2))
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
