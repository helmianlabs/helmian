// Claude web-session driver — one-road connect, Bite 9 (2026-11-01).
//
// Implements the session-driver seam (session-driver.mjs) for
// Claude's consumer web app at claude.ai, signed in through
// Anthropic's OWN login form (OWNER CORRECTION: the web app in a
// browser — never Claude Code, never any CLI, never an API key.
// The staged Claude CLI seat is the wrong road: Claude Code sign-in
// refuses the owner's free account outright, plan §2d / B3).
//
// THE KNOWN SHAPE (plan §4 / B3): claude.ai consumer sign-in has NO
// password step for most accounts. The login form offers "Continue
// with Google", "Continue with Apple", "Continue with SSO", and an
// email field with "Continue with email" — and the email road is a
// MAGIC LINK: Anthropic emails a sign-in link and the page waits.
// There is no password for the driver to type on that road, and the
// driver NEVER reads anyone's mailbox to fetch the link. A submitted
// email that lands on the sent-link page therefore parks with its
// own named classification, SIGN_IN_MAGIC_LINK — the seat waits for
// the owner's one human step (clicking the link in his own inbox),
// exactly the live-sitting first connect the plan designs for. The
// connect flow's two fields still hold the account's email +
// password: if a native password step ever appears (some accounts
// have one), the driver uses the supplied password there; if the
// flow falls to Google, that is SIGN_IN_GOOGLE_ACCOUNT (the plan §4
// Google-flow fallback), never a fake success.
//
// The login flow's shape, proven live from this box on 2026-11-01
// (Bite 9 discovery drives; see BITE9-STAGED.md):
//   - claude.ai logged out redirects to claude.ai/login — there is
//     no guest chat shell to mistake for a session on the root. The
//     login page carries the email form AND a passive hCaptcha
//     marker at once, so form states outrank challenge markers (the
//     Bites 7/8 rule) — a usable form with a bot widget is a form.
//   - From THIS box, Cloudflare's "Just a moment..." interstitial
//     stands in front of claude.ai much of the time: the first
//     drive's form loaded in seconds, later loads stood on the wall
//     past 75s, and the one completed email submit bounced to
//     /api/challenge_redirect with the wall still standing — the
//     credentials were never evaluated. A standing wall classifies
//     SIGN_IN_CHALLENGE at the phase deadline — parked on in the
//     open, never looped on, never evaded.
//   - The submit picker matches the whole label "Continue with
//     email": a prefix match would land on "Continue with Google"
//     (Bite 8's picker trap, same family).
//
// Honesty rules (the seam's contract): a sign-in that meets a check
// only the owner can pass — a bot wall, a verification step, the
// magic link itself — parks (SIGN_IN_CHALLENGE / SIGN_IN_MAGIC_LINK);
// credentials the site actually judged and rejected throw
// SIGN_IN_REFUSED; a held session that no longer authenticates
// makes answer() throw SESSION_DEAD. The password, when a password
// step exists, is typed into the page and never logged, persisted,
// or returned — the storage state is the only artifact that leaves
// signIn().
//
// PENDING SIGN-INS (the C1 fix, GEMINI-SHAPE-AUDIT 2026-11-02): the
// magic-link park used to be terminal — signIn threw, its finally
// closed the browser, and the waiting context was discarded, so a
// magic-link account could NEVER finish a first sign-in: the next
// establishment submitted the email again and minted a fresh link.
// Now, before the throw, signIn captures the waiting page's storage
// state and records a PENDING SIGN-IN (keyed by tenant + provider)
// in a small store beside the executor: { username, sentAt,
// linkExpiresAt, storage } — the persisted browser profile of the
// waiting context, pre-sign-in cookies only; the password is never
// part of it, and it is never mistaken for a session. The executor,
// at the start of its next establishment for this provider, calls
// the driver's completePendingSignIn() BEFORE any gated password
// resolve: it reopens a browser with the pending state restored,
// and if claude.ai now answers as signed-in (the owner clicked the
// link and Anthropic completed this browser context — whether it
// does is provable only at a real first connect), it captures the
// live session, clears the pending record, and returns the session
// for the executor to store through the normal path. If the session
// is not alive yet, the record stays and null comes back — nothing
// is re-sent, nothing is claimed. SIGN_IN_MAGIC_LINK stays the
// honest connect-time outcome of signIn() itself.
//
// PASSWORD-FREE ESTABLISHMENT (the Gemini shape, Troy's order
// 2026-11-02): a session established once on the box and kept —
// no password card at all. Claude's email road needs no password
// (the link IS the credential step), so two further entry points
// hang off the same pending machinery:
//   beginSignIn(email, ctx) — the email-only establishment start.
//     Submits the account email and, on the sent-link page,
//     records the pending sign-in exactly as signIn does — but
//     RETURNS the pending result instead of throwing, and never
//     asks for, holds, or resolves a password (the account may
//     have none). The executor-side trigger that calls it touches
//     no credential gate.
//   completePendingSignInWithLink(linkUrl, ctx) — completes a
//     pending sign-in by opening the emailed link INSIDE the
//     pending context: the pending storage is restored first
//     (exactly as completePendingSignIn restores it), the link is
//     opened in that browser, and the result is judged by the
//     same liveness test a held session gets. This is the shape
//     that completes even if Anthropic binds the session to the
//     browser that opens the link rather than to the context that
//     requested it. The driver still never reads anyone's mailbox:
//     the link is handed in by the operator, who fetched it. A
//     link that is not an https URL on claude.ai is refused
//     (PENDING_LINK_REFUSED), never opened.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from '../session-driver.mjs';
import { defaultBrowserKit } from '../session-browser.mjs';
import { waitForStableText } from '../session-browser.mjs';

export const CLAUDE_PROVIDER = 'claude';
export const SIGN_IN_REFUSED = 'SIGN_IN_REFUSED';
export const SIGN_IN_GOOGLE_ACCOUNT = 'SIGN_IN_GOOGLE_ACCOUNT';
export const SIGN_IN_MAGIC_LINK = 'SIGN_IN_MAGIC_LINK';
export const PENDING_LINK_REFUSED = 'PENDING_LINK_REFUSED';
export const LOGIN_URL = 'https://claude.ai/login';
export const CHAT_URL = 'https://claude.ai/';

const EMAIL_SELECTOR = 'input[type="email"], input[name="email"], input[autocomplete="email"], input[autocomplete="username"]';
const PASSWORD_SELECTOR = 'input[type="password"]';

const DEFAULT_TIMEOUTS = Object.freeze({
  loginLoadMs: 60_000, // the Cloudflare wall stands a long time from this box; patience, then an honest park
  afterEmailMs: 60_000,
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

// ---- pending sign-ins (C1) ----------------------------------------
// The link Anthropic emails expires in 10 minutes (fixture-pinned
// page text) — recorded on the pending record as information only;
// a completion pass tests liveness, never the link's own clock.
export const PENDING_LINK_TTL_MS = 10 * 60_000;
// A pending record older than this is dropped, clicked or not: a
// day is far beyond any honest completion window, and the record
// must not linger forever.
export const DEFAULT_PENDING_MAX_AGE_MS = 24 * 60 * 60_000;

function pendingKey(tenantId) {
  return `${String(tenantId ?? 'no-tenant')}::${CLAUDE_PROVIDER}`;
}

// Filesystem pending-sign-in store: one JSON file per tenant +
// provider (mode 0600 in a 0700 directory — the record carries the
// waiting context's storage state: pre-sign-in cookies, never a
// password, never a live session). Writes are temp-file + rename
// so a crash mid-write cannot tear the record. read/write/clear
// may be sync or async; the driver awaits all three.
export function createFilePendingStore(dir) {
  const fileFor = (key) => join(dir, `pending-${key.replace(/[^a-zA-Z0-9_-]+/g, '_')}.json`);
  return Object.freeze({
    read(key) {
      try {
        const parsed = JSON.parse(readFileSync(fileFor(key), 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch { return null; }
    },
    write(key, record) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${fileFor(key)}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
      renameSync(tmp, fileFor(key));
    },
    clear(key) {
      try { rmSync(fileFor(key), { force: true }); } catch { /* already gone */ }
    },
  });
}

// Where pending records live when no store is injected: a
// pending-signins directory beside the agent-worker tree (on the
// box: inside the session-executor install, next to its log and
// the worker's device-token file — alongside the session store's
// machinery, never inside it: a pending record is NOT a session
// and must never resolve as one). SESSION_EXECUTOR_PENDING_DIR
// overrides.
export function defaultPendingStore() {
  const dir = process.env.SESSION_EXECUTOR_PENDING_DIR
    ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'pending-signins');
  return createFilePendingStore(dir);
}

// In-page snapshot of the auth/chat page. Self-contained (puppeteer
// serializes it); every field is a plain fact about the DOM, no
// interpretation — interpretation lives in classifyClaudeSnapshot.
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
    hasEmail: visible(qs('input[type="email"], input[name="email"], input[autocomplete="email"], input[autocomplete="username"]')),
    hasPassword: visible(qs('input[type="password"]')),
    hasNameFields: visible(qs('input[name="firstName"], input[name="first_name"], input[name="lastName"], input[name="last_name"], input[autocomplete="given-name"], input[autocomplete="family-name"], input[name="name"]')),
    hasVerifyInput: visible(qs('input[autocomplete="one-time-code"], input[name*="code" i], input[inputmode="numeric"]')),
    // claude.ai's login form embeds hCaptcha — present ALONGSIDE a
    // usable form (Bite 9 drive #1), so this marker alone never
    // outranks a form state; it identifies the wall only when no
    // form is present (the "Just a moment..." interstitial carries
    // it too, plus the cf-turnstile-response input on the
    // challenge_redirect hop).
    hasCaptcha: Boolean(qs('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="captcha"], .cf-turnstile, #challenge-form, input[name="cf-turnstile-response"]')),
    hasComposer: visible(qs('[contenteditable="true"]')) || visible(qs('textarea')),
    // A visible "Log in" control is proof of the ABSENCE of a
    // session (Bites 7/8's guest-shell rule). On the login page
    // itself the marketing header carries one too — but the login
    // path never claims 'signed-in' below, so it cannot mislead.
    hasSignInCTA: [...document.querySelectorAll('a, button')].some((el) => visible(el) && /^log ?in$/i.test((el.innerText ?? '').trim())),
    hasGoogleContinue: [...document.querySelectorAll('a, button')].some((el) => visible(el) && /^continue with google$/i.test((el.innerText ?? '').trim())),
  };
}

// The sent-magic-link page: the HEALTHY outcome of Claude's email
// submit — Anthropic emails a sign-in link and the page waits. This
// is deliberately NOT in CHALLENGE_TEXT: for Claude the inbox step
// is the road itself, with its own classification.
const MAGIC_LINK_TEXT = /check your inbox|we('ve| have) sent|sent (you )?(a|an) (magic |login |sign-in )?link|click the link|open the link|sign-in link|login link/i;
const CHALLENGE_TEXT = /verify you are human|checking your browser|performing security verification|verify your email|enter the (code|verification)/i;
// Only texts that are the site JUDGING the credentials or the
// address — a wall or a sent link is never a refusal.
const ERROR_TEXT = /invalid (email|password|credentials)|incorrect (password|credentials)|wrong (email|password|credentials)|that email address is invalid|invalid email address|account (does not exist|not found)|user not found|authentication failed/i;
const CREATE_TEXT = /create (a |your )?(password|account)|create your password/i;

export function snapshotChallenge(snap) {
  if (!snap) return false;
  if (snap.hasCaptcha || snap.hasVerifyInput) return true;
  if (/just a moment/i.test(snap.title ?? '')) return true;
  return CHALLENGE_TEXT.test(snap.bodyText ?? '');
}

// The credential-judgment error, if the page carries one. Strictly
// the ERROR_TEXT set: a standing wall must never be read as the
// site judging the credentials.
export function snapshotError(snap) {
  if (!snap) return null;
  const alert = (snap.alertText ?? '').trim();
  if (alert && ERROR_TEXT.test(alert)) return alert;
  const match = (snap.bodyText ?? '').match(ERROR_TEXT);
  return match ? match[0] : null;
}

export function snapshotMagicLink(snap) {
  if (!snap) return false;
  if (snap.hasPassword || snap.hasComposer) return false;
  return MAGIC_LINK_TEXT.test(snap.bodyText ?? '');
}

// Base page state. Form states deliberately outrank challenge
// markers: the login form arrives WITH a passive hCaptcha widget
// (drive #1), and a bot-wall interstitial has no form fields at
// all — so if a state below 'challenge' is returned, the page can
// be acted on. 'magic-link' outranks 'challenge' for the same
// reason: the sent-link page is the email road's destination, not
// an interruption of it. 'signed-in' is earned, never assumed: the
// claude.ai host, off the login path, with the composer rendered
// AND no "Log in" control anywhere.
export function classifyClaudeSnapshot(snap) {
  if (!snap) return 'unknown';
  if (snap.host === 'accounts.google.com') return 'google-flow';
  // Signup shape, fenced the Bite 8 way: name fields, or create
  // copy arriving WITH its password form. The driver never types
  // into a signup form.
  if (snap.hasNameFields) return 'signup-shape';
  if (snap.hasPassword && CREATE_TEXT.test(snap.bodyText ?? '')) return 'signup-shape';
  if (snapshotMagicLink(snap)) return 'magic-link';
  if (snap.host === 'claude.ai' && snap.hasComposer && snap.hasSignInCTA) return 'guest';
  if (snap.host === 'claude.ai' && !/^\/login/.test(snap.path ?? '') && snap.hasComposer && !snap.hasEmail && !snap.hasPassword) return 'signed-in';
  if (snap.hasPassword) return 'password-step';
  if (snap.hasEmail) return 'email-step';
  if (snapshotChallenge(snap)) return 'challenge';
  return 'unknown';
}

// Verdict after the email submit. 'challenge' is a CANDIDATE: the
// poll loop keeps waiting (a bot-wall interstitial can resolve
// itself); only the phase deadline turns a standing candidate into
// a SIGN_IN_CHALLENGE throw. 'magic-link' is terminal the moment it
// is seen — the link is sent; nothing here can or should follow it.
export function verdictAfterEmail(snap) {
  const state = classifyClaudeSnapshot(snap);
  if (state === 'password-step' || state === 'signed-in') return 'advance';
  if (state === 'magic-link') return 'magic-link';
  if (state === 'signup-shape') return 'signup';
  if (state === 'google-flow') return 'google-account';
  const err = snapshotError(snap);
  if (err) return 'error';
  if (state === 'challenge' || snapshotChallenge(snap)) return 'challenge';
  return 'wait';
}

export function verdictAfterPassword(snap) {
  const state = classifyClaudeSnapshot(snap);
  if (state === 'signed-in') return 'signed-in';
  if (state === 'signup-shape') return 'signup';
  if (state === 'google-flow') return 'google-account';
  // An emailed-link step demanded AFTER a password is an owner
  // step, not the email road's destination — a challenge here.
  if (state === 'magic-link') return 'challenge';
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
// plus whether a generation is still running (Claude's stop
// control). The settled-text rule is the seam's shared one
// (waitForStableText, session-browser.mjs — Bite 7's helper, hoisted in Bite 12).
function turnSnapshotInPage() {
  const qs = (sel) => [...document.querySelectorAll(sel)];
  const visible = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
  let blocks = qs('[data-testid="assistant-message"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('.font-claude-response').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('[class*="prose"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  const generating = qs('button').some((b) => visible(b) && (/stop/i.test(b.getAttribute('data-testid') ?? '') || /stop/i.test(b.getAttribute('aria-label') ?? '')));
  return { text: blocks.length > 0 ? blocks[blocks.length - 1] : '', generating };
}

// In-page: focus Claude's composer. It is a contenteditable
// (ProseMirror) div, not a textarea — focus + the driver's
// keyboard typing is what fills it.
function findComposerInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const candidates = [
    ...document.querySelectorAll('[contenteditable="true"]'),
    ...document.querySelectorAll('div.ProseMirror'),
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
  const send = buttons.find((b) => /send/i.test(b.getAttribute('aria-label') ?? '') && !b.disabled);
  if (send) { send.click(); return true; }
  return false;
}

// In-page: the form's OWN submit. Bite 8's picker trap applies
// verbatim: a /continue/ prefix match clicks "Continue with
// Google" — the picker matches the submit's WHOLE label
// ("Continue with email" / "Continue") and its fallback can never
// land on a social or SSO button.
function clickSubmitInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const buttons = [...document.querySelectorAll('button')].filter(visible);
  const exact = buttons.find((b) => /^(continue with email|continue|log ?in|sign ?in)$/i.test((b.innerText ?? '').trim()) && !b.disabled);
  if (exact) { exact.click(); return true; }
  const submit = buttons.find((b) => b.type === 'submit' && !b.disabled && !/google|apple|sso|microsoft/i.test(b.innerText ?? ''));
  if (submit) { submit.click(); return true; }
  const form = document.querySelector('form');
  if (form) { form.requestSubmit(); return true; }
  return false;
}

export function createClaudeDriver({ kit = defaultBrowserKit, chromeBin, timeouts = {}, pendingStore = null, pendingMaxAgeMs = DEFAULT_PENDING_MAX_AGE_MS } = {}) {
  const cfg = { ...DEFAULT_TIMEOUTS, ...timeouts };
  const pending = pendingStore ?? defaultPendingStore();

  async function snapshot(page) {
    return page.evaluate(snapshotInPage);
  }

  // Polls snapshots through a phase. Terminal verdicts return at
  // once; a standing 'challenge' candidate at the deadline throws
  // SIGN_IN_CHALLENGE; any other standing state throws a plain
  // timeout error the executor parks on honestly.
  async function pollPhase(page, verdictFn, timeoutMs, phaseLabel, log) {
    const deadline = Date.now() + timeoutMs;
    let lastSnap = null;
    let lastVerdict = 'wait';
    while (Date.now() < deadline) {
      lastSnap = await snapshot(page).catch(() => lastSnap);
      if (lastSnap) {
        lastVerdict = verdictFn(lastSnap);
        if (lastVerdict !== 'wait' && lastVerdict !== 'challenge') return { verdict: lastVerdict, snap: lastSnap };
      }
      await sleep(cfg.pollMs);
    }
    if (lastVerdict === 'challenge') {
      throw coded(SIGN_IN_CHALLENGE, `claude ${phaseLabel}: a human check (bot wall / captcha / verification) is standing in the way`);
    }
    throw new Error(`claude ${phaseLabel}: timed out waiting for the page (last state: ${classifyClaudeSnapshot(lastSnap)}, url: ${lastSnap?.url ?? 'unknown'})`);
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
    throw new Error(`claude sign-in: could not type into the ${label} field`);
  }

  async function submitForm(page, fieldSelector) {
    const clicked = await page.evaluate(clickSubmitInPage).catch(() => false);
    if (clicked) return;
    await page.focus(fieldSelector).catch(() => {});
    await page.keyboard.press('Enter');
  }

  // Records the waiting context of a just-sent magic link so a
  // later establishment can complete it (the header's C1 note).
  // Best-effort by design: a failed capture or write never changes
  // the honest SIGN_IN_MAGIC_LINK outcome — it only means the next
  // establishment falls back to a fresh email submit, the pre-C1
  // behaviour. The record holds the account email and the waiting
  // page's storage state — never the password. Returns the written
  // record, or null when the capture/write failed (the email-only
  // start reports that honestly as recorded: false).
  async function recordPendingSignIn(page, credentials, ctx, log) {
    try {
      const storage = await kit.captureState(page);
      const sentAt = Date.now();
      const record = {
        provider: CLAUDE_PROVIDER,
        tenantId: ctx.tenantId ?? null,
        username: credentials.username,
        sentAt: new Date(sentAt).toISOString(),
        linkExpiresAt: new Date(sentAt + PENDING_LINK_TTL_MS).toISOString(),
        storage,
      };
      await pending.write(pendingKey(ctx.tenantId), record);
      log('claude sign-in: magic link sent — pending sign-in recorded for a later completion pass');
      return record;
    } catch (err) {
      log(`claude sign-in: could not record the pending sign-in (${err?.message ?? err}) — the park stands; completion will not be possible for this link`);
      return null;
    }
  }

  async function signIn(credentials, ctx = {}) {
    const log = ctx.log ?? (() => {});
    if (!credentials?.username || !credentials?.password) throw new TypeError('claude signIn requires username + password');
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      log('claude sign-in: opening the Claude login');
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      // Phase A: reach the email step.
      const loginPhase = await pollPhase(page, (snap) => {
        const state = classifyClaudeSnapshot(snap);
        if (state === 'email-step' || state === 'password-step' || state === 'signed-in') return 'advance';
        if (state === 'google-flow') return 'google-account';
        if (snapshotChallenge(snap)) return 'challenge';
        return 'wait';
      }, cfg.loginLoadMs, 'login page load', log);
      // A stored cookie can land an already-signed-in page — capture it.
      if (classifyClaudeSnapshot(loginPhase.snap) === 'signed-in') {
        const state = await kit.captureState(page);
        log('claude sign-in: already signed in — session captured');
        return { provider: CLAUDE_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
      }
      if (loginPhase.verdict === 'google-account') {
        throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'claude sign-in: this account was created through Google sign-in and has no password step — the native email + password road does not exist for it');
      }
      // Phase B: email in, submit, read the verdict — unless the
      // flow opened directly on a password step. On Claude the
      // expected healthy outcome is the magic-link park.
      if (classifyClaudeSnapshot(loginPhase.snap) === 'email-step') {
        await typeInto(page, EMAIL_SELECTOR, credentials.username, 'email');
        await submitForm(page, EMAIL_SELECTOR);
        const afterEmail = await pollPhase(page, verdictAfterEmail, cfg.afterEmailMs, 'email step', log);
        if (afterEmail.verdict === 'magic-link') {
          // C1: record the waiting context BEFORE the throw — the
          // finally below closes this browser, and without the
          // record the park is terminal (see the header note).
          await recordPendingSignIn(page, credentials, ctx, log);
          throw coded(SIGN_IN_MAGIC_LINK, 'claude sign-in: Anthropic emailed a sign-in link and the page is waiting — the seat parks for the owner to click the link in his own inbox (the driver never reads anyone\'s mailbox)');
        }
        if (afterEmail.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'claude sign-in refused: this email routes to a create-account form — no Claude account exists for it (sign-in never fills a signup form)');
        }
        if (afterEmail.verdict === 'google-account') {
          throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'claude sign-in: this account was created through Google sign-in and has no password step — the native email + password road does not exist for it');
        }
        if (afterEmail.verdict === 'error') {
          throw coded(SIGN_IN_REFUSED, `claude sign-in refused at the email step: ${snapshotError(afterEmail.snap) ?? 'the page reported an error'}`);
        }
      }
      // Phase C: a native password step, where an account has one:
      // the supplied password goes there.
      const prePassword = await snapshot(page).catch(() => null);
      if (classifyClaudeSnapshot(prePassword) === 'password-step') {
        await typeInto(page, PASSWORD_SELECTOR, credentials.password, 'password');
        await submitForm(page, PASSWORD_SELECTOR);
        const afterPassword = await pollPhase(page, verdictAfterPassword, cfg.afterPasswordMs, 'password step', log);
        if (afterPassword.verdict === 'refused') {
          throw coded(SIGN_IN_REFUSED, `claude sign-in refused at the password step: ${snapshotError(afterPassword.snap) ?? 'the page reported an error'}`);
        }
        if (afterPassword.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'claude sign-in refused: the flow fell back to a create-account form — no sign-in happened');
        }
        if (afterPassword.verdict === 'google-account') {
          throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'claude sign-in: this account was created through Google sign-in and has no password step — the native email + password road does not exist for it');
        }
      }
      const state = await kit.captureState(page);
      log('claude sign-in: signed in — session captured');
      return { provider: CLAUDE_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  function requireStorage(session) {
    if (!session || session.artifact !== 'web-session' || !session.storage || !Array.isArray(session.storage.cookies)) {
      throw coded(SESSION_DEAD, 'claude: the stored session is not a web-session artifact');
    }
    return session.storage;
  }

  // THE liveness judgement every Claude session path shares:
  // polls an already-open page until it classifies 'signed-in',
  // shows a terminal signed-out state (the login form, or the
  // guest shell), or the check deadline passes ('unproven').
  // Returns 'signed-in' | 'login-form' | 'guest' | 'unproven'.
  async function pollForSignedIn(page, log) {
    const deadline = Date.now() + cfg.sessionCheckMs;
    let lastSnap = null;
    while (Date.now() < deadline) {
      lastSnap = await snapshot(page).catch(() => lastSnap);
      const state = classifyClaudeSnapshot(lastSnap);
      if (state === 'signed-in') return 'signed-in';
      if (state === 'email-step' || state === 'password-step') return 'login-form';
      if (state === 'guest') return 'guest';
      await sleep(cfg.pollMs);
    }
    log(`claude session check: no signed-in state within ${cfg.sessionCheckMs}ms (last state: ${classifyClaudeSnapshot(lastSnap)})`);
    return 'unproven';
  }

  // Opens Claude with the held session restored and waits to learn
  // whether it still authenticates. Returns { page, browser, state }.
  async function openWithSession(session, ctx) {
    const log = ctx.log ?? (() => {});
    const storage = requireStorage(session);
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      await kit.restoreState(page, storage);
      await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      const state = await pollForSignedIn(page, log);
      if (state === 'signed-in') return { page, browser, state };
      await kit.close(browser).catch(() => {});
      return { page: null, browser: null, state };
    } catch (err) {
      await kit.close(browser).catch(() => {});
      throw err;
    }
  }

  // Loads the tenant's pending sign-in record for a completion
  // pass — shared by both completion entry points so the record
  // rules live in exactly one place. Returns { key, record } for a
  // resumable record, else null: no record at all (nothing logged —
  // the common, uninteresting case), a stale record (cleared: a
  // day is beyond any honest completion window), or a malformed
  // one (cleared rather than retried forever).
  async function loadPendingRecord(ctx, log) {
    const key = pendingKey(ctx.tenantId);
    let record = null;
    try { record = await pending.read(key); } catch { record = null; }
    if (!record) return null;
    const sentAtMs = Date.parse(record.sentAt ?? '');
    if (!Number.isFinite(sentAtMs) || Date.now() - sentAtMs > pendingMaxAgeMs) {
      try { await pending.clear(key); } catch { /* already gone */ }
      log('claude pending sign-in: the recorded link is too old to complete — dropped');
      return null;
    }
    const storage = record.storage;
    if (!storage || typeof storage !== 'object' || !Array.isArray(storage.cookies)) {
      try { await pending.clear(key); } catch { /* already gone */ }
      log('claude pending sign-in: the recorded waiting state is malformed — dropped');
      return null;
    }
    return { key, record };
  }

  // The completion pass for a pending magic-link sign-in (the
  // header's C1 note). Returns a session artifact when the pending
  // context now authenticates — the executor then stores it
  // through the normal establishment path and the seat is
  // established with no password resolve at all — and null when
  // there is nothing to complete or the owner's click has not
  // landed (yet). The record is cleared only on completion, when
  // it is too old to ever complete, or when it is malformed; a
  // not-yet outcome keeps it for the next pass. Page states never
  // throw out of here; a failed check keeps the record and
  // returns null.
  async function completePendingSignIn(ctx = {}) {
    const log = ctx.log ?? (() => {});
    const loaded = await loadPendingRecord(ctx, log);
    if (!loaded) return null;
    const { key, record } = loaded;
    // Reopen the waiting profile: the pending storage restored
    // into a fresh browser, judged by the exact liveness test a
    // held session gets.
    const probe = { provider: CLAUDE_PROVIDER, artifact: 'web-session', version: 1, storage: record.storage };
    let opened;
    try {
      opened = await openWithSession(probe, ctx);
    } catch (err) {
      log(`claude pending sign-in: the completion check failed (${err?.message ?? err}) — pending kept`);
      return null;
    }
    if (opened.state !== 'signed-in' || !opened.page) {
      log(`claude pending sign-in: not completed yet (state: ${opened.state}) — pending kept`);
      return null;
    }
    try {
      const state = await kit.captureState(opened.page);
      try { await pending.clear(key); } catch { /* a failed clear must not fail the completion */ }
      log('claude pending sign-in: the owner\'s click completed this sign-in — session captured, pending cleared');
      return { provider: CLAUDE_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
    } finally {
      await kit.close(opened.browser).catch(() => {});
    }
  }

  // Completion by opening the link itself (the header's
  // password-free note). Same pending record, same storage restore,
  // same liveness judgement as completePendingSignIn — the one
  // difference is the navigation: instead of reopening the chat
  // root and hoping the owner's out-of-band click bound itself to
  // this context, the emailed link is opened IN this browser, so
  // the session lands here whichever browser Anthropic binds it
  // to. The link is validated before anything is read or opened:
  // only an https URL on claude.ai is ever followed (a sign-in
  // link is the one URL this driver will open on instruction, and
  // only on Anthropic's own origin). Outcomes mirror
  // completePendingSignIn: a session artifact on success (pending
  // cleared), null when there is nothing to complete or the link
  // did not complete this context (pending kept). An invalid link
  // THROWS PENDING_LINK_REFUSED — a caller error, not a page
  // state, and it must never be read as "not completed yet".
  async function completePendingSignInWithLink(linkUrl, ctx = {}) {
    const log = ctx.log ?? (() => {});
    let url = null;
    try { url = new URL(String(linkUrl ?? '')); } catch { url = null; }
    if (!url || url.protocol !== 'https:' || url.hostname !== 'claude.ai') {
      throw coded(PENDING_LINK_REFUSED, 'claude pending sign-in: the supplied link is not an https claude.ai URL — refused, never opened');
    }
    const loaded = await loadPendingRecord(ctx, log);
    if (!loaded) return null;
    const { key, record } = loaded;
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      await kit.restoreState(page, record.storage);
      log('claude pending sign-in: opening the emailed link inside the waiting browser context');
      await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      const state = await pollForSignedIn(page, log);
      if (state !== 'signed-in') {
        log(`claude pending sign-in: the link did not complete this context (state: ${state}) — pending kept`);
        return null;
      }
      const captured = await kit.captureState(page);
      try { await pending.clear(key); } catch { /* a failed clear must not fail the completion */ }
      log('claude pending sign-in: the emailed link completed this sign-in in its own context — session captured, pending cleared');
      return { provider: CLAUDE_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: captured };
    } catch (err) {
      log(`claude pending sign-in: the link completion failed (${err?.message ?? err}) — pending kept`);
      return null;
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  // The email-only establishment start (the header's password-free
  // note): signIn's login drive with NO password anywhere — the
  // account email is the only input. On the healthy road the
  // submit lands on the sent-link page: the pending sign-in is
  // recorded exactly as signIn records it, and a pending result
  // comes back ({ pending: 'magic-link', recorded, sentAt,
  // linkExpiresAt }) instead of signIn's throw — the caller asked
  // for this flow and "the link is out" is its success, not a
  // park. Every other verdict classifies exactly as signIn's does
  // (the bot wall SIGN_IN_CHALLENGE, a signup route
  // SIGN_IN_REFUSED, a Google-born account SIGN_IN_GOOGLE_ACCOUNT,
  // a judged address SIGN_IN_REFUSED). Two edges: a page that is
  // already signed in, or a submit that completes a session
  // outright, returns the captured session artifact; and a flow
  // that ends at a native password step throws SIGN_IN_CHALLENGE —
  // this path holds no password by design, and the message names
  // the password-card road as the one that covers such an account.
  async function beginSignIn(email, ctx = {}) {
    const log = ctx.log ?? (() => {});
    const username = String(email ?? '').trim();
    if (!username) throw new TypeError('claude beginSignIn requires the account email');
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      log('claude email sign-in: opening the Claude login');
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      // Phase A: reach the email step — as signIn's, except a page
      // that opens directly on a password step is terminal here:
      // there is no email field to submit and no password to type.
      const loginPhase = await pollPhase(page, (snap) => {
        const state = classifyClaudeSnapshot(snap);
        if (state === 'email-step' || state === 'signed-in') return 'advance';
        if (state === 'password-step') return 'password-demanded';
        if (state === 'google-flow') return 'google-account';
        if (snapshotChallenge(snap)) return 'challenge';
        return 'wait';
      }, cfg.loginLoadMs, 'login page load', log);
      if (loginPhase.verdict === 'google-account') {
        throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'claude email sign-in: this account was created through Google sign-in and has no password step — the native email + password road does not exist for it');
      }
      if (loginPhase.verdict === 'password-demanded') {
        throw coded(SIGN_IN_CHALLENGE, 'claude email sign-in: the login opened on a password step — the email road is not offered and this path holds no password');
      }
      if (classifyClaudeSnapshot(loginPhase.snap) === 'signed-in') {
        const state = await kit.captureState(page);
        log('claude email sign-in: already signed in — session captured');
        return { provider: CLAUDE_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
      }
      // Phase B: email in, submit, read the verdict.
      await typeInto(page, EMAIL_SELECTOR, username, 'email');
      await submitForm(page, EMAIL_SELECTOR);
      const afterEmail = await pollPhase(page, verdictAfterEmail, cfg.afterEmailMs, 'email step', log);
      if (afterEmail.verdict === 'magic-link') {
        const record = await recordPendingSignIn(page, { username }, ctx, log);
        log(`claude email sign-in: magic link sent to ${username} — establishment now waits on the link`);
        return { provider: CLAUDE_PROVIDER, pending: 'magic-link', username, recorded: Boolean(record), sentAt: record?.sentAt ?? null, linkExpiresAt: record?.linkExpiresAt ?? null };
      }
      if (afterEmail.verdict === 'signup') {
        throw coded(SIGN_IN_REFUSED, 'claude email sign-in refused: this email routes to a create-account form — no Claude account exists for it (sign-in never fills a signup form)');
      }
      if (afterEmail.verdict === 'google-account') {
        throw coded(SIGN_IN_GOOGLE_ACCOUNT, 'claude email sign-in: this account was created through Google sign-in and has no password step — the native email + password road does not exist for it');
      }
      if (afterEmail.verdict === 'error') {
        throw coded(SIGN_IN_REFUSED, `claude email sign-in refused at the email step: ${snapshotError(afterEmail.snap) ?? 'the page reported an error'}`);
      }
      // 'advance': the submit landed further along. A completed
      // session is captured; a native password step is where this
      // path honestly ends.
      if (classifyClaudeSnapshot(afterEmail.snap) === 'signed-in') {
        const state = await kit.captureState(page);
        log('claude email sign-in: signed in — session captured');
        return { provider: CLAUDE_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
      }
      throw coded(SIGN_IN_CHALLENGE, 'claude email sign-in: this account\'s email road ends at a password step — the password-free path cannot proceed (the account has a native password; the connect-card road covers it)');
    } finally {
      await kit.close(browser).catch(() => {});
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
      throw coded(SESSION_DEAD, `claude: the held session does not authenticate (state: ${opened.state})`);
    }
    const { page, browser } = opened;
    try {
      // Find and focus the composer (claude.ai's root is a fresh
      // chat for a signed-in session).
      const composerDeadline = Date.now() + cfg.composerMs;
      let composed = false;
      while (Date.now() < composerDeadline && !composed) {
        composed = await page.evaluate(findComposerInPage).catch(() => false);
        if (!composed) await sleep(cfg.pollMs);
      }
      if (!composed) {
        log('claude answer: no composer appeared on the signed-in page — nothing posted');
        return '';
      }
      await page.keyboard.type(String(prompt ?? ''), { delay: 5 });
      const sent = await page.evaluate(clickSendInPage).catch(() => false);
      if (!sent) await page.keyboard.press('Enter');
      const text = await waitForStableText(() => page.evaluate(turnSnapshotInPage), {
        timeoutMs: cfg.replyMs, stableMs: cfg.stableMs, intervalMs: cfg.pollMs,
      });
      if (!text) log('claude answer: the reply never settled — nothing posted');
      return text;
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  return Object.freeze({ provider: CLAUDE_PROVIDER, signIn, answer, sessionAlive, completePendingSignIn, beginSignIn, completePendingSignInWithLink });
}
