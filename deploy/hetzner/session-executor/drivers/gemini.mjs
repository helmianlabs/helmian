// Gemini web-session driver — one-road connect, Bite 11
// (2026-11-02).
//
// Implements the session-driver seam (session-driver.mjs) for
// Gemini's consumer web app at gemini.google.com, signed in with
// the account inside a browser session (OWNER CORRECTION: the web
// app in a browser — NOT the Gemini CLI, NOT Antigravity as the
// seat's identity). The Antigravity road that answers for Gemini
// today is a DIFFERENT program (the live agent-worker shells to
// it); this driver never touches it, and per the plan's proof
// gate (§5 Bite 11) that road stands down only against a PROVEN
// web-session answer in #Team — never on this driver's say-so.
//
// THE KNOWN SHAPE (plan §4 / B5): Gemini has no sign-in form of
// its own. gemini.google.com's "Sign in" control hands off to
// Google sign-in (accounts.google.com), and Google's identifier +
// password steps ARE Gemini's sign-in form — there is no native
// Gemini password road apart from them. So this driver drives
// Google's own form with the credentials the connect step holds:
// the account email at the identifier step, the account password
// at the password step. That is the plan §4 road ("Google sign-in
// inside a browser session"), and it is the only road that exists.
// What the driver never does with the Google fall:
//   - never mistakes arriving at Google for a success — a session
//     exists only when the flow lands BACK on gemini.google.com
//     in the signed-in shape and the storage state is captured;
//   - never drives a Google surface that offers no email +
//     password step at all (an account-chooser-only page, a
//     passkey-only prompt): that fall throws its own named
//     classification, SIGN_IN_GOOGLE_ACCOUNT — the account's
//     Google road exists, but not in a shape the two connect
//     fields can drive — never a fake success.
//
// The login flow's shape, proven live from this box on
// 2026-11-02 (Bite 11 discovery drives; see BITE11-STAGED.md):
//   - gemini.google.com logged out redirects to /app and renders
//     a GUEST SHELL: a working composer AND "Sign in" controls,
//     "Hi, I'm Gemini. Where should we start?" — Bite 7's trap
//     verbatim: the composer proves nothing. 'signed-in' requires
//     the composer AND no "Sign in" control anywhere.
//   - HYDRATION FLICKER (drive #3 + the first live proof run):
//     the shell's markers do not arrive together — the composer
//     can be visible a beat before the header's "Sign in"
//     controls render, so a SINGLE frame can read composer +
//     no CTA on a page that is in fact the guest shell. The
//     first proof run captured exactly that frame and read it
//     as a session. The fence is therefore stability, not the
//     frame: both loops below require the signed-in shape on
//     TWO consecutive polls before anyone acts on it. A guest
//     shell always grows its CTA on the next poll; a real
//     signed-in page never does.
//   - Clicking "Sign in" navigates to Google's identifier step
//     (accounts.google.com/v3/signin/identifier, flowName
//     GlifWebSignIn): one "Email or phone" field (name=identifier)
//     and a whole-label "Next" submit, beside a "Create account"
//     link the picker never lands on. The identifier page carries
//     a passive captcha marker ALONGSIDE the usable form — form
//     states outrank challenge markers (the Bite 9 rule).
//   - From THIS box, Google refuses the browser itself at the
//     email submit: the flow lands on /v3/signin/rejected —
//     "Couldn't sign you in / This browser or app may not be
//     secure." The credentials are NEVER evaluated (a nonexistent
//     address was used; the judgment is about the browser, not
//     the account). That page is a machinery refusal, the Bite 8
//     family: it classifies as a challenge candidate and parks
//     SIGN_IN_CHALLENGE at the phase deadline naming the refusal
//     — never SIGN_IN_REFUSED (snapshotError's strict set
//     deliberately excludes it), never evaded, never retried in
//     a loop. Plan B5 named exactly this wall in advance.
//   - A real account's healthy road (fixture-pinned — no real
//     account exists for this bite): identifier → password step
//     → possibly a verification only the owner can pass (device
//     prompt, 2-Step, "verify it's you" — SIGN_IN_CHALLENGE, the
//     live-sitting first connect) → redirect back to
//     gemini.google.com signed in. A nonexistent address judged
//     on a browser Google accepts reads "Couldn't find your
//     Google Account" on the identifier step — a credential
//     judgment, SIGN_IN_REFUSED via the strict error set.
//
// Honesty rules (the seam's contract): a sign-in that meets a
// check only the owner can pass parks (SIGN_IN_CHALLENGE);
// credentials the site actually judged and rejected throw
// SIGN_IN_REFUSED; a held session that no longer authenticates
// makes answer() throw SESSION_DEAD. The password is typed into
// Google's page and never logged, persisted, or returned — the
// storage state is the only artifact that leaves signIn().
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from '../session-driver.mjs';
import { defaultBrowserKit } from '../session-browser.mjs';
import { waitForStableText } from '../session-browser.mjs';

export const GEMINI_PROVIDER = 'gemini';
export const SIGN_IN_REFUSED = 'SIGN_IN_REFUSED';
export const SIGN_IN_GOOGLE_ACCOUNT = 'SIGN_IN_GOOGLE_ACCOUNT';
export const HOME_URL = 'https://gemini.google.com/';
export const CHAT_URL = 'https://gemini.google.com/app';

// Google's identifier field is a text input named "identifier"
// (drive #1: id identifierId, autocomplete "username webauthn") —
// not a type=email field.
const EMAIL_SELECTOR = 'input[name="identifier"], input#identifierId, input[type="email"], input[autocomplete="username"], input[autocomplete="username webauthn"]';
const PASSWORD_SELECTOR = 'input[type="password"], input[name="Passwd"]';

const DEFAULT_TIMEOUTS = Object.freeze({
  loginLoadMs: 60_000, // Google's pages + a possible standing check: patience, then an honest park
  afterEmailMs: 60_000,
  afterPasswordMs: 60_000,
  sessionCheckMs: 25_000,
  composerMs: 20_000,
  replyMs: 150_000,
  pollMs: 1_000,
  stableMs: 2_500,
  actCooldownMs: 3_000,
});

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// In-page snapshot of the page (Gemini's guest/signed-in shell or
// Google's sign-in surfaces). Self-contained (puppeteer serializes
// it); every field is a plain fact about the DOM, no
// interpretation — interpretation lives in classifyGeminiSnapshot.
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
    hasEmail: visible(qs('input[name="identifier"], input#identifierId, input[type="email"], input[autocomplete="username"], input[autocomplete="username webauthn"]')),
    hasPassword: visible(qs('input[type="password"], input[name="Passwd"]')),
    hasNameFields: visible(qs('input[name="firstName"], input[name="first_name"], input[name="lastName"], input[name="last_name"], input[autocomplete="given-name"], input[autocomplete="family-name"]')),
    hasVerifyInput: visible(qs('input[autocomplete="one-time-code"], input[name="totpPin"], input[inputmode="numeric"]')),
    // Google's identifier page embeds a passive captcha marker
    // alongside its usable form (drive #2) — this marker alone
    // never outranks a form state; it counts only when no form is
    // present.
    hasCaptcha: Boolean(qs('iframe[src*="recaptcha"], iframe[src*="turnstile"], iframe[src*="hcaptcha"], iframe[src*="captcha"], .g-recaptcha, #captchaimg')),
    hasComposer: visible(qs('[contenteditable="true"]')) || visible(qs('textarea')),
    // A visible "Sign in" control is proof of the ABSENCE of a
    // session (Bites 7–10's guest-shell rule). Gemini's guest
    // shell carries three of them (drive #1).
    hasSignInCTA: [...document.querySelectorAll('a, button')].some((el) => visible(el) && /^sign ?in$/i.test((el.innerText ?? '').trim())),
    hasAccountButton: [...document.querySelectorAll('a, button')].some((el) => visible(el) && /^google account[: ]/i.test(el.getAttribute('aria-label') ?? '')),
  };
}

// Google's browser rejection: /v3/signin/rejected, "Couldn't sign
// you in — This browser or app may not be secure." Proven live
// from this box (drive #2). It is a judgment about the BROWSER —
// the credentials are never evaluated — so it is deliberately NOT
// in ERROR_TEXT and NOT a refusal: it is a machinery refusal that
// parks as a challenge.
export function snapshotRejected(snap) {
  if (!snap) return false;
  if (/\/signin\/rejected/.test(snap.path ?? '')) return true;
  if (/couldn'?t sign you in/i.test(snap.title ?? '')) return true;
  return /this browser or app may not be secure/i.test(snap.bodyText ?? '');
}

// Verification only the owner can pass: device prompts, 2-Step,
// "verify it's you". Never looped on, never evaded.
const CHALLENGE_TEXT = /verify it'?s you|couldn'?t verify|2-step verification|two-step verification|check your (phone|email)|enter the (code|verification code)|confirm it'?s you|verify your identity|unusual traffic|automated queries/i;
// Only texts that are Google JUDGING the credentials or the
// address — the browser rejection and the verification checks are
// never refusals.
const ERROR_TEXT = /couldn'?t find your google account|couldn'?t find an account|enter a valid email|wrong password|incorrect password|invalid (email|password|credentials)/i;
const CREATE_TEXT = /create your google account|create a google account/i;
const CHOOSER_TEXT = /choose an account/i;

export function snapshotChallenge(snap) {
  if (!snap) return false;
  if (snap.hasVerifyInput) return true;
  if (snapshotRejected(snap)) return true;
  return CHALLENGE_TEXT.test(snap.bodyText ?? '');
}

// The credential-judgment error, if the page carries one. Strictly
// the ERROR_TEXT set: Google's rejection of the browser must never
// be read as the site judging the credentials.
export function snapshotError(snap) {
  if (!snap) return null;
  const alert = (snap.alertText ?? '').trim();
  if (alert && ERROR_TEXT.test(alert)) return alert;
  const match = (snap.bodyText ?? '').match(ERROR_TEXT);
  return match ? match[0] : null;
}

// Base page state. Form states deliberately outrank challenge
// markers: Google's identifier form arrives WITH a passive
// captcha marker (drive #2), and the rejection page has no form
// fields at all — so if a state below 'challenge' is returned,
// the page can be acted on. 'signed-in' is earned, never assumed:
// the gemini.google.com host, the composer rendered, AND no
// "Sign in" control anywhere (the guest shell has the composer
// AND the controls — it is 'guest', never a session).
export function classifyGeminiSnapshot(snap) {
  if (!snap) return 'unknown';
  if (snapshotRejected(snap)) return 'rejected';
  // Signup shape, fenced the Bite 8 way: name fields, or the
  // create-account heading. The identifier page's plain "Create
  // account" LINK does not trip this — the fence needs the
  // account-creation form's own shape.
  if (snap.hasNameFields) return 'signup-shape';
  if (CREATE_TEXT.test(snap.bodyText ?? '') && (snap.hasEmail || snap.hasPassword)) return 'signup-shape';
  if (snap.hasPassword) return 'password-step';
  if (snap.hasEmail) return 'email-step';
  // A verification only the owner can pass outranks the Google
  // fallthrough below: Google's device-verification pages live on
  // accounts.google.com with no credential field at all, and they
  // are a park, not a named fall.
  if (snapshotChallenge(snap)) return 'challenge';
  // The Google fall with no credential step to drive: an account
  // chooser, a passkey-only prompt — named, never a fake success.
  if (snap.host === 'accounts.google.com' && CHOOSER_TEXT.test(snap.bodyText ?? '')) return 'google-account';
  if (snap.host === 'accounts.google.com') return 'google-account';
  if (snap.host === 'gemini.google.com' && snap.hasComposer && snap.hasSignInCTA) return 'guest';
  if (snap.host === 'gemini.google.com' && snap.hasComposer && !snap.hasSignInCTA) return 'signed-in';
  return 'unknown';
}

// Verdict after the email submit. 'challenge' is a CANDIDATE: the
// poll loop keeps waiting (a check can clear); only the phase
// deadline turns a standing candidate into a SIGN_IN_CHALLENGE
// throw. The rejection page classifies through 'challenge' — the
// caller names it precisely from the final snapshot.
export function verdictAfterEmail(snap) {
  const state = classifyGeminiSnapshot(snap);
  if (state === 'password-step' || state === 'signed-in') return 'advance';
  if (state === 'signup-shape') return 'signup';
  if (state === 'google-account') return 'google-account';
  const err = snapshotError(snap);
  if (err) return 'error';
  if (state === 'challenge' || state === 'rejected' || snapshotChallenge(snap)) return 'challenge';
  return 'wait';
}

export function verdictAfterPassword(snap) {
  const state = classifyGeminiSnapshot(snap);
  if (state === 'signed-in') return 'signed-in';
  if (state === 'signup-shape') return 'signup';
  if (state === 'google-account') return 'google-account';
  // Credentials were submitted and Google answered with the
  // identifier step or Gemini's signed-out shell: the sign-in
  // did not take.
  if (state === 'email-step' || state === 'guest') return 'refused';
  const err = snapshotError(snap);
  if (err) return 'refused';
  if (state === 'challenge' || state === 'rejected' || snapshotChallenge(snap)) return 'challenge';
  return 'wait';
}

// In-page: the current turn view — candidate assistant text
// blocks plus whether a generation is still running (Gemini's
// stop control). The settled-text rule is the seam's shared one
// (waitForStableText, session-browser.mjs — Bite 7's helper, hoisted in Bite 12).
// NOTE: these selectors are fixture-shaped from Gemini's known
// DOM family — the signed-in chat DOM has never been driven by
// this driver (see the staged inventory's UNVERIFIED list).
function turnSnapshotInPage() {
  const qs = (sel) => [...document.querySelectorAll(sel)];
  const visible = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
  let blocks = qs('.model-response-text').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('message-content').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('[data-response-index]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  const generating = qs('button').some((b) => visible(b) && /stop/i.test(b.getAttribute('aria-label') ?? ''));
  return { text: blocks.length > 0 ? blocks[blocks.length - 1] : '', generating };
}

// In-page: focus Gemini's composer. It is a contenteditable div
// (inside rich-textarea), not a textarea — focus + the driver's
// keyboard typing is what fills it.
function findComposerInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const candidates = [
    ...document.querySelectorAll('rich-textarea [contenteditable="true"]'),
    ...document.querySelectorAll('[contenteditable="true"]'),
    ...document.querySelectorAll('textarea'),
  ].filter(visible);
  if (candidates.length === 0) return false;
  const target = candidates[candidates.length - 1];
  target.click();
  target.focus();
  return true;
}

function clickSendInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const buttons = [...document.querySelectorAll('button')].filter(visible);
  const send = buttons.find((b) => /send/i.test(b.getAttribute('aria-label') ?? '') && !b.disabled);
  if (send) { send.click(); return true; }
  return false;
}

// In-page: open the sign-in door from the guest shell — the whole
// label "Sign in" (drive #1: the control is an anchor whose click
// navigates to Google's identifier step).
function clickSignInInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const target = [...document.querySelectorAll('a, button')].filter(visible)
    .find((el) => /^sign ?in$/i.test((el.innerText ?? '').trim()));
  if (target) { target.click(); return true; }
  return false;
}

// In-page: the form's OWN submit. Google's steps submit with the
// whole label "Next". Bite 8's picker trap applies: the picker
// matches the WHOLE label and its fallbacks can never land on
// "Create account", "Forgot email?", or any social control.
function clickSubmitInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const buttons = [...document.querySelectorAll('button')].filter(visible);
  const exact = buttons.find((b) => /^next$/i.test((b.innerText ?? '').trim()) && !b.disabled);
  if (exact) { exact.click(); return true; }
  const submit = buttons.find((b) => b.type === 'submit' && !b.disabled && !/create|forgot|google|apple/i.test(b.innerText ?? ''));
  if (submit) { submit.click(); return true; }
  const form = document.querySelector('form');
  if (form) { form.requestSubmit(); return true; }
  return false;
}

export function createGeminiDriver({ kit = defaultBrowserKit, chromeBin, timeouts = {} } = {}) {
  const cfg = { ...DEFAULT_TIMEOUTS, ...timeouts };

  async function snapshot(page) {
    return page.evaluate(snapshotInPage);
  }

  // Polls snapshots through a form phase. Terminal verdicts
  // return at once; a standing 'challenge' candidate at the
  // deadline returns as the verdict (the caller names it —
  // the rejection page and a verification step park with
  // different messages). Never throws: the caller decides.
  async function pollPhase(page, verdictFn, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastSnap = null;
    let lastVerdict = 'wait';
    while (Date.now() < deadline) {
      lastSnap = await snapshot(page).catch(() => lastSnap);
      if (lastSnap) {
        lastVerdict = verdictFn(lastSnap);
        if (lastVerdict !== 'wait' && lastVerdict !== 'challenge') return { verdict: lastVerdict, snap: lastSnap, timedOut: false };
      }
      await sleep(cfg.pollMs);
    }
    return { verdict: lastVerdict, snap: lastSnap, timedOut: true };
  }

  // The challenge throw for a standing candidate, named from the
  // final snapshot: Google's rejection of the browser itself is
  // a different fact from a verification only the owner can pass,
  // and the report must not blur them.
  function challengeError(snap, phaseLabel) {
    if (snapshotRejected(snap)) {
      return coded(SIGN_IN_CHALLENGE, `gemini ${phaseLabel}: Google refused this browser itself ("This browser or app may not be secure") — the sign-in machinery rejected the attempt before the credentials were ever evaluated`);
    }
    return coded(SIGN_IN_CHALLENGE, `gemini ${phaseLabel}: a human check only the owner can pass (device verification / 2-Step / captcha) is standing in the way`);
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
    throw new Error(`gemini sign-in: could not type into the ${label} field`);
  }

  async function submitForm(page, fieldSelector) {
    const clicked = await page.evaluate(clickSubmitInPage).catch(() => false);
    if (clicked) return;
    await page.focus(fieldSelector).catch(() => {});
    await page.keyboard.press('Enter');
  }

  function sessionFrom(state) {
    return { provider: GEMINI_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
  }

  async function signIn(credentials, ctx = {}) {
    const log = ctx.log ?? (() => {});
    if (!credentials?.username || !credentials?.password) throw new TypeError('gemini signIn requires username + password');
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      log('gemini sign-in: opening gemini.google.com');
      await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      // Phase A: reach Google's form — or an already-signed-in
      // page. The guest state gets a click on the site's own
      // "Sign in" control (clicks repeat on a cooldown — a click
      // that lands mid-hydration can be swallowed). The named
      // falls throw at once.
      let phaseA = null;
      {
        const deadline = Date.now() + cfg.loginLoadMs;
        let lastSnap = null;
        let lastState = 'unknown';
        let lastActAt = 0;
        let signedInStreak = 0;
        while (Date.now() < deadline) {
          lastSnap = await snapshot(page).catch(() => lastSnap);
          lastState = classifyGeminiSnapshot(lastSnap);
          // The hydration flicker (header): a lone signed-in
          // frame proves nothing — require two in a row.
          if (lastState === 'signed-in') {
            signedInStreak += 1;
            if (signedInStreak >= 2) { phaseA = 'signed-in'; break; }
            await sleep(cfg.pollMs);
            continue;
          }
          signedInStreak = 0;
          if (lastState === 'email-step' || lastState === 'password-step') { phaseA = lastState; break; }
          if (lastState === 'google-account') {
            throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'gemini sign-in: the flow fell to a Google surface with no email + password step to drive (an account chooser or a passkey-only prompt) — named, never followed silently and never a fake success');
          }
          if (lastState === 'signup-shape') {
            throw coded(SIGN_IN_REFUSED, 'gemini sign-in refused: the flow opened on a create-account form — sign-in never fills a signup form');
          }
          if (lastState === 'guest' && Date.now() - lastActAt >= cfg.actCooldownMs) {
            lastActAt = Date.now();
            const clicked = await page.evaluate(clickSignInInPage).catch(() => false);
            log(`gemini sign-in: guest shell — clicked its Sign in control (${clicked})`);
          }
          await sleep(cfg.pollMs);
        }
        if (!phaseA) {
          if (lastState === 'challenge' || lastState === 'rejected' || snapshotChallenge(lastSnap)) {
            throw challengeError(lastSnap, 'login page load');
          }
          throw new Error(`gemini login page load: timed out waiting for the page (last state: ${lastState}, url: ${lastSnap?.url ?? 'unknown'})`);
        }
      }
      // A stored cookie can land an already-signed-in page — capture it.
      if (phaseA === 'signed-in') {
        const state = await kit.captureState(page);
        log('gemini sign-in: already signed in — session captured');
        return sessionFrom(state);
      }
      // Phase B: the account email into Google's identifier step,
      // the step's own "Next" submit, then the verdict. The
      // identifier step CAN judge the address ("Couldn't find
      // your Google Account" — a refusal); from this box the
      // standing outcome is the browser rejection (drive #2),
      // which arrives as a challenge candidate and parks at the
      // deadline naming the refusal — credentials never judged.
      if (phaseA === 'email-step') {
        await typeInto(page, EMAIL_SELECTOR, credentials.username, 'email');
        await submitForm(page, EMAIL_SELECTOR);
        const afterEmail = await pollPhase(page, verdictAfterEmail, cfg.afterEmailMs);
        if (afterEmail.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'gemini sign-in refused: this email routes to a create-account form — no Google account exists for it (sign-in never fills a signup form)');
        }
        if (afterEmail.verdict === 'google-account') {
          throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'gemini sign-in: this account\'s Google road presents no email + password step for the connect fields to drive — named, never a fake success');
        }
        if (afterEmail.verdict === 'error') {
          throw coded(SIGN_IN_REFUSED, `gemini sign-in refused at the email step: ${snapshotError(afterEmail.snap) ?? 'the page reported an error'}`);
        }
        if (afterEmail.verdict === 'challenge') {
          throw challengeError(afterEmail.snap, 'email step');
        }
        if (afterEmail.timedOut) {
          throw new Error(`gemini email step: timed out waiting for the page (last state: ${classifyGeminiSnapshot(afterEmail.snap)}, url: ${afterEmail.snap?.url ?? 'unknown'})`);
        }
      }
      // Phase C: Google's password step — the supplied password
      // goes there (for Gemini, this step IS the sign-in form).
      // A verification demanded here (device prompt, 2-Step)
      // parks as a challenge: the owner's live sitting passes it
      // once and the session is captured behind it.
      const prePassword = await snapshot(page).catch(() => null);
      if (classifyGeminiSnapshot(prePassword) === 'password-step') {
        await typeInto(page, PASSWORD_SELECTOR, credentials.password, 'password');
        await submitForm(page, PASSWORD_SELECTOR);
        const afterPassword = await pollPhase(page, verdictAfterPassword, cfg.afterPasswordMs);
        if (afterPassword.verdict === 'refused') {
          throw coded(SIGN_IN_REFUSED, `gemini sign-in refused at the password step: ${snapshotError(afterPassword.snap) ?? 'the page reported an error'}`);
        }
        if (afterPassword.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'gemini sign-in refused: the flow fell back to a create-account form — no sign-in happened');
        }
        if (afterPassword.verdict === 'google-account') {
          throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'gemini sign-in: this account\'s Google road presents no email + password step for the connect fields to drive — named, never a fake success');
        }
        if (afterPassword.verdict === 'challenge') {
          throw challengeError(afterPassword.snap, 'password step');
        }
        if (afterPassword.verdict !== 'signed-in') {
          throw new Error(`gemini password step: timed out waiting for the page (last state: ${classifyGeminiSnapshot(afterPassword.snap)}, url: ${afterPassword.snap?.url ?? 'unknown'})`);
        }
      }
      const state = await kit.captureState(page);
      log('gemini sign-in: signed in — session captured');
      return sessionFrom(state);
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  function requireStorage(session) {
    if (!session || session.artifact !== 'web-session' || !session.storage || !Array.isArray(session.storage.cookies)) {
      throw coded(SESSION_DEAD, 'gemini: the stored session is not a web-session artifact');
    }
    return session.storage;
  }

  // Opens Gemini with the held session restored and waits to
  // learn whether it still authenticates. Returns
  // { page, browser, state }.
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
      let signedInStreak = 0;
      while (Date.now() < deadline) {
        lastSnap = await snapshot(page).catch(() => lastSnap);
        const state = classifyGeminiSnapshot(lastSnap);
        // The hydration flicker (header): a lone signed-in
        // frame proves nothing — require two in a row.
        if (state === 'signed-in') {
          signedInStreak += 1;
          if (signedInStreak >= 2) return { page, browser, state };
          await sleep(cfg.pollMs);
          continue;
        }
        signedInStreak = 0;
        if (state === 'guest' || state === 'email-step' || state === 'password-step') {
          await kit.close(browser).catch(() => {});
          return { page: null, browser: null, state: state === 'guest' ? 'guest' : 'login-form' };
        }
        await sleep(cfg.pollMs);
      }
      log(`gemini session check: no signed-in state within ${cfg.sessionCheckMs}ms (last state: ${classifyGeminiSnapshot(lastSnap)})`);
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
      throw coded(SESSION_DEAD, `gemini: the held session does not authenticate (state: ${opened.state})`);
    }
    const { page, browser } = opened;
    try {
      // Find and focus the composer (gemini.google.com/app is a
      // fresh chat for a signed-in session).
      const composerDeadline = Date.now() + cfg.composerMs;
      let composed = false;
      while (Date.now() < composerDeadline && !composed) {
        composed = await page.evaluate(findComposerInPage).catch(() => false);
        if (!composed) await sleep(cfg.pollMs);
      }
      if (!composed) {
        log('gemini answer: no composer appeared on the signed-in page — nothing posted');
        return '';
      }
      await page.keyboard.type(String(prompt ?? ''), { delay: 5 });
      const sent = await page.evaluate(clickSendInPage).catch(() => false);
      if (!sent) await page.keyboard.press('Enter');
      const text = await waitForStableText(() => page.evaluate(turnSnapshotInPage), {
        timeoutMs: cfg.replyMs, stableMs: cfg.stableMs, intervalMs: cfg.pollMs,
      });
      if (!text) log('gemini answer: the reply never settled — nothing posted');
      return text;
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  return Object.freeze({ provider: GEMINI_PROVIDER, signIn, answer, sessionAlive });
}
