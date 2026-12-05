// ChatGPT web-session driver — one-road connect, Bite 8 (2026-11-01).
//
// Implements the session-driver seam (session-driver.mjs) for
// ChatGPT's consumer web app at chatgpt.com, signed in with the
// account's email + password typed into OpenAI's OWN login form
// (OWNER CORRECTION: the web app in a browser — never the Codex CLI,
// never a device code, never an API key. The Codex device-code seat
// this replaces never proved it could answer; it stands down only
// after THIS driver proves with a real answer — not in this bite).
//
// The login flow's shape, proven live from this box on 2026-11-01
// (Bite 8 discovery drives; see BITE8-STAGED.md):
//   - chatgpt.com logged out is a GUEST SHELL with a working
//     composer AND "Log in" / "Sign up for free" buttons — a
//     composer is not proof of authentication (Bite 7's lesson, same
//     trap). 'signed-in' is earned: chat host + composer + NO
//     "Log in" button anywhere.
//   - The login form lives at chatgpt.com/auth/login: email-first —
//     one email input (type=email, name="username") + an exact
//     "Continue" submit, beside "Continue with Google / Apple /
//     phone" social buttons. The submit picker must match the whole
//     button text: discovery drive #1 clicked "Continue with
//     Google" by prefix accident and landed on a Cloudflare wall.
//   - From THIS box, the email Continue submit is refused by
//     OpenAI's sign-in machinery itself: the page stays on the email
//     step under a standing "We couldn't sign you in. Please try
//     again" banner (deterministic across two drives), and the
//     /oauth/authorize hop behind it stands on a Cloudflare
//     Turnstile "Just a moment..." wall. The credentials are never
//     evaluated — that is a bot-defense block, classified
//     SIGN_IN_CHALLENGE, never a credential refusal.
//   - An account with a native password gets a password step after
//     the email (on auth.openai.com). A nonexistent address routes
//     to a create-account shape on the healthy path — a refusal
//     (the account does not exist); the driver never types into a
//     signup form. An account born through Google sign-in has no
//     password step: the flow falls to Google (accounts.google.com
//     or a Google-only continuation) — its own classification,
//     SIGN_IN_GOOGLE_ACCOUNT, never a fake success. (Fixture-pinned;
//     the shape cannot be live-proven without a real Google-born
//     account, and no real account's address is ever used here.)
//
// Honesty rules (the seam's contract): a sign-in that meets a check
// only the owner can pass — or a bot wall that never lets the submit
// through — throws SIGN_IN_CHALLENGE; credentials the site actually
// judged and rejected throw SIGN_IN_REFUSED; a held session that no
// longer authenticates makes answer() throw SESSION_DEAD. The
// password is typed into the page and never logged, persisted, or
// returned — the storage state is the only artifact that leaves
// signIn(). Nothing in this driver tries to evade a bot check: a
// standing wall is parked on, in the open, at the phase deadline.
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from '../session-driver.mjs';
import { defaultBrowserKit } from '../session-browser.mjs';
import { waitForStableText } from '../session-browser.mjs';

export const OPENAI_PROVIDER = 'openai';
export const SIGN_IN_REFUSED = 'SIGN_IN_REFUSED';
export const SIGN_IN_GOOGLE_ACCOUNT = 'SIGN_IN_GOOGLE_ACCOUNT';
export const LOGIN_URL = 'https://chatgpt.com/auth/login';
export const CHAT_URL = 'https://chatgpt.com/';

const EMAIL_SELECTOR = 'input[type="email"], input[name="username"], input[autocomplete="email"], input[autocomplete="username"]';
const PASSWORD_SELECTOR = 'input[type="password"]';

const DEFAULT_TIMEOUTS = Object.freeze({
  loginLoadMs: 45_000, // login page load + any bot-wall interstitial resolving
  afterEmailMs: 60_000, // the authorize hop is walled from this box; patience, then an honest park
  afterPasswordMs: 60_000,
  sessionCheckMs: 25_000,
  composerMs: 20_000,
  replyMs: 150_000,
  pollMs: 1_000,
  stableMs: 2_500,
});

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// In-page snapshot of the auth/chat page. Self-contained (puppeteer
// serializes it); every field is a plain fact about the DOM, no
// interpretation — interpretation lives in classifyOpenAISnapshot.
function snapshotInPage() {
  const qs = (sel) => document.querySelector(sel);
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const bodyText = (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 1500);
  const alert = qs('[role="alert"]');
  return {
    url: location.href,
    host: location.hostname,
    path: location.pathname,
    title: document.title,
    bodyText,
    alertText: (alert?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
    hasEmail: visible(qs('input[type="email"], input[name="username"], input[autocomplete="email"], input[autocomplete="username"]')),
    hasPassword: visible(qs('input[type="password"]')),
    hasNameFields: visible(qs('input[name="firstName"], input[name="first_name"], input[name="lastName"], input[name="last_name"], input[autocomplete="given-name"], input[autocomplete="family-name"], input[name="name"]')),
    hasVerifyInput: visible(qs('input[autocomplete="one-time-code"], input[name*="code" i], input[inputmode="numeric"]')),
    // The cf-turnstile-response hidden input is how the authorize
    // wall presents (discovery drive #1) — no iframe ever appears.
    hasCaptcha: Boolean(qs('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="captcha"], .cf-turnstile, #challenge-form, input[name="cf-turnstile-response"]')),
    hasComposer: visible(qs('#prompt-textarea')) || visible(qs('textarea')) || visible(qs('[contenteditable="true"]')),
    // The signed-OUT shell of ChatGPT carries a composer too, next to
    // a "Log in" button — the button is proof of absence of a
    // session, exactly as Bite 7 found on Le Chat.
    hasSignInCTA: [...document.querySelectorAll('a, button')].some((el) => visible(el) && /^log ?in$/i.test((el.innerText ?? '').trim())),
    hasGoogleContinue: [...document.querySelectorAll('a, button')].some((el) => visible(el) && /^continue with google$/i.test((el.innerText ?? '').trim())),
  };
}

const CHALLENGE_TEXT = /verify you are human|checking your browser|performing security verification|verify your email|check your inbox|we sent (you )?(a|an) (email|code)|enter the (code|verification)/i;
// Only texts that are the site JUDGING the credentials — a generic
// "try again" banner is deliberately absent here; that is the
// blocked-machinery case below, not a refusal.
const ERROR_TEXT = /incorrect (password|credentials)|wrong (email|password|credentials)|invalid (password|credentials)|that email address is invalid|invalid email address|account (does not exist|not found)|user not found|authentication failed/i;
// The sign-in machinery refusing to process the submit at all
// (proven live from this box, twice): the credentials were never
// evaluated, so this is a bot-defense block, not a refusal.
const BLOCKED_TEXT = /couldn.t sign you in|we couldn.t sign you in|something went wrong.*try again|try again later/i;
const CREATE_TEXT = /create (a |your )?(password|account)|create your password/i;

export function snapshotChallenge(snap) {
  if (!snap) return false;
  if (snap.hasCaptcha || snap.hasVerifyInput) return true;
  if (/just a moment/i.test(snap.title ?? '')) return true;
  return CHALLENGE_TEXT.test(snap.bodyText ?? '');
}

// The credential-judgment error, if the page carries one. Strictly
// the ERROR_TEXT set: a standing blocked banner must never be read
// as the site judging the credentials.
export function snapshotError(snap) {
  if (!snap) return null;
  const alert = (snap.alertText ?? '').trim();
  if (alert && ERROR_TEXT.test(alert)) return alert;
  const match = (snap.bodyText ?? '').match(ERROR_TEXT);
  return match ? match[0] : null;
}

export function snapshotBlocked(snap) {
  if (!snap) return false;
  if (BLOCKED_TEXT.test(snap.alertText ?? '')) return true;
  return BLOCKED_TEXT.test(snap.bodyText ?? '');
}

// Base page state. Form states deliberately outrank challenge
// markers: a usable form with a passive bot widget is a form, and a
// bot-wall interstitial has no form fields at all — so if a state
// below 'challenge' is returned, the page can be acted on.
// 'signed-in' is earned, never assumed: the chat host, off the auth
// path, with the composer rendered AND no "Log in" button anywhere —
// the guest shell has the composer AND the button, and a page still
// loading has neither, so it stays 'unknown' and the poll waits.
export function classifyOpenAISnapshot(snap) {
  if (!snap) return 'unknown';
  if (snap.host === 'accounts.google.com') return 'google-flow';
  // Signup shape, carefully fenced: create-account copy alone proves
  // nothing (the guest shell's body says "create images"), so the
  // create text must arrive WITH the form that belongs to it — name
  // fields, a password field ("Create a password"), or the email
  // step under a create-account heading.
  if (snap.hasNameFields) return 'signup-shape';
  if (snap.hasPassword && CREATE_TEXT.test(snap.bodyText ?? '')) return 'signup-shape';
  if (snap.hasEmail && /create (your|an) account/i.test(snap.bodyText ?? '')) return 'signup-shape';
  if (snap.host === 'chatgpt.com' && snap.hasSignInCTA) return 'guest';
  if (snap.host === 'chatgpt.com' && !/^\/auth/.test(snap.path ?? '') && snap.hasComposer && !snap.hasEmail && !snap.hasPassword) return 'signed-in';
  if (snap.hasPassword) return 'password-step';
  if (snap.hasEmail) return 'email-step';
  if (snapshotChallenge(snap)) return 'challenge';
  return 'unknown';
}

// Verdict after the email submit. 'challenge' and 'blocked' are
// CANDIDATES: the poll loop keeps waiting (a bot-wall interstitial
// can resolve itself, a machinery refusal might clear); only the
// phase deadline turns a standing candidate into a
// SIGN_IN_CHALLENGE throw.
export function verdictAfterEmail(snap) {
  const state = classifyOpenAISnapshot(snap);
  if (state === 'password-step' || state === 'signed-in') return 'advance';
  if (state === 'signup-shape') return 'signup';
  if (state === 'google-flow') return 'google-account';
  const err = snapshotError(snap);
  if (err) return 'error';
  if (state === 'email-step' && snapshotBlocked(snap)) return 'blocked';
  if (state === 'challenge' || snapshotChallenge(snap)) return 'challenge';
  return 'wait';
}

export function verdictAfterPassword(snap) {
  const state = classifyOpenAISnapshot(snap);
  if (state === 'signed-in') return 'signed-in';
  if (state === 'signup-shape') return 'signup';
  if (state === 'google-flow') return 'google-account';
  // Credentials were submitted and the site answered with its
  // signed-out shell or bounced back to the login form: the
  // sign-in did not take.
  if (state === 'guest' || state === 'email-step') return 'refused';
  const err = snapshotError(snap);
  if (err) return 'refused';
  if (state === 'challenge' || snapshotChallenge(snap)) return 'challenge';
  return 'wait';
}

// In-page: the current turn view — candidate assistant text blocks
// plus whether a generation is still running (ChatGPT's stop
// button). The settled-text rule is the seam's shared one
// (waitForStableText, session-browser.mjs — Bite 7's helper, hoisted in Bite 12).
function turnSnapshotInPage() {
  const qs = (sel) => [...document.querySelectorAll(sel)];
  const visible = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
  let blocks = qs('[data-message-author-role="assistant"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('[class*="prose"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  const generating = qs('button').some((b) => visible(b) && (/stop/i.test(b.getAttribute('data-testid') ?? '') || /stop (generating|responding)/i.test(b.getAttribute('aria-label') ?? '') || /stop/i.test(b.getAttribute('aria-label') ?? '')));
  return { text: blocks.length > 0 ? blocks[blocks.length - 1] : '', generating };
}

// In-page: focus ChatGPT's composer. It is a contenteditable div
// (#prompt-textarea), not a textarea — focus + the driver's
// keyboard typing is what fills it.
function findComposerInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const candidates = [
    document.querySelector('#prompt-textarea'),
    ...document.querySelectorAll('[contenteditable="true"]'),
    ...document.querySelectorAll('textarea'),
  ].filter(visible);
  if (candidates.length === 0) return false;
  const target = candidates[0];
  target.click();
  target.focus();
  return true;
}

function clickSendInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const buttons = [...document.querySelectorAll('button')].filter(visible);
  const send = buttons.find((b) => b.getAttribute('data-testid') === 'send-button' && !b.disabled)
    ?? buttons.find((b) => /send prompt/i.test(b.getAttribute('aria-label') ?? '') && !b.disabled);
  if (send) { send.click(); return true; }
  return false;
}

// In-page: the form's OWN submit. Discovery drive #1's lesson:
// a /continue/ prefix match clicks "Continue with Google" — the
// picker must match the submit's WHOLE label ("Continue" / "Log
// in") and must never land on a social button.
function clickSubmitInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const buttons = [...document.querySelectorAll('button')].filter(visible);
  const exact = buttons.find((b) => /^(continue|log ?in|sign ?in)$/i.test((b.innerText ?? '').trim()) && !b.disabled);
  if (exact) { exact.click(); return true; }
  const submit = buttons.find((b) => b.type === 'submit' && !b.disabled && !/google|apple|phone|microsoft/i.test(b.innerText ?? ''));
  if (submit) { submit.click(); return true; }
  const form = document.querySelector('form');
  if (form) { form.requestSubmit(); return true; }
  return false;
}

export function createOpenAIDriver({ kit = defaultBrowserKit, chromeBin, timeouts = {} } = {}) {
  const cfg = { ...DEFAULT_TIMEOUTS, ...timeouts };

  async function snapshot(page) {
    return page.evaluate(snapshotInPage);
  }

  // Polls snapshots through a phase. Terminal verdicts return at
  // once; standing 'challenge' / 'blocked' candidates at the
  // deadline throw SIGN_IN_CHALLENGE (which one shaped the message);
  // any other standing state throws a plain timeout error the
  // executor parks on honestly.
  async function pollPhase(page, verdictFn, timeoutMs, phaseLabel, log) {
    const deadline = Date.now() + timeoutMs;
    let lastSnap = null;
    let lastVerdict = 'wait';
    while (Date.now() < deadline) {
      lastSnap = await snapshot(page).catch(() => lastSnap);
      if (lastSnap) {
        lastVerdict = verdictFn(lastSnap);
        if (lastVerdict !== 'wait' && lastVerdict !== 'challenge' && lastVerdict !== 'blocked') return { verdict: lastVerdict, snap: lastSnap };
      }
      await sleep(cfg.pollMs);
    }
    if (lastVerdict === 'challenge') {
      throw coded(SIGN_IN_CHALLENGE, `chatgpt ${phaseLabel}: a human check (captcha / verification) is standing in the way`);
    }
    if (lastVerdict === 'blocked') {
      throw coded(SIGN_IN_CHALLENGE, `chatgpt ${phaseLabel}: the site's sign-in machinery refused the submit from this browser ("We couldn't sign you in") — a bot-defense block; the credentials were never evaluated`);
    }
    throw new Error(`chatgpt ${phaseLabel}: timed out waiting for the page (last state: ${classifyOpenAISnapshot(lastSnap)}, url: ${lastSnap?.url ?? 'unknown'})`);
  }

  async function typeInto(page, selector, text, label) {
    try {
      await page.type(selector, text, { delay: 25 });
      return;
    } catch { /* fall through to focus + keyboard */ }
    try {
      await page.focus(selector);
      await page.keyboard.type(text, { delay: 25 });
      return;
    } catch { /* fall through to the honest failure */ }
    throw new Error(`chatgpt sign-in: could not type into the ${label} field`);
  }

  async function submitForm(page, fieldSelector) {
    const clicked = await page.evaluate(clickSubmitInPage).catch(() => false);
    if (clicked) return;
    await page.focus(fieldSelector).catch(() => {});
    await page.keyboard.press('Enter');
  }

  async function signIn(credentials, ctx = {}) {
    const log = ctx.log ?? (() => {});
    if (!credentials?.username || !credentials?.password) throw new TypeError('chatgpt signIn requires username + password');
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      log('chatgpt sign-in: opening the ChatGPT login');
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      // Phase A: reach the email step.
      const loginPhase = await pollPhase(page, (snap) => {
        const state = classifyOpenAISnapshot(snap);
        if (state === 'email-step' || state === 'password-step' || state === 'signed-in') return 'advance';
        if (state === 'google-flow') return 'google-account';
        if (snapshotChallenge(snap)) return 'challenge';
        return 'wait';
      }, cfg.loginLoadMs, 'login page load', log);
      // A stored cookie can land an already-signed-in page — capture it.
      if (classifyOpenAISnapshot(loginPhase.snap) === 'signed-in') {
        const state = await kit.captureState(page);
        log('chatgpt sign-in: already signed in — session captured');
        return { provider: OPENAI_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
      }
      if (loginPhase.verdict === 'google-account') {
        throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'chatgpt sign-in: this account was created through Google sign-in and has no password step — the native email + password road does not exist for it');
      }
      // Phase B: email in, submit, read the verdict — unless the
      // flow opened directly on the password step.
      if (classifyOpenAISnapshot(loginPhase.snap) === 'email-step') {
        await typeInto(page, EMAIL_SELECTOR, credentials.username, 'email');
        await submitForm(page, EMAIL_SELECTOR);
        const afterEmail = await pollPhase(page, verdictAfterEmail, cfg.afterEmailMs, 'email step', log);
        if (afterEmail.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'chatgpt sign-in refused: this email routes to a create-account form — no ChatGPT account exists for it (sign-in never fills a signup form)');
        }
        if (afterEmail.verdict === 'google-account') {
          throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'chatgpt sign-in: this account was created through Google sign-in and has no password step — the native email + password road does not exist for it');
        }
        if (afterEmail.verdict === 'error') {
          throw coded(SIGN_IN_REFUSED, `chatgpt sign-in refused at the email step: ${snapshotError(afterEmail.snap) ?? 'the page reported an error'}`);
        }
      }
      // Phase C: password in, submit, read the verdict.
      const prePassword = await snapshot(page).catch(() => null);
      if (classifyOpenAISnapshot(prePassword) === 'password-step') {
        await typeInto(page, PASSWORD_SELECTOR, credentials.password, 'password');
        await submitForm(page, PASSWORD_SELECTOR);
        const afterPassword = await pollPhase(page, verdictAfterPassword, cfg.afterPasswordMs, 'password step', log);
        if (afterPassword.verdict === 'refused') {
          throw coded(SIGN_IN_REFUSED, `chatgpt sign-in refused at the password step: ${snapshotError(afterPassword.snap) ?? 'the page reported an error'}`);
        }
        if (afterPassword.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'chatgpt sign-in refused: the flow fell back to a create-account form — no sign-in happened');
        }
        if (afterPassword.verdict === 'google-account') {
          throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'chatgpt sign-in: this account was created through Google sign-in and has no password step — the native email + password road does not exist for it');
        }
      }
      const state = await kit.captureState(page);
      log('chatgpt sign-in: signed in — session captured');
      return { provider: OPENAI_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  function requireStorage(session) {
    if (!session || session.artifact !== 'web-session' || !session.storage || !Array.isArray(session.storage.cookies)) {
      throw coded(SESSION_DEAD, 'chatgpt: the stored session is not a web-session artifact');
    }
    return session.storage;
  }

  // Opens ChatGPT with the held session restored and waits to learn
  // whether it still authenticates. Returns { page, browser, state }.
  async function openWithSession(session, ctx) {
    const log = ctx.log ?? (() => {});
    const storage = requireStorage(session);
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      await kit.restoreState(page, storage);
      await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      const deadline = Date.now() + cfg.sessionCheckMs;
      let lastSnap = null;
      while (Date.now() < deadline) {
        lastSnap = await snapshot(page).catch(() => lastSnap);
        const state = classifyOpenAISnapshot(lastSnap);
        if (state === 'signed-in') return { page, browser, state };
        if (state === 'email-step' || state === 'password-step' || state === 'guest') {
          await kit.close(browser).catch(() => {});
          return { page: null, browser: null, state: state === 'guest' ? 'guest' : 'login-form' };
        }
        await sleep(cfg.pollMs);
      }
      log(`chatgpt session check: no signed-in state within ${cfg.sessionCheckMs}ms (last state: ${classifyOpenAISnapshot(lastSnap)})`);
      await kit.close(browser).catch(() => {});
      return { page: null, browser: null, state: 'unproven' };
    } catch (err) {
      await kit.close(browser).catch(() => {});
      throw err;
    }
  }

  async function sessionAlive(session, ctx = {}) {
    try {
      const { state, browser } = await openWithSession(session, ctx);
      if (browser) await kit.close(browser).catch(() => {});
      return state === 'signed-in';
    } catch {
      return false;
    }
  }

  async function answer(session, prompt, ctx = {}) {
    const log = ctx.log ?? (() => {});
    const opened = await openWithSession(session, ctx);
    if (opened.state !== 'signed-in' || !opened.page) {
      throw coded(SESSION_DEAD, `chatgpt: the held session does not authenticate (state: ${opened.state})`);
    }
    const { page, browser } = opened;
    try {
      // Find and focus the composer (chatgpt.com's root is a fresh
      // chat for a signed-in session).
      const composerDeadline = Date.now() + cfg.composerMs;
      let composed = false;
      while (Date.now() < composerDeadline && !composed) {
        composed = await page.evaluate(findComposerInPage).catch(() => false);
        if (!composed) await sleep(cfg.pollMs);
      }
      if (!composed) {
        log('chatgpt answer: no composer appeared on the signed-in page — nothing posted');
        return '';
      }
      await page.keyboard.type(String(prompt ?? ''), { delay: 5 });
      const sent = await page.evaluate(clickSendInPage).catch(() => false);
      if (!sent) await page.keyboard.press('Enter');
      const text = await waitForStableText(() => page.evaluate(turnSnapshotInPage), {
        timeoutMs: cfg.replyMs, stableMs: cfg.stableMs, intervalMs: cfg.pollMs,
      });
      if (!text) log('chatgpt answer: the reply never settled — nothing posted');
      return text;
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  return Object.freeze({ provider: OPENAI_PROVIDER, signIn, answer, sessionAlive });
}
