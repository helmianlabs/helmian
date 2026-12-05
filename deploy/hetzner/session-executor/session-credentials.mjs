// Credential-service client for the box session executor — one-road
// connect, Bite 6 (2026-11-01).
//
// The executor never holds a provider password at rest. Custody lives
// in the credential service beside the Executive Guard (127.0.0.1:8891,
// host network); this client asks it, with the service token, for:
//   resolve kind `session`  — UNGATED. The held browser session is the
//                             steady-state working credential; asking
//                             for it never raises an approval.
//   resolve kind `password` — GATED. The vault runs the Guard gate for
//                             credential.password_resolve (F4 rules):
//                             an unapproved resolve comes back refused
//                             ({ accepted: false, status:
//                             'guard_approval_required' } or
//                             'guard_gate_not_configured'). The
//                             executor performs this resolve at most
//                             once per session establishment and parks
//                             on refusal — it never loops the gate.
//   store kind `session`    — after a sign-in, the fresh session is
//                             stored back under the same tenant +
//                             provider (first store ungated; the
//                             service's own rules govern replaces).
//
// References follow the plan (§3): vault://tenant/<t>/<provider>/<kind>.
// Resolved material is returned to the calling code only — it must
// never reach a log line, an event, or a reply. This module logs
// nothing and returns the service's refusal shapes verbatim so the
// executor can park honestly on the exact status.
import { randomUUID } from 'node:crypto';

export function credentialReference(tenantId, providerId, kind) {
  return `vault://tenant/${tenantId}/${providerId}/${kind}`;
}

const NOT_CONFIGURED = Object.freeze({ status: 'credential_service_not_configured', accepted: false, secretMaterial: 'not_returned', providerInvocation: 'not_performed' });

// Every call to the service is bounded (2026-11-14): this client used
// to fetch with no timeout, so a resolve the service held open (the
// Guard gate's long approval poll) died at the fetch stack's ~300 s
// default and the catch below misreported it as the service being
// unreachable. 15 s is in line with the executor cloud fetch's 10 s
// bound; a timeout now surfaces under its own status name.
const CALL_TIMEOUT_MS = 15_000;

// actor: { subject, role } — the vault requires a full actor context on
// every call (tenantId travels with each request). sessionId identifies
// this executor process run; requestId is minted per call.
export function createCredentialClient({ baseUrl = null, serviceToken = null, fetchImpl = globalThis.fetch, actor = {} } = {}) {
  const base = baseUrl ? String(baseUrl).replace(/\/$/, '') : null;
  const configured = Boolean(base && serviceToken);
  const processSessionId = randomUUID();
  const actorSubject = actor.subject ?? 'box-session-executor';
  const actorRole = actor.role ?? 'device';

  async function call(path, input) {
    if (!configured) return { ...NOT_CONFIGURED };
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(input ?? {}),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    } catch (error) {
      // A timeout is not unreachability — the service can be alive
      // and merely slow or holding the request. Name it distinctly;
      // only a true connection failure is unreachable.
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        return { status: 'password_resolve_timeout', accepted: false, secretMaterial: 'not_returned', providerInvocation: 'not_performed' };
      }
      return { status: 'credential_service_unreachable', accepted: false, secretMaterial: 'not_returned', providerInvocation: 'not_performed' };
    }
    const body = await response.json().catch(() => ({}));
    return body && typeof body === 'object' ? body : { status: 'credential_service_bad_response', accepted: false, secretMaterial: 'not_returned', providerInvocation: 'not_performed' };
  }

  function context(tenantId) {
    return { tenantId, actorSubject, actorRole, sessionId: processSessionId, requestId: randomUUID() };
  }

  return Object.freeze({
    configured,
    // -> { accepted: true, session } | refusal shape (no session stored,
    //    revoked, expired, or the service is down/unconfigured)
    async resolveSession({ tenantId, providerId } = {}) {
      const result = await call('/v1/credentials/resolve', {
        ...context(tenantId),
        providerId,
        credentialReference: credentialReference(tenantId, providerId, 'session'),
        reasonClass: 'provider_call',
      });
      if (!result?.accepted) return result;
      return { ...result, session: result.session ?? null };
    },
    // -> { accepted: true, username, credential } | refusal shape.
    //    GATED: the one call in the executor that can raise a Guard
    //    approval. Callers must treat every refusal as final for this
    //    establishment attempt.
    async resolvePassword({ tenantId, providerId } = {}) {
      return call('/v1/credentials/resolve', {
        ...context(tenantId),
        providerId,
        credentialReference: credentialReference(tenantId, providerId, 'password'),
        reasonClass: 'provider_call',
      });
    },
    // -> { accepted: true, credential } | refusal shape.
    //    UNGATED, same as a session resolve. The reference path is
    //    api-key (hyphen), matching credential-connect and the worker
    //    seat-credentials client. Callers must not log the credential.
    async resolveApiKey({ tenantId, providerId } = {}) {
      return call('/v1/credentials/resolve', {
        ...context(tenantId),
        providerId,
        credentialReference: credentialReference(tenantId, providerId, 'api-key'),
        reasonClass: 'provider_call',
      });
    },
    // -> service result; accepted === true means the session is stored.
    async storeSession({ tenantId, providerId, session } = {}) {
      return call('/v1/credentials/store', {
        ...context(tenantId),
        providerId,
        credentialReference: credentialReference(tenantId, providerId, 'session'),
        credentialKind: 'session',
        session,
      });
    },
  });
}
