// test-claude-driver.mjs — proof for drivers/claude.mjs (Bite 9).
// No real account is used and no password is real: classification
// runs on snapshot fixtures shaped from the live page (Bite 9
// discovery drives, 2026-11-01), sign-in orchestration runs on a
// scripted fake browser kit, and the storage round-trip runs on a
// fake CDP page. The live-page mechanics proof is
// proof-claude-login.mjs (box-only, throwaway address).
// Run: node test-claude-driver.mjs (from the worker directory).
import {
  createClaudeDriver, createFilePendingStore, classifyClaudeSnapshot, snapshotError, snapshotMagicLink, verdictAfterEmail, verdictAfterPassword, SIGN_IN_REFUSED, SIGN_IN_GOOGLE_ACCOUNT, SIGN_IN_MAGIC_LINK, PENDING_LINK_REFUSED,
} from './drivers/claude.mjs';
import { captureStorageState, restoreStorageState } from './session-browser.mjs';
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from './session-driver.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failures += 1; };

// ---- snapshot fixtures (shaped from the 2026-11-01 live drives) ----
const base = { url: 'https://claude.ai/login', host: 'claude.ai', path: '/login', title: 'Sign in - Claude', bodyText: '', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false, hasGoogleContinue: false };
// Discovery drive #1: the real login page from this box. The form
// arrives WITH a passive hCaptcha marker — a form state must
// outrank the challenge marker.
const loginEmailStep = { ...base, hasEmail: true, hasCaptcha: true, hasGoogleContinue: true, bodyText: 'Question what’s next Your thinking partner for big ambitions Continue with Google Continue with Apple OR Continue with email Continue with SSO By continuing, you acknowledge Anthropic’s Privacy Policy and agree to get occasional promotional emails and notifications.' };
// Discovery drives #2/#3b/#4b: the Cloudflare wall that stands in
// front of claude.ai from this box — no form fields at all; drive
// #3b met it on the /api/challenge_redirect hop AFTER the submit.
const cfWall = { url: 'https://claude.ai/api/challenge_redirect?to=https%3A%2F%2Fclaude.ai%2Flogin', host: 'claude.ai', path: '/api/challenge_redirect', title: 'Just a moment...', bodyText: 'claude.ai Performing security verification This website uses a security service to protect against malicious bots. This page is displayed while the website verifies you are not a bot.', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: true, hasComposer: false, hasSignInCTA: false, hasGoogleContinue: false };
// The healthy email road's destination (plan §4 / B3, fixture-
// pinned): Anthropic emails a sign-in link and the page waits.
const magicLinkSent = { ...base, bodyText: 'Check your inbox We sent a login link to bite9-proof@helmian.cloud. Click the link in the email to sign in to Claude. The link expires in 10 minutes. Didn’t get it? Resend.' };
// A native password step, where an account has one (fixture-pinned;
// most consumer accounts never show it).
const passwordStep = { ...base, hasPassword: true, bodyText: 'Sign in to Claude Email Password Continue Forgot password?' };
const wrongPassword = { ...passwordStep, alertText: 'Incorrect password', bodyText: 'Sign in to Claude Email Password Incorrect password Continue' };
const verifyStep = { ...passwordStep, hasVerifyInput: true, hasPassword: false, bodyText: 'Enter the verification code we sent to your email' };
const invalidEmail = { ...loginEmailStep, alertText: 'That email address is invalid' };
// The create-account shape — the driver refuses there, never types.
const signupShape = { ...base, hasNameFields: true, hasPassword: true, bodyText: 'Create your account First name Last name Password Create account' };
// A Google-born account's flow falls to Google — its own shape.
const googleFlow = { url: 'https://accounts.google.com/v3/signin/identifier?flowName=WebLiteSignIn', host: 'accounts.google.com', path: '/v3/signin/identifier', title: 'Sign in - Google Accounts', bodyText: 'Sign in to continue to Claude Email or phone Next', alertText: '', hasEmail: true, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false, hasGoogleContinue: false };
const signedIn = { url: 'https://claude.ai/new', host: 'claude.ai', path: '/new', title: 'Claude', bodyText: 'New chat Recents Projects Your conversations How can I help you today?', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: false, hasGoogleContinue: false };
// The guest fence: a chat-shaped page that still carries a "Log
// in" control is not a session (Bites 7/8's rule).
const guestShell = { url: 'https://claude.ai/new', host: 'claude.ai', path: '/new', title: 'Claude', bodyText: 'Log in New chat How can I help you today?', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: true, hasGoogleContinue: false };

// ---- classification ----
check('classify: email step (the form outranks its passive hCaptcha marker)', classifyClaudeSnapshot(loginEmailStep) === 'email-step');
check('classify: password step', classifyClaudeSnapshot(passwordStep) === 'password-step');
check('classify: create-account shape is signup', classifyClaudeSnapshot(signupShape) === 'signup-shape');
check('classify: sent magic link is its own state', classifyClaudeSnapshot(magicLinkSent) === 'magic-link');
check('classify: signed-in chat page', classifyClaudeSnapshot(signedIn) === 'signed-in');
check('classify: chat page with a Log in control is a guest shell, NOT signed-in', classifyClaudeSnapshot(guestShell) === 'guest');
check('classify: the login path is NOT signed-in', classifyClaudeSnapshot(loginEmailStep) !== 'signed-in');
check('classify: google flow is its own state', classifyClaudeSnapshot(googleFlow) === 'google-flow');
check('classify: cloudflare wall is a challenge', classifyClaudeSnapshot(cfWall) === 'challenge');
check('classify: null snapshot is unknown', classifyClaudeSnapshot(null) === 'unknown');
check('verdict after email: sent link is the magic-link verdict', verdictAfterEmail(magicLinkSent) === 'magic-link');
check('verdict after email: password step advances', verdictAfterEmail(passwordStep) === 'advance');
check('verdict after email: create-account shape is signup', verdictAfterEmail(signupShape) === 'signup');
check('verdict after email: google flow is the google-account verdict', verdictAfterEmail(googleFlow) === 'google-account');
check('verdict after email: an invalid-address judgment is an error', verdictAfterEmail(invalidEmail) === 'error');
check('verdict after email: wall is a challenge candidate', verdictAfterEmail(cfWall) === 'challenge');
check('verdict after password: signed-in', verdictAfterPassword(signedIn) === 'signed-in');
check('verdict after password: wrong password is refused', verdictAfterPassword(wrongPassword) === 'refused');
check('verdict after password: verification is a challenge candidate', verdictAfterPassword(verifyStep) === 'challenge');
check('verdict after password: a magic-link demand after the password is a challenge', verdictAfterPassword(magicLinkSent) === 'challenge');
check('verdict after password: clean password step keeps waiting', verdictAfterPassword(passwordStep) === 'wait');
check('verdict after password: bounced to the guest shell is refused', verdictAfterPassword(guestShell) === 'refused');
check('verdict after password: google flow is the google-account verdict', verdictAfterPassword(googleFlow) === 'google-account');
check('snapshotError reads the alert text', snapshotError(wrongPassword) === 'Incorrect password');
check('snapshotError is null without an error', snapshotError(passwordStep) === null);
check('snapshotError does NOT read the bot wall as a credential judgment', snapshotError(cfWall) === null);
check('snapshotMagicLink sees the sent-link page', snapshotMagicLink(magicLinkSent) === true);
check('snapshotMagicLink is false for the plain login form', snapshotMagicLink(loginEmailStep) === false);

// ---- storage capture / restore round-trip (fake CDP page) ----
function fakeStorageArea() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)); },
    _map: map,
  };
}
function fakePage({ url, cookies = [], local = fakeStorageArea(), session = fakeStorageArea() }) {
  return {
    _url: url, _setCookies: null, _local: local, _session: session,
    url() { return this._url; },
    async goto(u) { this._url = u; },
    async cookies() { return cookies; },
    async createCDPSession() {
      const self = this;
      return {
        async send(cmd, params) {
          if (cmd === 'Storage.getCookies') return { cookies };
          if (cmd === 'Storage.setCookies') { self._setCookies = params.cookies; return {}; }
          return {};
        },
      };
    },
    async evaluate(fn, arg) {
      globalThis.localStorage = this._local;
      globalThis.sessionStorage = this._session;
      return fn(arg);
    },
  };
}
{
  const local = fakeStorageArea();
  local.setItem('claude-theme', 'dark');
  const pageA = fakePage({
    url: 'https://claude.ai/new',
    cookies: [
      { name: '__cf_bm', value: 'bot-token', domain: '.claude.ai', path: '/', expires: 1799999999, httpOnly: true, secure: true },
      { name: 'sessionKey', value: 'session-value', domain: '.claude.ai', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    ],
    local,
  });
  const state = await captureStorageState(pageA);
  check('capture: cookies captured', state.cookies.length === 2);
  check('capture: session-cookie expires=-1 sanitized away', state.cookies.find((c) => c.name === 'sessionKey')?.expires === undefined);
  check('capture: origin recorded', state.origin === 'https://claude.ai');
  check('capture: localStorage captured', state.localStorage['claude-theme'] === 'dark');

  const pageB = fakePage({ url: 'about:blank' });
  await restoreStorageState(pageB, state);
  check('restore: cookies set through CDP', Array.isArray(pageB._setCookies) && pageB._setCookies.length === 2 && pageB._setCookies.some((c) => c.name === 'sessionKey' && c.value === 'session-value'));
  check('restore: navigated to the captured origin', pageB._url.startsWith('https://claude.ai'));
  check('restore: localStorage round-trips', pageB._local.getItem('claude-theme') === 'dark');
  let badThrew = false;
  try { await restoreStorageState(pageB, { cookies: null }); } catch { badThrew = true; }
  check('restore: a malformed state is refused', badThrew);
}

// ---- sign-in orchestration (scripted fake kit) ----
const FAST = { loginLoadMs: 250, afterEmailMs: 250, afterPasswordMs: 250, sessionCheckMs: 250, composerMs: 100, replyMs: 2_000, pollMs: 5, stableMs: 20 };
function fakeKit({ snapshots = [], turns = [], storage = { version: 1, cookies: [], localStorage: {}, sessionStorage: {} } } = {}) {
  const queues = { snapshotInPage: [...snapshots], turnSnapshotInPage: [...turns] };
  const next = (q) => (q.length > 1 ? q.shift() : q[0]);
  const kit = {
    closed: false, restored: null, captured: 0,
    typed: [], pressed: [], gotos: [],
    async launch() { return {}; },
    async newPage() { return kit.page; },
    async captureState() { kit.captured += 1; return storage; },
    async restoreState(page, state) { kit.restored = state; },
    async close() { kit.closed = true; },
    page: null,
  };
  kit.page = {
    async goto(url) { kit.gotos.push(url); },
    url() { return 'https://claude.ai/login'; },
    async type(selector, text) { kit.typed.push({ selector, text }); },
    async focus() {},
    keyboard: {
      async type(text) { kit.typed.push({ selector: '(keyboard)', text }); },
      async press(key) { kit.pressed.push(key); },
    },
    async evaluate(fn) {
      if (fn?.name === 'snapshotInPage') return next(queues.snapshotInPage);
      if (fn?.name === 'turnSnapshotInPage') return next(queues.turnSnapshotInPage);
      if (fn?.name === 'clickSubmitInPage') return true;
      if (fn?.name === 'clickSendInPage') return false;
      if (fn?.name === 'findComposerInPage') return true;
      return undefined;
    },
  };
  return kit;
}
const CREDS = { username: 'owner@example.com', password: 'fake-password' };

// In-memory pending-sign-in store with the file store's interface,
// so the C1 lifecycle runs without touching the disk.
function memoryPendingStore() {
  const map = new Map();
  return {
    map,
    read: (key) => map.get(key) ?? null,
    write: (key, record) => { map.set(key, record); },
    clear: (key) => { map.delete(key); },
  };
}
const TENANT_CTX = { tenantId: 'tenant-fixture' };
const PENDING_KEY = 'tenant-fixture::claude';

{ // the expected healthy road for most accounts: email -> magic link sent -> park
  const kit = fakeKit({ snapshots: [loginEmailStep, magicLinkSent] });
  const store = memoryPendingStore();
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  let err = null;
  try { await driver.signIn(CREDS, TENANT_CTX); } catch (e) { err = e; }
  check('signIn magic-link road: parks with SIGN_IN_MAGIC_LINK', err?.code === SIGN_IN_MAGIC_LINK);
  check('signIn magic-link road: password never typed', kit.typed.length === 1 && !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn magic-link road: browser closed', kit.closed);
  // C1: the waiting state IS captured now — for the pending record.
  // Nothing is returned or stored as a session; the throw stands.
  check('signIn magic-link road: waiting state captured once, for the pending record', kit.captured === 1);
  const record = store.map.get(PENDING_KEY);
  check('signIn magic-link road: pending record written for the tenant + provider', Boolean(record) && record.provider === 'claude' && record.tenantId === 'tenant-fixture');
  check('signIn magic-link road: pending record carries the account email + waiting storage', record?.username === CREDS.username && Array.isArray(record?.storage?.cookies));
  check('signIn magic-link road: pending record NEVER carries the password', !JSON.stringify(record ?? {}).includes(CREDS.password));
}
{ // the wall standing at the login load (proven live from this box)
  const kit = fakeKit({ snapshots: [cfWall] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn bot wall at load: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
  check('signIn bot wall at load: nothing typed', kit.typed.length === 0);
}
{ // the wall answering the submit (discovery drive #3b's shape)
  const kit = fakeKit({ snapshots: [loginEmailStep, cfWall] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn bot wall after submit: SIGN_IN_CHALLENGE (not a credential refusal)', err?.code === SIGN_IN_CHALLENGE);
  check('signIn bot wall after submit: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn bot wall after submit: nothing captured as a session', kit.captured === 0);
}
{ // google-born account: the flow falls to Google — its own classification
  const kit = fakeKit({ snapshots: [loginEmailStep, googleFlow] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn google-born account: SIGN_IN_GOOGLE_ACCOUNT', err?.code === SIGN_IN_GOOGLE_ACCOUNT);
  check('signIn google-born account: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn google-born account: nothing captured as a session', kit.captured === 0);
}
{ // create-account shape: refuse, never type into it
  const kit = fakeKit({ snapshots: [loginEmailStep, signupShape] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn signup shape: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
  check('signIn signup shape: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn signup shape: nothing captured as a session', kit.captured === 0);
}
{ // happy path where a native password exists: email -> password -> signed in
  const kit = fakeKit({ snapshots: [loginEmailStep, passwordStep, passwordStep, signedIn] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn happy path: returns a web-session artifact', session?.artifact === 'web-session' && session?.provider === 'claude');
  check('signIn happy path: email and password both typed', kit.typed.some((t) => t.text === CREDS.username) && kit.typed.some((t) => t.text === CREDS.password));
  check('signIn happy path: storage captured exactly once', kit.captured === 1);
}
{ // wrong password
  const kit = fakeKit({ snapshots: [loginEmailStep, passwordStep, passwordStep, wrongPassword] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn wrong password: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
}
{ // verification demanded after the password
  const kit = fakeKit({ snapshots: [loginEmailStep, passwordStep, passwordStep, verifyStep] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn verification after password: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
}
{ // the email itself judged invalid
  const kit = fakeKit({ snapshots: [loginEmailStep, invalidEmail] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn invalid email judgment: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
}
{ // already signed in when the login page opens
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn already signed in: session captured without typing', session?.artifact === 'web-session' && kit.typed.length === 0 && kit.captured === 1);
}
{ // missing credentials
  const driver = createClaudeDriver({ kit: fakeKit({}), timeouts: FAST });
  let err = null;
  try { await driver.signIn({ username: 'x@y.z' }, {}); } catch (e) { err = e; }
  check('signIn without a password: TypeError', err instanceof TypeError);
}

// ---- pending sign-in lifecycle (C1) ----
const WAITING_STORAGE = { version: 1, cookies: [{ name: '__cf_bm', value: 'bot-token', domain: '.claude.ai', path: '/' }, { name: 'anthropic-device-id', value: 'device-1', domain: '.claude.ai', path: '/' }], localStorage: {}, sessionStorage: {} };
function seedPending(store, overrides = {}) {
  store.write(PENDING_KEY, {
    provider: 'claude', tenantId: 'tenant-fixture', username: CREDS.username,
    sentAt: new Date().toISOString(), linkExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    storage: WAITING_STORAGE, ...overrides,
  });
}
function countingKit(opts) {
  const kit = fakeKit(opts);
  const inner = kit.launch;
  kit.launches = 0;
  kit.launch = async () => { kit.launches += 1; return inner(); };
  return kit;
}
{ // full lifecycle on ONE driver + kit: sign-in parks on the sent
  // link, then the completion pass — the owner's click has landed —
  // reopens the waiting profile and returns a real session.
  const kit = fakeKit({ snapshots: [loginEmailStep, magicLinkSent, signedIn], storage: WAITING_STORAGE });
  const store = memoryPendingStore();
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  let err = null;
  try { await driver.signIn(CREDS, TENANT_CTX); } catch (e) { err = e; }
  check('lifecycle: sign-in parks on the magic link', err?.code === SIGN_IN_MAGIC_LINK && store.map.size === 1);
  const session = await driver.completePendingSignIn(TENANT_CTX);
  check('lifecycle: completion returns a web-session artifact', session?.artifact === 'web-session' && session?.provider === 'claude');
  check('lifecycle: the waiting storage was restored for the completion check', kit.restored === WAITING_STORAGE);
  check('lifecycle: pending record cleared on completion', store.map.size === 0);
  check('lifecycle: the email was submitted once — no fresh link minted', kit.typed.filter((t) => t.text === CREDS.username).length === 1 && !kit.typed.some((t) => t.text === CREDS.password));
}
{ // resume-alive: a seeded pending whose profile now signs in
  const LIVE_STORAGE = { version: 1, cookies: [{ name: 'sessionKey', value: 'live', domain: '.claude.ai', path: '/' }], localStorage: {}, sessionStorage: {} };
  const kit = fakeKit({ snapshots: [signedIn], storage: LIVE_STORAGE });
  const store = memoryPendingStore();
  seedPending(store);
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  const session = await driver.completePendingSignIn(TENANT_CTX);
  check('resume-alive: returns the captured live session', session?.artifact === 'web-session' && session?.storage === LIVE_STORAGE);
  check('resume-alive: the pending storage was what got restored', kit.restored === WAITING_STORAGE);
  check('resume-alive: pending cleared', store.map.size === 0);
}
{ // resume-dead: the click has not landed — the profile still shows
  // the login form. Null comes back and the record STAYS.
  const kit = fakeKit({ snapshots: [loginEmailStep] });
  const store = memoryPendingStore();
  seedPending(store);
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  const session = await driver.completePendingSignIn(TENANT_CTX);
  check('resume-dead: returns null', session === null);
  check('resume-dead: pending record stays for the next pass', store.map.size === 1);
}
{ // resume-none: no pending record — null, and no browser is opened
  const kit = countingKit({});
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  check('resume-none: returns null', await driver.completePendingSignIn(TENANT_CTX) === null);
  check('resume-none: no browser launched', kit.launches === 0);
}
{ // resume-stale: a record past its max age is dropped, not resumed
  const kit = countingKit({ snapshots: [signedIn] });
  const store = memoryPendingStore();
  seedPending(store, { sentAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  check('resume-stale: returns null', await driver.completePendingSignIn(TENANT_CTX) === null);
  check('resume-stale: the stale record is cleared and no browser launched', store.map.size === 0 && kit.launches === 0);
}
{ // resume-malformed: a record without a resumable storage state is
  // dropped, not retried forever
  const store = memoryPendingStore();
  seedPending(store, { storage: { nope: true } });
  const driver = createClaudeDriver({ kit: countingKit({}), timeouts: FAST, pendingStore: store });
  check('resume-malformed: returns null and drops the record', await driver.completePendingSignIn(TENANT_CTX) === null && store.map.size === 0);
}
{ // the file store round-trips a record (the production default)
  const dir = mkdtempSync(join(tmpdir(), 'claude-pending-test-'));
  try {
    const store = createFilePendingStore(dir);
    check('file store: empty reads null', store.read(PENDING_KEY) === null);
    store.write(PENDING_KEY, { provider: 'claude', sentAt: new Date().toISOString(), storage: WAITING_STORAGE });
    const back = store.read(PENDING_KEY);
    check('file store: write/read round-trips', back?.provider === 'claude' && back?.storage?.cookies?.length === 2);
    store.clear(PENDING_KEY);
    check('file store: clear removes the record', store.read(PENDING_KEY) === null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- password-free establishment: the email-only start ----
const LINK_URL = 'https://claude.ai/magic-link#fixture-token';
{ // the healthy road: email -> link sent -> a PENDING result comes
  // back (no throw — the caller asked for this flow), the pending
  // record is written exactly as signIn writes it, and no password
  // exists anywhere in the exchange.
  const kit = fakeKit({ snapshots: [loginEmailStep, magicLinkSent], storage: WAITING_STORAGE });
  const store = memoryPendingStore();
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  const res = await driver.beginSignIn(CREDS.username, TENANT_CTX);
  check('begin: link sent returns a pending result, not a throw', res?.pending === 'magic-link' && res?.username === CREDS.username);
  check('begin: the pending result carries the send window', typeof res?.sentAt === 'string' && typeof res?.linkExpiresAt === 'string' && res?.recorded === true);
  check('begin: the email was typed once and no password was typed (none exists)', kit.typed.filter((t) => t.text === CREDS.username).length === 1 && !kit.typed.some((t) => t.text === CREDS.password));
  const record = store.map.get(PENDING_KEY);
  check('begin: the pending record matches the signIn shape', Boolean(record) && record?.username === CREDS.username && Array.isArray(record?.storage?.cookies) && !JSON.stringify(record ?? {}).includes('password'));
  check('begin: browser closed', kit.closed);
}
{ // the wall standing at the login load
  const kit = fakeKit({ snapshots: [cfWall] });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  let err = null;
  try { await driver.beginSignIn(CREDS.username, TENANT_CTX); } catch (e) { err = e; }
  check('begin bot wall at load: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
  check('begin bot wall at load: nothing typed', kit.typed.length === 0);
}
{ // the wall answering the submit
  const kit = fakeKit({ snapshots: [loginEmailStep, cfWall] });
  const store = memoryPendingStore();
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  let err = null;
  try { await driver.beginSignIn(CREDS.username, TENANT_CTX); } catch (e) { err = e; }
  check('begin bot wall after submit: SIGN_IN_CHALLENGE (not a credential refusal)', err?.code === SIGN_IN_CHALLENGE);
  check('begin bot wall after submit: no pending record, nothing captured', store.map.size === 0 && kit.captured === 0);
}
{ // create-account shape: refuse, exactly as signIn does
  const kit = fakeKit({ snapshots: [loginEmailStep, signupShape] });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  let err = null;
  try { await driver.beginSignIn(CREDS.username, TENANT_CTX); } catch (e) { err = e; }
  check('begin signup shape: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
}
{ // google-born account
  const kit = fakeKit({ snapshots: [loginEmailStep, googleFlow] });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  let err = null;
  try { await driver.beginSignIn(CREDS.username, TENANT_CTX); } catch (e) { err = e; }
  check('begin google-born account: SIGN_IN_GOOGLE_ACCOUNT', err?.code === SIGN_IN_GOOGLE_ACCOUNT);
}
{ // the email itself judged invalid
  const kit = fakeKit({ snapshots: [loginEmailStep, invalidEmail] });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  let err = null;
  try { await driver.beginSignIn(CREDS.username, TENANT_CTX); } catch (e) { err = e; }
  check('begin invalid email judgment: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
}
{ // the account's email road ends at a native password step: this
  // path holds no password by design and says so
  const kit = fakeKit({ snapshots: [loginEmailStep, passwordStep] });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  let err = null;
  try { await driver.beginSignIn(CREDS.username, TENANT_CTX); } catch (e) { err = e; }
  check('begin password step after email: SIGN_IN_CHALLENGE naming the password demand', err?.code === SIGN_IN_CHALLENGE && /password step/.test(err?.message ?? ''));
  check('begin password step after email: no password was typed', !kit.typed.some((t) => t.text === CREDS.password));
}
{ // the login opens directly on a password step
  const kit = fakeKit({ snapshots: [passwordStep] });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  let err = null;
  try { await driver.beginSignIn(CREDS.username, TENANT_CTX); } catch (e) { err = e; }
  check('begin password step at load: SIGN_IN_CHALLENGE, nothing typed', err?.code === SIGN_IN_CHALLENGE && kit.typed.length === 0);
}
{ // already signed in when the login page opens: session captured
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  const res = await driver.beginSignIn(CREDS.username, TENANT_CTX);
  check('begin already signed in: session artifact returned, nothing typed', res?.artifact === 'web-session' && kit.typed.length === 0 && kit.captured === 1);
}
{ // no email: TypeError before any browser opens
  const kit = countingKit({});
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  let err = null;
  try { await driver.beginSignIn('   ', TENANT_CTX); } catch (e) { err = e; }
  check('begin without an email: TypeError and no browser launched', err instanceof TypeError && kit.launches === 0);
}

// ---- password-free establishment: completion by opening the link ----
{ // the link opened inside the waiting context completes it —
  // the pending storage is restored first, the link is what the
  // browser navigates to, and the live session is captured.
  const LIVE_STORAGE = { version: 1, cookies: [{ name: 'sessionKey', value: 'live', domain: '.claude.ai', path: '/' }], localStorage: {}, sessionStorage: {} };
  const kit = fakeKit({ snapshots: [signedIn], storage: LIVE_STORAGE });
  const store = memoryPendingStore();
  seedPending(store);
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  const session = await driver.completePendingSignInWithLink(LINK_URL, TENANT_CTX);
  check('link-complete: returns the captured live session', session?.artifact === 'web-session' && session?.storage === LIVE_STORAGE);
  check('link-complete: the pending storage was restored before the open', kit.restored === WAITING_STORAGE);
  check('link-complete: the browser navigated to the link itself', kit.gotos.includes(LINK_URL));
  check('link-complete: pending cleared and browser closed', store.map.size === 0 && kit.closed);
}
{ // the link opens but the context still shows the login form —
  // the link did not bind here: null, and the record STAYS (the
  // out-of-band completion pass remains possible).
  const kit = fakeKit({ snapshots: [loginEmailStep] });
  const store = memoryPendingStore();
  seedPending(store);
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  const session = await driver.completePendingSignInWithLink(LINK_URL, TENANT_CTX);
  check('link-dead: returns null', session === null);
  check('link-dead: the link was still opened, and the pending record stays', kit.gotos.includes(LINK_URL) && store.map.size === 1);
}
{ // the link open lands on the bot wall: never judged within the
  // check window — null, record stays, no false claim either way
  const kit = fakeKit({ snapshots: [cfWall] });
  const store = memoryPendingStore();
  seedPending(store);
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  const session = await driver.completePendingSignInWithLink(LINK_URL, TENANT_CTX);
  check('link-wall: returns null (unproven), pending record stays', session === null && store.map.size === 1);
}
{ // no pending record: null, and no browser is opened
  const kit = countingKit({});
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: memoryPendingStore() });
  check('link-none: returns null', await driver.completePendingSignInWithLink(LINK_URL, TENANT_CTX) === null);
  check('link-none: no browser launched', kit.launches === 0);
}
{ // a stale pending record: dropped, not opened against
  const kit = countingKit({ snapshots: [signedIn] });
  const store = memoryPendingStore();
  seedPending(store, { sentAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() });
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  check('link-stale: returns null', await driver.completePendingSignInWithLink(LINK_URL, TENANT_CTX) === null);
  check('link-stale: the stale record is cleared and no browser launched', store.map.size === 0 && kit.launches === 0);
}
{ // a malformed pending record: dropped, not retried forever
  const store = memoryPendingStore();
  seedPending(store, { storage: { nope: true } });
  const driver = createClaudeDriver({ kit: countingKit({}), timeouts: FAST, pendingStore: store });
  check('link-malformed: returns null and drops the record', await driver.completePendingSignInWithLink(LINK_URL, TENANT_CTX) === null && store.map.size === 0);
}
{ // a link that is not Anthropic's own origin is REFUSED — thrown,
  // never opened, and the pending record is untouched (a refused
  // link is a caller error, not a "not completed")
  const kit = countingKit({});
  const store = memoryPendingStore();
  seedPending(store);
  const driver = createClaudeDriver({ kit, timeouts: FAST, pendingStore: store });
  let err = null;
  try { await driver.completePendingSignInWithLink('https://evil.example.com/steal?x=1', TENANT_CTX); } catch (e) { err = e; }
  check('link-refused: a foreign origin throws PENDING_LINK_REFUSED', err?.code === PENDING_LINK_REFUSED);
  let err2 = null;
  try { await driver.completePendingSignInWithLink('not a url at all', TENANT_CTX); } catch (e) { err2 = e; }
  check('link-refused: a non-URL throws PENDING_LINK_REFUSED too', err2?.code === PENDING_LINK_REFUSED);
  check('link-refused: no browser launched, pending record untouched', kit.launches === 0 && store.map.size === 1);
}

// ---- held-session behaviour ----
const GOOD_SESSION = { provider: 'claude', artifact: 'web-session', version: 1, storage: { version: 1, cookies: [{ name: 'sessionKey', value: 'v', domain: '.claude.ai', path: '/' }], localStorage: {}, sessionStorage: {} } };
{ // sessionAlive: signed-in page -> true; storage was restored first
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  check('sessionAlive: live session is true', await driver.sessionAlive(GOOD_SESSION, {}) === true);
  check('sessionAlive: the stored storage was restored', kit.restored === GOOD_SESSION.storage);
}
{ // sessionAlive: bounced to the login form -> false
  const kit = fakeKit({ snapshots: [loginEmailStep] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  check('sessionAlive: login form means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
}
{ // sessionAlive / answer: the guest shell is not a session
  const kit = fakeKit({ snapshots: [guestShell] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  check('sessionAlive: guest shell means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: guest shell throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: dead session -> SESSION_DEAD
  const kit = fakeKit({ snapshots: [loginEmailStep] });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: dead session throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: malformed session -> SESSION_DEAD before any launch
  const driver = createClaudeDriver({ kit: fakeKit({}), timeouts: FAST });
  let err = null;
  try { await driver.answer({ nope: true }, 'hello', {}); } catch (e) { err = e; }
  check('answer: malformed session throws SESSION_DEAD', err?.code === SESSION_DEAD);
  check('sessionAlive: malformed session is false', await driver.sessionAlive({ nope: true }, {}) === false);
}
{ // answer: a full turn through the fake page
  const kit = fakeKit({
    snapshots: [signedIn],
    turns: [
      { text: 'Hel', generating: true }, { text: 'Hello there', generating: true },
      { text: 'Hello there', generating: false }, { text: 'Hello there', generating: false },
      { text: 'Hello there', generating: false }, { text: 'Hello there', generating: false },
    ],
  });
  const driver = createClaudeDriver({ kit, timeouts: FAST });
  const reply = await driver.answer(GOOD_SESSION, 'Say hello', {});
  check('answer: returns the settled reply text', reply === 'Hello there');
  check('answer: the prompt was typed', kit.typed.some((t) => t.text === 'Say hello'));
  check('answer: browser closed after the turn', kit.closed);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
