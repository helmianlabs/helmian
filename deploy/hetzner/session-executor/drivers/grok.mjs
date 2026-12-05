// Grok web-session driver — one-road connect, Bite 10 (2026-11-01).
//
// Implements the session-driver seam (session-driver.mjs) for
// Grok's consumer web app at grok.com, signed in with the account's
// OWN email + password in grok.com's own login form (OWNER
// CORRECTION, binding: grok.com on the owner's FREE Grok account in
// a browser — never X, never SuperGrok, never a CLI. The old
// run-grok.mjs road, which resolved a SuperGrok session from the
// PC runner vault and called the xAI API, is NOT the connect story
// in any form and is not touched by this driver.)
//
// The login flow's shape, proven live from this box on 2026-11-01
// (Bite 10 discovery drives #1–#4; see BITE10-STAGED.md):
//   - The login has TWO surfaces for the same form family, and
//     which one a given click lands on varies with the page's
//     hydration: "Sign in" on grok.com usually opens a MODAL over
//     the root (drives #1/#2), but the control is a link into
//     xAI's account host, and a click that lands before the app
//     hydrates navigates outright to accounts.x.ai/sign-in
//     (the first live proof run). accounts.x.ai is xAI's account
//     system FOR Grok — its page is titled "Sign In to Your Grok
//     Account" and reads "You are signing into Grok" — it is not
//     x.com, and the "Login with 𝕏" button on it is never clicked.
//     There, the email form hides behind a "Login with email"
//     button (a chooser: Login with Google / 𝕏 / Apple / GitHub /
//     email); the modal instead shows the email field directly.
//     The driver handles both surfaces: the chooser is its own
//     state ('email-road') and gets its own whole-label click.
//     The modal offers "Continue with Google / X / Apple /
//     GitHub", an "or", and an email field (type=email,
//     autocomplete=email) with an exact "Continue" submit. The
//     email road is the connect road on both surfaces; the social
//     buttons are never clicked (the whole-label picker is Bite
//     8's trap, designed out the same way).
//   - The email step does NOT judge the address: a nonexistent
//     address advances to the password step exactly like a real
//     one (drive #1). There is no email-step refusal to read.
//   - The two surfaces' email steps differ in their submit: the
//     modal's is "Continue"; the account host's is "Next"
//     (type=submit, enabled, no captcha on that step — drive #5).
//     And on the account-host surface FROM THIS BOX the submit
//     silently stalls: the click fires the app's own check call
//     (POST /api/auth/sso/check), Cloudflare refuses it (403 —
//     the same 403 the host's RSC/API layer returns throughout
//     the session while the pages themselves load 200), the app
//     swallows the failure, and the form simply never advances
//     and never errors (drives #6/#7: typed value present, click
//     fired, 14s of nothing). That stall — a submit the site
//     accepted and never answered — is a machinery refusal, the
//     Bite 8 family: the form phases below classify a deadline
//     stall after a fired submit as SIGN_IN_CHALLENGE naming it,
//     never as a credential judgment (the credentials were never
//     evaluated) and never as a success.
//   - The password step ("Log in with email — Enter your password
//     to log in.") carries ONE password field
//     (autocomplete=current-password), an "Email login code"
//     alternative the driver does not take, and an exact "Log in"
//     submit — AND a Cloudflare Turnstile human check: from THIS
//     box the check never issues its token to the headless
//     browser, the cf-turnstile-response stays empty, and the
//     "Log in" button stays DISABLED for as long as anyone watched
//     (13s+ after typing, drive #3). The submit therefore cannot
//     fire headlessly and THE CREDENTIALS ARE NEVER EVALUATED from
//     this box. The driver types the password, waits for the
//     submit to enable (in a live sitting the owner passes the
//     check and the same wait completes), and at the phase
//     deadline parks SIGN_IN_CHALLENGE naming the standing check.
//     It never clicks the captcha widget, never routes around the
//     disabled submit (no Enter, no requestSubmit past a disabled
//     button), and never loops — evasion is not a road.
//   - The guest shell is not a session: grok.com logged out
//     renders a WORKING composer AND "Sign in" / "Sign up"
//     controls (drive #2, stage 0). 'signed-in' therefore requires
//     the grok.com host + composer + NO sign-in CTA + no login
//     form fields — and during the modal phases the form fields
//     outrank the page behind them (the modal sits OVER the guest
//     shell, which keeps its composer and CTAs the whole time).
//   - Form states outrank the captcha MARKER: the password form
//     arrives with the Turnstile widget present, so hasCaptcha
//     alone never classifies a challenge — the standing-check
//     signal is the empty Turnstile response WITH the submit
//     still disabled (the Bite 9 rule, Grok's shape).
//   - The modal's email step carries "Don't have an account? Sign
//     up" copy, so bare sign-up text is NOT a signup form. The
//     signup fence is the create-account FORM shape: name fields,
//     a new-password field, or create-account copy arriving WITH
//     its password form (Bite 8's fence).
//
// Named roads the driver refuses to follow silently: a fall to
// x.com / twitter.com sign-in, or a login surface offering ONLY
// social roads with X among them, is SIGN_IN_X_ACCOUNT; a fall to
// accounts.google.com (or a social-only surface whose only named
// road is Google) is SIGN_IN_GOOGLE_ACCOUNT. Neither is followed,
// neither is reported as a success — the connect road is grok.com
// with the account's own email and password, and where that road
// does not exist the state is named, in the open.
//
// Account standing (plan B4, named, not softened): xAI currently
// refuses the owner's Grok acceptance at the API road
// (quota-class, "personal-team-blocked: spending-limit"). No
// connect road changes an account's standing with xAI; if a first
// real connect signs in and xAI still refuses the answering, that
// refusal is xAI's and is reported as-is.
//
// Honesty rules (the seam's contract): a sign-in that meets a
// check only the owner can pass parks (SIGN_IN_CHALLENGE);
// credentials the site actually judged and rejected throw
// SIGN_IN_REFUSED; a held session that no longer authenticates
// makes answer() throw SESSION_DEAD. The password is typed into
// the page and never logged, persisted, or returned — the
// storage state is the only artifact that leaves signIn().
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from '../session-driver.mjs';
import { defaultBrowserKit } from '../session-browser.mjs';
import { waitForStableText } from '../session-browser.mjs';

export const GROK_PROVIDER = 'grok';
export const SIGN_IN_REFUSED = 'SIGN_IN_REFUSED';
export const SIGN_IN_X_ACCOUNT = 'SIGN_IN_X_ACCOUNT';
export const SIGN_IN_GOOGLE_ACCOUNT = 'SIGN_IN_GOOGLE_ACCOUNT';
export const LOGIN_URL = 'https://grok.com/';
export const CHAT_URL = 'https://grok.com/';

const EMAIL_SELECTOR = 'input[type="email"], input[name="email"], input[autocomplete="email"], input[autocomplete="username"]';
const PASSWORD_SELECTOR = 'input[type="password"]';

const DEFAULT_TIMEOUTS = Object.freeze({
  loginLoadMs: 60_000, // the site's walls stand a long time from this box; patience, then an honest park
  afterEmailMs: 45_000,
  afterPasswordMs: 60_000, // the Turnstile wait is the long pole: in a live sitting the check can clear inside it
  sessionCheckMs: 25_000,
  composerMs: 20_000,
  replyMs: 150_000,
  pollMs: 1_000,
  stableMs: 2_500,
  actCooldownMs: 3_000, // phase-A clicks repeat at most this often (a mid-hydration click can be swallowed)
});

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// In-page snapshot of the page. Self-contained (puppeteer
// serializes it); every field is a plain fact about the DOM, no
// interpretation — interpretation lives in classifyGrokSnapshot.
function snapshotInPage() {
  const qs = (sel) => document.querySelector(sel);
  const qsa = (sel) => [...document.querySelectorAll(sel)];
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  // 2000 chars, not the family-standard 1500: grok.com's cookie
  // banner eats the first ~600 and the login modal's copy (where
  // the site's judgments render) lands at the end (discovery #2).
  const bodyText = (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 2000);
  const alert = qs('[role="alert"]');
  const pw = qs('input[type="password"]');
  const turnstile = qs('input[name="cf-turnstile-response"]');
  const submitCandidates = qsa('button').filter((b) => visible(b)
    && (/^(continue|log ?in|next)$/i.test((b.innerText ?? '').trim()) || b.type === 'submit'));
  const labelOf = (el) => (el.innerText ?? '').trim();
  return {
    url: location.href,
    host: location.hostname,
    path: location.pathname,
    title: document.title,
    bodyText,
    alertText: (alert?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
    hasEmail: visible(qs('input[type="email"], input[name="email"], input[autocomplete="email"], input[autocomplete="username"]')),
    hasPassword: visible(pw),
    hasNewPassword: Boolean(pw) && pw.getAttribute('autocomplete') === 'new-password',
    hasNameFields: visible(qs('input[name="firstName"], input[name="first_name"], input[name="lastName"], input[name="last_name"], input[autocomplete="given-name"], input[autocomplete="family-name"], input[name="name"]')),
    hasVerifyInput: visible(qs('input[autocomplete="one-time-code"], input[name*="code" i], input[inputmode="numeric"]')),
    // A captcha MARKER. Present alongside the usable password form
    // (the Turnstile widget) — alone it never classifies a
    // challenge; the standing check is turnstilePending +
    // submitDisabled below (discovery #3).
    hasCaptcha: Boolean(qs('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="captcha"], .cf-turnstile, #challenge-form, input[name="cf-turnstile-response"]')),
    turnstilePending: Boolean(turnstile) && !(turnstile.value ?? '').trim(),
    // The phase submit's gate: a candidate exists and EVERY
    // candidate is disabled. On the password step from this box
    // this stays true forever (the Turnstile never clears) — the
    // driver waits it out and parks; it never routes around it.
    submitDisabled: submitCandidates.length > 0 && submitCandidates.every((b) => b.disabled),
    hasComposer: visible(qs('[contenteditable="true"]')) || visible(qs('textarea')),
    // A visible "Sign in" / "Sign up" control is proof of the
    // ABSENCE of a session (Bites 7/8's guest-shell rule).
    hasSignInCTA: qsa('a, button').some((el) => visible(el) && /^sign ?(in|up)$/i.test(labelOf(el))),
    // The social roads, both label families (the modal's
    // "Continue with X" and the account host's "Login with 𝕏").
    hasXRoad: qsa('a, button').some((el) => visible(el) && /^(continue|log ?in) with (x|𝕏)$/i.test(labelOf(el))),
    hasGoogleRoad: qsa('a, button').some((el) => visible(el) && /^(continue|log ?in) with google$/i.test(labelOf(el))),
    // The account host's chooser hides the email form behind this
    // button (discovery #4) — its presence means the email road
    // EXISTS, one click away, so the surface is not social-only.
    hasEmailRoadButton: qsa('a, button').some((el) => visible(el) && /^(log ?in|sign ?in|continue) with email$/i.test(labelOf(el))),
  };
}

const CHALLENGE_TEXT = /verify you are human|checking your browser|performing security verification|verify your email|enter the (code|verification)/i;
// Only texts that are the site JUDGING the credentials or the
// address — a wall or a standing check is never a refusal. NOTE:
// xAI's exact wrong-password wording was never observed live from
// this box (the Turnstile gate prevented every submit, discovery
// #3); this set is the providers' shared judgment family,
// fixture-pinned, and the report says so in those words.
const ERROR_TEXT = /invalid (email|password|credentials)|invalid email or password|incorrect (password|credentials)|wrong (email|password|credentials)|that email address is invalid|invalid email address|account (does not exist|not found)|user not found|authentication failed/i;
// Create-account copy that, WITH a password form, is a signup —
// bare "sign up" text is deliberately absent: the email step's own
// "Don't have an account? Sign up" line carries it (discovery #2).
const CREATE_TEXT = /create your account|create an account/i;

export function snapshotChallenge(snap) {
  if (!snap) return false;
  if (snap.hasVerifyInput) return true;
  if (/just a moment/i.test(snap.title ?? '')) return true;
  return CHALLENGE_TEXT.test(snap.bodyText ?? '');
}

// The credential-judgment error, if the page carries one. Strictly
// the ERROR_TEXT set: a standing check must never be read as the
// site judging the credentials.
export function snapshotError(snap) {
  if (!snap) return null;
  const alert = (snap.alertText ?? '').trim();
  if (alert && ERROR_TEXT.test(alert)) return alert;
  const match = (snap.bodyText ?? '').match(ERROR_TEXT);
  return match ? match[0] : null;
}

// A form step's standing human check: the form is up, the
// Turnstile response is still empty, and the submit is still
// disabled (discovery #3's standing state at the password step
// from this box).
export function snapshotSubmitGated(snap) {
  if (!snap) return false;
  return Boolean((snap.hasPassword || snap.hasEmail) && snap.turnstilePending && snap.submitDisabled);
}

// Base page state. Form states deliberately outrank everything
// behind them: the login modal sits OVER the guest shell, which
// keeps its composer and sign-in CTAs through both form steps
// (discovery #2). The social-only surface is read only when NO
// form field exists — the email road's absence is what makes the
// offered roads the whole story.
export function classifyGrokSnapshot(snap) {
  if (!snap) return 'unknown';
  if (snap.host === 'x.com' || /(^|\.)x\.com$/.test(snap.host ?? '') || snap.host === 'twitter.com' || /(^|\.)twitter\.com$/.test(snap.host ?? '')) return 'x-flow';
  if (snap.host === 'accounts.google.com') return 'google-flow';
  // Signup shape, fenced the Bite 8 way: name fields, a
  // new-password field, or create copy arriving WITH its password
  // form. The driver never types into a signup form.
  if (snap.hasNameFields || snap.hasNewPassword) return 'signup-shape';
  if (snap.hasPassword && CREATE_TEXT.test(snap.bodyText ?? '')) return 'signup-shape';
  if (snap.hasPassword) return 'password-step';
  if (snap.hasEmail) return 'email-step';
  // The account host's chooser (discovery #4): no form yet, but
  // the email road is offered as its own button — a state the
  // driver acts on, NOT a social-only surface.
  if (snap.hasEmailRoadButton) return 'email-road';
  // No form at all and no email road, and the login surface
  // offers only social roads: the offered road IS the
  // classification.
  if ((snap.hasXRoad || snap.hasGoogleRoad) && /log ?in|continue with/i.test(snap.bodyText ?? '')) {
    return snap.hasXRoad ? 'x-flow' : 'google-flow';
  }
  if (snapshotChallenge(snap)) return 'challenge';
  if (snap.host === 'grok.com' && snap.hasComposer && snap.hasSignInCTA) return 'guest';
  // 'signed-in' is earned, never assumed: the grok.com host, the
  // composer rendered, AND no sign-in CTA anywhere.
  if (snap.host === 'grok.com' && snap.hasComposer && !snap.hasSignInCTA) return 'signed-in';
  return 'unknown';
}

// Verdict after the email submit. The email step does not judge
// the address (discovery #1: a nonexistent address advanced), so
// the healthy verdict is the password step; an error text after
// the submit is the site's judgment and IS read. 'challenge' is
// a CANDIDATE: the poll loop keeps waiting; only the phase
// deadline turns a standing candidate into a SIGN_IN_CHALLENGE.
export function verdictAfterEmail(snap) {
  const state = classifyGrokSnapshot(snap);
  if (state === 'password-step' || state === 'signed-in') return 'advance';
  if (state === 'signup-shape') return 'signup';
  if (state === 'x-flow') return 'x-account';
  if (state === 'google-flow') return 'google-account';
  const err = snapshotError(snap);
  if (err) return 'error';
  if (state === 'challenge' || snapshotChallenge(snap)) return 'challenge';
  // The submit cannot fire: a human check is standing in front
  // of the email step itself (a candidate — the deadline parks).
  if (state === 'email-step' && snapshotSubmitGated(snap)) return 'challenge';
  return 'wait';
}

export function verdictAfterPassword(snap) {
  const state = classifyGrokSnapshot(snap);
  if (state === 'signed-in') return 'signed-in';
  if (state === 'signup-shape') return 'signup';
  if (state === 'x-flow') return 'x-account';
  if (state === 'google-flow') return 'google-account';
  // Credentials were submitted and the site answered with its
  // signed-out shell or bounced back to the email step: the
  // sign-in did not take.
  if (state === 'guest' || state === 'email-step') return 'refused';
  const err = snapshotError(snap);
  if (err) return 'refused';
  if (state === 'challenge' || snapshotChallenge(snap)) return 'challenge';
  // The submit never fired: the human check is still standing in
  // front of it (discovery #3). A candidate — a live sitting can
  // clear it inside the phase; the deadline parks it.
  if (snapshotSubmitGated(snap)) return 'challenge';
  return 'wait';
}

// In-page: the current turn view — candidate assistant text blocks
// plus whether a generation is still running (a stop-labelled
// control). The settled-text rule is the seam's shared one
// (waitForStableText, session-browser.mjs — Bite 7's helper, hoisted in Bite 12).
// NOTE: these selectors were written against the pre-login /
// fixture DOM family — the signed-in chat DOM has never been
// driven (BITE10-STAGED §6).
function turnSnapshotInPage() {
  const qs = (sel) => [...document.querySelectorAll(sel)];
  const visible = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
  let blocks = qs('[data-testid="assistant-message"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('[data-message-author-role="assistant"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('.message-bubble').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('[class*="prose"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  const generating = qs('button').some((b) => visible(b) && (/stop/i.test(b.getAttribute('aria-label') ?? '') || /stop/i.test(b.getAttribute('data-testid') ?? '') || /^stop/i.test((b.innerText ?? '').trim())));
  return { text: blocks.length > 0 ? blocks[blocks.length - 1] : '', generating };
}

// In-page: focus Grok's composer. It is a contenteditable div in
// the current UI (a textarea fallback is kept) — focus + the
// driver's keyboard typing is what fills it.
function findComposerInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const candidates = [
    ...document.querySelectorAll('[contenteditable="true"]'),
    ...document.querySelectorAll('div.ProseMirror'),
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
  const send = buttons.find((b) => b.getAttribute('data-testid') === 'send-button' && !b.disabled)
    ?? buttons.find((b) => /send/i.test(b.getAttribute('aria-label') ?? '') && !b.disabled);
  if (send) { send.click(); return true; }
  return false;
}

// In-page: open the login modal from the guest shell — the whole
// label "Sign in", never "Sign up" (a signup is never started).
// The control is a link into the account host whose client-side
// handler usually turns the click into the modal; a click that
// lands before hydration navigates outright (the first proof
// run) — both outcomes are handled by the phase-A poll.
function clickSignInInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const target = [...document.querySelectorAll('a, button')].filter(visible)
    .find((el) => /^sign ?in$/i.test((el.innerText ?? '').trim()));
  if (target) { target.click(); return true; }
  return false;
}

// In-page: take the email road on the account host's chooser —
// the whole label "Login with email" (discovery #4), never a
// social button.
function clickEmailRoadInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const target = [...document.querySelectorAll('a, button')].filter(visible)
    .find((el) => /^(log ?in|sign ?in|continue) with email$/i.test((el.innerText ?? '').trim()));
  if (target) { target.click(); return true; }
  return false;
}

// In-page: the form's OWN submit. Bite 8's picker trap applies
// verbatim: a /continue/ prefix match clicks "Continue with X" —
// the picker matches the submit's WHOLE label ("Continue" /
// "Log in" / "Next" — the account host's email submit, drive #5)
// and its fallback can never land on a social button.
// And the picker NEVER routes around a disabled submit: when the
// whole-label submit exists but is disabled, that disabled state
// IS the site's human-check gate (discovery #3) — the function
// reports false and the driver waits for the gate or parks.
function clickSubmitInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const buttons = [...document.querySelectorAll('button')].filter(visible);
  const exact = buttons.find((b) => /^(continue|log ?in|next)$/i.test((b.innerText ?? '').trim()));
  if (exact) {
    if (exact.disabled) return false;
    exact.click();
    return true;
  }
  const submit = buttons.find((b) => b.type === 'submit' && !b.disabled && !/google|\bx\b|apple|github/i.test(b.innerText ?? ''));
  if (submit) { submit.click(); return true; }
  const form = document.querySelector('form');
  if (form) { form.requestSubmit(); return true; }
  return false;
}

export function createGrokDriver({ kit = defaultBrowserKit, chromeBin, timeouts = {} } = {}) {
  const cfg = { ...DEFAULT_TIMEOUTS, ...timeouts };

  async function snapshot(page) {
    return page.evaluate(snapshotInPage);
  }

  // Drives one form phase (email step / password step): clicks
  // the step's own submit ONCE the moment it is enabled, then
  // polls the phase's verdicts. Terminal verdicts return at
  // once; a 'challenge' verdict is a CANDIDATE until the
  // deadline (the wall may be a transient interstitial, and a
  // gated submit may still enable when a live sitting clears
  // its human check). Reports whether the submit ever fired,
  // so the caller can tell a silent stall (submit fired, the
  // site never answered — discovery #7) from a submit that
  // never became clickable. Never throws: the caller names
  // the outcome.
  async function runFormPhase(page, { stepState, verdictFn, timeoutMs, submitted: seeded = false }) {
    const deadline = Date.now() + timeoutMs;
    let lastSnap = null;
    let lastVerdict = 'wait';
    let submitted = seeded;
    while (Date.now() < deadline) {
      lastSnap = await snapshot(page).catch(() => lastSnap);
      if (lastSnap) {
        if (!submitted && classifyGrokSnapshot(lastSnap) === stepState && !lastSnap.submitDisabled) {
          submitted = await page.evaluate(clickSubmitInPage).catch(() => false);
          if (submitted) { await sleep(cfg.pollMs); continue; }
        }
        lastVerdict = verdictFn(lastSnap);
        if (lastVerdict !== 'wait' && lastVerdict !== 'challenge') return { verdict: lastVerdict, snap: lastSnap, submitted };
      }
      await sleep(cfg.pollMs);
    }
    return { verdict: lastVerdict, snap: lastSnap, submitted, timedOut: true };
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
    throw new Error(`grok sign-in: could not type into the ${label} field`);
  }

  function sessionFrom(state) {
    return { provider: GROK_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
  }

  async function signIn(credentials, ctx = {}) {
    const log = ctx.log ?? (() => {});
    if (!credentials?.username || !credentials?.password) throw new TypeError('grok signIn requires username + password');
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      log('grok sign-in: opening grok.com');
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      // Phase A: reach a form — or an already-signed-in page. Two
      // surfaces lead there (the header): the guest state gets a
      // click on its own "Sign in" control (which opens the modal
      // or navigates to the account host, hydration deciding),
      // and the account host's chooser gets a click on "Login
      // with email". Clicks repeat on a cooldown — a click that
      // lands mid-hydration can be swallowed — and the named
      // falls throw at once.
      let phaseA = null;
      {
        const deadline = Date.now() + cfg.loginLoadMs;
        let lastSnap = null;
        let lastState = 'unknown';
        let lastActAt = 0;
        while (Date.now() < deadline) {
          lastSnap = await snapshot(page).catch(() => lastSnap);
          lastState = classifyGrokSnapshot(lastSnap);
          if (lastState === 'email-step' || lastState === 'password-step' || lastState === 'signed-in') { phaseA = lastState; break; }
          if (lastState === 'x-flow') {
            throw coded(SIGN_IN_X_ACCOUNT, 'grok sign-in: the flow fell to X sign-in — the connect road is grok.com with the account\'s own email and password, and the X road is never followed silently');
          }
          if (lastState === 'google-flow') {
            throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'grok sign-in: the flow fell to Google sign-in — this account has no native email + password road into grok.com');
          }
          if ((lastState === 'guest' || lastState === 'email-road') && Date.now() - lastActAt >= cfg.actCooldownMs) {
            lastActAt = Date.now();
            const clicked = lastState === 'guest'
              ? await page.evaluate(clickSignInInPage).catch(() => false)
              : await page.evaluate(clickEmailRoadInPage).catch(() => false);
            log(`grok sign-in: ${lastState} — clicked its ${lastState === 'guest' ? 'Sign in control' : 'Login with email button'} (${clicked})`);
          }
          await sleep(cfg.pollMs);
        }
        if (!phaseA) {
          if (lastState === 'challenge' || snapshotChallenge(lastSnap)) {
            throw coded(SIGN_IN_CHALLENGE, 'grok login page load: a human check (bot wall / captcha / verification) is standing in the way');
          }
          throw new Error(`grok login page load: timed out waiting for the page (last state: ${lastState}, url: ${lastSnap?.url ?? 'unknown'})`);
        }
      }
      // A stored cookie can land an already-signed-in page — capture it.
      if (phaseA === 'signed-in') {
        const state = await kit.captureState(page);
        log('grok sign-in: already signed in — session captured');
        return sessionFrom(state);
      }
      // Phase B: email in, submit, read the verdict — unless the
      // flow opened directly on a password step. The email step
      // does not judge the address (discovery #1); the verdicts
      // that can end this phase are the named falls, a signup
      // route, a stated judgment, or a standing check.
      if (phaseA === 'email-step') {
        await typeInto(page, EMAIL_SELECTOR, credentials.username, 'email');
        // Fire the step's own submit right away (phase A just
        // classified this page as the email step; the picker can
        // only land on the form's whole-label submit), then let
        // the phase loop read the outcome — and re-click in-loop
        // if this first click was swallowed mid-hydration.
        const emailSubmitted = await page.evaluate(clickSubmitInPage).catch(() => false);
        const afterEmail = await runFormPhase(page, { stepState: 'email-step', verdictFn: verdictAfterEmail, timeoutMs: cfg.afterEmailMs, submitted: emailSubmitted });
        if (afterEmail.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'grok sign-in refused: this email routes to a create-account form — no Grok account exists for it (sign-in never fills a signup form)');
        }
        if (afterEmail.verdict === 'x-account') {
          throw coded(SIGN_IN_X_ACCOUNT, 'grok sign-in: the flow fell to X sign-in — the connect road is grok.com with the account\'s own email and password, and the X road is never followed silently');
        }
        if (afterEmail.verdict === 'google-account') {
          throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'grok sign-in: this account was created through Google sign-in and has no native email + password road into grok.com');
        }
        if (afterEmail.verdict === 'error') {
          throw coded(SIGN_IN_REFUSED, `grok sign-in refused at the email step: ${snapshotError(afterEmail.snap) ?? 'the page reported an error'}`);
        }
        if (afterEmail.verdict === 'challenge') {
          throw coded(SIGN_IN_CHALLENGE, 'grok email step: a human check (bot wall / captcha / verification) is standing in the way');
        }
        if (afterEmail.timedOut) {
          // The submit fired and the site never answered it —
          // discovery #7's standing state on the account-host
          // surface from this box: the app's own check call is
          // refused (403) and swallowed, and the form neither
          // advances nor errors. A machinery refusal, never a
          // credential judgment.
          if (afterEmail.submitted && classifyGrokSnapshot(afterEmail.snap) === 'email-step') {
            throw coded(SIGN_IN_CHALLENGE, 'grok email step: the submit fired and the site never answered it — its sign-in machinery is refusing this browser, and the credentials were never evaluated');
          }
          throw new Error(`grok email step: timed out waiting for the page (last state: ${classifyGrokSnapshot(afterEmail.snap)}, url: ${afterEmail.snap?.url ?? 'unknown'})`);
        }
      }
      // Phase C: the password step — the one gated submit in the
      // family. Type the password, then poll: the moment the
      // submit enables (the human check cleared — in a live
      // sitting the owner clears it), click it ONCE and read the
      // verdicts. If the deadline arrives with the check still
      // standing, park SIGN_IN_CHALLENGE: from this box that is
      // the proven standing state (discovery #3 — the Turnstile
      // never issued a token, the button never enabled, the
      // credentials were never evaluated).
      const prePassword = await snapshot(page).catch(() => null);
      if (classifyGrokSnapshot(prePassword) === 'password-step') {
        // A combined form (email + password on one step, a shape
        // some surfaces present) needs the email typed here too —
        // the password step reached from phase B has none.
        if (prePassword.hasEmail) await typeInto(page, EMAIL_SELECTOR, credentials.username, 'email');
        await typeInto(page, PASSWORD_SELECTOR, credentials.password, 'password');
        let submitted = false;
        let lastVerdict = 'wait';
        let lastSnap = null;
        const deadline = Date.now() + cfg.afterPasswordMs;
        while (Date.now() < deadline) {
          lastSnap = await snapshot(page).catch(() => lastSnap);
          if (lastSnap) {
            if (!submitted && classifyGrokSnapshot(lastSnap) === 'password-step' && !lastSnap.submitDisabled) {
              submitted = await page.evaluate(clickSubmitInPage).catch(() => false);
              log(`grok sign-in: the password submit enabled — clicked (${submitted})`);
              if (submitted) { await sleep(cfg.pollMs); continue; }
            }
            lastVerdict = verdictAfterPassword(lastSnap);
            if (submitted && lastVerdict !== 'wait' && lastVerdict !== 'challenge') break;
            if (!submitted && (lastVerdict === 'signed-in' || lastVerdict === 'signup' || lastVerdict === 'x-account' || lastVerdict === 'google-account')) break;
          }
          await sleep(cfg.pollMs);
        }
        const finalState = classifyGrokSnapshot(lastSnap);
        if (lastVerdict === 'refused') {
          throw coded(SIGN_IN_REFUSED, `grok sign-in refused at the password step: ${snapshotError(lastSnap) ?? 'the page reported an error'}`);
        }
        if (lastVerdict === 'signup' || finalState === 'signup-shape') {
          throw coded(SIGN_IN_REFUSED, 'grok sign-in refused: the flow fell back to a create-account form — no sign-in happened');
        }
        if (lastVerdict === 'x-account' || finalState === 'x-flow') {
          throw coded(SIGN_IN_X_ACCOUNT, 'grok sign-in: the flow fell to X sign-in — the connect road is grok.com with the account\'s own email and password, and the X road is never followed silently');
        }
        if (lastVerdict === 'google-account' || finalState === 'google-flow') {
          throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'grok sign-in: this account was created through Google sign-in and has no native email + password road into grok.com');
        }
        if (finalState !== 'signed-in') {
          if (!submitted && snapshotSubmitGated(lastSnap)) {
            throw coded(SIGN_IN_CHALLENGE, 'grok password step: the Log in button stayed disabled behind the site\'s human check (the Turnstile never cleared) — the credentials were never evaluated');
          }
          if (lastVerdict === 'challenge' || snapshotChallenge(lastSnap)) {
            throw coded(SIGN_IN_CHALLENGE, 'grok password step: a human check (bot wall / captcha / verification) is standing in the way');
          }
          if (!submitted) {
            throw coded(SIGN_IN_CHALLENGE, 'grok password step: the Log in button never became clickable — the credentials were never evaluated');
          }
          // The submit fired and the site never answered it —
          // discovery #7's silent stall, one step later. A
          // machinery refusal, not a credential judgment.
          if (finalState === 'password-step') {
            throw coded(SIGN_IN_CHALLENGE, 'grok password step: the Log in click fired and the site never answered it — its sign-in machinery is refusing this browser, and the credentials were never evaluated');
          }
          throw new Error(`grok password step: timed out waiting for the page (last state: ${finalState}, url: ${lastSnap?.url ?? 'unknown'})`);
        }
      }
      const state = await kit.captureState(page);
      log('grok sign-in: signed in — session captured');
      return sessionFrom(state);
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  function requireStorage(session) {
    if (!session || session.artifact !== 'web-session' || !session.storage || !Array.isArray(session.storage.cookies)) {
      throw coded(SESSION_DEAD, 'grok: the stored session is not a web-session artifact');
    }
    return session.storage;
  }

  // Opens Grok with the held session restored and waits to learn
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
        const state = classifyGrokSnapshot(lastSnap);
        if (state === 'signed-in') return { page, browser, state };
        if (state === 'guest' || state === 'email-step' || state === 'password-step' || state === 'x-flow' || state === 'google-flow') {
          await kit.close(browser).catch(() => {});
          return { page: null, browser: null, state: state === 'guest' ? 'guest' : 'login-form' };
        }
        await sleep(cfg.pollMs);
      }
      log(`grok session check: no signed-in state within ${cfg.sessionCheckMs}ms (last state: ${classifyGrokSnapshot(lastSnap)})`);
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
      throw coded(SESSION_DEAD, `grok: the held session does not authenticate (state: ${opened.state})`);
    }
    const { page, browser } = opened;
    try {
      // Find and focus the composer (grok.com's root is a fresh
      // chat for a signed-in session).
      const composerDeadline = Date.now() + cfg.composerMs;
      let composed = false;
      while (Date.now() < composerDeadline && !composed) {
        composed = await page.evaluate(findComposerInPage).catch(() => false);
        if (!composed) await sleep(cfg.pollMs);
      }
      if (!composed) {
        log('grok answer: no composer appeared on the signed-in page — nothing posted');
        return '';
      }
      await page.keyboard.type(String(prompt ?? ''), { delay: 5 });
      const sent = await page.evaluate(clickSendInPage).catch(() => false);
      if (!sent) await page.keyboard.press('Enter');
      const text = await waitForStableText(() => page.evaluate(turnSnapshotInPage), {
        timeoutMs: cfg.replyMs, stableMs: cfg.stableMs, intervalMs: cfg.pollMs,
      });
      if (!text) log('grok answer: the reply never settled — nothing posted');
      return text;
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  return Object.freeze({ provider: GROK_PROVIDER, signIn, answer, sessionAlive });
}
