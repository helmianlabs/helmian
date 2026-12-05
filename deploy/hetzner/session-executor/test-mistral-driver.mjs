// test-mistral-driver.mjs — proof for drivers/mistral.mjs (Bite 7).
// No real account is used and no password is real: classification runs
// on snapshot fixtures shaped from the live page (Bite 7 discovery),
// sign-in orchestration runs on a scripted fake browser kit, and the
// storage round-trip runs on a fake CDP page. The live-page mechanics
// proof is proof-mistral-login.mjs (box-only, throwaway address).
// Run: node test-mistral-driver.mjs (from the worker directory).
import {
  createMistralDriver, classifyMistralSnapshot, snapshotError, verdictAfterEmail, verdictAfterPassword, SIGN_IN_REFUSED,
} from './drivers/mistral.mjs';
import { captureStorageState, restoreStorageState, waitForStableText } from './session-browser.mjs';
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from './session-driver.mjs';

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failures += 1; };

// ---- snapshot fixtures (shaped from the 2026-11-01 live drives) ----
const base = { url: 'https://v2.auth.mistral.ai/login?flow=x', host: 'v2.auth.mistral.ai', path: '/login', title: 'Login - Mistral AI', bodyText: '', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false };
const emailStep = { ...base, hasEmail: true, bodyText: "Let's start building Login or signup below Email Forgot password?" };
const passwordStep = { ...base, hasPassword: true, bodyText: "Let's start building Login below Email Edit Password Log in" };
const signupShape = { ...base, hasPassword: true, hasNameFields: true, bodyText: "Let's start building Signup below Email Edit Password First name Last name Signup Go back" };
const wrongPassword = { ...passwordStep, alertText: 'Invalid password or email', bodyText: 'Login below Email Edit Password Invalid password or email Log in' };
const verifyStep = { ...passwordStep, hasVerifyInput: true, bodyText: 'Check your inbox — we sent you a verification code' };
const cfWall = { ...base, url: 'https://chat.mistral.ai/login', host: 'chat.mistral.ai', title: 'Just a moment...', bodyText: 'Performing security verification' };
const signedIn = { url: 'https://chat.mistral.ai/c/new', host: 'chat.mistral.ai', path: '/c/new', title: 'Le Chat', bodyText: 'New chat Ask anything', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: false };
const chatLoginPath = { ...base, url: 'https://chat.mistral.ai/login', host: 'chat.mistral.ai' };
// The signed-OUT Le Chat shell, proven live 2026-11-01: /chat renders
// a composer AND "Sign in" / "Sign up" buttons behind a terms wall.
const guestShell = { url: 'https://chat.mistral.ai/chat', host: 'chat.mistral.ai', path: '/chat', title: 'Vibe Chat', bodyText: 'Sign in Sign up Fast Vibe Terms of Service Accept and continue', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: true };

// ---- classification ----
check('classify: email step', classifyMistralSnapshot(emailStep) === 'email-step');
check('classify: password step', classifyMistralSnapshot(passwordStep) === 'password-step');
check('classify: signup shape outranks password step', classifyMistralSnapshot(signupShape) === 'signup-shape');
check('classify: signed-in chat page', classifyMistralSnapshot(signedIn) === 'signed-in');
check('classify: guest shell (composer + Sign in buttons) is NOT signed-in', classifyMistralSnapshot(guestShell) === 'guest');
check('classify: chat /login path is NOT signed-in', classifyMistralSnapshot(chatLoginPath) !== 'signed-in');
check('classify: cloudflare wall is a challenge', classifyMistralSnapshot(cfWall) === 'challenge');
check('classify: null snapshot is unknown', classifyMistralSnapshot(null) === 'unknown');
check('verdict after email: password step advances', verdictAfterEmail(passwordStep) === 'advance');
check('verdict after email: signup shape is signup', verdictAfterEmail(signupShape) === 'signup');
check('verdict after email: email step keeps waiting', verdictAfterEmail(emailStep) === 'wait');
check('verdict after email: wall is a challenge candidate', verdictAfterEmail(cfWall) === 'challenge');
check('verdict after password: signed-in', verdictAfterPassword(signedIn) === 'signed-in');
check('verdict after password: wrong password is refused', verdictAfterPassword(wrongPassword) === 'refused');
check('verdict after password: verification is a challenge candidate', verdictAfterPassword(verifyStep) === 'challenge');
check('verdict after password: clean password step keeps waiting', verdictAfterPassword(passwordStep) === 'wait');
check('verdict after password: bounced to the guest shell is refused', verdictAfterPassword(guestShell) === 'refused');
check('snapshotError reads the alert text', snapshotError(wrongPassword) === 'Invalid password or email');
check('snapshotError is null without an error', snapshotError(passwordStep) === null);
// Seat-forensic F1 (2026-11-02): an alert that carries NO error text
// is not a credential error. The old fallback returned ANY alert text,
// so a verification notice in the alert slot read as a refusal; the
// claude/grok shape returns only ERROR_TEXT matches.
const benignAlert = { ...emailStep, alertText: 'Le Chat now supports projects — find them in the sidebar.' };
check('snapshotError ignores a benign alert (no error-text match)', snapshotError(benignAlert) === null);
const verifyNotice = { ...emailStep, hasVerifyInput: true, alertText: 'Enter the verification code we sent to your email address', bodyText: 'Enter the verification code we sent to your email address' };
check('verdict after email: a verification notice is a challenge candidate, not an error', verdictAfterEmail(verifyNotice) === 'challenge');
const expiryNotice = { ...passwordStep, alertText: 'Your session will expire soon — save your work.' };
check('verdict after password: a benign alert keeps waiting, not a refusal', verdictAfterPassword(expiryNotice) === 'wait');

// ---- waitForStableText (scripted clock) ----
async function stableRun(script, opts = {}) {
  let t = 0;
  let i = 0;
  const fetchSnapshot = async () => script[Math.min(i++, script.length - 1)];
  return waitForStableText(fetchSnapshot, {
    timeoutMs: 10_000, stableMs: 2_500, intervalMs: 1_000,
    now: () => t, sleepFn: async (ms) => { t += ms; }, ...opts,
  });
}
check('stable text: settles on the final text', await stableRun([
  { text: 'Hel', generating: true }, { text: 'Hello there', generating: true },
  { text: 'Hello there', generating: false }, { text: 'Hello there', generating: false },
  { text: 'Hello there', generating: false }, { text: 'Hello there', generating: false },
]) === 'Hello there');
check('stable text: generation flag blocks settling', await stableRun([
  { text: 'Same', generating: true }, { text: 'Same', generating: true }, { text: 'Same', generating: true },
  { text: 'Same', generating: true }, { text: 'Same', generating: true }, { text: 'Same', generating: true },
  { text: 'Same', generating: true }, { text: 'Same', generating: true }, { text: 'Same', generating: true },
  { text: 'Same', generating: true }, { text: 'Same', generating: true },
]) === '');
check('stable text: empty reply stays empty', await stableRun([{ text: '', generating: false }]) === '');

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
  local.setItem('lechat-theme', 'dark');
  const pageA = fakePage({
    url: 'https://chat.mistral.ai/c/new',
    cookies: [
      { name: '__cf_bm', value: 'bot-token', domain: '.mistral.ai', path: '/', expires: 1799999999, httpOnly: true, secure: true },
      { name: 'session', value: 'sess-value', domain: '.chat.mistral.ai', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    ],
    local,
  });
  const state = await captureStorageState(pageA);
  check('capture: cookies captured', state.cookies.length === 2);
  check('capture: session-cookie expires=-1 sanitized away', state.cookies.find((c) => c.name === 'session')?.expires === undefined);
  check('capture: origin recorded', state.origin === 'https://chat.mistral.ai');
  check('capture: localStorage captured', state.localStorage['lechat-theme'] === 'dark');

  const pageB = fakePage({ url: 'about:blank' });
  await restoreStorageState(pageB, state);
  check('restore: cookies set through CDP', Array.isArray(pageB._setCookies) && pageB._setCookies.length === 2 && pageB._setCookies.some((c) => c.name === 'session' && c.value === 'sess-value'));
  check('restore: navigated to the captured origin', pageB._url.startsWith('https://chat.mistral.ai'));
  check('restore: localStorage round-trips', pageB._local.getItem('lechat-theme') === 'dark');
  let badThrew = false;
  try { await restoreStorageState(pageB, { cookies: null }); } catch { badThrew = true; }
  check('restore: a malformed state is refused', badThrew);
}

// ---- sign-in orchestration (scripted fake kit) ----
const FAST = { emailStepMs: 250, afterEmailMs: 250, afterPasswordMs: 250, sessionCheckMs: 250, composerMs: 100, replyMs: 2_000, pollMs: 5, stableMs: 20 };
function fakeKit({ snapshots = [], turns = [], storage = { version: 1, cookies: [], localStorage: {}, sessionStorage: {} } } = {}) {
  const queues = { snapshotInPage: [...snapshots], turnSnapshotInPage: [...turns] };
  const next = (q) => (q.length > 1 ? q.shift() : q[0]);
  const kit = {
    closed: false, restored: null, captured: 0,
    typed: [], pressed: [], gotos: [], inserted: [], composerText: '',
    async launch() { return {}; },
    async newPage() { return kit.page; },
    async captureState() { kit.captured += 1; return storage; },
    async restoreState(page, state) { kit.restored = state; },
    async close() { kit.closed = true; },
    page: null,
  };
  kit.page = {
    async goto(url) { kit.gotos.push(url); },
    url() { return 'https://v2.auth.mistral.ai/login?flow=x'; },
    async type(selector, text) { kit.typed.push({ selector, text }); },
    async focus() {},
    keyboard: {
      async type(text) { kit.typed.push({ selector: '(keyboard)', text }); },
      async press(key) { kit.pressed.push(key); },
    },
    // The real pages are puppeteer-core pages: the driver inserts the
    // prompt through a CDP session (Input.insertText), the same road
    // the kit's storage functions use. The fake models that surface —
    // an earlier fake modeled keyboard.insertText, which the real
    // pages do not have, and the suite stayed green while production
    // fragmented every prompt.
    async createCDPSession() {
      return {
        async send(cmd, params) {
          if (cmd === 'Input.insertText') { kit.inserted.push(params.text); kit.composerText = params.text; return {}; }
          return {};
        },
        async detach() {},
      };
    },
    async evaluate(fn) {
      if (fn?.name === 'snapshotInPage') return next(queues.snapshotInPage);
      if (fn?.name === 'turnSnapshotInPage') return next(queues.turnSnapshotInPage);
      if (fn?.name === 'clickSubmitInPage') return true;
      if (fn?.name === 'clickSendInPage') return false;
      if (fn?.name === 'findComposerInPage') return true;
      if (fn?.name === 'composerTextInPage') return kit.composerText;
      return undefined;
    },
  };
  return kit;
}
const CREDS = { username: 'owner@example.com', password: 'fake-password' };

{ // unknown account: email -> signup shape; the password is never typed
  const kit = fakeKit({ snapshots: [emailStep, signupShape] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn unknown account: refuses with SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
  check('signIn unknown account: password never typed', kit.typed.length === 1 && !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn unknown account: browser closed', kit.closed);
  check('signIn unknown account: nothing captured as a session', kit.captured === 0);
}
{ // happy path: email -> password -> signed in (the password step is
  // scripted twice: Phase C now takes a fresh snapshot before typing,
  // the claude shape, so the page holds the step across two reads)
  const kit = fakeKit({ snapshots: [emailStep, passwordStep, passwordStep, signedIn] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn happy path: returns a web-session artifact', session?.artifact === 'web-session' && session?.provider === 'mistral');
  check('signIn happy path: email and password both typed', kit.typed.some((t) => t.text === CREDS.username) && kit.typed.some((t) => t.text === CREDS.password));
  check('signIn happy path: storage captured exactly once', kit.captured === 1);
}
{ // wrong password
  const kit = fakeKit({ snapshots: [emailStep, passwordStep, wrongPassword] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn wrong password: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
}
{ // bot wall that never resolves
  const kit = fakeKit({ snapshots: [cfWall] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn bot wall: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
}
{ // verification demanded after the password
  const kit = fakeKit({ snapshots: [emailStep, passwordStep, verifyStep] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn verification after password: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
}
{ // seat-forensic F1: a verification demand AT the email step parks as
  // a challenge — never a credential refusal (the notice rides the
  // alert slot, which the old snapshotError fallback read as an error)
  const kit = fakeKit({ snapshots: [emailStep, verifyNotice] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn verification at the email step: SIGN_IN_CHALLENGE, not a refusal', err?.code === SIGN_IN_CHALLENGE);
  check('signIn verification at the email step: nothing captured as a session', kit.captured === 0);
}
{ // seat-forensic F2: the flow opens directly on the password step —
  // the email is never typed into a page with no email field, and the
  // held password still completes the sign-in (the claude shape)
  const kit = fakeKit({ snapshots: [passwordStep, passwordStep, signedIn] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn opens on password step: returns a web-session artifact', session?.artifact === 'web-session' && session?.provider === 'mistral');
  check('signIn opens on password step: email never typed', !kit.typed.some((t) => t.text === CREDS.username));
  check('signIn opens on password step: password typed', kit.typed.some((t) => t.text === CREDS.password));
}
{ // missing credentials
  const driver = createMistralDriver({ kit: fakeKit({}), timeouts: FAST });
  let err = null;
  try { await driver.signIn({ username: 'x@y.z' }, {}); } catch (e) { err = e; }
  check('signIn without a password: TypeError', err instanceof TypeError);
}

// ---- held-session behaviour ----
const GOOD_SESSION = { provider: 'mistral', artifact: 'web-session', version: 1, storage: { version: 1, cookies: [{ name: 'session', value: 'v', domain: '.mistral.ai', path: '/' }], localStorage: {}, sessionStorage: {} } };
{ // sessionAlive: signed-in page -> true; storage was restored first
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  check('sessionAlive: live session is true', await driver.sessionAlive(GOOD_SESSION, {}) === true);
  check('sessionAlive: the stored storage was restored', kit.restored === GOOD_SESSION.storage);
}
{ // sessionAlive: bounced to the login form -> false
  const kit = fakeKit({ snapshots: [emailStep] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  check('sessionAlive: login form means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
}
{ // sessionAlive / answer: the guest shell is not a session
  const kit = fakeKit({ snapshots: [guestShell] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  check('sessionAlive: guest shell means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: guest shell throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: dead session -> SESSION_DEAD
  const kit = fakeKit({ snapshots: [emailStep] });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: dead session throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: malformed session -> SESSION_DEAD before any launch
  const driver = createMistralDriver({ kit: fakeKit({}), timeouts: FAST });
  let err = null;
  try { await driver.answer({ nope: true }, 'hello', {}); } catch (e) { err = e; }
  check('answer: malformed session throws SESSION_DEAD', err?.code === SESSION_DEAD);
  check('sessionAlive: malformed session is false', await driver.sessionAlive({ nope: true }, {}) === false);
}
{ // answer: a full turn through the fake page. The turn snapshots
  // carry the full shape turnSnapshotInPage really returns (userCount,
  // users, assistantCount) and the prompt is production-shaped: the
  // send verify requires a new user turn of at least 40 chars, which
  // a bare 'Say hello' can never satisfy — the old fake omitted the
  // counts and this check failed on exactly that drift.
  const PROMPT = 'Reply to this message from Troy:\nSay hello';
  const turn = (over) => ({ text: '', generating: false, userCount: 0, users: [], assistantCount: 0, ...over });
  const kit = fakeKit({
    snapshots: [signedIn],
    turns: [
      turn({}),
      turn({ generating: true, userCount: 1, users: [PROMPT] }),
      turn({ text: 'Hel', generating: true, userCount: 1, users: [PROMPT], assistantCount: 1 }),
      turn({ text: 'Hello there', generating: true, userCount: 1, users: [PROMPT], assistantCount: 1 }),
      turn({ text: 'Hello there', generating: false, userCount: 1, users: [PROMPT], assistantCount: 1 }),
      turn({ text: 'Hello there', generating: false, userCount: 1, users: [PROMPT], assistantCount: 1 }),
      turn({ text: 'Hello there', generating: false, userCount: 1, users: [PROMPT], assistantCount: 1 }),
    ],
  });
  const driver = createMistralDriver({ kit, timeouts: FAST });
  const reply = await driver.answer(GOOD_SESSION, PROMPT, {});
  check('answer: returns the settled reply text', reply === 'Hello there');
  check('answer: the prompt was inserted in one piece', kit.inserted.length === 1 && kit.inserted[0] === PROMPT);
  check('answer: browser closed after the turn', kit.closed);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
