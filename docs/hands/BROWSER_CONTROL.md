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

## Vault sign-in (`browser_sign_in`)

Signs Troy into his own accounts (YouTube, X, LinkedIn, …) with the login
saved in the Helmian vault, without the login ever reaching the AI, a Scribe
letter, a tool result, or a log.

```
browser_sign_in {tabId, site} ─Guard approval─> hub issues a single-use ticket (device + site, 10 min)
  ─job─> spoke ─pipe─> Guard: checks the tab is on the approved, allowed site, the
  "Let AIs sign in from the vault" switch is on, no 2FA prompt / captcha, a login form exists
  <─credential-request─ Guard ─> spoke POST /spoke/v1/browser-credential {ticket, site}
  ─> hub broker consumes the ticket ─> Helmian credential service
     POST /v1/credentials/resolve (kind password, vault://tenant/<tenant>/site:<site>/password,
     reason browser_sign_in; the service adds its own Guard gate)
  <─ login, once ─> Guard fills the form, never presses Sign in, wipes its copy,
     returns only which fields it filled.
```

* Guard side: its own popup switch, off by default, separate from Browser control.
* Stops at 2-step code prompts and captchas (Troy finishes them); a submit click
  is also refused while one is on screen.
* No vault entry for the site → nothing is filled.
* Clicking Sign in afterwards is a separate `browser_click` approval.

### Hub settings (env file only)

| Variable | Meaning |
| --- | --- |
| `HANDS_CREDENTIAL_SERVICE_URL` | the credential service, e.g. `http://helmian-credential-service:8891` |
| `HANDS_CREDENTIAL_SERVICE_TOKEN` | its service token (secret; env file only) |
| `HANDS_VAULT_TENANT_ID` | Troy's tenant id |
| `HANDS_VAULT_ACTOR_SUBJECT` | Troy's user subject (must be a member of that tenant) |
| `HANDS_VAULT_ACTOR_ROLE` | default `owner` |

All four of the first settings present = on; otherwise `browser_sign_in` answers
that vault sign-in is not set up.

### Vault entries

One `password` credential per site, stored by Troy himself (never typed into
chat or mail), provider id `site:<site>` (e.g. `site:x.com`, `site:linkedin.com`,
`site:google.com` for YouTube), reference
`vault://tenant/<tenant>/site:<site>/password`, with `username` and `password`.
