// Shared browser kit for the one-road web-session drivers — Bite 7
// (2026-11-01). Bites 7–11 all drive the providers' consumer web apps
// in a real browser (OWNER CORRECTION: claude.ai, chatgpt.com,
// grok.com, gemini.google.com, chat.mistral.ai — never a CLI, never an
// API). This module owns the pieces every driver shares:
//
//   - launching the box's Chromium (Chrome for Testing, installed at
//     /opt/browsers/chrome-linux64/chrome — Ubuntu 24.04's apt
//     `chromium` has no candidate and `chromium-browser` is a snap
//     stub, so the retired agentbox recipe's apt line cannot run on
//     the host; the CfT build is the same Chromium, driven the same
//     way, via puppeteer-core over CDP with no browser download),
//   - a page with a realistic desktop user agent (the headless
//     default UA is challenged by bot walls; the full UA passes),
//   - storage-state capture / restore (cookies via the CDP Storage
//     domain, local/session storage per origin) — the artifact a
//     driver's signIn returns and the vault stores as kind `session`.
//
// Nothing here knows about any provider. Provider knowledge lives in
// drivers/<provider>.mjs. No function in this file logs anything, and
// none ever sees a password: credentials are typed into pages by the
// drivers, never passed through the kit's state functions.
import puppeteer from 'puppeteer-core';

export const DEFAULT_CHROME_BIN = '/opt/browsers/chrome-linux64/chrome';
export const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

export function chromeBin(explicit) {
  return explicit ?? process.env.CHROME_BIN ?? DEFAULT_CHROME_BIN;
}

// Launches the box Chromium. Short-lived per job: drivers close the
// browser in a finally. Flags are the proven set from the Bite 7
// smoke + login drives: --no-sandbox (the executor runs as root),
// --disable-dev-shm-usage (the box's /dev/shm is small), no GPU.
// headless defaults to 'new' (proven against chat.mistral.ai);
// SESSION_BROWSER_HEADED=1 switches to a headed run for xvfb-run.
export async function launchBrowser({ chromeBin: bin, headless } = {}) {
  const mode = headless ?? (process.env.SESSION_BROWSER_HEADED === '1' ? false : 'new');
  return puppeteer.launch({
    executablePath: chromeBin(bin),
    headless: mode,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--window-size=1280,900'],
  });
}

export async function newSessionPage(browser) {
  const page = await browser.newPage();
  await page.setUserAgent(DESKTOP_UA);
  await page.setViewport({ width: 1280, height: 900 });
  return page;
}

const COOKIE_FIELDS = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite'];

function sanitizeCookie(cookie) {
  const out = {};
  for (const field of COOKIE_FIELDS) {
    if (cookie?.[field] !== undefined && cookie?.[field] !== null && cookie?.[field] !== -1) out[field] = cookie[field];
  }
  return out;
}

function dumpWebStorage() {
  const dump = (store) => {
    const out = {};
    try {
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key != null) out[key] = store.getItem(key);
      }
    } catch { /* a storage area can be denied on some origins */ }
    return out;
  };
  return { localStorage: dump(localStorage), sessionStorage: dump(sessionStorage) };
}

// Captures the full storage state for the browser context: every
// cookie (CDP Storage domain — not just the current page's), plus the
// current origin's local/session storage. The result is plain JSON —
// it is the session artifact the vault stores as kind `session`.
export async function captureStorageState(page) {
  let cookies = [];
  try {
    const cdp = await page.createCDPSession();
    const result = await cdp.send('Storage.getCookies');
    cookies = (result?.cookies ?? []).map(sanitizeCookie).filter((c) => c.name && c.value !== undefined);
  } catch {
    cookies = (await page.cookies()).map(sanitizeCookie).filter((c) => c.name && c.value !== undefined);
  }
  let storage = { localStorage: {}, sessionStorage: {} };
  let origin = null;
  try {
    origin = new URL(page.url()).origin;
    storage = await page.evaluate(dumpWebStorage);
  } catch { /* about:blank or a page mid-navigation — cookies still captured */ }
  return { version: 1, capturedAt: new Date().toISOString(), origin, cookies, localStorage: storage.localStorage ?? {}, sessionStorage: storage.sessionStorage ?? {} };
}

// Restores a captured state into a fresh page: cookies first (they
// are context-wide, so they can be set before any navigation), then
// the origin's web storage after landing on that origin.
export async function restoreStorageState(page, state) {
  if (!state || !Array.isArray(state.cookies)) throw new TypeError('storage state requires a cookies array');
  if (state.cookies.length > 0) {
    const cdp = await page.createCDPSession();
    await cdp.send('Storage.setCookies', { cookies: state.cookies });
  }
  const hasWebStorage = Object.keys(state.localStorage ?? {}).length > 0 || Object.keys(state.sessionStorage ?? {}).length > 0;
  if (state.origin && hasWebStorage) {
    if (!page.url().startsWith(state.origin)) await page.goto(state.origin, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
    await page.evaluate((saved) => {
      try { for (const [k, v] of Object.entries(saved.localStorage ?? {})) localStorage.setItem(k, v); } catch { /* denied */ }
      try { for (const [k, v] of Object.entries(saved.sessionStorage ?? {})) sessionStorage.setItem(k, v); } catch { /* denied */ }
    }, state).catch(() => {});
  }
}

const kitSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Polls fetchSnapshot() until the reply text stops changing and the
// page is no longer generating, or the deadline passes. Returns the
// settled text, or '' when nothing settled — an unsettled turn posts
// nothing rather than a truncated guess. Injectable clock/sleep for
// tests. (Defined in drivers/mistral.mjs in Bite 7 and imported from
// there by the Bite 8–11 drivers; hoisted here in the Bite 12 tidy
// pass so no driver imports another driver's module.)
export async function waitForStableText(fetchSnapshot, { timeoutMs = 150_000, stableMs = 2_500, intervalMs = 1_000, sleepFn = kitSleep, now = () => Date.now() } = {}) {
  const deadline = now() + timeoutMs;
  let lastText = null;
  let stableSince = null;
  while (now() < deadline) {
    const snap = await fetchSnapshot();
    const text = (snap?.text ?? '').trim();
    const generating = Boolean(snap?.generating);
    if (!generating && text && text === lastText) {
      if (now() - stableSince >= stableMs) return text;
    } else {
      lastText = text || null;
      stableSince = now();
    }
    await sleepFn(intervalMs);
  }
  const finalSnap = await fetchSnapshot().catch(() => null);
  const finalText = (finalSnap?.text ?? '').trim();
  if (finalSnap && !finalSnap.generating && finalText) return finalText;
  return '';
}

// The default browser kit a driver uses; tests inject a scripted kit
// with this exact shape so the driver's logic runs without a browser.
export const defaultBrowserKit = Object.freeze({
  launch: (options) => launchBrowser(options),
  newPage: (browser) => newSessionPage(browser),
  captureState: (page) => captureStorageState(page),
  restoreState: (page, state) => restoreStorageState(page, state),
  close: (browser) => browser.close(),
});
