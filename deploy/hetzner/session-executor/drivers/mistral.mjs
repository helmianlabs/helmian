// Mistral web-session driver — one-road connect, Bite 7 (2026-11-01).
//
// Implements the session-driver seam (session-driver.mjs) for
// Mistral's consumer web app: Le Chat at chat.mistral.ai, signed in
// with the account's email + password typed into Mistral's OWN login
// form (OWNER CORRECTION: the web app in a browser — never the
// Mistral API, never an API key; Troy's free Mistral account has no
// API-key road at all, console-verified 2026-11-01).
//
// The login flow's shape, proven live from this box on 2026-11-01
// (Bite 7 discovery drives; see BITE7-STAGED.md):
//   - chat.mistral.ai/login redirects to v2.auth.mistral.ai/login
//     (an email-first flow): step 1 is an email field
//     (input[name="email"], type=text) + a "Continue" submit.
//   - For an EXISTING account, Continue leads to a password step.
//   - For an UNKNOWN email there is NO error: Mistral silently routes
//     to a SIGNUP form (Password + First name + Last name + "Signup").
//     A driver that kept typing would be creating an account, not
//     signing in. This driver treats the signup shape as a REFUSAL
//     (the account does not exist) and never touches its fields.
//   - Headless Chrome with the default UA is stopped by Cloudflare's
//     "Just a moment..." interstitial; the same browser with a full
//     desktop UA passes it in seconds (session-browser.mjs).
//
// Honesty rules (the seam's contract): a sign-in that meets a check
// only the owner can pass (CAPTCHA, email verification, a code) throws
// SIGN_IN_CHALLENGE; wrong credentials / unknown account throw
// SIGN_IN_REFUSED; a held session that no longer authenticates makes
// answer() throw SESSION_DEAD. The password is typed into the page
// and never logged, persisted, or returned — the storage state is the
// only artifact that leaves signIn().
import { SESSION_DEAD, SIGN_IN_CHALLENGE } from '../session-driver.mjs';
import { defaultBrowserKit, waitForStableText } from '../session-browser.mjs';

export const MISTRAL_PROVIDER = 'mistral';
export const SIGN_IN_REFUSED = 'SIGN_IN_REFUSED';
export const ACCOUNT_LIMIT = 'ACCOUNT_LIMIT';
export const LOGIN_URL = 'https://chat.mistral.ai/login';
export const CHAT_URL = 'https://chat.mistral.ai/';

const EMAIL_SELECTOR = 'input[name="email"], input[autocomplete="username"], input[type="email"]';
const PASSWORD_SELECTOR = 'input[type="password"], input[name="password"]';

const DEFAULT_TIMEOUTS = Object.freeze({
  emailStepMs: 45_000, // page load + any bot-wall interstitial resolving
  afterEmailMs: 30_000,
  afterPasswordMs: 45_000,
  sessionCheckMs: 25_000,
  composerMs: 20_000,
  replyMs: 150_000,
  sendVerifyMs: 20_000,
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
// interpretation — interpretation lives in classifyMistralSnapshot.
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
    hasEmail: visible(qs('input[name="email"], input[autocomplete="username"], input[type="email"]')),
    hasPassword: visible(qs('input[type="password"], input[name="password"]')),
    hasNameFields: visible(qs('input[name="firstName"], input[name="first_name"], input[name="lastName"], input[name="last_name"], input[autocomplete="given-name"], input[autocomplete="family-name"]')),
    hasVerifyInput: visible(qs('input[autocomplete="one-time-code"], input[name*="code" i], input[inputmode="numeric"]')),
    hasCaptcha: Boolean(qs('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="captcha"], .cf-turnstile, #challenge-form')),
    hasComposer: visible(qs('textarea')) || visible(qs('[contenteditable="true"]')),
    // The signed-OUT shell of Le Chat carries a composer too (behind
    // "Sign in" / "Sign up" buttons and a terms wall) — a composer is
    // not proof of authentication; these buttons are proof of its
    // absence. Proven live 2026-11-01 (Bite 7): logged out, /chat
    // shows both buttons next to the composer.
    hasSignInCTA: [...document.querySelectorAll('a, button')].some((el) => visible(el) && /^(sign in|log ?in|sign up)$/i.test((el.innerText ?? '').trim())),
  };
}

const CHALLENGE_TEXT = /verify you are human|checking your browser|verify your email|check your inbox|we sent (you )?(a|an) (email|code)|enter the (code|verification)/i;
const ERROR_TEXT = /invalid (email|password|credentials)|incorrect (password|credentials)|wrong password|account (does not exist|not found)|user not found|authentication failed|too many (attempts|requests)|invalid login/i;

// The account's own usage wall, in Le Chat's words (proven on the
// page 2026-11-06: "Messages limit reached — You have reached your
// message limit. Your limit will reset in 5 hours."). When this
// banner stands, the prompt posts but NO reply is ever generated;
// a driver that cannot see it waits the full reply timeout and
// reports a misleading empty. Naming it is the fix: the executor
// parks the seat as account_limit instead of counting an empty.
const LIMIT_TEXT = /messages limit reached|you have reached your message limit/i;

export function textShowsLimit(text) {
  return LIMIT_TEXT.test(String(text ?? ''));
}

// In-page: is the limit banner standing anywhere on the page?
function limitInPage() {
  return /messages limit reached|you have reached your message limit/i.test(document.body?.innerText ?? '');
}

export function snapshotChallenge(snap) {
  if (!snap) return false;
  if (snap.hasCaptcha || snap.hasVerifyInput) return true;
  if (/just a moment/i.test(snap.title ?? '')) return true;
  return CHALLENGE_TEXT.test(snap.bodyText ?? '');
}

export function snapshotError(snap) {
  if (!snap) return null;
  const alert = (snap.alertText ?? '').trim();
  if (alert && ERROR_TEXT.test(alert)) return alert;
  const match = (snap.bodyText ?? '').match(ERROR_TEXT);
  if (match) return match[0];
  return null;
}

// Base page state. Form states deliberately outrank challenge
// markers: a usable form with a passive bot widget is a form, and a
// bot-wall interstitial has no form fields at all — so if a state
// below 'challenge' is returned, the page can be acted on.
// 'signed-in' is earned, never assumed: the chat host, off the login
// path, with the composer rendered AND no "Sign in" button anywhere —
// the guest shell has the composer AND the button, and a page still
// loading has neither the composer nor (yet) the button, so it stays
// 'unknown' and the poll keeps waiting.
export function classifyMistralSnapshot(snap) {
  if (!snap) return 'unknown';
  if (snap.hasNameFields) return 'signup-shape';
  if (snap.hasSignInCTA) return 'guest';
  if (snap.host === 'chat.mistral.ai' && !/\/login/.test(snap.path ?? '') && snap.hasComposer && !snap.hasEmail && !snap.hasPassword) return 'signed-in';
  if (snap.hasPassword) return 'password-step';
  if (snap.hasEmail) return 'email-step';
  if (snapshotChallenge(snap)) return 'challenge';
  return 'unknown';
}

// Verdict after the email submit. 'challenge' is a CANDIDATE: the
// poll loop keeps waiting (a bot-wall interstitial resolves itself);
// only the phase deadline turns a standing challenge candidate into a
// SIGN_IN_CHALLENGE throw.
export function verdictAfterEmail(snap) {
  const state = classifyMistralSnapshot(snap);
  if (state === 'password-step' || state === 'signed-in') return 'advance';
  if (state === 'signup-shape') return 'signup';
  const err = snapshotError(snap);
  if (err) return 'error';
  if (state === 'challenge' || snapshotChallenge(snap)) return 'challenge';
  return 'wait';
}

export function verdictAfterPassword(snap) {
  const state = classifyMistralSnapshot(snap);
  if (state === 'signed-in') return 'signed-in';
  if (state === 'signup-shape') return 'signup';
  // Credentials were submitted and the site answered with its
  // signed-out shell: the sign-in did not take.
  if (state === 'guest') return 'refused';
  const err = snapshotError(snap);
  if (err) return 'refused';
  if (state === 'challenge' || snapshotChallenge(snap)) return 'challenge';
  return 'wait';
}

// waitForStableText lives in session-browser.mjs (hoisted there in
// the Bite 12 tidy pass; it was defined here in Bite 7 and the later
// drivers imported it across — no driver imports another driver now).

// In-page: the current turn view — candidate assistant text blocks
// plus whether a generation is still running.
function turnSnapshotInPage() {
  const qs = (sel) => [...document.querySelectorAll(sel)];
  const visible = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
  let blocks = qs('[data-message-author-role="assistant"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  if (blocks.length === 0) blocks = qs('[class*="prose"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  const generating = qs('button').some((b) => /stop/i.test(b.getAttribute('aria-label') ?? '') || /stop generating/i.test(b.innerText ?? ''));
  const users = qs('[data-message-author-role="user"]').filter(visible).map((el) => (el.innerText ?? '').trim()).filter(Boolean);
  const limit = /messages limit reached|you have reached your message limit/i.test(document.body?.innerText ?? '');
  return { text: blocks.length > 0 ? blocks[blocks.length - 1] : '', generating, userCount: users.length, users, assistantCount: blocks.length, limit };
}

function findComposerInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const candidates = [
    ...document.querySelectorAll('textarea'),
    ...document.querySelectorAll('[contenteditable="true"]'),
    ...document.querySelectorAll('div.ProseMirror'),
  ].filter(visible);
  if (candidates.length === 0) return false;
  candidates[candidates.length - 1].focus();
  return true;
}

// In-page: the composer's current text (same candidate pick as
// findComposerInPage). Used to read back an insert before sending.
function composerTextInPage() {
  const visible = (el) => Boolean(el) && (el.offsetParent !== null || el.getClientRects().length > 0);
  const candidates = [
    ...document.querySelectorAll('textarea'),
    ...document.querySelectorAll('[contenteditable="true"]'),
    ...document.querySelectorAll('div.ProseMirror'),
  ].filter(visible);
  const el = candidates[candidates.length - 1];
  if (!el) return '';
  return String(el.value ?? el.innerText ?? '');
}

function clickSendInPage() {
  const buttons = [...document.querySelectorAll('button')];
  const send = buttons.find((b) => /send/i.test(b.getAttribute('aria-label') ?? '') && !b.disabled);
  if (send) { send.click(); return true; }
  return false;
}

function clickSubmitInPage() {
  const buttons = [...document.querySelectorAll('button[type="submit"]')];
  const named = buttons.find((b) => /continue|log ?in|sign ?in/i.test(b.innerText ?? '') && !b.disabled);
  const target = named ?? buttons.find((b) => !b.disabled);
  if (target) { target.click(); return true; }
  const form = document.querySelector('form');
  if (form) { form.requestSubmit(); return true; }
  return false;
}

export function createMistralDriver({ kit = defaultBrowserKit, chromeBin, timeouts = {} } = {}) {
  const cfg = { ...DEFAULT_TIMEOUTS, ...timeouts };

  async function snapshot(page) {
    return page.evaluate(snapshotInPage);
  }

  // Polls snapshots through a phase. Terminal verdicts return at
  // once; a standing 'challenge' candidate at the deadline throws
  // SIGN_IN_CHALLENGE; any other standing state throws a plain
  // timeout error the executor parks on honestly.
  async function pollPhase(page, verdictFn, timeoutMs, phaseLabel, log, yieldPoint) {
    const deadline = Date.now() + timeoutMs;
    let lastSnap = null;
    let lastVerdict = 'wait';
    while (Date.now() < deadline) {
      // Bite 4 yield point: while the customer drives this page,
      // the phase waits between its steps instead of polling on.
      await yieldPoint?.();
      lastSnap = await snapshot(page).catch(() => lastSnap);
      if (lastSnap) {
        lastVerdict = verdictFn(lastSnap);
        if (lastVerdict !== 'wait' && lastVerdict !== 'challenge') return { verdict: lastVerdict, snap: lastSnap };
      }
      await sleep(cfg.pollMs);
    }
    if (lastVerdict === 'challenge') {
      throw coded(SIGN_IN_CHALLENGE, `mistral ${phaseLabel}: a human check (captcha / verification) is standing in the way`);
    }
    throw new Error(`mistral ${phaseLabel}: timed out waiting for the page (last state: ${classifyMistralSnapshot(lastSnap)}, url: ${lastSnap?.url ?? 'unknown'})`);
  }

  async function typeInto(page, selector, text, label, yieldPoint) {
    await yieldPoint?.();
    try {
      await page.type(selector, text, { delay: 25 });
      return;
    } catch { /* fall through to focus + keyboard */ }
    try {
      await page.focus(selector);
      await page.keyboard.type(text, { delay: 25 });
      return;
    } catch { /* fall through to the honest failure */ }
    throw new Error(`mistral sign-in: could not type into the ${label} field`);
  }

  async function submitForm(page, fieldSelector, yieldPoint) {
    await yieldPoint?.();
    const clicked = await page.evaluate(clickSubmitInPage).catch(() => false);
    if (clicked) return;
    await page.focus(fieldSelector).catch(() => {});
    await page.keyboard.press('Enter');
  }

  async function signIn(credentials, ctx = {}) {
    const log = ctx.log ?? (() => {});
    if (!credentials?.username || !credentials?.password) throw new TypeError('mistral signIn requires username + password');
    const browser = await kit.launch({ chromeBin });
    try {
      const page = await kit.newPage(browser);
      log('mistral sign-in: opening the Le Chat login');
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      // Phase A: reach the email step.
      const emailPhase = await pollPhase(page, (snap) => {
        const state = classifyMistralSnapshot(snap);
        if (state === 'email-step') return 'advance';
        if (state === 'password-step' || state === 'signed-in') return 'advance';
        if (snapshotChallenge(snap)) return 'challenge';
        return 'wait';
      }, cfg.emailStepMs, 'login page load', log, ctx.yieldPoint);
      // A stored cookie can land an already-signed-in page — capture it.
      if (classifyMistralSnapshot(emailPhase.snap) === 'signed-in') {
        const state = await kit.captureState(page);
        log('mistral sign-in: already signed in — session captured');
        return { provider: MISTRAL_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
      }
      // Phase B: email in, submit, read the verdict — only when the
      // flow is standing on the email step. Phase A also advances on
      // a flow that opened directly on the password step; that page
      // has no email field, and typing there throws and strands a
      // sign-in whose password was never tried (the claude shape:
      // Phase B guard + fresh Phase C snapshot, drivers/claude.mjs).
      if (classifyMistralSnapshot(emailPhase.snap) === 'email-step') {
        await typeInto(page, EMAIL_SELECTOR, credentials.username, 'email', ctx.yieldPoint);
        await submitForm(page, EMAIL_SELECTOR, ctx.yieldPoint);
        const afterEmail = await pollPhase(page, verdictAfterEmail, cfg.afterEmailMs, 'email step', log, ctx.yieldPoint);
        if (afterEmail.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'mistral sign-in refused: this email routes to a signup form — no Mistral account exists for it (sign-in never fills a signup form)');
        }
        if (afterEmail.verdict === 'error') {
          throw coded(SIGN_IN_REFUSED, `mistral sign-in refused at the email step: ${snapshotError(afterEmail.snap) ?? 'the page reported an error'}`);
        }
      }
      // Phase C: password in, submit, read the verdict.
      const prePassword = await snapshot(page).catch(() => null);
      if (prePassword && classifyMistralSnapshot(prePassword) === 'password-step') {
        await typeInto(page, PASSWORD_SELECTOR, credentials.password, 'password', ctx.yieldPoint);
        await submitForm(page, PASSWORD_SELECTOR, ctx.yieldPoint);
        const afterPassword = await pollPhase(page, verdictAfterPassword, cfg.afterPasswordMs, 'password step', log, ctx.yieldPoint);
        if (afterPassword.verdict === 'refused') {
          throw coded(SIGN_IN_REFUSED, `mistral sign-in refused at the password step: ${snapshotError(afterPassword.snap) ?? 'the page reported an error'}`);
        }
        if (afterPassword.verdict === 'signup') {
          throw coded(SIGN_IN_REFUSED, 'mistral sign-in refused: the flow fell back to a signup form — no sign-in happened');
        }
      }
      const state = await kit.captureState(page);
      log('mistral sign-in: signed in — session captured');
      return { provider: MISTRAL_PROVIDER, artifact: 'web-session', version: 1, capturedAt: new Date().toISOString(), storage: state };
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  function requireStorage(session) {
    if (!session || session.artifact !== 'web-session' || !session.storage || !Array.isArray(session.storage.cookies)) {
      throw coded(SESSION_DEAD, 'mistral: the stored session is not a web-session artifact');
    }
    return session.storage;
  }

  // Opens Le Chat with the held session restored and waits to learn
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
        await ctx.yieldPoint?.();
        lastSnap = await snapshot(page).catch(() => lastSnap);
        const state = classifyMistralSnapshot(lastSnap);
        if (state === 'signed-in') return { page, browser, state };
        if (state === 'email-step' || state === 'password-step' || state === 'guest') {
          await kit.close(browser).catch(() => {});
          return { page: null, browser: null, state: state === 'guest' ? 'guest' : 'login-form' };
        }
        await sleep(cfg.pollMs);
      }
      log(`mistral session check: no signed-in state within ${cfg.sessionCheckMs}ms (last state: ${classifyMistralSnapshot(lastSnap)})`);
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
      throw coded(SESSION_DEAD, `mistral: the held session does not authenticate (state: ${opened.state})`);
    }
    const { page, browser } = opened;
    try {
      // The limit banner can already be standing when the page
      // opens (it persists on the account's Le Chat shell). If it
      // is, fail fast and named — never send into a wall.
      const limitStanding = await page.evaluate(limitInPage).catch(() => false);
      if (limitStanding) {
        throw coded(ACCOUNT_LIMIT, 'mistral: the account is at its message limit — Le Chat shows the limit banner before any send (the banner names its own reset time)');
      }
      // Find and focus the composer.
      const composerDeadline = Date.now() + cfg.composerMs;
      let composed = false;
      while (Date.now() < composerDeadline && !composed) {
        await ctx.yieldPoint?.();
        composed = await page.evaluate(findComposerInPage).catch(() => false);
        if (!composed) await sleep(cfg.pollMs);
      }
      if (!composed) {
        log('mistral answer: no composer appeared on the signed-in page — nothing posted');
        return '';
      }
      const promptText = String(prompt ?? '');
      const before = await page.evaluate(turnSnapshotInPage).catch(() => null);
      // Insert the prompt as ONE input event. Per-character keyboard
      // typing sends a real Enter keystroke for every newline in the
      // assembled prompt, and Enter is this composer's submit key —
      // typed prompts reach Le Chat in fragments, and she answers a
      // fragment ("the message content didn't come through, just the
      // header" — 2026-11-02 and again 2026-11-05).
      // HISTORY: the first version of this fix called
      // page.keyboard.insertText, which does not exist on this kit's
      // puppeteer-core 24.x pages; the try/catch swallowed the
      // TypeError and silently fell back to typing, so the fix never
      // ran and the fragmenting continued. The insert now goes
      // through the CDP primitive directly (Input.insertText — the
      // same call the kit already trusts for cookies), and the
      // composer is read back before sending: if it does not hold
      // the prompt's final line, the turn fails fast and named
      // instead of sending a fragment. Proven live 2026-11-05: the
      // whole prompt landed in the composer and Le Chat quoted its
      // final line back word for word.
      // Bite 4 yield point: the prompt goes in only while nobody
      // is driving; a customer mid-drive finishes first.
      await ctx.yieldPoint?.();
      let inserted = false;
      try {
        const cdp = await page.createCDPSession();
        try { await cdp.send('Input.insertText', { text: promptText }); } finally { await cdp.detach().catch(() => {}); }
        inserted = true;
      } catch { inserted = false; }
      if (!inserted) {
        log('mistral answer: the one-piece insert failed — nothing posted');
        return '';
      }
      const promptLines = promptText.split('\n').map((s) => s.trim()).filter(Boolean);
      const promptLastLine = promptLines[promptLines.length - 1] ?? '';
      const composerText = String(await page.evaluate(composerTextInPage).catch(() => '') ?? '');
      if (promptLastLine && !composerText.includes(promptLastLine)) {
        log('mistral answer: the composer does not hold the whole prompt — nothing posted');
        return '';
      }
      // Bite 4 yield point: the send is the step hand-back must
      // precede; nothing is sent while the customer drives.
      await ctx.yieldPoint?.();
      const sent = await page.evaluate(clickSendInPage).catch(() => false);
      if (!sent) await page.keyboard.press('Enter');
      // Verify the send before harvesting anything: a NEW user turn
      // carrying this prompt must exist in the page. Round 2 burned
      // the full reply timeout per attempt because nothing checked
      // the send had landed; a lost send now fails fast and named.
      const tailLines = promptText.split('\n').map((s) => s.trim()).filter(Boolean);
      const tail = (tailLines[tailLines.length - 1] ?? '').slice(0, 40);
      const baseUsers = before?.userCount ?? 0;
      const verifyDeadline = Date.now() + cfg.sendVerifyMs;
      let verified = false;
      let lastSnap = before;
      while (Date.now() < verifyDeadline && !verified) {
        lastSnap = await page.evaluate(turnSnapshotInPage).catch(() => lastSnap);
        if (lastSnap && lastSnap.userCount > baseUsers) {
          const newest = (lastSnap.users ?? [])[lastSnap.userCount - 1] ?? '';
          verified = newest.length >= 40 && (!tail || newest.includes(tail) || newest.length > tail.length);
        }
        if (!verified) await sleep(cfg.pollMs);
      }
      if (!verified) {
        log('mistral answer: the sent prompt never appeared as a user turn — nothing posted');
        return '';
      }
      // Harvest anchored to the verified send: nothing counts until
      // a user turn beyond the pre-send count exists, and assistant
      // text identical to the pre-send page at an unchanged block
      // count is the previous turn's reply, never this turn's.
      const baseAssistant = before?.assistantCount ?? 0;
      const baseText = before?.text ?? '';
      const text = await waitForStableText(async () => {
        // Bite 4 yield point: the harvest reads between steps;
        // while the customer drives, the reads wait too, and the
        // reply is harvested whole once control comes back.
        await ctx.yieldPoint?.();
        const snap = await page.evaluate(turnSnapshotInPage).catch(() => null);
        if (snap?.limit) {
          throw coded(ACCOUNT_LIMIT, 'mistral: the account hit its message limit — Le Chat shows the limit banner and no reply will be generated');
        }
        if (!snap || snap.userCount <= baseUsers) return { text: '', generating: true };
        const stale = snap.assistantCount <= baseAssistant && snap.text === baseText;
        return { text: stale ? '' : snap.text, generating: snap.generating };
      }, {
        timeoutMs: cfg.replyMs, stableMs: cfg.stableMs, intervalMs: cfg.pollMs,
      });
      if (!text) log('mistral answer: the reply never settled — nothing posted');
      return text;
    } finally {
      await kit.close(browser).catch(() => {});
    }
  }

  return Object.freeze({ provider: MISTRAL_PROVIDER, signIn, answer, sessionAlive });
}
