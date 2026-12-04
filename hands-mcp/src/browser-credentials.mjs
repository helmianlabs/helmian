// Vault sign-in for the Hands browser_sign_in tool (hub side).
//
//   browser_sign_in (Guard-approved) ──> hub issues a single-use TICKET bound to
//   that job's device and site, sent with the job (NOT in the Guard-hashed args)
//   ──> PC spoke ──> Guard extension checks the page, then asks for the login
//   ──> spoke POSTs /spoke/v1/browser-credential { ticket, site } with its own
//   spoke token ──> this broker consumes the ticket and resolves the login from
//   the vault source ──> answer goes back the same way, used once, kept nowhere.
//
// Rules: the login never appears in a tool call, a tool result, a Scribe
// letter, the audit log, or any log line. A ticket works once, for one device
// and one site, for a few minutes. No ticket, no login.
//
// The vault source is pluggable: getLogin({ site, requestId }) ->
//   { ok: true, username, password } | { ok: false, error, status? }.
// createCredentialServiceSource talks to the existing Helmian credential
// service (src/cloud/credential-service.mjs, POST /v1/credentials/resolve,
// kind 'password', reason class 'browser_sign_in'), which keeps the master
// key and adds its own Executive Guard gate for every password resolve.

import { randomBytes } from 'node:crypto';

export const TICKET_TTL_MS = 10 * 60 * 1000;

/** "www.x.com" and "x.com" share one vault entry: "x.com". */
export function vaultSiteKey(site) {
  const h = String(site || '').trim().toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) return null;
  return h.replace(/^www\./, '');
}

export function createCredentialTickets({ ttlMs = TICKET_TTL_MS, now = Date.now } = {}) {
  const tickets = new Map(); // ticket -> { deviceId, site, requestId, expiresAt }
  function sweep() { const t = now(); for (const [k, v] of tickets) if (v.expiresAt <= t) tickets.delete(k); }
  return {
    issue({ deviceId, site, requestId }) {
      sweep();
      const key = vaultSiteKey(site);
      if (!key || !deviceId) return null;
      const ticket = `vt_${randomBytes(24).toString('hex')}`;
      tickets.set(ticket, { deviceId: String(deviceId), site: key, requestId: String(requestId || ''), expiresAt: now() + ttlMs });
      return ticket;
    },
    /** Single use: a ticket is gone after the first attempt, matching or not. */
    consume({ ticket, deviceId, site }) {
      sweep();
      const t = tickets.get(String(ticket || ''));
      if (!t) return null;
      tickets.delete(String(ticket));
      if (t.deviceId !== String(deviceId) || t.site !== vaultSiteKey(site)) return null;
      return { site: t.site, requestId: t.requestId };
    },
    size() { sweep(); return tickets.size; },
  };
}

/**
 * Vault source backed by the Helmian credential service. Entries are kind
 * 'password' at vault://tenant/<tenant>/site:<site>/password (provider id
 * "site:<site>"), stored by Troy himself; this hub only resolves.
 */
export function createCredentialServiceSource({ url, serviceToken, tenantId, actorSubject, actorRole = 'owner', fetchImpl = globalThis.fetch, timeoutMs = 40000 } = {}) {
  if (!url || !serviceToken || !tenantId || !actorSubject) return null;
  const base = String(url).replace(/\/+$/, '');
  const tenant = String(tenantId).toLowerCase();
  return {
    kind: 'helmian-credential-service',
    async getLogin({ site, requestId }) {
      const key = vaultSiteKey(site);
      if (!key) return { ok: false, error: 'not a website' };
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetchImpl(`${base}/v1/credentials/resolve`, {
          method: 'POST',
          headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            tenantId, actorSubject, actorRole, sessionId: 'hands-browser-sign-in', requestId: String(requestId || `hands-${Date.now()}`),
            providerId: `site:${key}`, credentialReference: `vault://tenant/${tenant}/site:${key}/password`, credentialKind: 'password', reasonClass: 'browser_sign_in',
          }),
          signal: ctrl.signal,
        });
        const body = await res.json().catch(() => ({}));
        if (res.status === 200 && body.accepted === true && body.credentialKind === 'password' && typeof body.credential === 'string') {
          return { ok: true, username: typeof body.username === 'string' ? body.username : '', password: body.credential };
        }
        if (res.status === 404) return { ok: false, status: 404, error: `no vault entry for ${key}` };
        if (res.status === 403) return { ok: false, status: 403, error: `the vault asked for its own Executive Guard approval to release the ${key} login; Troy approves it, then run browser_sign_in again` };
        return { ok: false, status: res.status >= 400 ? res.status : 502, error: `the vault refused (${String(body.status || res.status).slice(0, 60)})` };
      } catch (e) {
        return { ok: false, status: 504, error: ctrl.signal.aborted ? 'the vault did not answer in time' : 'the vault could not be reached' };
      } finally {
        clearTimeout(t);
      }
    },
  };
}

/** The hub's broker: issue tickets with sign-in jobs, answer the spoke's fetch. */
export function createBrowserCredentialBroker({ source = null, tickets = createCredentialTickets(), audit = null } = {}) {
  return {
    configured: Boolean(source),
    issue({ deviceId, site, requestId }) {
      if (!source) return null;
      return tickets.issue({ deviceId, site, requestId });
    },
    async fetch({ ticket, deviceId, site }) {
      if (!source) return { ok: false, status: 404, error: 'vault sign-in is not set up on this Hands hub' };
      const t = tickets.consume({ ticket, deviceId, site });
      if (!t) {
        audit?.append?.({ event: 'browser.credential.refused', deviceId, site: vaultSiteKey(site), reason: 'ticket' });
        return { ok: false, status: 403, error: 'that vault ticket is unknown, used, expired, or for another device or site' };
      }
      const r = await source.getLogin({ site: t.site, requestId: t.requestId });
      // Audit carries the fact and the site, never the login.
      audit?.append?.({ event: r.ok ? 'browser.credential.released' : 'browser.credential.refused', requestId: t.requestId, deviceId, site: t.site, ...(r.ok ? {} : { reason: String(r.error || '').slice(0, 120) }) });
      if (!r.ok) return { ok: false, status: r.status || 403, error: r.error };
      return { ok: true, username: r.username, password: r.password };
    },
  };
}
