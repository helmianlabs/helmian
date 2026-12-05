// test-grok-driver.mjs — proof for drivers/grok.mjs (Bite 10).
// No real account is used and no password is real: classification
// runs on snapshot fixtures shaped from the live page (Bite 10
// discovery drives #1–#3, 2026-11-01), sign-in orchestration runs
// on a scripted fake browser kit, and the storage round-trip runs
// on a fake CDP page. The live-page mechanics proof is
// proof-grok-login.mjs (box-only, throwaway address).
// Run: node test-grok-driver.mjs (from the worker directory).
import {
  createGrokDriver, classifyGrokSnapshot, snapshotError, snapshotChallenge, snapshotSubmitGated, verdictAfterEmail, verdictAfterPassword, SIGN_IN_REFUSED, SIGN_IN_X_ACCOUNT, SIGN_IN_GOOGLE_ACCOUNT,
} from './drivers/grok.mjs';
import { captureStorageState, restoreStorageState } from './session-browser.mjs';
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from './session-driver.mjs';

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failures += 1; };

// ---- snapshot fixtures (shaped from the 2026-11-01 live drives) ----
const base = { url: 'https://grok.com/', host: 'grok.com', path: '/', title: 'Grok', bodyText: '', alertText: '', hasEmail: false, hasPassword: false, hasNewPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, turnstilePending: false, submitDisabled: false, hasComposer: false, hasSignInCTA: false, hasXRoad: false, hasGoogleRoad: false, hasEmailRoadButton: false };
// Discovery #2 stage 0: the logged-out root — a working composer
// AND Sign in / Sign up controls. Not a session.
const guestRoot = { ...base, hasComposer: true, hasSignInCTA: true, bodyText: 'What should we explore? Fast Type a message to send By messaging Grok, you agree to our Terms and Privacy Policy. Sign in Sign up' };
// Discovery #2 stage 1: the login modal's email step. NOTE the
// "Don't have an account? Sign up" copy — bare sign-up text with
// an email form is still the email step, never a signup shape.
const emailStep = { ...base, hasEmail: true, hasComposer: true, hasSignInCTA: true, hasXRoad: true, hasGoogleRoad: true, submitDisabled: false, bodyText: 'Log in Continue with Google Continue with X Continue with Apple Continue with GitHub or Continue Don\'t have an account? Sign up By continuing, you agree to the Terms of Service' };
// Discovery #2 stage 2 + #3: the password step as it stands from
// this box — the Turnstile response empty, the Log in submit
// DISABLED, the form otherwise complete. The credentials are
// never evaluated in this state.
const passwordStepGated = { ...base, hasPassword: true, hasComposer: true, hasSignInCTA: true, hasCaptcha: true, turnstilePending: true, submitDisabled: true, bodyText: 'Log in with email Enter your password to log in. Email login code or Password Forgot password? Log in' };
const emailStepGated = { ...base, hasEmail: true, hasComposer: true, hasSignInCTA: true, hasCaptcha: true, turnstilePending: true, submitDisabled: true, bodyText: 'Log in Continue with Google Continue with X or Continue' };
// The same step with the human check cleared (a live sitting's
// healthy state, fixture-pinned): token issued, submit enabled.
const passwordStepReady = { ...passwordStepGated, turnstilePending: false, submitDisabled: false };
// The credential judgment (fixture-pinned family wording — the
// live submit never fired from this box, discovery #3).
const wrongPassword = { ...passwordStepReady, alertText: 'Invalid email or password', bodyText: 'Log in with email Enter your password to log in. Invalid email or password Password Forgot password? Log in' };
const verifyStep = { ...base, hasVerifyInput: true, hasComposer: true, hasSignInCTA: true, bodyText: 'Enter the verification code we sent to your email' };
// The create-account shape — the driver refuses there, never types.
const signupShape = { ...base, hasNameFields: true, hasPassword: true, hasNewPassword: true, bodyText: 'Create your account First name Last name Email Password Sign up' };
// Named falls: the flow leaves the grok.com email road.
const xFlow = { url: 'https://x.com/i/flow/login', host: 'x.com', path: '/i/flow/login', title: 'Log in to X', bodyText: 'Log in to X Phone, email, or username Continue', alertText: '', hasEmail: true, hasPassword: false, hasNewPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, turnstilePending: false, submitDisabled: false, hasComposer: false, hasSignInCTA: false, hasXRoad: false, hasGoogleRoad: false, hasEmailRoadButton: false };
const googleFlow = { url: 'https://accounts.google.com/v3/signin/identifier?flowName=WebLiteSignIn', host: 'accounts.google.com', path: '/v3/signin/identifier', title: 'Sign in - Google Accounts', bodyText: 'Sign in to continue to Grok Email or phone Next', alertText: '', hasEmail: true, hasPassword: false, hasNewPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, turnstilePending: false, submitDisabled: false, hasComposer: false, hasSignInCTA: false, hasXRoad: false, hasGoogleRoad: false, hasEmailRoadButton: false };
// A login surface offering ONLY social roads, X among them.
const socialOnlyX = { ...base, hasComposer: true, hasSignInCTA: true, hasXRoad: true, hasGoogleRoad: true, bodyText: 'Log in Continue with Google Continue with X Continue with Apple' };
// Discovery #4: the account host's chooser (accounts.x.ai) — no
// form yet, social buttons AND a "Login with email" button. The
// email road exists here, so this is NOT a social-only surface.
const accountsChooser = { url: 'https://accounts.x.ai/sign-in?redirect=grok-com&return_to=%2F', host: 'accounts.x.ai', path: '/sign-in', title: 'Sign In to Your Grok Account | Grok', bodyText: 'You are signing into Grok Log into your account Login with Google Login with 𝕏 Login with Apple Login with GitHub Login with email Don\'t have an account? Sign up', alertText: '', hasEmail: false, hasPassword: false, hasNewPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: false, turnstilePending: false, submitDisabled: false, hasComposer: false, hasSignInCTA: true, hasXRoad: true, hasGoogleRoad: true, hasEmailRoadButton: true };
const signedIn = { ...base, hasComposer: true, bodyText: 'What should we explore? Fast Type a message to send Grok 4 History Account' };
// The Cloudflare wall in front of the site (the family shape).
const cfWall = { url: 'https://grok.com/', host: 'grok.com', path: '/', title: 'Just a moment...', bodyText: 'grok.com Performing security verification This website uses a security service to protect against malicious bots.', alertText: '', hasEmail: false, hasPassword: false, hasNewPassword: false, hasNameFields: false, hasVerifyInput: false, hasCaptcha: true, turnstilePending: false, submitDisabled: false, hasComposer: false, hasSignInCTA: false, hasXRoad: false, hasGoogleRoad: false, hasEmailRoadButton: false };

// ---- classification ----
check('classify: guest root (composer + Sign in CTA) is a guest shell, NOT signed-in', classifyGrokSnapshot(guestRoot) === 'guest');
check('classify: email step (its "Sign up" copy is not a signup form)', classifyGrokSnapshot(emailStep) === 'email-step');
check('classify: password step (gated)', classifyGrokSnapshot(passwordStepGated) === 'password-step');
check('classify: password step (ready)', classifyGrokSnapshot(passwordStepReady) === 'password-step');
check('classify: create-account shape is signup', classifyGrokSnapshot(signupShape) === 'signup-shape');
check('classify: signed-in chat page', classifyGrokSnapshot(signedIn) === 'signed-in');
check('classify: x.com fall is the x-flow', classifyGrokSnapshot(xFlow) === 'x-flow');
check('classify: google fall is the google-flow', classifyGrokSnapshot(googleFlow) === 'google-flow');
check('classify: social-only surface with X is the x-flow', classifyGrokSnapshot(socialOnlyX) === 'x-flow');
check('classify: account-host chooser is the email-road state, NOT social-only', classifyGrokSnapshot(accountsChooser) === 'email-road');
check('verdict after email: the chooser keeps waiting (it is acted on in phase A, not judged)', verdictAfterEmail(accountsChooser) === 'wait');
check('classify: cloudflare wall is a challenge', classifyGrokSnapshot(cfWall) === 'challenge');
check('classify: verification step is a challenge', classifyGrokSnapshot(verifyStep) === 'challenge');
check('classify: null snapshot is unknown', classifyGrokSnapshot(null) === 'unknown');
check('snapshotSubmitGated: the standing check on the gated step', snapshotSubmitGated(passwordStepGated) === true);
check('snapshotSubmitGated: cleared check is not gated', snapshotSubmitGated(passwordStepReady) === false);
check('snapshotChallenge does NOT read the password form\'s passive Turnstile marker as a challenge', snapshotChallenge(passwordStepGated) === false);
check('snapshotChallenge reads the wall', snapshotChallenge(cfWall) === true);
check('verdict after email: password step advances', verdictAfterEmail(passwordStepReady) === 'advance');
check('verdict after email: signed-in advances', verdictAfterEmail(signedIn) === 'advance');
check('verdict after email: create-account shape is signup', verdictAfterEmail(signupShape) === 'signup');
check('verdict after email: X fall is the x-account verdict', verdictAfterEmail(xFlow) === 'x-account');
check('verdict after email: google fall is the google-account verdict', verdictAfterEmail(googleFlow) === 'google-account');
check('verdict after email: wall is a challenge candidate', verdictAfterEmail(cfWall) === 'challenge');
check('verdict after email: clean email step keeps waiting', verdictAfterEmail(emailStep) === 'wait');
check('verdict after email: gated email step is a challenge candidate', verdictAfterEmail(emailStepGated) === 'challenge');
check('verdict after password: signed-in', verdictAfterPassword(signedIn) === 'signed-in');
check('verdict after password: wrong password is refused', verdictAfterPassword(wrongPassword) === 'refused');
check('verdict after password: gated step is a challenge candidate (the standing check)', verdictAfterPassword(passwordStepGated) === 'challenge');
check('verdict after password: ready step keeps waiting', verdictAfterPassword(passwordStepReady) === 'wait');
check('verdict after password: verification is a challenge candidate', verdictAfterPassword(verifyStep) === 'challenge');
check('verdict after password: bounced to the guest shell is refused', verdictAfterPassword(guestRoot) === 'refused');
check('verdict after password: bounced to the email step is refused', verdictAfterPassword(emailStep) === 'refused');
check('verdict after password: X fall is the x-account verdict', verdictAfterPassword(xFlow) === 'x-account');
check('snapshotError reads the alert text', snapshotError(wrongPassword) === 'Invalid email or password');
check('snapshotError is null without an error', snapshotError(passwordStepReady) === null);
check('snapshotError does NOT read the standing check as a credential judgment', snapshotError(passwordStepGated) === null);
check('snapshotError does NOT read the bot wall as a credential judgment', snapshotError(cfWall) === null);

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
  local.setItem('grok-theme', 'dark');
  const pageA = fakePage({
    url: 'https://grok.com/',
    cookies: [
      { name: '__cf_bm', value: 'bot-token', domain: '.grok.com', path: '/', expires: 1799999999, httpOnly: true, secure: true },
      { name: 'sso', value: 'session-value', domain: '.grok.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    ],
    local,
  });
  const state = await captureStorageState(pageA);
  check('capture: cookies captured', state.cookies.length === 2);
  check('capture: session-cookie expires=-1 sanitized away', state.cookies.find((c) => c.name === 'sso')?.expires === undefined);
  check('capture: origin recorded', state.origin === 'https://grok.com');
  check('capture: localStorage captured', state.localStorage['grok-theme'] === 'dark');

  const pageB = fakePage({ url: 'about:blank' });
  await restoreStorageState(pageB, state);
  check('restore: cookies set through CDP', Array.isArray(pageB._setCookies) && pageB._setCookies.length === 2 && pageB._setCookies.some((c) => c.name === 'sso' && c.value === 'session-value'));
  check('restore: navigated to the captured origin', pageB._url.startsWith('https://grok.com'));
  check('restore: localStorage round-trips', pageB._local.getItem('grok-theme') === 'dark');
  let badThrew = false;
  try { await restoreStorageState(pageB, { cookies: null }); } catch { badThrew = true; }
  check('restore: a malformed state is refused', badThrew);
}

// ---- sign-in orchestration (scripted fake kit) ----
const FAST = { loginLoadMs: 250, afterEmailMs: 250, afterPasswordMs: 250, sessionCheckMs: 250, composerMs: 100, replyMs: 2_000, pollMs: 5, stableMs: 20, actCooldownMs: 0 };
function fakeKit({ snapshots = [], turns = [], storage = { version: 1, cookies: [], localStorage: {}, sessionStorage: {} } } = {}) {
  const queues = { snapshotInPage: [...snapshots], turnSnapshotInPage: [...turns] };
  const next = (q) => (q.length > 1 ? q.shift() : q[0]);
  const kit = {
    closed: false, restored: null, captured: 0,
    typed: [], pressed: [], gotos: [], submits: 0, signInClicks: 0, emailRoadClicks: 0,
    async launch() { return {}; },
    async newPage() { return kit.page; },
    async captureState() { kit.captured += 1; return storage; },
    async restoreState(page, state) { kit.restored = state; },
    async close() { kit.closed = true; },
    page: null,
  };
  kit.page = {
    async goto(url) { kit.gotos.push(url); },
    url() { return 'https://grok.com/'; },
    async type(selector, text) { kit.typed.push({ selector, text }); },
    async focus() {},
    keyboard: {
      async type(text) { kit.typed.push({ selector: '(keyboard)', text }); },
      async press(key) { kit.pressed.push(key); },
    },
    async evaluate(fn) {
      if (fn?.name === 'snapshotInPage') return next(queues.snapshotInPage);
      if (fn?.name === 'turnSnapshotInPage') return next(queues.turnSnapshotInPage);
      if (fn?.name === 'clickSubmitInPage') { kit.submits += 1; return true; }
      if (fn?.name === 'clickSignInInPage') { kit.signInClicks += 1; return true; }
      if (fn?.name === 'clickEmailRoadInPage') { kit.emailRoadClicks += 1; return true; }
      if (fn?.name === 'clickSendInPage') return false;
      if (fn?.name === 'findComposerInPage') return true;
      return undefined;
    },
  };
  return kit;
}
const CREDS = { username: 'owner@example.com', password: 'fake-password' };

{ // the proven standing state from this box: email -> password step
  // whose submit never enables (the Turnstile never clears) -> park
  const kit = fakeKit({ snapshots: [guestRoot, emailStep, passwordStepGated] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn gated password step: parks with SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
  check('signIn gated password step: the message names the standing check', /stayed disabled/.test(err?.message ?? ''));
  check('signIn gated password step: email and password both typed', kit.typed.some((t) => t.text === CREDS.username) && kit.typed.some((t) => t.text === CREDS.password));
  check('signIn gated password step: the disabled submit was NEVER clicked', kit.submits <= 1); // <=1: the email step's own submit
  check('signIn gated password step: the guest shell\'s Sign in was clicked once', kit.signInClicks === 1);
  check('signIn gated password step: nothing captured as a session', kit.captured === 0);
  check('signIn gated password step: browser closed', kit.closed);
}
{ // the account-host surface (the first proof run's road): guest ->
  // chooser -> "Login with email" -> email -> gated password step
  const kit = fakeKit({ snapshots: [guestRoot, accountsChooser, emailStep, passwordStepGated] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn via the account host: parks with SIGN_IN_CHALLENGE at the gated step', err?.code === SIGN_IN_CHALLENGE);
  check('signIn via the account host: the chooser\'s Login with email was clicked', kit.emailRoadClicks >= 1);
  check('signIn via the account host: email and password both typed', kit.typed.some((t) => t.text === CREDS.username) && kit.typed.some((t) => t.text === CREDS.password));
  check('signIn via the account host: nothing captured as a session', kit.captured === 0);
}
{ // discovery #7's stall at the email step: the submit fires and
  // the page never advances, never errors — a machinery refusal
  const kit = fakeKit({ snapshots: [emailStep] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn stalled email submit: parks with SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
  check('signIn stalled email submit: the message names the silent refusal', /never answered/.test(err?.message ?? ''));
  check('signIn stalled email submit: the submit fired exactly once', kit.submits === 1);
  check('signIn stalled email submit: nothing captured as a session', kit.captured === 0);
}
{ // the same silent stall one step later, at the password step
  const kit = fakeKit({ snapshots: [emailStep, passwordStepReady] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn stalled password submit: parks with SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
  check('signIn stalled password submit: the message names the silent refusal', /never answered/.test(err?.message ?? ''));
  check('signIn stalled password submit: nothing captured as a session', kit.captured === 0);
}
{ // happy path where the human check clears (a live sitting):
  // email -> password ready -> submit -> signed in
  const kit = fakeKit({ snapshots: [emailStep, passwordStepReady, passwordStepReady, passwordStepReady, signedIn] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn happy path: returns a web-session artifact', session?.artifact === 'web-session' && session?.provider === 'grok');
  check('signIn happy path: email and password both typed', kit.typed.some((t) => t.text === CREDS.username) && kit.typed.some((t) => t.text === CREDS.password));
  check('signIn happy path: both submits fired (email + password)', kit.submits === 2);
  check('signIn happy path: storage captured exactly once', kit.captured === 1);
}
{ // wrong password, judged after a cleared check
  const kit = fakeKit({ snapshots: [emailStep, passwordStepReady, passwordStepReady, passwordStepReady, wrongPassword] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn wrong password: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
  check('signIn wrong password: nothing captured as a session', kit.captured === 0);
}
{ // the wall standing at the login load
  const kit = fakeKit({ snapshots: [cfWall] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn bot wall at load: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
  check('signIn bot wall at load: nothing typed', kit.typed.length === 0);
}
{ // X fall after the email submit: named, never followed
  const kit = fakeKit({ snapshots: [emailStep, xFlow] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn X fall: SIGN_IN_X_ACCOUNT', err?.code === SIGN_IN_X_ACCOUNT);
  check('signIn X fall: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn X fall: nothing captured as a session', kit.captured === 0);
}
{ // social-only surface at load, X among the roads: named at once
  const kit = fakeKit({ snapshots: [socialOnlyX] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn social-only surface: SIGN_IN_X_ACCOUNT', err?.code === SIGN_IN_X_ACCOUNT);
  check('signIn social-only surface: nothing typed', kit.typed.length === 0);
}
{ // google fall after the email submit: named, never followed
  const kit = fakeKit({ snapshots: [emailStep, googleFlow] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn google fall: SIGN_IN_GOOGLE_ACCOUNT', err?.code === SIGN_IN_GOOGLE_ACCOUNT);
  check('signIn google fall: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
}
{ // create-account shape after the email submit: refuse, never type into it
  const kit = fakeKit({ snapshots: [emailStep, signupShape] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn signup shape: SIGN_IN_REFUSED', err?.code === SIGN_IN_REFUSED);
  check('signIn signup shape: password never typed', !kit.typed.some((t) => t.text === CREDS.password));
  check('signIn signup shape: nothing captured as a session', kit.captured === 0);
}
{ // verification demanded after the password submit
  const kit = fakeKit({ snapshots: [emailStep, passwordStepReady, passwordStepReady, passwordStepReady, verifyStep] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.signIn(CREDS, {}); } catch (e) { err = e; }
  check('signIn verification after password: SIGN_IN_CHALLENGE', err?.code === SIGN_IN_CHALLENGE);
}
{ // already signed in when grok.com opens
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  const session = await driver.signIn(CREDS, {});
  check('signIn already signed in: session captured without typing', session?.artifact === 'web-session' && kit.typed.length === 0 && kit.captured === 1);
}
{ // missing credentials
  const driver = createGrokDriver({ kit: fakeKit({}), timeouts: FAST });
  let err = null;
  try { await driver.signIn({ username: 'x@y.z' }, {}); } catch (e) { err = e; }
  check('signIn without a password: TypeError', err instanceof TypeError);
}

// ---- held-session behaviour ----
const GOOD_SESSION = { provider: 'grok', artifact: 'web-session', version: 1, storage: { version: 1, cookies: [{ name: 'sso', value: 'v', domain: '.grok.com', path: '/' }], localStorage: {}, sessionStorage: {} } };
{ // sessionAlive: signed-in page -> true; storage was restored first
  const kit = fakeKit({ snapshots: [signedIn] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  check('sessionAlive: live session is true', await driver.sessionAlive(GOOD_SESSION, {}) === true);
  check('sessionAlive: the stored storage was restored', kit.restored === GOOD_SESSION.storage);
}
{ // sessionAlive / answer: the guest shell is not a session
  const kit = fakeKit({ snapshots: [guestRoot] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  check('sessionAlive: guest shell means dead', await driver.sessionAlive(GOOD_SESSION, {}) === false);
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: guest shell throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: bounced to the login form -> SESSION_DEAD
  const kit = fakeKit({ snapshots: [emailStep] });
  const driver = createGrokDriver({ kit, timeouts: FAST });
  let err = null;
  try { await driver.answer(GOOD_SESSION, 'hello', {}); } catch (e) { err = e; }
  check('answer: dead session throws SESSION_DEAD', err?.code === SESSION_DEAD);
}
{ // answer: malformed session -> SESSION_DEAD before any launch
  const driver = createGrokDriver({ kit: fakeKit({}), timeouts: FAST });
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
  const driver = createGrokDriver({ kit, timeouts: FAST });
  const reply = await driver.answer(GOOD_SESSION, 'Say hello', {});
  check('answer: returns the settled reply text', reply === 'Hello there');
  check('answer: the prompt was typed', kit.typed.some((t) => t.text === 'Say hello'));
  check('answer: browser closed after the turn', kit.closed);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
