// test-session-executor.mjs — lifecycle proof for session-executor.mjs.
// No provider is called, no credential is real, no job is claimed from
// the cloud: the cloud, the credential service and the provider driver
// are all fakes, and the assertions pin the executor's honesty rules —
// one gated resolve per establishment (never looped), park on refusal,
// heartbeat only for live sessions that have answered, and no
// "connected" claim for a provider with no session.
// Run: node test-session-executor.mjs (from the worker directory).
import { createSessionExecutor, normalizeProvider } from './session-executor.mjs';
import { createDriverRegistry, createFakeDriver } from './session-driver.mjs';
import { credentialReference } from './session-credentials.mjs';

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failures += 1; };

const TENANT = 'tenant-fixture';
let clock = 1_000_000;
const now = () => clock;

function fakeCloud(work = []) {
  return {
    work,
    replies: [],
    presence: [],
    fetches: [],
    async fetchWork(providers) {
      this.fetches.push([...providers]);
      return { work: this.work.filter((item) => (item.agents ?? []).some((a) => providers.includes(normalizeProvider(a)))) };
    },
    async postReply(reply) { this.replies.push(reply); return { ok: true }; },
    async postPresence(p) { this.presence.push(p); return { ok: true }; },
  };
}

// Scriptable credential service: sessions maps provider -> stored
// session (or null); the password gate accepts or refuses as a whole.
// When `passwords` (a Set) is given, providers outside it hold no
// password record and their resolve answers credential_not_found;
// with no Set, every provider is treated as holding a record (the
// original cases' behavior, unchanged).
function fakeCreds({ gate = 'refuse', passwords = null, apiKeys = null } = {}) {
  return {
    sessions: new Map(),
    gate,
    apiKeys: apiKeys ?? new Set(),
    calls: { resolveSession: 0, resolvePassword: 0, storeSession: 0, resolveApiKey: 0 },
    stored: [],
    async resolveSession({ providerId }) {
      this.calls.resolveSession += 1;
      const session = this.sessions.get(providerId) ?? null;
      if (!session) return { status: 'credential_not_found', accepted: false };
      return { status: 'credential_resolved', accepted: true, session };
    },
    async resolvePassword({ providerId } = {}) {
      this.calls.resolvePassword += 1;
      if (passwords !== null && !passwords.has(providerId)) return { status: 'credential_not_found', accepted: false, secretMaterial: 'not_returned' };
      if (this.gate !== 'accept') return { status: 'guard_approval_required', accepted: false, secretMaterial: 'not_returned' };
      return { status: 'credential_resolved', accepted: true, username: 'owner@example.com', credential: 'fake-password' };
    },
    async storeSession({ providerId, session }) {
      this.calls.storeSession += 1;
      this.stored.push({ providerId, session });
      this.sessions.set(providerId, session);
      return { status: 'stored_in_credential_vault', accepted: true };
    },
    async resolveApiKey({ providerId } = {}) {
      this.calls.resolveApiKey += 1;
      if (!this.apiKeys.has(providerId)) return { status: 'credential_not_available', accepted: false, secretMaterial: 'not_returned' };
      return { status: 'credential_resolved', accepted: true, credential: 'fake-api-key' };
    },
  };
}

function job(id, provider, body = 'quick check — are you there?') {
  return {
    message: { id, body, authorName: 'Troy', authorKind: 'member', source: 'helmian' },
    channel: { id: 'chan-team', slug: 'team', title: 'Team' },
    members: [provider],
    context: [],
    agents: [provider],
  };
}

function makeExecutor({ cloud, creds, drivers, candidates, apiAnswer }) {
  const lines = [];
  const executor = createSessionExecutor({ cloud, creds, drivers, tenantId: TENANT, candidates, log: (...a) => lines.push(a.join(' ')), now, apiAnswer });
  return { executor, lines };
}

// ---------- Seam basics ----------
check('reference: password reference follows the plan shape', credentialReference('t1', 'mistral', 'password') === 'vault://tenant/t1/mistral/password');
check('reference: session reference follows the plan shape', credentialReference('t1', 'mistral', 'session') === 'vault://tenant/t1/mistral/session');
check('reference: api-key reference follows the connect-road shape', credentialReference('t1', 'claude', 'api-key') === 'vault://tenant/t1/claude/api-key');
check('normalize: @LeChat maps to mistral', normalizeProvider('@LeChat') === 'mistral');

// ---------- Case 1: live stored session answers, stamps, heartbeats ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const storedSession = await driver.signIn({ username: 'owner@example.com', password: 'fake-password' });
  const creds = fakeCreds();
  creds.sessions.set('mistral', storedSession);
  const cloud = fakeCloud([job('m1', 'mistral')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });

  check('1: not owned before refresh', executor.ownedProviders().length === 0);
  await executor.refreshOwnership();
  check('1: owned once a stored session resolves', executor.ownedProviders().includes('mistral'));
  check('1: heartbeat silent before any answer', (await executor.heartbeatOnce()).length === 0 && cloud.presence.length === 0);
  const res = await executor.pollOnce();
  check('1: poll claimed the job', res.claimed === 1);
  check('1: reply posted to the cloud with replyTo', cloud.replies.length === 1 && cloud.replies[0].replyTo === 'm1' && cloud.replies[0].provider === 'mistral');
  check('1: no password resolve was needed', creds.calls.resolvePassword === 0);
  check('1: lastAnsweredAt stamped by the posted reply', executor.lastAnsweredAt('mistral') === clock);
  const posted = await executor.heartbeatOnce();
  check('1: heartbeat posted for the live answered session', posted.includes('mistral') && cloud.presence.some((p) => p.provider === 'mistral' && p.connected === true));
}

// ---------- Case 2: no session + gate refuses -> park, exactly one resolve, no loop ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const creds = fakeCreds({ gate: 'refuse' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  await executor.refreshOwnership();
  check('2: no session -> not owned', !executor.ownedProviders().includes('mistral'));
  const r1 = await executor.handleJob(job('m2a', 'mistral'), 'mistral');
  check('2: job parks when the gate does not answer', r1.status === 'parked' && r1.reason === 'guard_approval_required');
  check('2: exactly one gated resolve attempted', creds.calls.resolvePassword === 1 && executor.stats().passwordResolveAttempts === 1);
  const r2 = await executor.handleJob(job('m2b', 'mistral'), 'mistral');
  check('2: second job while parked does NOT retry the gate', r2.status === 'parked' && creds.calls.resolvePassword === 1);
  check('2: nothing posted, nothing claimed connected', cloud.replies.length === 0 && cloud.presence.length === 0);
  check('2: park is visible with its reason', executor.parkedProviders().some((p) => p.provider === 'mistral' && p.reason === 'guard_approval_required'));
  clock += 16 * 60_000; // past the park cooldown
  const r3 = await executor.handleJob(job('m2c', 'mistral'), 'mistral');
  check('2: after cooldown a fresh single attempt is allowed (still refused)', r3.status === 'parked' && creds.calls.resolvePassword === 2);
}

// ---------- Case 3: dead session at job time -> re-sign-in once -> answer ----------
{
  const driver = createFakeDriver({ provider: 'openai' });
  const storedSession = await driver.signIn({ username: 'owner@example.com', password: 'fake-password' });
  const creds = fakeCreds({ gate: 'accept' });
  creds.sessions.set('openai', storedSession);
  const cloud = fakeCloud([job('m3', 'openai')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['openai'] });
  await executor.refreshOwnership();
  driver.kill(); // the stored session no longer authenticates
  const signInsBefore = driver.calls.signIn;
  const res = await executor.pollOnce();
  check('3: poll claimed the job', res.claimed === 1);
  check('3: dead session re-signed-in exactly once', driver.calls.signIn === signInsBefore + 1);
  check('3: exactly one gated resolve for the re-establishment', creds.calls.resolvePassword === 1);
  check('3: fresh session stored back as kind session', creds.calls.storeSession === 1 && creds.stored[0].session.sessionId !== storedSession.sessionId);
  check('3: job answered after re-establishment', cloud.replies.length === 1 && cloud.replies[0].replyTo === 'm3');
}

// ---------- Case 4: gate accepts at establishment -> sign in, store, answer ----------
{
  const driver = createFakeDriver({ provider: 'grok' });
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['grok'] });
  const r = await executor.handleJob(job('m4', 'grok'), 'grok');
  check('4: establishment answers the job', r.status === 'answered' && cloud.replies.length === 1);
  check('4: one resolve, one sign-in, one store', creds.calls.resolvePassword === 1 && driver.calls.signIn === 1 && creds.calls.storeSession === 1);
  check('4: provider owned after establishment', executor.ownedProviders().includes('grok'));
}

// ---------- Case 5: session dies mid-turn -> re-establish once, retry once ----------
{
  const driver = createFakeDriver({ provider: 'mistral', deadOnAnswer: true });
  const storedSession = await driver.signIn({ username: 'owner@example.com', password: 'fake-password' });
  const creds = fakeCreds({ gate: 'accept' });
  creds.sessions.set('mistral', storedSession);
  const cloud = fakeCloud([job('m5', 'mistral')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  await executor.refreshOwnership();
  await executor.pollOnce();
  check('5: mid-turn death re-established once', creds.calls.resolvePassword === 1 && driver.calls.signIn === 2);
  check('5: retried answer posted exactly one reply', cloud.replies.length === 1 && cloud.replies[0].replyTo === 'm5');
  check('5: answer attempted exactly twice', driver.calls.answer === 2);
}

// ---------- Case 6: sign-in challenge parks honestly ----------
{
  const driver = createFakeDriver({ provider: 'mistral', challenge: true });
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.handleJob(job('m6', 'mistral'), 'mistral');
  check('6: challenge parks the provider', r.status === 'parked' && String(r.reason).startsWith('sign_in_failed:SIGN_IN_CHALLENGE'));
  const r2 = await executor.handleJob(job('m6b', 'mistral'), 'mistral');
  check('6: no retry loop after a challenge', r2.status === 'parked' && creds.calls.resolvePassword === 1 && cloud.replies.length === 0);
}

// ---------- Case 7: heartbeat drops a session that died after answering ----------
{
  const driver = createFakeDriver({ provider: 'openai' });
  const storedSession = await driver.signIn({ username: 'owner@example.com', password: 'fake-password' });
  const creds = fakeCreds();
  creds.sessions.set('openai', storedSession);
  const cloud = fakeCloud([job('m7', 'openai')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['openai'] });
  await executor.refreshOwnership();
  await executor.pollOnce();
  check('7: answered once', cloud.replies.length === 1);
  driver.kill();
  const posted = await executor.heartbeatOnce();
  check('7: dead session earns no heartbeat and loses ownership', posted.length === 0 && !executor.ownedProviders().includes('openai'));
}

// ---------- Case 8: the establishment trigger — a stored password with no
// session is reachable by the poll itself (the bootstrap closer). In
// production the cloud's claim gate hands over work only for providers
// carrying a credential signal, so the first due job after a connect is
// what fires the first sign-in; these cases pin the executor's half. ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const creds = fakeCreds({ gate: 'accept', passwords: new Set(['mistral']) });
  const cloud = fakeCloud([job('m8', 'mistral')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  await executor.refreshOwnership();
  check('8: stored password but no session -> not owned', !executor.ownedProviders().includes('mistral'));
  check('8: provider stands as an establishment candidate', executor.establishableProviders().includes('mistral'));
  const res = await executor.pollOnce();
  check('8: poll fetched the unowned candidate', (cloud.fetches[0] ?? []).includes('mistral'));
  check('8: the first due job was claimed by the poll', res.claimed === 1);
  check('8: exactly one gated resolve ran the establishment', creds.calls.resolvePassword === 1);
  check('8: sign-in + session store happened once', driver.calls.signIn === 1 && creds.calls.storeSession === 1);
  check('8: the job was answered', cloud.replies.length === 1 && cloud.replies[0].replyTo === 'm8');
  check('8: provider owned after establishment, no longer a candidate', executor.ownedProviders().includes('mistral') && !executor.establishableProviders().includes('mistral'));
}

// ---------- Case 8b: no password record -> one resolve, honest park, and
// the parked provider leaves the fetch set (the gate is never re-asked
// by polling). Production's claim gate withholds such work upstream;
// this pins the executor-side backstop if a job arrives anyway. ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const creds = fakeCreds({ gate: 'accept', passwords: new Set() });
  const cloud = fakeCloud([job('m8b', 'mistral')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r1 = await executor.pollOnce();
  check('8b: a delivered job runs exactly one resolve', r1.claimed === 1 && creds.calls.resolvePassword === 1);
  check('8b: no sign-in, no reply without a stored password', driver.calls.signIn === 0 && cloud.replies.length === 0);
  check('8b: provider parks on credential_not_found', executor.parkedProviders().some((p) => p.provider === 'mistral' && p.reason === 'credential_not_found'));
  const r2 = await executor.pollOnce();
  check('8b: while parked the provider leaves the fetch set', r2.claimed === 0 && creds.calls.resolvePassword === 1 && cloud.fetches.length === 1);
}

// ---------- Case 8c: shadow preserved — nothing fetchable, nothing fetched ----------
{
  const creds = fakeCreds();
  const cloud = fakeCloud([job('m8c', 'mistral')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([]), candidates: [] });
  const res = await executor.pollOnce();
  check('8c: no candidates -> nothing fetched, nothing claimed', res.claimed === 0 && cloud.fetches.length === 0);
}
{
  const creds = fakeCreds();
  const cloud = fakeCloud([job('m8d', 'mistral')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([]), candidates: ['mistral'] });
  const res = await executor.pollOnce();
  check('8c: candidate without a driver is never fetched', res.claimed === 0 && cloud.fetches.length === 0 && executor.establishableProviders().length === 0);
}

// ---------- Case 8: a pending sign-in completes establishment with NO gate ----------
// (Claude's magic link: the owner clicked the emailed link after the
// connect-time park. Completing that click must not resolve the
// password — the gate guards the password, not the notice.)
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const pendingSession = await driver.signIn({ username: 'owner@example.com', password: 'fake-password' });
  const signInsBefore = driver.calls.signIn;
  let pendingCalls = 0;
  driver.completePendingSignIn = async () => { pendingCalls += 1; return pendingSession; };
  const creds = fakeCreds({ gate: 'refuse' }); // the gate would refuse — completion must not need it
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.handleJob(job('m8', 'mistral'), 'mistral');
  check('8: pending completion answers the job', r.status === 'answered' && cloud.replies.length === 1);
  check('8: completion checked once, no password resolve, no fresh sign-in', pendingCalls === 1 && creds.calls.resolvePassword === 0 && driver.calls.signIn === signInsBefore);
  check('8: completed session stored as kind session + provider owned', creds.calls.storeSession === 1 && creds.stored[0].session === pendingSession && executor.ownedProviders().includes('mistral'));
}

// ---------- Case 9: no pending completion -> the gated path runs, unchanged ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  let pendingCalls = 0;
  driver.completePendingSignIn = async () => { pendingCalls += 1; return null; };
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.handleJob(job('m9', 'mistral'), 'mistral');
  check('9: no completion -> the normal gated establishment runs', r.status === 'answered' && pendingCalls === 1 && creds.calls.resolvePassword === 1 && driver.calls.signIn === 1);
}

// ---------- Case 10: a throwing completion check falls through, never crashes ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  driver.completePendingSignIn = async () => { throw new Error('pending store unreadable'); };
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.handleJob(job('m10', 'mistral'), 'mistral');
  check('10: completion check failure falls through to the gated path', r.status === 'answered' && creds.calls.resolvePassword === 1 && driver.calls.signIn === 1);
}

// ---------- Case 11: the password-free establishment start — the email
// alone begins the sign-in; NO credential resolve runs at all (the
// account may have no password; the gate guards passwords, and none
// is involved). ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const beginCalls = [];
  driver.beginSignIn = async (email) => { beginCalls.push(email); return { provider: 'mistral', pending: 'magic-link', recorded: true, username: email, sentAt: '2026-11-02T00:00:00.000Z', linkExpiresAt: '2026-11-02T00:10:00.000Z' }; };
  const creds = fakeCreds({ gate: 'refuse', passwords: new Set() }); // no password record exists, and the gate would refuse anyway
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.beginEmailSignIn('mistral', 'owner@example.com');
  check('11: email-only start reports link-sent with the send window', r.status === 'link-sent' && r.recorded === true && r.username === 'owner@example.com' && r.linkExpiresAt === '2026-11-02T00:10:00.000Z');
  check('11: the driver got the email exactly once', beginCalls.length === 1 && beginCalls[0] === 'owner@example.com');
  check('11: NO credential resolve ran — no password asked for, gated or otherwise', creds.calls.resolvePassword === 0 && creds.calls.resolveSession === 0 && executor.stats().passwordResolveAttempts === 0);
  check('11: nothing stored, nothing owned, nothing posted', creds.calls.storeSession === 0 && !executor.ownedProviders().includes('mistral') && cloud.replies.length === 0);
}

// ---------- Case 11b: the start's classification surfaces verbatim ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  driver.beginSignIn = async () => { const err = new Error('bot wall standing'); err.code = 'SIGN_IN_CHALLENGE'; throw err; };
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.beginEmailSignIn('@Mistral', 'owner@example.com');
  check('11b: a standing wall surfaces as refused/SIGN_IN_CHALLENGE', r.status === 'refused' && r.error === 'SIGN_IN_CHALLENGE');
  check('11b: still no resolve, no store, no reply', creds.calls.resolvePassword === 0 && creds.calls.storeSession === 0 && cloud.replies.length === 0);
}

// ---------- Case 11c: a driver without the password-free roads is unsupported ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r1 = await executor.beginEmailSignIn('mistral', 'owner@example.com');
  check('11c: no email road -> unsupported', r1.status === 'unsupported');
  const r2 = await executor.completePendingWithLink('mistral', 'https://claude.ai/magic-link#fixture');
  check('11c: no link completion -> unsupported', r2.status === 'unsupported');
}

// ---------- Case 11d: a start that completes outright is adopted ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const session = await driver.signIn({ username: 'owner@example.com', password: 'fake-password' });
  driver.beginSignIn = async () => session;
  const creds = fakeCreds({ gate: 'refuse' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.beginEmailSignIn('mistral', 'owner@example.com');
  check('11d: a completed flow is adopted + stored + owned', r.status === 'established' && creds.calls.storeSession === 1 && creds.stored[0].session === session && executor.ownedProviders().includes('mistral'));
  check('11d: adoption needed no password resolve', creds.calls.resolvePassword === 0);
}

// ---------- Case 12: link completion adopts the session with NO gate ----------
// (Mirrors Case 8 for the link-open shape: the credential gate would
// refuse if asked — completion never asks.)
{
  const driver = createFakeDriver({ provider: 'mistral' });
  const session = await driver.signIn({ username: 'owner@example.com', password: 'fake-password' });
  const linkCalls = [];
  driver.completePendingSignInWithLink = async (url) => { linkCalls.push(url); return session; };
  const creds = fakeCreds({ gate: 'refuse' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.completePendingWithLink('mistral', 'https://claude.ai/magic-link#fixture');
  check('12: link completion establishes the seat', r.status === 'established' && executor.ownedProviders().includes('mistral'));
  check('12: link handed to the driver once, session stored, no resolve ran', linkCalls.length === 1 && linkCalls[0].endsWith('#fixture') && creds.calls.storeSession === 1 && creds.stored[0].session === session && creds.calls.resolvePassword === 0);
}

// ---------- Case 12b: a link that completes nothing stores nothing ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  driver.completePendingSignInWithLink = async () => null;
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.completePendingWithLink('mistral', 'https://claude.ai/magic-link#fixture');
  check('12b: not completed -> no store, no ownership, no resolve', r.status === 'not-completed' && creds.calls.storeSession === 0 && !executor.ownedProviders().includes('mistral') && creds.calls.resolvePassword === 0);
}

// ---------- Case 12c: the driver's link refusal surfaces verbatim ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  driver.completePendingSignInWithLink = async () => { const err = new Error('not an https claude.ai URL'); err.code = 'PENDING_LINK_REFUSED'; throw err; };
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r = await executor.completePendingWithLink('mistral', 'https://evil.example.com/steal');
  check('12c: a refused link surfaces as refused/PENDING_LINK_REFUSED', r.status === 'refused' && r.error === 'PENDING_LINK_REFUSED' && creds.calls.storeSession === 0);
}

// ---------- Case 12d: a parked provider stands both entry points down ----------
{
  const driver = createFakeDriver({ provider: 'mistral' });
  let linkCalls = 0;
  let beginCalls = 0;
  driver.completePendingSignInWithLink = async () => { linkCalls += 1; return null; };
  driver.beginSignIn = async () => { beginCalls += 1; return { pending: 'magic-link', recorded: true }; };
  const creds = fakeCreds({ gate: 'refuse' });
  const cloud = fakeCloud([]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['mistral'] });
  const r0 = await executor.handleJob(job('m12d', 'mistral'), 'mistral');
  check('12d: setup — the normal establishment parked on the refused gate', r0.status === 'parked' && creds.calls.resolvePassword === 1);
  const r = await executor.completePendingWithLink('mistral', 'https://claude.ai/magic-link#fixture');
  check('12d: while parked the link entry point never calls the driver', r.status === 'parked' && linkCalls === 0);
  const r2 = await executor.beginEmailSignIn('mistral', 'owner@example.com');
  check('12d: while parked the email entry point stands down too', r2.status === 'parked' && beginCalls === 0);
}



// ---------- Case 13: Claude cannot use password or browser login on the box ----------
{
  const driver = createFakeDriver({ provider: 'claude' });
  const creds = fakeCreds({ gate: 'accept' });
  const cloud = fakeCloud([job('m13', 'claude')]);
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['claude'] });
  const r1 = await executor.handleJob(job('m13', 'claude'), 'claude');
  check('13: Claude job does not establish a browser session', r1.status === 'browser_login_not_allowed_on_box' && !executor.ownedProviders().includes('claude'));
  check('13: Claude job never asks for a password', creds.calls.resolvePassword === 0 && driver.calls.signIn === 0);
  const r2 = await executor.beginEmailSignIn('claude', 'owner@example.com');
  check('13: Claude email sign-in is refused on the box', r2.status === 'browser_login_not_allowed_on_box');
  const r3 = await executor.completePendingWithLink('claude', 'https://claude.ai/magic-link#fixture');
  check('13: Claude magic-link completion is refused on the box', r3.status === 'browser_login_not_allowed_on_box');
  check('13: still no password resolve and no stored session', creds.calls.resolvePassword === 0 && creds.calls.storeSession === 0);
  const { claimed, owned: ownedNow } = await executor.pollOnce();
  check('13: a poll does not fetch Claude as a browser establishment candidate', claimed === 0 && ownedNow.length === 0 && cloud.fetches.every((set) => !set.includes('claude')));
}

// ---------- Case 14: Claude answers through an API key, with no browser driver required ----------
{
  const driver = createFakeDriver({ provider: 'openai' });
  const creds = fakeCreds({ gate: 'accept', apiKeys: new Set(['claude']) });
  const cloud = fakeCloud([]);
  const apiCalls = [];
  const apiAnswer = async ({ provider, apiKey, prompt }) => {
    apiCalls.push({ provider, apiKey, prompt });
    return 'Claude API reply';
  };
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['claude'], apiAnswer });
  await executor.refreshOwnership();
  check('14: Claude is owned from a stored API key', executor.ownedProviders().includes('claude'));
  const r = await executor.handleJob(job('m14', 'claude'), 'claude');
  check('14: Claude job is answered on the API road', r.status === 'answered' && r.method === 'api_key');
  check('14: the fake API saw the key once and no password or sign-in ran', apiCalls.length === 1 && apiCalls[0].provider === 'claude' && apiCalls[0].apiKey === 'fake-api-key' && creds.calls.resolvePassword === 0 && driver.calls.signIn === 0);
  check('14: the reply was posted', cloud.replies.length === 1 && cloud.replies[0].body === 'Claude API reply' && cloud.replies[0].provider === 'claude');
  await executor.heartbeatOnce();
  check('14: heartbeat posts connected after an API answer', cloud.presence.some((row) => row.provider === 'claude' && row.connected === true));
}

// ---------- Case 15: ChatGPT (and the other browser seats) can use either road; a live session wins ----------
{
  const driver = createFakeDriver({ provider: 'openai' });
  const creds = fakeCreds({ gate: 'accept', apiKeys: new Set(['openai']), passwords: new Set(['openai']) });
  creds.sessions.set('openai', { sessionId: 'held-openai-session' });
  // The fake driver only recognizes sessions it minted, so plant one.
  const minted = await driver.signIn({ username: 'owner@example.com', password: 'fake-password' });
  creds.sessions.set('openai', minted);
  driver.calls.signIn = 0;
  const cloud = fakeCloud([]);
  let apiCalls = 0;
  const apiAnswer = async () => { apiCalls += 1; return 'should not run'; };
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([driver]), candidates: ['openai'], apiAnswer });
  await executor.refreshOwnership();
  check('15: a stored session is preferred over the API key', executor.ownedProviders().includes('openai'));
  const r = await executor.handleJob(job('m15', 'openai'), 'openai');
  check('15: the job is answered on the browser session road', r.status === 'answered' && r.method === 'session' && apiCalls === 0 && cloud.replies.length === 1);
}

// ---------- Case 16: Mistral can answer from an API key when no session is stored ----------
{
  const creds = fakeCreds({ gate: 'refuse', apiKeys: new Set(['mistral']) });
  const cloud = fakeCloud([]);
  const apiAnswer = async ({ provider }) => `API for ${provider}`;
  const { executor } = makeExecutor({ cloud, creds, drivers: createDriverRegistry([createFakeDriver({ provider: 'mistral' })]), candidates: ['mistral'], apiAnswer });
  await executor.refreshOwnership();
  const r = await executor.handleJob(job('m16', 'mistral'), 'mistral');
  check('16: Mistral answers from the API key with no password resolve', r.status === 'answered' && r.method === 'api_key' && creds.calls.resolvePassword === 0 && cloud.replies[0].body === 'API for mistral');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
