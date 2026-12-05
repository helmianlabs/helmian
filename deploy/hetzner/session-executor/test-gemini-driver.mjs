// test-gemini-driver.mjs — proof for drivers/gemini.mjs (Bite 11).
// No real account is used and no password is real: classification
// runs on snapshot fixtures shaped from the live page (Bite 11
// discovery drives, 2026-11-02), sign-in orchestration runs on a
// scripted fake browser kit, and the storage round-trip runs on a
// fake CDP page. The live-page mechanics proof is
// proof-gemini-login.mjs (box-only, throwaway address).
// Run: node test-gemini-driver.mjs (from the worker directory).
import {
  createGeminiDriver, classifyGeminiSnapshot, snapshotError, snapshotRejected, snapshotChallenge, verdictAfterEmail, verdictAfterPassword, SIGN_IN_REFUSED, SIGN_IN_GOOGLE_ACCOUNT,
} from './drivers/gemini.mjs';
import { captureStorageState, restoreStorageState } from './session-browser.mjs';
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from './session-driver.mjs';

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failures += 1; };

// ---- snapshot fixtures (shaped from the 2026-11-02 live drives) ----
const gBase = { url: 'https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn', host: 'accounts.google.com', path: '/v3/signin/identifier', title: 'Sign in - Google Accounts', bodyText: '', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false, hasAccountButton: false };
// Discovery drive #1: gemini.google.com logged out — the guest
// shell. Working composer AND three "Sign in" controls: the
// composer proves nothing.
const guestShell = { url: 'https://gemini.google.com/app', host: 'gemini.google.com', path: '/app', title: 'Google Gemini', bodyText: 'Gemini New chat Images Sign in to save activity Sign in Hi, I\'m Gemini. Where should we start? Flash-Lite Google Terms and the Google Privacy Policy apply. Gemini is AI and can make mistakes. About Gemini Get Gemini App Subscriptions For Business Sign in', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: true, hasAccountButton: false };
// Discovery drive #1/#2: Google's identifier step. Carries a
// passive captcha marker ALONGSIDE the usable form (a form state
// must outrank it), and a plain "Create account" LINK that must
// NOT trip the signup fence.
const identifierStep = { ...gBase, hasEmail: true, hasCaptcha: true, bodyText: 'Sign in with your Google Account. This account will be available to other Google apps in the browser. Email or phone Forgot email? Not your computer? Use Guest mode to sign in privately. Learn more about using Guest mode Next Create account English (United States) Help Privacy Terms' };
// Discovery drive #2: Google's rejection of this box's browser —
// the standing outcome of the email submit from this box. No form
// fields; the judgment is about the browser, never the account.
const rejectedPage = { url: 'https://accounts.google.com/v3/signin/rejected?flowName=GlifWebSignIn', host: 'accounts.google.com', path: '/v3/signin/rejected', title: 'Couldn’t sign you in', bodyText: 'Couldn’t sign you in This browser or app may not be secure. Learn more Try using a different browser. If you’re already using a supported browser, you can try again to sign in. Try again English (United States) Help Privacy Terms', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: false, hasSignInCTA: false, hasAccountButton: false };
// A real account's password step (fixture-pinned — no real
// account exists for this bite).
const passwordStep = { ...gBase, url: 'https://accounts.google.com/v3/signin/challenge/pwd', path: '/v3/signin/challenge/pwd', hasPassword: true, bodyText: 'Welcome owner@example.com Enter your password Show password Forgot password? Next' };
// The identifier step's credential judgment (fixture-pinned:
// from this box the browser rejection fires first).
const couldntFind = { ...identifierStep, bodyText: 'Sign in with your Google Account Email or phone Couldn\'t find your Google Account Forgot email? Next Create account' };
const wrongPassword = { ...passwordStep, alertText: 'Wrong password. Try again', bodyText: 'Welcome owner@example.com Enter your password Wrong password. Try again Show password Forgot password? Next' };
// Verification only the owner can pass (fixture-pinned).
const verifyStep = { ...gBase, url: 'https://accounts.google.com/v3/signin/challenge/totp', path: '/v3/signin/challenge/totp', hasVerifyInput: true, bodyText: 'Verify it\'s you Get a verification code from the Google Authenticator app Enter code Next' };
const devicePrompt = { ...gBase, url: 'https://accounts.google.com/v3/signin/challenge/dp', path: '/v3/signin/challenge/dp', bodyText: 'Verify it\'s you Check your phone Google sent a notification to your phone. Tap Yes on the notification to continue.' };
// The Google fall with no credential step: an account chooser.
const chooserPage = { ...gBase, url: 'https://accounts.google.com/v3/signin/accountchooser', path: '/v3/signin/accountchooser', bodyText: 'Choose an account to continue to Gemini Owner owner@example.com Use another account' };
// The create-account shape — the driver refuses there, never types.
const signupShape = { ...gBase, url: 'https://accounts.google.com/signup', path: '/signup', title: 'Create your Google Account', hasNameFields: true, hasEmail: true, bodyText: 'Create your Google Account First name Last name Username Next' };
const signedIn = { url: 'https://gemini.google.com/app', host: 'gemini.google.com', path: '/app', title: 'Google Gemini', bodyText: 'Gemini New chat Flash 2.5 Ask Gemini Deep Research Create images', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: false, hasAccountButton: true };
// Discovery drive #3 + the first live proof run: a single frame
// mid-hydration — the composer is rendered, the header's "Sign
// in" controls are not yet. One frame of this shape is
// indistinguishable from signed-in; the loops must require the
// shape twice in a row (the stability rule).
const earlyShell = { url: 'https://gemini.google.com/app', host: 'gemini.google.com', path: '/app', title: 'Google Gemini', bodyText: '', alertText: '', hasEmail: false, hasPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, hasComposer: true, hasSignInCTA: false, hasAccountButton: false };

// ---- classification ----
check('classify: guest shell (composer + Sign in controls) is NOT signed-in', classifyGeminiSnapshot(guestShell) === 'guest');
check('classify: signed-in chat page (composer, no Sign in control)', classifyGeminiSnapshot(signedIn) === 'signed-in');
check('classify: identifier step (the form outranks its passive captcha marker)', classifyGeminiSnapshot(identifierStep) === 'email-step');
check('classify: the identifier page\'s Create account link does NOT trip the signup fence', classifyGeminiSnapshot(identifierStep) !== 'signup-shape');
check('classify: password step', classifyGeminiSnapshot(passwordStep) === 'password-step');
check('classify: browser rejection page is its own state', classifyGeminiSnapshot(rejectedPage) === 'rejected');
check('classify: verification step is a challenge', classifyGeminiSnapshot(verifyStep) === 'challenge');
check('classify: device prompt is a challenge', classifyGeminiSnapshot(devicePrompt) === 'challenge');
check('classify: account chooser is the named google-account fall', classifyGeminiSnapshot(chooserPage) === 'google-account');
check('classify: create-account shape is signup', classifyGeminiSnapshot(signupShape) === 'signup-shape');
check('classify: null snapshot is unknown', classifyGeminiSnapshot(null) === 'unknown');
check('classify: a lone mid-hydration frame is signed-in-SHAPED (stability is the loops\' job, not the frame\'s)', classifyGeminiSnapshot(earlyShell) === 'signed-in');
check('snapshotRejected sees the browser rejection', snapshotRejected(rejectedPage) === true);
check('snapshotRejected is false for the identifier step', snapshotRejected(identifierStep) === false);
check('snapshotError reads the not-found judgment', snapshotError(couldntFind) === 'Couldn\'t find your Google Account');
check('snapshotError reads the wrong-password judgment', snapshotError(wrongPassword) === 'Wrong password. Try again');
check('snapshotError does NOT read the browser rejection as a credential judgment', snapshotError(rejectedPage) === null);
check('snapshotError is null without an error', snapshotError(passwordStep) === null);
check('snapshotChallenge sees the browser rejection as a machinery refusal candidate', snapshotChallenge(rejectedPage) === true);
check('snapshotChallenge is false for the plain identifier step', snapshotChallenge(identifierStep) === false);
check('verdict after email: password step advances', verdictAfterEmail(passwordStep) === 'advance');
check('verdict after email: signed-in advances', verdictAfterEmail(signedIn) === 'advance');
check('verdict after email: browser rejection is a challenge candidate (never a refusal)', verdictAfterEmail(rejectedPage) === 'challenge');
check('verdict after email: not-found judgment is an error', verdictAfterEmail(couldntFind) === 'error');
check('verdict after email: create-account shape is signup', verdictAfterEmail(signupShape) === 'signup');
check('verdict after email: account chooser is the google-account verdict', verdictAfterEmail(chooserPage) === 'google-account');
check('verdict after email: clean identifier step keeps waiting', verdictAfterEmail(identifierStep) === 'wait');
check('verdict after password: signed-in', verdictAfterPassword(signedIn) === 'signed-in');
check('verdict after password: wrong password is refused', verdictAfterPassword(wrongPassword) === 'refused');
check('verdict after password: bounced to the identifier step is refused', verdictAfterPassword(identifierStep) === 'refused');
check('verdict after password: bounced to the guest shell is refused', verdictAfterPassword(guestShell) === 'refused');
check('verdict after password: verification is a challenge candidate', verdictAfterPassword(verifyStep) === 'challenge');
check('verdict after password: browser rejection is a challenge candidate', verdictAfterPassword(rejectedPage) === 'challenge');
check('verdict after password: clean password step keeps waiting', verdictAfterPassword(passwordStep) === 'wait');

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
  local.setItem('gemini-theme', 'dark');
  const pageA = fakePage({
    url: 'https://gemini.google.com/app',
    cookies: [
      { name: 'SID', value: 'session-value', domain: '.google.com', path: '/', expires: 1799999999, httpOnly: true, secure: true },
      { name: '__Secure-1PSID', value: 'psid-value', domain: '.google.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    ],
    local,
  });
  const state = await captureStorageState(pageA);
  check('capture: cookies captured', state.cookies.length === 2);
  check('capture: session-cookie expires=-1 sanitized away', state.cookies.find((c) => c.name === '__Secure-1PSID')?.expires === undefined);
  check('capture: origin recorded', state.origin === 'https://gemini.google.com');
  check('capture: localStorage captured', state.localStorage['gemini-theme'] === 'dark');

  const pageB = fakePage({ url: 'about:blank' });
  await restoreStorageState(pageB, state);
  check('restore: cookies set through CDP', Array.isArray(pageB._setCookies) && pageB._setCookies.length === 2 && pageB._setCookies.some((c) => c.name === 'SID' && c.value === 'session-value'));
  check('restore: navigated to the captured origin', pageB._url.startsWith('https://gemini.google.com'));
  check('restore: localStorage round-trips', pageB._local.getItem('gemini-theme') === 'dark');
  let badThrew = false;
  try { await restoreStorageState(pageB, { cookies: null }); } catch { badThrew = true; }
  check('restore: a malformed state is refused', badThrew);
}

// ---- sign-in orchestration (scripted fake kit) ----
const FAST = { loginLoadMs: 250, afterEmailMs: 250, afterPasswordMs: 250, sessionCheckMs: 250, composerMs: 100, replyMs: 2_000, pollMs: 5, stableMs: 20, actCooldownMs: 5 };
function fakeKit({ snapshots = [], turns = [], storage = { version: 1, cookies: [], localStorage: {}, sessionStorage: {} } } = {}) {
  const queues = { snapshotInPage: [...snapshots], turnSnapshotInPage: [...turns] };
  const next = (q) => (q.length > 1 ? q.shift() : q[0]);
  const kit = {
    closed: false, restored: null, captured: 0,
    typed: [], pressed: [], gotos: [], signInClicks: 0,
    async launch() { return {}; },
    async newPage() { return kit.page; },
    async captureState() { kit.captured += 1; return storage; },
    async restoreState(page, state) { kit.restored = state; },
    async close() { kit.closed = true; },
    page: null,
  };
  kit.page = {
    async goto(url) { kit.gotos.push(url); },
    url() { return 'https://gemini.google.com/app'; },
    async type(selector, text) { kit.typed.push({ selector, text }); },
    async focus() {},
    keyboard: {
      async type(text) { kit.typed.push({ selector: '(keyboard)', text }); },
      async press(key) { kit.pressed.push(key); },
    },
    async evaluate(fn) {
      if (fn?.name === 'snapshotInPage') return next(queues.snapshotInPage);
      if (fn?.name === 'turnSnapshotInPage') return next(queues.turnSnapshotInPage);
      if (fn?.name === 'clickSignInInPage') { kit.signInClicks += 1; return true; }
      if (fn?.name === 'clickSubmitInPage') return true;
      if (fn?.name === 'clickSendInPage') return false;
      if (fn?.name === 'findComposerInPage') return true;
      return undefined;
    },
  };
  return kit;
}
const CREDS = { username: 'owner@example.com', password: 'fake-password' };

{ // happy path: guest shell -> identifier -> password -> signed in
  const kit = fakeKit({ snapshots: [guestShell, identifierStep, passwordStep, passwordStep, signedIn] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn happy path: returns a web-session artifact', session?.artifact === 'web-session' && session?.provider === 'gemini');
  check('signIn happy path: the guest shell\'s Sign in door was used', kit.signInClicks >= 1);
  check('signIn happy path: email and password both typed', kit.typed.some((t) => t.text === CREDS.username) && kit.typed.some((t) => t.text === CREDS.password));
  check('signIn happy path: storage captured exactly once', kit.captured === 1);
  check('signIn happy path: browser closed', kit.closed);
}
{ // the standing outcome from this box: Google rejects the browser at the email submit
  const kit = fakeKit({ snapshots: [guestShell, identifierStep, rejectedPage] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn browser rejected: SIGN_IN_CHALLENGE (not a credential refusal)', err?.code === SIGN_IN_CHALLENGE);
  check('signIn browser rejected: the message names the browser refusal', /may not be secure/.test(err?.message ?? ''));
  check('signIn browser rejected: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn browser rejected: nothing captured as a session', kit.captured === 0);
}
{ // the address judged on a browser Google accepts: not found
  const kit = fakeKit({ snapshots: [guestShell, identifierStep, couldntFind] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn unknown account: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
  check('signIn unknown account: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
}
{ // wrong password
  const kit = fakeKit({ snapshots: [guestShell, identifierStep, passwordStep, passwordStep, wrongPassword] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn wrong password: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
}
{ // verification demanded after the password: the owner's live sitting
  const kit = fakeKit({ snapshots: [guestShell, identifierStep, passwordStep, passwordStep, verifyStep] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn verification after password: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
  check('signIn verification after password: nothing captured as a session', kit.captured === 0);
}
{ // the Google fall with no credential step: account chooser
  const kit = fakeKit({ snapshots: [guestShell, chooserPage] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn account chooser: SIGN_IN_GOOGLE_ACCOUNT', err?.code === SIGN_IN_GOOGLE_ACCOUNT);
  check('signIn account chooser: nothing typed', kit.typed.length === 0);
  check('signIn account chooser: nothing captured as a session', kit.captured === 0);
}
{ // create-account shape after the email: refuse, never type into it
  const kit = fakeKit({ snapshots: [guestShell, identifierStep, signupShape] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn signup shape: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
  check('signIn signup shape: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
}
{ // already signed in when the app opens
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn already signed in: session captured without typing', session?.artifact === 'web-session' && kit.typed.length === 0 && kit.captured === 1);
}
{ // hydration flicker: a signed-in-shaped frame, then the guest shell's CTA renders
  const kit = fakeKit({ snapshots: [earlyShell, guestShell, identifierStep, rejectedPage] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn hydration flicker: no session captured off one frame', kit.captured === 0);
  check('signIn hydration flicker: the road continues to the real outcome (SIGN_IN_CHALLENGE at the rejection)', err?.code === SIGN_IN_CHALLENGE);
}
{ // the guest shell never advances: an honest timeout, not a fake outcome
  const kit = fakeKit({ snapshots: [guestShell] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn stuck on the guest shell: plain timeout error (no coded fake outcome)', Boolean(err) && err.code === undefined);
}
{ // missing credentials
  const driver = createGeminiDriver({ kit: fakeKit({}), timeouts: FAST });
  let err = null;
  try { await driver.signIn({ username: 'x@y.z' }, {}); } catch (e) { err = e; }
  check('signIn without a password: TypeError', err instanceof TypeError);
}

// ---- held-session behaviour ----
const GOOD_SESSION = { provider: 'gemini', artifact: 'web-session', version: 1, storage: { version: 1, cookies: [{ name: 'SID', value: 'v', domain: '.google.com', path: '/' }], localStorage: {}, sessionStorage: {} } };
{ // sessionAlive: signed-in page -> true; storage was restored first
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  check('sessionAlive: live session is true', await driver.sessionAlive(GOOD_SESSION, {}) === true);
  check('sessionAlive: the stored storage was restored', kit.restored === GOOD_SESSION.storage);
}
{ // sessionAlive / answer: the guest shell is not a session (Bite 7's trap)
  const kit = fakeKit({ snapshots: [guestShell] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  check('sessionAlive: guest shell means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: guest shell throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // sessionAlive / answer: a lone flicker frame, then the guest shell renders its CTA
  const kit = fakeKit({ snapshots: [earlyShell, guestShell] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  check('sessionAlive: hydration flicker then guest shell means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
  const kit2 = fakeKit({ snapshots: [earlyShell, guestShell] });
  const driver2 = createGeminiDriver({ kit: kit2, timeouts: FAST });
  let err = null;
  try { await driver2.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: hydration flicker then guest shell throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: bounced to Google's form -> SESSION_DEAD
  const kit = fakeKit({ snapshots: [identifierStep] });
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: dead session throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: malformed session -> SESSION_DEAD before any launch
  const driver = createGeminiDriver({ kit: fakeKit({}), timeouts: FAST });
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
  const driver = createGeminiDriver({ kit, timeouts: FAST });
  const reply = await driver.answer(GOOD_SESSION, 'Say hello', {});
  check('answer: returns the settled reply text', reply === 'Hello there');
  check('answer: the prompt was typed', kit.typed.some((t) => t.text === 'Say hello'));
  check('answer: browser closed after the turn', kit.closed);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
