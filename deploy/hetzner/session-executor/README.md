# Helmian box session executor

This is the repo-side copy of the always-on session executor that runs on
the Hetzner box as `helmian-session-executor.service` at
`/opt/helmian-agentbox/session-executor/`. The server copy is what runs.
When one side changes, splice the other in the same change and say which
side led.

## What it does

It is the second Envoy consumer on the box, beside the agent worker. It
can claim ChatGPT, Grok, Gemini, Mistral and Claude for the served
tenant when a credential is stored in the credential vault.

Two roads are supported:

- **API key.** A stored kind `api_key` at
  `vault://tenant/<tenant>/<provider>/api-key` is enough to own the
  seat and answer. The key is resolved per turn and is never logged.
- **Username and password, then a held browser session.** For ChatGPT,
  Grok, Gemini and Mistral only. A gated password resolve plus a
  browser sign-in stores a kind `session` credential. Later turns use
  that session.

Claude may use an API key on this box. Claude username/password and
browser login must never run on the server. That road stays on the
owner's PC.

Ownership is credential-driven, not claimed from the provider list
alone. `SESSION_EXECUTOR_PROVIDERS` only names candidates. With no
live API key and no live session, the executor owns nothing and the
log says it is claiming nothing.

## Tests

```bash
node test-session-executor.mjs
node test-session-api.mjs
```

These tests use fakes only. They do not call a provider, read a real
credential, or sign in.

## Deploy

Back up `/opt/helmian-agentbox/session-executor`, copy the changed
files over, and restart only `helmian-session-executor.service`. Do
not restart the Executive Guard or other containers. Do not copy
`.env` files or device tokens from this tree; those stay on the box.
