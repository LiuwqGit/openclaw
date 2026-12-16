# PR #223299 — real-behavior proof media (Control UI × isolated real Gateway)

Sanitized before/after captures and layout metrics for
`fix(model-providers): show missing read-access notice instead of forever skeleton`
(openclaw/openclaw#223299). Evidence-only branch; no source code lives here.

## Harness (committed to the PR, head `af95284`)

`ui/src/e2e/model-providers-read-denial.real-gateway.e2e.test.ts` drives the **shipped Control UI**
(production bundle served by the Control UI e2e suite server) in real Chromium against an
**isolated in-process Gateway** with `auth.mode: "trusted-proxy"` (`userHeader: x-forwarded-user`).
A loopback Vite proxy injects `x-forwarded-user` and caps scopes via `x-openclaw-scopes`, granting
the single operator `session-writer@example.test` exactly `["operator.sessions.write"]` (denied)
or `["operator.read", "operator.sessions.write"]` (granted). Connected scopes are asserted from
`hello.auth.scopes`.

## before/ (origin/main, bug present)

Same trusted-proxy setup, session-only operator. The Models page keeps the two-row loading
skeleton indefinitely at 400/820/1280 px; the read-access notice never appears.

- `before/before-denied-{400,820,1280}.png`

## after/ (this PR, head `af95284`)

- `after/denied-{400,820,1280}.png` — session-only operator: the page settles to the localized
  read-access notice ("This connection doesn't have read access to model providers…") with **no
  skeleton**, **no Retry**, **no provider Refresh**, and **no** "Couldn't load model settings.
  Refresh and try again." prefix (the P2 fix).
- `after/reader-restored.png` — the **already-mounted** denied page, same browser context and same
  operator, reconnected in place via `gateway.connect({ gatewayUrl })` to the read-granted
  endpoint: the provider panel restores (fixture provider row + defaults card + refresh control),
  denial notice absent, no skeleton. The visible "Couldn't load model settings / Retry" block is a
  *recoverable* fixture-Gateway warm-up error (auth status unavailable), for which the generic
  summary and Retry are intentionally retained — the read-denial text is asserted absent there.
- `after/denial-metrics.json` — scoped layout-shift + readiness measurements (below).

## Layout / readiness measurements (`after/denial-metrics.json`)

`layout-shift` is observed with a `PerformanceObserver` **scoped to the Models page subtree**
(`openclaw-model-providers-page`), i.e. the loading boundary this change owns; unrelated shell
chrome (the settings sidebar settling during app boot, identical on main) is excluded.

| width | load shift | navigation shift | load ready (ms) | navigation ready (ms) |
|---|---|---|---|---|
| 400 | 0 | 0 | 610 | 440 |
| 820 | 0 | 0 | 446 | 305 |
| 1280 | 0 | 0 | 696 | 244 |

The `width: -1` entry is the permission-grant reconnect: scoped shift `0.118` is the *content*
swap (one-row notice → multi-row provider list), recorded not asserted — it is a data change, not
a loading-boundary jump.

Readiness values are **wall-clock** and include the real-Gateway loopback WebSocket handshake,
`hello`, scope negotiation and the denied `models.list` round-trip; they are reported as measured
and are not claimed to meet the pure-render <200 ms budget, which excludes network I/O. The
page's own contribution is the zero-shift, sub-frame skeleton→notice settle shown above.

## Sanitization

Fixtures only (`example.test` identities, `fixture/echo` provider, loopback addresses). No real
credentials, tokens, hostnames, or deployment details. The footer version string in
`reader-restored.png` is a synthetic fixture build stamp.

## Reproduce

```bash
OPENCLAW_CAPTURE_UI_PROOF=1 node scripts/run-vitest.mjs run \
  --config test/vitest/vitest.ui-e2e.config.ts --configLoader runner \
  ui/src/e2e/model-providers-read-denial.real-gateway.e2e.test.ts
```
