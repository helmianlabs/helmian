// Session driver seam — Helmian one-road connect, Bite 6 (2026-11-01).
//
// The one-road law (Troy, 2026-11-01): every AI provider connects the
// SAME way — the member types the account's username-or-email and
// password into the connect step, and the seat works off that sign-in.
// On the box, "works off that sign-in" means a held BROWSER session in
// the provider's consumer web app (claude.ai, chatgpt.com, grok.com,
// gemini.google.com, chat.mistral.ai — the OWNER CORRECTION: never a
// CLI, never X/SuperGrok, never an API key).
//
// This file is ONLY the seam: the interface every per-provider driver
// (Bites 7–11) implements, a registry, and a fake driver the executor's
// tests run against. No real provider driver lives here.
//
// Driver contract (all async, all may throw):
//   signIn(credentials, ctx) -> session
//     credentials: { username, password } — the resolved kind `password`
//     payload, handed over exactly once per establishment. The driver
//     must not log, persist, or return the password anywhere; the
//     session it returns is the only durable artifact.
//     session: any JSON-serializable value the driver needs to resume
//     the web session later (cookies / storage state). It is stored in
//     the credential service as kind `session` (opaque to the vault).
//     A sign-in that hits a challenge only the owner can pass (CAPTCHA,
//     device check, 2-Step, magic link) must THROW with
//     err.code === 'SIGN_IN_CHALLENGE' — the executor parks honestly on
//     it instead of retrying in a loop.
//   answer(session, prompt, ctx) -> replyText
//     Runs one turn inside the held web session and returns the reply's
//     human text ('' when the turn produced nothing postable). A turn
//     that discovers the session is dead must throw with
//     err.code === 'SESSION_DEAD' so the executor re-establishes once.
//   sessionAlive(session, ctx) -> boolean
//     Cheap liveness check (no full turn). false = the held session no
//     longer authenticates.
//
// OPTIONAL method (not required by validateDriver):
//   completePendingSignIn(ctx) -> session | null
//     For drivers whose sign-in can park on an owner step that
//     completes out of band (Claude's magic link is the case): a
//     signIn that parks this way may record a pending sign-in, and
//     this method re-tests that pending context — returning the
//     finished session if the owner's step has landed, else null.
//     It takes NO credentials and never resolves a password: the
//     executor calls it BEFORE the gated resolve during
//     establishment, so a completed owner step establishes the seat
//     without raising the gate. Drivers without such a park do not
//     implement it.
//   beginSignIn(email, ctx) -> pendingResult | session
//     The password-free establishment start, for a driver whose
//     sign-in road has no password step (Claude's magic link):
//     submits the account email — the ONLY input; there may be no
//     password for the account at all — and either returns a
//     session (the flow completed outright) or a pending result
//     describing the out-of-band step now in flight
//     ({ pending: 'magic-link', recorded, ... }). Sign-in
//     classifications throw exactly as signIn's do. The executor
//     entry point that calls this never resolves a password and
//     never raises the gate.
//   completePendingSignInWithLink(linkUrl, ctx) -> session | null
//     Completes a recorded pending sign-in by opening the emailed
//     one-time link INSIDE the driver's waiting browser context
//     (the pending storage restored first), for providers where
//     the session may bind to the browser that opens the link
//     rather than the one that requested it. Same outcomes as
//     completePendingSignIn (session on success with the record
//     cleared, null when there is nothing to complete or the link
//     did not complete the context); a link the driver refuses to
//     open (not the provider's own origin) throws instead. The
//     driver never fetches the link itself — the operator hands
//     it in.
//
// ctx: { provider, tenantId, log } — log is the executor's logger;
// drivers log progress, never secrets.
//
// ctx may also carry yieldPoint (live browser view Bite 4,
// 2026-11-14): an async function the driver awaits BETWEEN its
// page steps. While the customer holds the seat's drive lease
// (take control in the Browser tab), yieldPoint does not resolve,
// so the driver takes no further page action until the customer
// hands control back; the next call then resolves and the turn
// continues where it left off. It is optional in both directions:
// the executor supplies it only for seats with a watch link, and a
// driver that never calls it behaves exactly as before. A driver
// that does call it must never hold a half-finished page action
// across the wait: yield points sit between steps, never inside
// one.

export const SESSION_DEAD = 'SESSION_DEAD';
export const SIGN_IN_CHALLENGE = 'SIGN_IN_CHALLENGE';

const DRIVER_METHODS = ['signIn', 'answer', 'sessionAlive'];

export function validateDriver(driver) {
  if (!driver || typeof driver !== 'object') throw new TypeError('session driver must be an object');
  if (!driver.provider || typeof driver.provider !== 'string') throw new TypeError('session driver requires a provider id');
  for (const method of DRIVER_METHODS) {
    if (typeof driver[method] !== 'function') throw new TypeError(`session driver for ${driver.provider} is missing ${method}()`);
  }
  return driver;
}

export function createDriverRegistry(drivers = []) {
  const byProvider = new Map();
  for (const driver of drivers) {
    validateDriver(driver);
    if (byProvider.has(driver.provider)) throw new TypeError(`duplicate session driver for ${driver.provider}`);
    byProvider.set(driver.provider, driver);
  }
  return Object.freeze({
    has: (provider) => byProvider.has(provider),
    get: (provider) => byProvider.get(provider) ?? null,
    providers: () => [...byProvider.keys()],
  });
}

// Fake driver for tests and shadow runs. Deterministic: sign-in mints
// `fake-session-<provider>-<n>`, answers echo a fixed template, and
// liveness is a switch the test controls (kill() / revive()). Options:
//   answerText   — fixed reply, or a function (prompt, session) => text
//   deadOnAnswer — the first answer() throws SESSION_DEAD (session
//                  liveness still reports true: the mid-turn death)
//   challenge    — signIn() throws SIGN_IN_CHALLENGE
export function createFakeDriver({ provider = 'fake', answerText = null, deadOnAnswer = false, challenge = false } = {}) {
  let counter = 0;
  let alive = true;
  let deadAnswerSpent = false;
  const calls = { signIn: 0, answer: 0, sessionAlive: 0 };
  const sessions = new Map();
  return {
    provider,
    calls,
    kill() { alive = false; },
    revive() { alive = true; },
    async signIn(credentials) {
      calls.signIn += 1;
      if (challenge) {
        const err = new Error(`fake sign-in challenge for ${provider}`);
        err.code = SIGN_IN_CHALLENGE;
        throw err;
      }
      if (!credentials?.username || !credentials?.password) throw new TypeError('fake signIn requires username + password');
      counter += 1;
      const session = { provider, sessionId: `fake-session-${provider}-${counter}`, issuedAt: new Date().toISOString(), username: credentials.username };
      sessions.set(session.sessionId, session);
      alive = true;
      return session;
    },
    async answer(session, prompt) {
      calls.answer += 1;
      if (!session || !sessions.has(session.sessionId)) {
        const err = new Error(`fake answer: unknown session for ${provider}`);
        err.code = SESSION_DEAD;
        throw err;
      }
      if (deadOnAnswer && !deadAnswerSpent) {
        deadAnswerSpent = true;
        const err = new Error(`fake answer: session died mid-turn for ${provider}`);
        err.code = SESSION_DEAD;
        throw err;
      }
      if (typeof answerText === 'function') return answerText(prompt, session);
      return answerText ?? `Fake ${provider} reply to: ${String(prompt ?? '').split('\n').pop()?.slice(0, 80) ?? ''}`.trim();
    },
    async sessionAlive(session) {
      calls.sessionAlive += 1;
      return alive && !!session && sessions.has(session.sessionId);
    },
  };
}
