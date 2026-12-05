// test-openai-driver.mjs — proof for drivers/openai.mjs (Bite 8).
// No real account is used and no password is real: classification
// runs on snapshot fixtures shaped from the live page (Bite 8
// discovery drives, 2026-11-01), sign-in orchestration runs on a
// scripted fake browser kit, and the storage round-trip runs on a
// fake CDP page. The live-page mechanics proof is
// proof-openai-login.mjs (box-only, throwaway address).
// Run: node test-openai-driver.mjs (from the worker directory).
import {
  createOpenAIDriver, classifyOpenAISnapshot, snapshotError, snapshotBlocked, verdictAfterEmail, verdictAfterPassword, SIGN_IN_REFUSED, SIGN_IN_GOOGLE_ACCOUNT,
} from './drivers/openai.mjs';
import { captureStorageState, restoreStorageState } from './session-browser.mjs';
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from './session-driver.mjs';

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failures += 1; };

// ---- snapshot fixtures (shaped from the 2026-11-01 live drives) ----
const base = { url: 'https://chatgpt.com/auth/login', host: 'chatgpt.com', path: '/auth/login', title: 'ChatGPT', bodyText: '', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false, hasGoogleContinue: false };
// Discovery step 2: the real login page from this box.
const loginEmailStep = { ...base, hasEmail: true, hasGoogleContinue: true, bodyText: 'ChatGPT Log in or sign up Continue with Google Continue with Apple Continue with phone OR Email address Continue Terms of use Privacy policy Cookie preferences' };
// Discovery drives #2/#3: the email submit refused by the sign-in
// machinery itself — standing banner, still on the email step.
const blockedEmailStep = { ...loginEmailStep, bodyText: 'ChatGPT Log in or sign up We couldn’t sign you in. Please try again We couldn’t load your remembered accounts. You can still log in below Continue with Google Continue with Apple Continue with phone OR Email address Continue Terms of use Privacy policy Cookie preferences' };
const invalidEmail = { ...loginEmailStep, alertText: 'That email address is invalid' };
const passwordStep = { url: 'https://auth.openai.com/log-in/password', host: 'auth.openai.com', path: '/log-in/password', title: 'Welcome back - ChatGPT', bodyText: 'Welcome back Enter your password to continue Email address Password Continue Forgot password?', alertText: '', hasEmail: false, hasPassword: true, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false, hasGoogleContinue: false };
const wrongPassword = { ...passwordStep, alertText: 'Wrong email or password.', bodyText: 'Welcome back Enter your password to continue Wrong email or password. Password Continue' };
const verifyStep = { ...passwordStep, hasVerifyInput: true, hasPassword: false, bodyText: 'Check your inbox — enter the code we sent to your email' };
// The healthy path's answer to a nonexistent address: account
// creation. The driver must refuse there, never type into it.
const createPasswordShape = { url: 'https://auth.openai.com/create-account/password', host: 'auth.openai.com', path: '/create-account/password', title: 'Create a password - ChatGPT', bodyText: 'Create a password This will be your ChatGPT account password Password Create account', alertText: '', hasEmail: false, hasPassword: true, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false, hasGoogleContinue: false };
const createAccountEmailShape = { ...base, hasEmail: true, bodyText: 'Create your account Email address Continue Terms of use Privacy policy' };
// A Google-born account's flow falls to Google — its own shape.
const googleFlow = { url: 'https://accounts.google.com/v3/signin/identifier?flowName=WebLiteSignIn', host: 'accounts.google.com', path: '/v3/signin/identifier', title: 'Sign in - Google Accounts', bodyText: 'Sign in to continue to ChatGPT Email or phone Next', alertText: '', hasEmail: true, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false, hasGoogleContinue: false };
// Discovery drive #1: the authorize hop's Cloudflare wall — the
// turnstile presents as a hidden response input, title "Just a
// moment...", no form fields at all.
const cfWall = { url: 'https://auth.openai.com/oauth/authorize?...', host: 'auth.openai.com', path: '/oauth/authorize', title: 'Just a moment...', bodyText: 'auth.openai.com Performing security verification This website uses a security service to protect against malicious bots.', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: true, hasComposer: false, hasSignInCTA: false, hasGoogleContinue: false };
const signedIn = { url: 'https://chatgpt.com/', host: 'chatgpt.com', path: '/', title: 'ChatGPT', bodyText: 'New chat Search chats Library Your conversations What can I help with?', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: false, hasGoogleContinue: false };
// Discovery step 1: the signed-OUT shell — composer AND "Log in".
const guestShell = { url: 'https://chatgpt.com/', host: 'chatgpt.com', path: '/', title: 'ChatGPT: Chat, Work, Create & Code with AI', bodyText: 'Log in Sign up for free ChatGPT New chat Images Plugins See plans and pricing Help Log in to get answers based on saved chats Where should we begin?', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: true, hasGoogleContinue: false };

// ---- classification ----
check('classify: email step', classifyOpenAISnapshot(loginEmailStep) === 'email-step');
check('classify: password step', classifyOpenAISnapshot(passwordStep) === 'password-step');
check('classify: create-a-password shape outranks password step', classifyOpenAISnapshot(createPasswordShape) === 'signup-shape');
check('classify: create-account email shape is signup', classifyOpenAISnapshot(createAccountEmailShape) === 'signup-shape');
check('classify: signed-in chat page', classifyOpenAISnapshot(signedIn) === 'signed-in');
check('classify: guest shell (composer + Log in button) is NOT signed-in', classifyOpenAISnapshot(guestShell) === 'guest');
check('classify: the auth path is NOT signed-in', classifyOpenAISnapshot(loginEmailStep) !== 'signed-in');
check('classify: google flow is its own state', classifyOpenAISnapshot(googleFlow) === 'google-flow');
check('classify: cloudflare wall is a challenge', classifyOpenAISnapshot(cfWall) === 'challenge');
check('classify: null snapshot is unknown', classifyOpenAISnapshot(null) === 'unknown');
check('verdict after email: password step advances', verdictAfterEmail(passwordStep) === 'advance');
check('verdict after email: create-account shape is signup', verdictAfterEmail(createPasswordShape) === 'signup');
check('verdict after email: machinery refusal is a blocked candidate', verdictAfterEmail(blockedEmailStep) === 'blocked');
check('verdict after email: clean email step keeps waiting', verdictAfterEmail(loginEmailStep) === 'wait');
check('verdict after email: wall is a challenge candidate', verdictAfterEmail(cfWall) === 'challenge');
check('verdict after email: google flow is the google-account verdict', verdictAfterEmail(googleFlow) === 'google-account');
check('verdict after email: an invalid-address judgment is an error', verdictAfterEmail(invalidEmail) === 'error');
check('verdict after password: signed-in', verdictAfterPassword(signedIn) === 'signed-in');
check('verdict after password: wrong password is refused', verdictAfterPassword(wrongPassword) === 'refused');
check('verdict after password: verification is a challenge candidate', verdictAfterPassword(verifyStep) === 'challenge');
check('verdict after password: clean password step keeps waiting', verdictAfterPassword(passwordStep) === 'wait');
check('verdict after password: bounced to the guest shell is refused', verdictAfterPassword(guestShell) === 'refused');
check('verdict after password: google flow is the google-account verdict', verdictAfterPassword(googleFlow) === 'google-account');
check('snapshotError reads the alert text', snapshotError(wrongPassword) === 'Wrong email or password.');
check('snapshotError is null without an error', snapshotError(passwordStep) === null);
check('snapshotError does NOT read the blocked banner as a credential judgment', snapshotError(blockedEmailStep) === null);
check('snapshotBlocked sees the machinery refusal', snapshotBlocked(blockedEmailStep) === true);
check('snapshotBlocked is false for a credential judgment', snapshotBlocked(wrongPassword) === false);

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
  local.setItem('oai-chat-theme', 'dark');
  const pageA = fakePage({
    url: 'https://chatgpt.com/',
    cookies: [
      { name: '__cf_bm', value: 'bot-token', domain: '.chatgpt.com', path: '/', expires: 1799999999, httpOnly: true, secure: true },
      { name: 'oai-did', value: 'device-value', domain: '.chatgpt.com', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' },
    ],
    local,
  });
  const state = await captureStorageState(pageA);
  check('capture: cookies captured', state.cookies.length === 2);
  check('capture: session-cookie expires=-1 sanitized away', state.cookies.find((c) => c.name === 'oai-did')?.expires === undefined);
  check('capture: origin recorded', state.origin === 'https://chatgpt.com');
  check('capture: localStorage captured', state.localStorage['oai-chat-theme'] === 'dark');

  const pageB = fakePage({ url: 'about:blank' });
  await restoreStorageState(pageB, state);
  check('restore: cookies set through CDP', Array.isArray(pageB._setCookies) && pageB._setCookies.length === 2 && pageB._setCookies.some((c) => c.name === 'oai-did' && c.value === 'device-value'));
  check('restore: navigated to the captured origin', pageB._url.startsWith('https://chatgpt.com'));
  check('restore: localStorage round-trips', pageB._local.getItem('oai-chat-theme') === 'dark');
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
    url() { return 'https://chatgpt.com/auth/login'; },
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

{ // unknown account: email -> create-account shape; password never typed
  const kit = fakeKit({ snapshots: [loginEmailStep, createPasswordShape] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn unknown account: refuses with SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
  check('signIn unknown account: password never typed', kit.typed.length === 1 && !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn unknown account: browser closed', kit.closed);
  check('signIn unknown account: nothing captured as a session', kit.captured === 0);
}
{ // the machinery refusal proven live from this box: blocked -> challenge, never a credential verdict
  const kit = fakeKit({ snapshots: [loginEmailStep, blockedEmailStep] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn machinery refusal: SIGN_IN_CHALLENGE (not a credential refusal)', err?.code === SIGN_IN_CHALLENGE);
  check('signIn machinery refusal: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn machinery refusal: nothing captured as a session', kit.captured === 0);
}
{ // bot wall standing at the login load
  const kit = fakeKit({ snapshots: [cfWall] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn bot wall: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
}
{ // google-born account: the flow falls to Google — its own classification
  const kit = fakeKit({ snapshots: [loginEmailStep, googleFlow] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn google-born account: SIGN_IN_GOOGLE_ACCOUNT', err?.code === SIGN_IN_GOOGLE_ACCOUNT);
  check('signIn google-born account: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn google-born account: nothing captured as a session', kit.captured === 0);
}
{ // happy path: email -> password -> signed in
  const kit = fakeKit({ snapshots: [loginEmailStep, passwordStep, passwordStep, signedIn] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn happy path: returns a web-session artifact', session?.artifact === 'web-session' && session?.provider === 'openai');
  check('signIn happy path: email and password both typed', kit.typed.some((t) => t.text === CREDS.username) && kit.typed.some((t) => t.text === CREDS.password));
  check('signIn happy path: storage captured exactly once', kit.captured === 1);
}
{ // wrong password
  const kit = fakeKit({ snapshots: [loginEmailStep, passwordStep, passwordStep, wrongPassword] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn wrong password: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
}
{ // verification demanded after the password
  const kit = fakeKit({ snapshots: [loginEmailStep, passwordStep, passwordStep, verifyStep] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn verification after password: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
}
{ // the email itself judged invalid
  const kit = fakeKit({ snapshots: [loginEmailStep, invalidEmail] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn invalid email judgment: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
}
{ // already signed in when the login page opens
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn already signed in: session captured without typing', session?.artifact === 'web-session' && kit.typed.length === 0 && kit.captured === 1);
}
{ // missing credentials
  const driver = createOpenAIDriver({ kit: fakeKit({}), timeouts: FAST });
  let err = null;
  try { await driver.signIn({ username: 'x@y.z' }, {}); } catch (e) { err = e; }
  check('signIn without a password: TypeError', err instanceof TypeError);
}

// ---- held-session behaviour ----
const GOOD_SESSION = { provider: 'openai', artifact: 'web-session', version: 1, storage: { version: 1, cookies: [{ name: 'oai-did', value: 'v', domain: '.chatgpt.com', path: '/' }], localStorage: {}, sessionStorage: {} } };
{ // sessionAlive: signed-in page -> true; storage was restored first
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  check('sessionAlive: live session is true', await driver.sessionAlive(GOOD_SESSION, {}) === true);
  check('sessionAlive: the stored storage was restored', kit.restored === GOOD_SESSION.storage);
}
{ // sessionAlive: bounced to the login form -> false
  const kit = fakeKit({ snapshots: [loginEmailStep] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  check('sessionAlive: login form means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
}
{ // sessionAlive / answer: the guest shell is not a session
  const kit = fakeKit({ snapshots: [guestShell] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  check('sessionAlive: guest shell means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: guest shell throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: dead session -> SESSION_DEAD
  const kit = fakeKit({ snapshots: [loginEmailStep] });
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: dead session throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: malformed session -> SESSION_DEAD before any launch
  const driver = createOpenAIDriver({ kit: fakeKit({}), timeouts: FAST });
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
  const driver = createOpenAIDriver({ kit, timeouts: FAST });
  const reply = await driver.answer(GOOD_SESSION, 'Say hello', {});
  check('answer: returns the settled reply text', reply === 'Hello there');
  check('answer: the prompt was typed', kit.typed.some((t) => t.text === 'Say hello'));
  check('answer: browser closed after the turn', kit.closed);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
