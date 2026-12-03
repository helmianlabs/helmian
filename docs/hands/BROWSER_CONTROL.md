# Guard browser control (Hands `browser_*` tools)

Lets the Hands runner work in Troy's own signed-in Chrome on pc-troy through the
Helmian Guard extension: list tabs, read a page, wait for an element, take a
screenshot, focus a tab, navigate, click, and type.

```
runner ─MCP─> hands hub (Hetzner) ─job─> PC spoke ─named pipe─> com.helmian.browser ─stdio─> Helmian Guard (Chrome)
```

## Tools

| Tool | Changes something? | Guard approval |
| --- | --- | --- |
| `browser_tabs`, `browser_read`, `browser_wait`, `browser_screenshot` | no | skipped |
| `browser_focus`, `browser_navigate`, `browser_click`, `browser_type` | yes | **always** a human approval (no standing grant covers them) |

* Changing tools carry `riskSignals: ['destructive-intent']`, so Executive Guard
  routes them to Troy. The hub keeps them pending for `HANDS_PENDING_TTL_MS`
  (default 12 h), so a missed prompt is not dropped.
* A click that posts/submits must pass `postText` (the exact text being
  posted). The approval card says `THIS POSTS/SUBMITS on <site>: "<text>"`, and
  Guard refuses the click in the page unless a written field holds exactly that
  text.
* The extension refuses a changing command that arrives without the approved
  decision id, even if the spoke were compromised.

## Safety in the extension

* Off by default. Turned on in the Guard popup (Browser control), per host; each
  host is a separate Chrome permission grant.
* Tabs on hosts that are not allowed are not listed and cannot be read or driven.
* Password, one-time-code, card fields and hidden/file inputs are never read or
  typed into; cookies are never touched; results are scrubbed for credentials.
* Screenshots only of the active, allowed tab.

## Install on a PC

1. Update the spoke files (`bin/hands-spoke.mjs`, `bin/helmian-browser-host.mjs`,
   `src/hands/*.mjs`, `hands-mcp/src/shared/protocol.mjs`) and restart the
   bridge service. On Windows the spoke opens the pipe automatically
   (`HELMIAN_BROWSER_BRIDGE=0` turns it off) and writes
   `%APPDATA%\Helmian\browser-bridge.json`.
2. Reload Helmian Guard 1.2.0+ in `chrome://extensions` and copy its ID.
3. `node bin/hands-spoke.mjs browser-host install --extension-id <Guard id>`
   (per user, HKCU, no admin; add `--edge` for Edge).
4. Guard popup → Browser control → turn on → add a site (start with
   `example.com`).
5. `hands_status` for the PC now lists the `guard-browser` capability.

This channel is separate from AutoNudge (`com.helmian.spoke`); it relays only
`helmian:browser-*` messages.
