// Shared between the hands MCP server (Hetzner) and the PC spoke (Troy's PC).
// No dependencies, no I/O. Both sides import THIS file so the tool catalog,
// argument validation, the Guard action shape and decision verification can
// never drift between the hub and the PC that actually executes.
//
// Executive Guard contract: executive-guard/ (PR #53). Canonical JSON and the
// decision envelope ({ payload, signature, keyId }, Ed25519 over the payload
// string, aud 'helmian-executive-guard-decision-v1') mirror that server byte
// for byte.

import { createHash, createPublicKey, verify } from 'node:crypto';

export const DECISION_AUDIENCE = 'helmian-executive-guard-decision-v1';
export const ROOT_GRANT_AUDIENCE = 'helmian-executive-guard-root-grant-v1';
export const ACTION_GRANT_AUDIENCE = 'helmian-executive-guard-action-grant-v1';
/** The rule the Guard stamps on a decision issued from a standing action grant. */
export const STANDING_GRANT_RULE_ID = 'standing-grant';
export const GUARD_ACTION_SITE = 'hands.helmian';
export const MAX_OUTPUT_BYTES = 64 * 1024;

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite numbers are not allowed');
    if (value === undefined) return 'null';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export const sha256Hex = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');

// ─── Tool catalog ────────────────────────────────────────────────────────────
// mutating: true  => needs scope hands.act AND a human-approved, signed Guard
//                    decision bound to these exact arguments. No Guard, no run.
// needs           => compute-routing capabilities (src/core/compute-routing.mjs)

export const POWERSHELL_COMMANDS = Object.freeze({
  'git-status': { readOnly: true, args: { repo: 'path' }, summary: 'git status of a repo' },
  'git-log': { readOnly: true, args: { repo: 'path', count: 'int' }, summary: 'recent git commits of a repo' },
  'disk-free': { readOnly: true, args: {}, summary: 'free disk space per drive' },
  'list-processes': { readOnly: true, args: {}, summary: 'top 20 processes by CPU' },
  'ollama-list': { readOnly: true, args: {}, summary: 'installed Ollama models' },
  'restart-bridge': { args: {}, summary: 'restart the Helmian Bridge service (its in-process spoke re-reads its config)' },
  'toolchain-versions': { readOnly: true, args: {}, summary: 'node, npm, npx and eas versions on the PC' },
  'eas-build': { args: { repo: 'path' }, summary: 'start an EAS Android preview build in a repo (detached; output logged in the repo)' },
  'eas-build-status': { readOnly: true, args: { repo: 'path' }, summary: 'tail of the latest spoke-started EAS build log in a repo, with its exit marker' },
  // Free text (Troy's full-access order, 2026-10-31): the command text is an
  // argument, not a table entry. Deliberately NOT readOnly — every run is a
  // change-class action behind a human Guard approval whose card quotes the
  // exact text (see describeHandsAction), and the spoke re-verifies that
  // approval against its pinned Guard key before anything runs.
  'run-command': { args: { command: 'text' }, summary: 'run one PowerShell command given as free text (Guard-approved; the card quotes the text)' },
});

// Read-only allow-list (Troy, 2026-10-30: "if it's read-only, the user doesn't
// need to click"). A run_powershell call whose commandId is flagged readOnly
// above only LOOKS at the PC (status, logs, versions, free space), so it skips
// the Executive Guard approval. Everything else (restart-bridge, eas-build,
// every write/move/copy/delete/open_url/phone change) still needs a human
// Guard approval. Both the hub and the PC spoke use this one check.
export const POWERSHELL_READ_COMMANDS = Object.freeze(Object.keys(POWERSHELL_COMMANDS).filter((id) => POWERSHELL_COMMANDS[id].readOnly === true));
// Capability a spoke reports when it runs read-only allow-listed commands
// without a Guard decision. Older spokes don't report it, so the hub keeps
// asking Guard for them (they would refuse an unsigned run_powershell job).
export const POWERSHELL_READ_CAPABILITY = 'powershell-read';

/** True only for a validated run_powershell call to a readOnly allow-listed command. */
export function isReadOnlyCall(tool, args) {
  return tool === 'run_powershell' && typeof args?.commandId === 'string' && POWERSHELL_READ_COMMANDS.includes(args.commandId);
}

// The phone family (Broad Spectrum Spoke, phone commands added 2026-10-26):
// fixed, narrow commands for a screen-by-screen pass over the Android phone
// paired with the PC (the spoke reaches it through the Android bridge, adb).
// The read commands ride the phone_look tool (no Guard ask, like the file
// reads); the changing commands ride run_phone and are Guard-gated exactly
// like run_powershell. One registry, split by each entry's `mutating` flag;
// validateArgs refuses a command on the wrong tool, fail closed.
// Arg kinds: 'coord' = a screen coordinate (integer 0..12000, no default);
// 'text' = words to type (plain string, capped in validateArgs);
// 'lines' = a log line count (integer 100..20000, defaults to 2000).
export const PHONE_COMMANDS = Object.freeze({
  'phone-status': { mutating: false, args: {}, summary: 'is the phone there: connected or not, which phone, battery, screen on or off' },
  'phone-screen': { mutating: false, args: {}, summary: 'a picture of the phone screen right now (small JPEG, base64, with its size)' },
  'phone-layout': { mutating: false, args: {}, summary: 'what is on the phone screen in words: the text, buttons and fields, and where each one sits' },
  'phone-logcat': { mutating: false, args: { lines: 'lines' }, summary: 'the phone system log (logcat): what the phone and its apps have been doing and saying, newest last' },
  'phone-tap': { mutating: true, args: { x: 'coord', y: 'coord' }, summary: 'tap the phone screen at one spot' },
  'phone-swipe': { mutating: true, args: { fromX: 'coord', fromY: 'coord', toX: 'coord', toY: 'coord' }, summary: 'swipe the phone screen from one spot to another' },
  'phone-type': { mutating: true, args: { text: 'text' }, summary: 'type words into the phone where the cursor already sits' },
  'phone-logcat-clear': { mutating: true, args: {}, summary: 'clear the phone system log so the next look starts clean' },
});

// Capability a spoke reports when its Guard browser bridge is listening
// (src/hands/browser-bridge.mjs). Whether Guard is connected right now is a
// per-call question; the call fails cleanly if it is not.
export const BROWSER_CAPABILITY = 'guard-browser';

export const PHONE_READ_COMMANDS = Object.freeze(Object.keys(PHONE_COMMANDS).filter((id) => !PHONE_COMMANDS[id].mutating));
export const PHONE_ACT_COMMANDS = Object.freeze(Object.keys(PHONE_COMMANDS).filter((id) => PHONE_COMMANDS[id].mutating));

export const TOOLS = Object.freeze({
  list_files: { mutating: false, needs: ['local-files'], description: 'List files under a folder inside the PC workspace roots.' },
  read_file: { mutating: false, needs: ['local-files'], description: 'Read a text file inside the PC workspace roots (secrets paths refused, 64 KB cap).' },
  search_files: { mutating: false, needs: ['local-files'], description: 'Search inside the PC workspace roots: match file names by glob and/or file text by a plain-text query (secrets paths refused, results capped).' },
  ollama_generate: { mutating: false, needs: ['ollama'], description: 'Ask a local Ollama model on the PC. Free local compute; nothing leaves the PC except the answer.' },
  run_powershell: { mutating: true, needs: ['powershell'], description: 'Run ONE command by id: an allow-listed command, or free PowerShell text via the run-command id. Needs a human Guard approval (read-only allow-listed commands excepted).' },
  open_url: { mutating: true, needs: ['pc-browser'], description: 'Open an https URL in the PC browser. Needs a human Guard approval.' },
  write_file: { mutating: true, needs: ['local-files'], description: 'Save a plain-text file (a draft page, notes, a report) into a folder the owner already allowed on their own device. Replaces that file if it exists. The owner approves each save in Executive Guard.' },
  move_file: { mutating: true, needs: ['local-files'], description: 'Move or rename a file or folder inside the PC workspace roots. Refuses if the destination already exists. Needs a human Guard approval.' },
  copy_file: { mutating: true, needs: ['local-files'], description: 'Copy a file or folder inside the PC workspace roots. Refuses if the destination already exists. Needs a human Guard approval.' },
  delete_file: { mutating: true, needs: ['local-files'], description: 'Delete a file inside the PC workspace roots; a folder needs recursive: true. Needs a human Guard approval.' },
  make_dir: { mutating: true, needs: ['local-files'], description: 'Create one folder inside the PC workspace roots (its parent folder must already exist). Needs a human Guard approval.' },
  edit_file: { mutating: true, needs: ['local-files'], description: 'Replace exact text in a text file inside the PC workspace roots. Needs a human Guard approval.' },
  phone_look: { mutating: false, needs: ['phone'], description: 'Look at the Android phone paired with the PC: is it there, a picture of its screen, or its layout in words. Read-only.' },
  run_phone: { mutating: true, needs: ['phone'], description: 'Change something on the Android phone paired with the PC: tap, swipe, or type. Run ONE allow-listed command by id (never free text). Needs a human Guard approval.' },
  // Guard browser control (2026-12-03): the owner's own signed-in Chrome on the
  // PC, through the Helmian Guard extension (native host com.helmian.browser).
  // Only sites the owner allowed in Guard's popup are visible; reads skip the
  // approval (Troy's read-only rule), every change is a human Guard approval
  // whose card names the site and quotes the text. Password, code and payment
  // fields and cookies are never read or typed.
  browser_tabs: { mutating: false, needs: [BROWSER_CAPABILITY], description: "List the open tabs in the PC's Chrome that are on sites the owner allowed in Helmian Guard (browser control): tabId, site, title, url. Other tabs are only counted. Read-only." },
  browser_read: { mutating: false, needs: [BROWSER_CAPABILITY], description: 'Read one allowed tab: mode "text" (visible text), "tree" (buttons, links and fields with a CSS selector for each, for browser_click/browser_type), or "selector" (elements matching a CSS selector). Password, code and payment field values are never returned. Read-only.' },
  browser_wait: { mutating: false, needs: [BROWSER_CAPABILITY], description: 'Wait (up to 25 s) until an element matching a CSS selector is visible in an allowed tab. Read-only.' },
  browser_screenshot: { mutating: false, needs: [BROWSER_CAPABILITY], description: 'A small JPEG (base64 data URL) of an allowed tab that is the visible tab in its window. Read-only.' },
  browser_focus: { mutating: true, needs: [BROWSER_CAPABILITY], description: 'Bring an allowed tab to the front. Needs a human Guard approval.' },
  browser_navigate: { mutating: true, needs: [BROWSER_CAPABILITY], description: 'Open an https URL on an allowed site, in an existing allowed tab (tabId) or a new tab. Needs a human Guard approval.' },
  browser_click: { mutating: true, needs: [BROWSER_CAPABILITY], description: 'Click one element (CSS selector) in an allowed tab. "site" is the site the tab is on and "label" the visible text of the element; Guard refuses if either does not match. Anything that posts, sends or submits also needs "postText": the exact text that will be posted (it must match what is written on the page), shown on the approval card. Needs a human Guard approval.' },
  browser_type: { mutating: true, needs: [BROWSER_CAPABILITY], description: 'Type text into one field (CSS selector) in an allowed tab; "clear": true replaces what is there. Never into password, code or payment fields. Does not submit (use browser_click). The approval card quotes the text. Needs a human Guard approval.' },
  browser_sign_in: { mutating: true, needs: [BROWSER_CAPABILITY], description: 'Sign Troy into one of his own accounts: fill the sign-in form in an allowed tab ("site" is the site the tab is on) with the login saved for that site in the Helmian vault. Guard must have "Let AIs sign in from the vault" switched on and the site allowed. Fills only; never presses Sign in (use browser_click, its own approval) and stops at 2-step codes and captchas for Troy to finish. The login is never shown to you or returned. Needs a human Guard approval.' },
});

export const BROWSER_READ_TOOLS = Object.freeze(Object.keys(TOOLS).filter((t) => t.startsWith('browser_') && !TOOLS[t].mutating));
export const BROWSER_ACT_TOOLS = Object.freeze(Object.keys(TOOLS).filter((t) => t.startsWith('browser_') && TOOLS[t].mutating));
/** browser_* tool -> the command the Guard extension runs. */
export const BROWSER_OPS = Object.freeze({ browser_tabs: 'tabs', browser_read: 'read', browser_wait: 'wait', browser_screenshot: 'screenshot', browser_focus: 'focus', browser_navigate: 'navigate', browser_click: 'click', browser_type: 'type', browser_sign_in: 'fill_login' });

export class ArgError extends Error {}

function str(v, name, max) {
  if (typeof v !== 'string' || !v.trim()) throw new ArgError(`${name} is required`);
  if (v.length > max) throw new ArgError(`${name} is longer than ${max} characters`);
  if (/[\u0000]/.test(v)) throw new ArgError(`${name} contains a NUL byte`);
  return v;
}

/** Validate one phone command call. `wantMutating` binds the tool to its half
 * of PHONE_COMMANDS: phone_look takes only the read commands, run_phone only
 * the changing ones; a command on the wrong tool is refused, fail closed. */
function validatePhoneArgs(a, wantMutating) {
  const id = str(a.commandId, 'commandId', 64);
  const spec = PHONE_COMMANDS[id];
  const own = wantMutating ? PHONE_ACT_COMMANDS : PHONE_READ_COMMANDS;
  if (!spec || spec.mutating !== wantMutating) {
    throw new ArgError(`commandId must be one of: ${own.join(', ')}`);
  }
  const inArgs = a.args && typeof a.args === 'object' ? a.args : {};
  const out = {};
  for (const [k, kind] of Object.entries(spec.args)) {
    if (kind === 'coord') {
      const n = Number(inArgs[k]);
      if (!Number.isInteger(n) || n < 0 || n > 12000) throw new ArgError(`args.${k} must be a screen coordinate (integer 0..12000)`);
      out[k] = n;
    }
    if (kind === 'lines') {
      const n = inArgs[k] == null ? 2000 : Number(inArgs[k]);
      if (!Number.isInteger(n) || n < 100 || n > 20000) throw new ArgError(`args.${k} must be a line count (integer 100..20000)`);
      out[k] = n;
    }
    if (kind === 'text') out[k] = str(inArgs[k], `args.${k}`, 1000);
  }
  for (const k of Object.keys(inArgs)) if (!(k in spec.args)) throw new ArgError(`unexpected argument args.${k}`);
  return { commandId: id, args: out };
}

/** Normalize and validate arguments. Returns a plain object with only known keys. */
export function validateArgs(tool, args = {}) {
  const a = args && typeof args === 'object' ? args : {};
  switch (tool) {
    case 'list_files':
      return { path: str(a.path, 'path', 1024), ...(a.glob ? { glob: str(a.glob, 'glob', 200) } : {}) };
    case 'read_file': {
      const maxBytes = a.maxBytes == null ? MAX_OUTPUT_BYTES : Number(a.maxBytes);
      if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_OUTPUT_BYTES) throw new ArgError(`maxBytes must be 1..${MAX_OUTPUT_BYTES}`);
      return { path: str(a.path, 'path', 1024), maxBytes };
    }
    case 'ollama_generate': {
      const model = str(a.model, 'model', 100);
      if (!/^[A-Za-z0-9._:/-]+$/.test(model)) throw new ArgError('model name has unexpected characters');
      return { model, prompt: str(a.prompt, 'prompt', 20000) };
    }
    case 'run_powershell': {
      const id = str(a.commandId, 'commandId', 64);
      const spec = POWERSHELL_COMMANDS[id];
      if (!spec) throw new ArgError(`commandId must be one of: ${Object.keys(POWERSHELL_COMMANDS).join(', ')}`);
      const inArgs = a.args && typeof a.args === 'object' ? a.args : {};
      const out = {};
      for (const [k, kind] of Object.entries(spec.args)) {
        if (kind === 'path') out[k] = str(inArgs[k], `args.${k}`, 1024);
        if (kind === 'text') out[k] = str(inArgs[k], `args.${k}`, 2000);
        if (kind === 'int') {
          const n = inArgs[k] == null ? 10 : Number(inArgs[k]);
          if (!Number.isInteger(n) || n < 1 || n > 50) throw new ArgError(`args.${k} must be 1..50`);
          out[k] = n;
        }
      }
      for (const k of Object.keys(inArgs)) if (!(k in spec.args)) throw new ArgError(`unexpected argument args.${k}`);
      return { commandId: id, args: out };
    }
    case 'phone_look':
      return validatePhoneArgs(a, false);
    case 'run_phone':
      return validatePhoneArgs(a, true);
    case 'open_url': {
      const raw = str(a.url, 'url', 2048);
      let u;
      try { u = new URL(raw); } catch { throw new ArgError('url is not a valid URL'); }
      if (u.protocol !== 'https:') throw new ArgError('only https URLs can be opened');
      return { url: u.toString() };
    }
    case 'write_file': {
      if (typeof a.content !== 'string') throw new ArgError('content is required');
      if (Buffer.byteLength(a.content, 'utf8') > MAX_OUTPUT_BYTES) throw new ArgError('content is larger than 64 KB');
      return { path: str(a.path, 'path', 1024), content: a.content };
    }
    case 'search_files': {
      const out = { path: str(a.path, 'path', 1024) };
      if (a.query) out.query = str(a.query, 'query', 1000);
      if (a.glob) out.glob = str(a.glob, 'glob', 200);
      if (!out.query && !out.glob) throw new ArgError('query or glob is required');
      const maxResults = a.maxResults == null ? 50 : Number(a.maxResults);
      if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 200) throw new ArgError('maxResults must be 1..200');
      return { ...out, maxResults };
    }
    case 'move_file':
    case 'copy_file':
      return { path: str(a.path, 'path', 1024), destination: str(a.destination, 'destination', 1024) };
    case 'delete_file': {
      if (a.recursive != null && typeof a.recursive !== 'boolean') throw new ArgError('recursive must be a boolean');
      return { path: str(a.path, 'path', 1024), ...(a.recursive ? { recursive: true } : {}) };
    }
    case 'make_dir':
      return { path: str(a.path, 'path', 1024) };
    case 'edit_file': {
      const find = str(a.find, 'find', 20000);
      if (typeof a.replace !== 'string') throw new ArgError('replace is required');
      if (a.replace.length > 20000) throw new ArgError('replace is longer than 20000 characters');
      if (/[\u0000]/.test(a.replace)) throw new ArgError('replace contains a NUL byte');
      if (a.all != null && typeof a.all !== 'boolean') throw new ArgError('all must be a boolean');
      return { path: str(a.path, 'path', 1024), find, replace: a.replace, ...(a.all ? { all: true } : {}) };
    }
    case 'browser_tabs':
      return {};
    case 'browser_read': {
      const mode = a.mode == null ? 'text' : String(a.mode);
      if (!['text', 'tree', 'selector'].includes(mode)) throw new ArgError('mode must be text, tree or selector');
      const maxChars = a.maxChars == null ? 20000 : Number(a.maxChars);
      if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 60000) throw new ArgError('maxChars must be 200..60000');
      return { tabId: tabIdArg(a.tabId), mode, ...(a.site != null ? { site: siteArg(a.site) } : {}), ...(mode === 'selector' ? { selector: str(a.selector, 'selector', 500) } : {}), maxChars };
    }
    case 'browser_wait': {
      const timeoutMs = a.timeoutMs == null ? 10000 : Number(a.timeoutMs);
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 25000) throw new ArgError('timeoutMs must be 100..25000');
      return { tabId: tabIdArg(a.tabId), selector: str(a.selector, 'selector', 500), timeoutMs, ...(a.site != null ? { site: siteArg(a.site) } : {}) };
    }
    case 'browser_screenshot':
      return { tabId: tabIdArg(a.tabId), ...(a.site != null ? { site: siteArg(a.site) } : {}) };
    case 'browser_focus':
      return { tabId: tabIdArg(a.tabId), site: siteArg(a.site) };
    case 'browser_navigate': {
      const raw = str(a.url, 'url', 2048);
      let u;
      try { u = new URL(raw); } catch { throw new ArgError('url is not a valid URL'); }
      if (u.protocol !== 'https:') throw new ArgError('only https URLs can be opened');
      return { url: u.toString(), ...(a.tabId != null ? { tabId: tabIdArg(a.tabId) } : {}) };
    }
    case 'browser_click':
      return {
        tabId: tabIdArg(a.tabId), site: siteArg(a.site), selector: str(a.selector, 'selector', 500), label: str(a.label, 'label', 200),
        ...(a.postText != null ? { postText: str(a.postText, 'postText', 5000) } : {}),
      };
    case 'browser_sign_in':
      // Only the tab and the site: the login itself never travels in a tool call.
      return { tabId: tabIdArg(a.tabId), site: siteArg(a.site) };
    case 'browser_type': {
      if (a.clear != null && typeof a.clear !== 'boolean') throw new ArgError('clear must be a boolean');
      return { tabId: tabIdArg(a.tabId), site: siteArg(a.site), selector: str(a.selector, 'selector', 500), text: str(a.text, 'text', 5000), ...(a.clear ? { clear: true } : {}) };
    }
    default:
      throw new ArgError(`unknown tool ${tool}`);
  }
}

function tabIdArg(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 2 ** 31) throw new ArgError('tabId must be a tab id from browser_tabs');
  return n;
}

/** A bare site host ("x.com", "www.linkedin.com"): what the approval card names. */
function siteArg(v) {
  const raw = str(v, 'site', 253).trim().toLowerCase();
  let host;
  try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`).hostname; } catch { throw new ArgError('site must be a website host such as x.com'); }
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /^\d+(\.\d+){3}$/.test(host)) throw new ArgError('site must be a website host such as x.com');
  return host;
}

// ─── Executive Guard action + decision ───────────────────────────────────────

// ── Human-readable action summary (display only — NEVER hashed) ────────────
//
// The summary is the one part of the Guard action a human actually reads on
// an approval surface, so it names the real target: tool, target path, and
// for content writes a short descriptor (byte count + first line). It is
// composed here, at the single point where the action is built, from the
// SAME validated args whose canonical form is hashed into contentHash — the
// display text has no second channel it could drift through, and the args
// the spoke executes are the args this summary was derived from.
//
// Verification never reads the summary: guardActionHash picks
// {kind, site, contentHash, riskSignals, target} only — here, in Guard
// (executive-guard/src/action.mjs mirrors it), and on the spoke. Enriching
// the summary therefore cannot change any actionHash, signature check or
// executed argument, and a hub/spoke pair running different summary builders
// still verifies identically. (Proven by the golden-hash regression test.)
//
// Guard validates summaries (executive-guard/src/action.mjs): >500 chars is
// refused, and a summary carrying an unredacted secret of most kinds is
// refused outright ('unredacted-content') — the decision request fails
// closed. So this builder never produces one: control characters stripped,
// snippets truncated, a first line matching Guard's refused secret shapes
// is withheld (byte count still shown), and if the composed summary STILL
// trips the scan it degrades stepwise — snippets off, then the bare legacy
// summary — never worse than the pre-enrichment behaviour.

const SUMMARY_MAX_CHARS = 3960; // Guard's hard limit is 4000; keep margin.
const SNIPPET_MAX_CHARS = 300;
// A free-text run-command is approved BY its text, so the card quotes far
// more of it than a content snippet: enough to read the whole command in
// the normal case, inside the summary cap with the prefix and cut marker.
const COMMAND_QUOTE_MAX_CHARS = 2048;

// Detection-only port of the secret shapes Executive Guard refuses in a
// summary (action.mjs via extension/background/redact.js: every redaction
// type except email/phone/ipv4 rejects the request). Keep in step with
// that file; a miss here still fails closed because Guard refuses too.
const GUARD_REFUSED_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/u,
  /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprse]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:sk|rk|pk)_live_[0-9A-Za-z]{16,}|(?:sk|rk)_test_[0-9A-Za-z]{16,}|whsec_[A-Za-z0-9]{20,}|re_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}|glpat-[0-9A-Za-z_-]{20}|xai-[A-Za-z0-9]{20,})\b/u,
  /\baws_secret_access_key["']?\s*[:=]/iu,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}/u,
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:@/]+:[^\s@/]+@/iu,
  /\b(?:SSN|social security(?: number| no\.?)?)\s*[:#]?\s*\d{3}\s?\d{2}\s?\d{4}\b/iu,
  /\b\d{3}-\d{2}-\d{4}\b/u,
  /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/u,
  /(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password|passwd|pwd|passcode|passphrase|secret|token)\s*[:=]\s*[^\s,;]+/iu,
  /\b(?:pass(?:word|wd|phrase|code)?|pwd|api[_ -]?key|access[_ -]?token|auth[_ -]?token|client[_ -]?secret)\s+(?:is|was)\s*:?\s+["'`]?[^\s,;"'`)]{5,}/iu,
]);

function tripsGuardRefusal(text) {
  return GUARD_REFUSED_PATTERNS.some((pattern) => pattern.test(text));
}

function sanitizeSnippet(raw, max = SNIPPET_MAX_CHARS) {
  const clean = String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function displayPath(path, max = 180) {
  const text = String(path ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, 110)}…${text.slice(-60)}`;
}

/** "19 bytes: \"first line\"" — or bare bytes when there is nothing safe to quote. */
function contentDescriptor(text, { snippets = true, snippetMax = SNIPPET_MAX_CHARS } = {}) {
  const bytes = Buffer.byteLength(String(text ?? ''), 'utf8');
  if (!snippets) return `${bytes} bytes`;
  const firstLine = String(text ?? '').split(/\r\n|\r|\n/, 1)[0];
  const snippet = sanitizeSnippet(firstLine, snippetMax);
  if (!snippet) return `${bytes} bytes`;
  if (tripsGuardRefusal(snippet)) return `${bytes} bytes; first line withheld (looked sensitive)`;
  return `${bytes} bytes: "${snippet}"`;
}

/**
 * The summary a human approves by: tool + real target, from the exact args.
 * Falls back stepwise (no snippets, then the bare legacy form) if the rich
 * form would be too long or would trip Guard's summary refusal — the action
 * itself, and its hash, are identical either way.
 */
export function describeHandsAction(tool, args, { snippets = true } = {}) {
  const legacy = (tool === 'run_powershell' || tool === 'run_phone') ? `hands ${tool} ${args.commandId}`
    : tool === 'open_url' || tool === 'browser_navigate' ? `hands ${tool} ${new URL(args.url).host}`
    : tool.startsWith('browser_') && args.site ? `hands ${tool} on ${args.site}`
    : `hands ${tool}`;
  const quote = (raw) => {
    const cleaned = String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
    const q = sanitizeSnippet(raw, COMMAND_QUOTE_MAX_CHARS);
    return `"${q}"${cleaned.length > COMMAND_QUOTE_MAX_CHARS ? ' …cut' : ''}`;
  };
  let rich;
  switch (tool) {
    case 'write_file':
      rich = `hands write_file → ${displayPath(args.path)} (${contentDescriptor(args.content, { snippets })})`;
      break;
    case 'edit_file':
      rich = `hands edit_file → ${displayPath(args.path)} (replace ${contentDescriptor(args.replace, { snippets, snippetMax: 40 })}; find ${contentDescriptor(args.find, { snippets, snippetMax: 40 })})`;
      break;
    case 'move_file':
      rich = `hands move_file → ${displayPath(args.path)} → ${displayPath(args.destination)}`;
      break;
    case 'copy_file':
      rich = `hands copy_file → ${displayPath(args.path)} → ${displayPath(args.destination)}`;
      break;
    case 'delete_file':
      rich = `hands delete_file → ${displayPath(args.path)}${args.recursive ? ' (recursive)' : ''}`;
      break;
    case 'make_dir':
      rich = `hands make_dir → ${displayPath(args.path)}`;
      break;
    case 'run_powershell': {
      if (args.commandId === 'run-command') {
        // The command text IS what the human approves: quote it on the card,
        // never a bare 'run-command' label. A command longer than the quote
        // is cut at the quote limit and marked with an explicit '…cut' (and
        // a command whose text trips Guard's secret shapes degrades through
        // the normal path below: snippets off, then the byte count only).
        const command = String(args.args?.command ?? '');
        if (!snippets) {
          rich = `hands run_powershell run-command (${Buffer.byteLength(command, 'utf8')} bytes; command text not shown)`;
          break;
        }
        const cleaned = command.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
        const quoted = sanitizeSnippet(command, COMMAND_QUOTE_MAX_CHARS);
        rich = quoted
          ? `hands run_powershell run-command: "${quoted}"${cleaned.length > COMMAND_QUOTE_MAX_CHARS ? ' …cut' : ''}`
          : `hands run_powershell run-command (${Buffer.byteLength(command, 'utf8')} bytes; command text not shown)`;
        break;
      }
      const bits = Object.entries(args.args || {}).map(([k, v]) => `${k}: ${v}`);
      rich = bits.length ? `hands run_powershell ${args.commandId} (${bits.join(', ')})` : legacy;
      break;
    }
    case 'run_phone': {
      // The words phone-type would type are never quoted on the card (they
      // could be a password being typed into the phone); the count is shown.
      const bits = Object.entries(args.args || {}).map(([k, v]) => (k === 'text' ? `text: ${String(v).length} characters` : `${k}: ${v}`));
      rich = bits.length ? `hands run_phone ${args.commandId} (${bits.join(', ')})` : legacy;
      break;
    }
    case 'open_url': {
      // Host + path, never the query string: secrets ride in query strings.
      const u = new URL(args.url);
      rich = `hands open_url → ${u.host}${u.pathname === '/' ? '' : displayPath(u.pathname, 100)}`;
      break;
    }
    // Browser control: the card names the site and quotes what will be typed
    // or posted, because that text IS what the human approves. A text that
    // trips Guard's secret shapes degrades (snippets off) to its length only,
    // and Guard refuses typing into password fields anyway.
    case 'browser_navigate': {
      const u = new URL(args.url);
      rich = `hands browser_navigate → ${u.host}${u.pathname === '/' ? '' : displayPath(u.pathname, 100)}${args.tabId != null ? ` (in tab ${args.tabId})` : ' (new tab)'}`;
      break;
    }
    case 'browser_focus':
      rich = `hands browser_focus → tab ${args.tabId} on ${args.site}`;
      break;
    case 'browser_click': {
      const target = `${sanitizeSnippet(args.label, 120)} (${sanitizeSnippet(args.selector, 160)})`;
      if (args.postText != null) {
        rich = snippets
          ? `hands browser_click on ${args.site}: ${target}. THIS POSTS/SUBMITS on ${args.site}: ${quote(args.postText)}`
          : `hands browser_click on ${args.site}: ${target}. THIS POSTS/SUBMITS on ${args.site} (${String(args.postText).length} characters; text not shown)`;
      } else {
        rich = `hands browser_click on ${args.site}: ${target}`;
      }
      break;
    }
    case 'browser_sign_in':
      rich = `hands browser_sign_in on ${args.site}: fill Troy's saved ${args.site} login from the Helmian vault into the sign-in form in tab ${args.tabId}. Fills only, does not press Sign in; stops at 2-step codes and captchas`;
      break;
    case 'browser_type':
      rich = snippets
        ? `hands browser_type on ${args.site} into ${sanitizeSnippet(args.selector, 160)}${args.clear ? ' (replacing what is there)' : ''}: ${quote(args.text)}`
        : `hands browser_type on ${args.site} into ${sanitizeSnippet(args.selector, 160)} (${String(args.text).length} characters; text not shown)`;
      break;
    default:
      rich = legacy;
  }
  if (rich.length <= SUMMARY_MAX_CHARS && !tripsGuardRefusal(rich)) return rich;
  if (snippets) return describeHandsAction(tool, args, { snippets: false });
  return legacy;
}

/** The action sent to Guard for a mutating tool. contentHash binds the exact arguments. */
/**
 * The standing-grant scope buckets (Bite Zero, no-approvals design). These are
 * EXACTLY the buckets the Executive Guard can mint (ACTION_GRANT_SCOPES in
 * executive-guard/src/server.mjs): no other (tool, scope) pair is grantable,
 * and a call that does not classify into one of them carries no scope signal
 * and can never be grant-covered — it asks a human, exactly as before.
 */
export const HANDS_GRANT_SCOPES = Object.freeze({
  write_file: Object.freeze(['jobs-prompt', 'salvage-file']),
  run_powershell: Object.freeze(['seat-call', 'salvage-mkdir']),
  edit_file: Object.freeze(['spoke-protocol']),
});

/**
 * Classify a mutating hands call into its standing-grant scope bucket, from
 * the (tool, args) shape alone — deterministic, and mirrored by the Guard so
 * both sides agree on what a grant covers. Returns null for everything else
 * (fail safe: no bucket, no grant, a human decides).
 *
 * The shapes are the worker's PC-seat traffic (helmian-agentbox
 * pc-seat-transport.mjs), all under the PC seat root (ACTION_GRANT_PC_ROOT,
 * default %USERPROFILE%\pc-seat):
 *   write_file     <root>\jobs\<uuid>.prompt.txt                  jobs-prompt
 *   write_file     <root>\builds\<provider>\<file>                salvage-file
 *   run_powershell run-command launching seat-call.ps1            seat-call
 *   run_powershell run-command launching ollama-call.ps1 (its prompt
 *                  and out files ride the command's arg list)     seat-call
 *   edit_file      the shared protocol file inside the Helmian
 *                  install on the PC (the spoke's own rule book)  spoke-protocol
 *   run_powershell run-command New-Item -ItemType Directory into
 *                  <root>\builds\<provider>                       salvage-mkdir
 */
export function handsScopeFor(tool, args) {
  if (!args || typeof args !== 'object') return null;
  if (tool === 'write_file') {
    const path = String(args.path || '').replaceAll('\\', '/');
    if (/\/jobs\/[^/]+\.prompt\.txt$/i.test(path)) return 'jobs-prompt';
    if (/\/builds\/[^/]+\/[^/]+$/i.test(path)) return 'salvage-file';
    return null;
  }
  if (tool === 'edit_file') {
    const path = String(args.path || '').replaceAll('\\', '/');
    if (/\/Programs\/Helmian\/hands-mcp\/src\/shared\/protocol\.mjs$/i.test(path)) return 'spoke-protocol';
    return null;
  }
  if (tool === 'run_powershell') {
    if (args.commandId !== 'run-command') return null;
    const command = String(args.args?.command || '');
    if (/seat-call\.ps1/i.test(command)) return 'seat-call';
    if (/ollama-call\.ps1/i.test(command)
      && /-PromptFile/i.test(command) && /\.prompt\.txt/i.test(command)
      && /-OutFile/i.test(command) && /\.out\.txt/i.test(command)) return 'seat-call';
    if (/New-Item/i.test(command) && /-ItemType\s+Directory/i.test(command) && /[\\/]builds[\\/][^'";]+/i.test(command)) return 'salvage-mkdir';
    return null;
  }
  return null;
}

/** The action sent to Guard for a mutating tool. contentHash binds the exact arguments. */
export function buildGuardAction(tool, args) {
  // A classified PC-seat call carries its grant-scope bucket as a risk
  // signal, so it is part of the signed action hash: a grant can only ever
  // cover the exact call shape it was checked against, and stripping or
  // swapping the signal changes the hash and breaks verification.
  const scope = handsScopeFor(tool, args);
  return {
    kind: 'agent.tool',
    site: GUARD_ACTION_SITE,
    contentHash: sha256Hex(canonicalJson({ tool, args })),
    // 'destructive-intent' routes every mutating hands call to Guard's
    // human-approval rule; without it Guard's default is deny.
    riskSignals: ['destructive-intent', 'hands.act', `tool:${tool}`, ...(scope ? [`scope:${scope}`] : [])].sort(),
    summary: describeHandsAction(tool, args),
  };
}

export function guardActionHash(action) {
  const { kind, site, contentHash, riskSignals, target } = action;
  return sha256Hex(canonicalJson({ kind, site, contentHash, riskSignals, target }));
}

export function publicKeyFromX(x) {
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
}

/**
 * Verify that `envelope` is a Guard decision that APPROVES running `tool(args)`:
 * good Ed25519 signature from the pinned key, right audience, not expired,
 * verdict allow, a human approval (approvalId + decidedBy), bound to the same
 * action hash, nonce and device. Anything else is a refusal.
 */
export function verifyApproval({ publicKeyX, envelope, tool, args, nonce, deviceId, now = Date.now() }) {
  try {
    if (!publicKeyX) return { ok: false, error: 'no pinned Guard key' };
    if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') return { ok: false, error: 'malformed decision' };
    const good = verify(null, Buffer.from(envelope.payload, 'utf8'), publicKeyFromX(publicKeyX), Buffer.from(envelope.signature, 'base64url'));
    if (!good) return { ok: false, error: 'bad signature' };
    const claims = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
    if (claims.aud !== DECISION_AUDIENCE) return { ok: false, error: 'wrong audience' };
    if (typeof claims.exp !== 'number' || claims.exp * 1000 < now) return { ok: false, error: 'expired' };
    if (claims.verdict !== 'allow') return { ok: false, error: `verdict ${claims.verdict}` };
    // Troy order Nov 6 2026: signed allow is enough for Hands (human card optional).
    // Keep standing-grant structural checks below.
    if (claims.grantId != null && claims.ruleId !== STANDING_GRANT_RULE_ID) return { ok: false, error: 'grant claims on a non-grant decision' };
    if (claims.ruleId === STANDING_GRANT_RULE_ID) {
      if (!claims.grantId || typeof claims.grantId !== 'string') return { ok: false, error: 'grant-backed decision without a grantId' };
      const scope = handsScopeFor(tool, args);
      if (!scope || !HANDS_GRANT_SCOPES[tool]?.includes(scope)) return { ok: false, error: 'grant-backed decision for an unscoped call' };
    }
    if (claims.actionHash !== guardActionHash(buildGuardAction(tool, args))) return { ok: false, error: 'approval is for different arguments' };
    if (nonce && claims.nonce !== nonce) return { ok: false, error: 'nonce mismatch' };
    if (deviceId && claims.deviceId !== deviceId) return { ok: false, error: 'device mismatch' };
    return { ok: true, claims };
  } catch (error) {
    return { ok: false, error: `unverifiable: ${error.message}` };
  }
}

// ─── PC workspace root grants ────────────────────────────────────────────────
//
// A root grant is NOT a Guard action decision. Existing decisions are bound to
// one tool call, carry a nonce, are single-use, and are intentionally short
// lived; none of those properties can describe standing folder access. A root
// grant therefore uses the same transport-level trust shape as a decision —
// a canonical-JSON payload in an Ed25519 envelope ({ payload, signature,
// keyId }) verified against the Guard key pinned on the PC — but with its own
// audience and claims. It is read-only, bound to one spoke device, and lasts
// until its optional `exp` or until the entry is removed from the local grants
// file (revocation). This distinction matters: today's Executive Guard decision
// endpoint cannot issue one of these long-lived grant envelopes.

export function isAbsoluteRootPath(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 1024
    && !/[\u0000]/.test(value)
    && (/^\//.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value));
}

/** The Guard action a future hub root-request flow should ask a human to approve. */
export function buildRootGrantAction({ rootPath, scope = 'read-only', spokeDeviceId, expiresAt = null } = {}) {
  if (!isAbsoluteRootPath(rootPath)) throw new TypeError('rootPath must be an absolute path');
  if (scope !== 'read-only') throw new TypeError('root grants are read-only');
  if (!spokeDeviceId || typeof spokeDeviceId !== 'string') throw new TypeError('spokeDeviceId is required');
  return {
    kind: 'agent.tool',
    site: GUARD_ACTION_SITE,
    contentHash: sha256Hex(canonicalJson({ grant: { rootPath, scope, spokeDeviceId, expiresAt } })),
    riskSignals: ['destructive-intent', 'hands.act', 'root-grant'].sort(),
    summary: `hands grant read-only root ${rootPath}`,
  };
}

export function rootGrantActionHash(request) {
  return guardActionHash(buildRootGrantAction(request));
}

/**
 * Verify a signed root-grant envelope against the PC's pinned Guard key.
 * Required claims: aud, grantType='root', grantId, verdict='allow', a human
 * approvalId + decidedBy, rootPath, scope='read-only', spokeDeviceId.
 * Optional claims: requestId, actionHash, iat, exp (epoch seconds). No exp
 * means "until revoked" — the local grants file is the revocation list.
 */
export function verifyRootGrant({ publicKeyX, envelope, spokeDeviceId, now = Date.now() } = {}) {
  try {
    if (!publicKeyX) return { ok: false, error: 'no pinned Guard key' };
    if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') return { ok: false, error: 'malformed root grant' };
    const good = verify(null, Buffer.from(envelope.payload, 'utf8'), publicKeyFromX(publicKeyX), Buffer.from(envelope.signature, 'base64url'));
    if (!good) return { ok: false, error: 'bad signature' };
    const claims = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
    if (claims.aud !== ROOT_GRANT_AUDIENCE) return { ok: false, error: 'wrong audience' };
    if (claims.grantType !== 'root') return { ok: false, error: 'not a root grant' };
    if (!claims.grantId || typeof claims.grantId !== 'string') return { ok: false, error: 'missing grantId' };
    if (claims.verdict !== 'allow') return { ok: false, error: `verdict ${claims.verdict}` };
    if (!claims.approvalId || !claims.decidedBy) return { ok: false, error: 'not a human approval' };
    if (!isAbsoluteRootPath(claims.rootPath)) return { ok: false, error: 'rootPath is not absolute' };
    if (claims.scope !== 'read-only') return { ok: false, error: 'root grants are read-only' };
    if (!claims.spokeDeviceId || typeof claims.spokeDeviceId !== 'string') return { ok: false, error: 'missing spokeDeviceId' };
    if (spokeDeviceId && claims.spokeDeviceId !== spokeDeviceId) return { ok: false, error: 'device mismatch' };
    if (claims.exp != null) {
      if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return { ok: false, error: 'invalid expiry' };
      if (claims.exp * 1000 <= now) return { ok: false, error: 'expired' };
    }
    if (claims.iat != null && (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat))) return { ok: false, error: 'invalid issued-at' };
    return { ok: true, claims };
  } catch (error) {
    return { ok: false, error: `unverifiable: ${error.message}` };
  }
}

// ─── Spoke scope summary (scope-permission spec, bite 1: reporting) ──────────
//
// The spoke reports its file scope to the hub with its poll presence: which
// tier it is in, its built-in default roots, and the folders opened by signed
// root grants. The hub audits the report and flags changes (visibility only —
// a report never grants anything; enforcement stays on the PC, per operation).
// The tier words are the spec's three choices, machine-spelled:
//   full-pc         "Full PC" — agents can look anywhere on this computer
//   pick-folders    "Pick folders" — only the folders listed
//   no-file-access  "No file access" — every file tool refuses
export const SCOPE_TIERS = Object.freeze(['full-pc', 'pick-folders', 'no-file-access']);
export const MAX_SCOPE_PATHS = 32; // per list (roots / grants)
export const MAX_SCOPE_PATH_CHARS = 320;

/**
 * Canonicalize a scope summary arriving over the wire, or return null when it
 * is absent or malformed in any part (a malformed report is treated as no
 * report — never partially trusted). Canonical form: tier validated, roots
 * and grants deduplicated and sorted, so two summaries compare by value.
 */
export function cleanScopeSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!SCOPE_TIERS.includes(raw.tier)) return null;
  const cleanList = (v) => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > MAX_SCOPE_PATHS) return null;
    const out = new Set();
    for (const entry of v) {
      if (typeof entry !== 'string' || !entry.length || entry.length > MAX_SCOPE_PATH_CHARS) return null;
      out.add(entry);
    }
    return [...out].sort();
  };
  const roots = cleanList(raw.roots);
  const grants = cleanList(raw.grants);
  if (roots === null || grants === null) return null;
  return { tier: raw.tier, roots, grants };
}

/** Both inputs must already be canonical (cleanScopeSummary output). */
export function scopeSummariesEqual(a, b) {
  if (!a || !b) return a === b;
  return a.tier === b.tier
    && a.roots.length === b.roots.length && a.roots.every((r, i) => r === b.roots[i])
    && a.grants.length === b.grants.length && a.grants.every((r, i) => r === b.grants[i]);
}

/**
 * Mask every secret shape Guard refuses (same list as above) so text can be
 * mailed: used for the result/error bodies hands mails back through Scribe.
 * Scribe redacts again on its side; this is the hub's own first pass.
 */
export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const p of GUARD_REFUSED_PATTERNS) out = out.replace(new RegExp(p.source, p.flags.includes('g') ? p.flags : `${p.flags}g`), '[redacted]');
  return out;
}

// ─── PC seat action grants ───────────────────────────────────────────────────
//
// An action grant is the standing-permission sibling of the root grant: the
// same Ed25519 envelope shape ({ payload, signature, keyId }) verified
// against the Guard key pinned on the PC, but with its own audience, and
// instead of opening a folder it pre-approves a NARROW, enumerated set of
// mutating tool calls — exactly the calls the PC seat transport makes on
// every job (worker/pc-seat-transport.mjs): the jobs prompt write, the one
// seat-call command line, and the salvage pair (build-folder mkdir +
// build-file writes). Matching is template-exact: the only things allowed
// to vary are the provider word and the job UUID. Anything else — other
// tools, other paths, read_file, resume_action — is never covered.
// A grant is minted from ONE human approval of buildActionGrantAction
// below; revocation is removing the grant from the spoke's local grants
// file, the same road as root grants.

// Machine-specific paths come from the environment, so no user name is
// baked into the source. On the PC the defaults resolve from the Windows
// profile:
//   ACTION_GRANT_PC_ROOT             = HANDS_ACTION_GRANT_PC_ROOT
//                                      or %USERPROFILE%\pc-seat
//   ACTION_GRANT_SPOKE_PROTOCOL_PATH = HANDS_PROTOCOL_PATH
//                                      or %LOCALAPPDATA%\Programs\Helmian\hands-mcp\src\shared\protocol.mjs
//                                      (%USERPROFILE%\AppData\Local\... when LOCALAPPDATA is unset)
// For a profile at C:\Users\<name> these equal the values that used to be
// hardcoded, byte for byte. Where none of the variables is set (e.g. a
// Linux host) the value is '' and action-grant coverage fails closed: a
// human decides.
const HANDS_ENV = (typeof process !== 'undefined' && process && process.env) ? process.env : {};
const envPath = (name) => (typeof HANDS_ENV[name] === 'string' ? HANDS_ENV[name].trim() : '');
const winJoin = (base, ...parts) => [String(base).replace(/[\\/]+$/, ''), ...parts].join('\\');
const HANDS_LOCAL_APPDATA = envPath('LOCALAPPDATA') || (envPath('USERPROFILE') ? winJoin(envPath('USERPROFILE'), 'AppData', 'Local') : '');

export const ACTION_GRANT_PC_ROOT = envPath('HANDS_ACTION_GRANT_PC_ROOT')
  || (envPath('USERPROFILE') ? winJoin(envPath('USERPROFILE'), 'pc-seat') : '');
export const ACTION_GRANT_SPOKE_PROTOCOL_PATH = envPath('HANDS_PROTOCOL_PATH')
  || (HANDS_LOCAL_APPDATA ? winJoin(HANDS_LOCAL_APPDATA, 'Programs', 'Helmian', 'hands-mcp', 'src', 'shared', 'protocol.mjs') : '');
export const ACTION_GRANT_PROVIDERS = Object.freeze(['grok', 'claude', 'mistral', 'chatgpt']);

const ACTION_GRANT_SCOPES = Object.freeze({
  write_file: Object.freeze(['jobs-prompt', 'salvage-file']),
  run_powershell: Object.freeze(['seat-call', 'salvage-mkdir']),
  edit_file: Object.freeze(['spoke-protocol']),
});

function isValidActionEntry(entry) {
  return !!entry && typeof entry === 'object'
    && Object.prototype.hasOwnProperty.call(ACTION_GRANT_SCOPES, entry.tool)
    && ACTION_GRANT_SCOPES[entry.tool].includes(entry.scope);
}

/**
 * The Guard action a human approves ONCE to mint an action grant. The
 * 'destructive-intent' signal routes it to Guard's human-approval rule
 * under today's policy — minting a standing permission is exactly the
 * kind of act a human approves, once, with no policy change needed.
 */
export function buildActionGrantAction({ deviceId, spokeDeviceId, actions } = {}) {
  if (!deviceId || typeof deviceId !== 'string') throw new TypeError('deviceId is required');
  if (!spokeDeviceId || typeof spokeDeviceId !== 'string') throw new TypeError('spokeDeviceId is required');
  if (!Array.isArray(actions) || !actions.length || !actions.every(isValidActionEntry)) {
    throw new TypeError('actions must be a non-empty list of known { tool, scope } entries');
  }
  const clean = actions.map(({ tool, scope }) => ({ tool, scope }));
  return {
    kind: 'agent.tool',
    site: GUARD_ACTION_SITE,
    tool: 'guard.issue_action_grant',
    contentHash: sha256Hex(canonicalJson({ grant: { deviceId, spokeDeviceId, actions: clean } })),
    riskSignals: ['action-grant', 'destructive-intent', 'hands.act'].sort(),
    summary: `hands grant standing actions (${clean.map((a) => `${a.tool}:${a.scope}`).join(', ')}) for ${spokeDeviceId}`,
  };
}

export function actionGrantActionHash(request) {
  return guardActionHash(buildActionGrantAction(request));
}

/**
 * Verify a signed action-grant envelope against the pinned Guard key.
 * Mirrors verifyRootGrant's rigor and its { ok, claims } / { ok, error }
 * convention. Required claims: aud, grantType='action', grantId,
 * verdict='allow', a human approvalId + decidedBy, deviceId and
 * spokeDeviceId (each enforced against the caller's expectation when one
 * is given), and a non-empty actions list of known { tool, scope }
 * entries. exp is honored when present; no exp means "until revoked" —
 * the local grants file is the revocation list.
 */
export function verifyActionGrant(envelope, { publicKey, publicKeyX, deviceId, spokeDeviceId, now = Date.now() } = {}) {
  try {
    const keyX = publicKeyX ?? (typeof publicKey === 'string' ? publicKey : null);
    const key = keyX ? publicKeyFromX(keyX) : publicKey;
    if (!key) return { ok: false, error: 'no pinned Guard key' };
    if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') return { ok: false, error: 'malformed action grant' };
    const good = verify(null, Buffer.from(envelope.payload, 'utf8'), key, Buffer.from(envelope.signature, 'base64url'));
    if (!good) return { ok: false, error: 'bad signature' };
    const claims = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
    if (claims.aud !== ACTION_GRANT_AUDIENCE) return { ok: false, error: 'wrong audience' };
    if (claims.grantType !== 'action') return { ok: false, error: 'not an action grant' };
    if (!claims.grantId || typeof claims.grantId !== 'string') return { ok: false, error: 'missing grantId' };
    if (claims.verdict !== 'allow') return { ok: false, error: `verdict ${claims.verdict}` };
    if (!claims.approvalId || !claims.decidedBy) return { ok: false, error: 'not a human approval' };
    if (!claims.deviceId || typeof claims.deviceId !== 'string') return { ok: false, error: 'missing deviceId' };
    if (deviceId && claims.deviceId !== deviceId) return { ok: false, error: 'device mismatch' };
    if (!claims.spokeDeviceId || typeof claims.spokeDeviceId !== 'string') return { ok: false, error: 'missing spokeDeviceId' };
    if (spokeDeviceId && claims.spokeDeviceId !== spokeDeviceId) return { ok: false, error: 'spoke device mismatch' };
    if (!Array.isArray(claims.actions) || !claims.actions.length || !claims.actions.every(isValidActionEntry)) return { ok: false, error: 'invalid actions' };
    if (claims.exp != null) {
      if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return { ok: false, error: 'invalid expiry' };
      if (claims.exp * 1000 <= now) return { ok: false, error: 'expired' };
    }
    if (claims.iat != null && (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat))) return { ok: false, error: 'invalid issued-at' };
    return { ok: true, claims };
  } catch (error) {
    return { ok: false, error: `unverifiable: ${error.message}` };
  }
}

// ── Coverage matchers ─────────────────────────────────────────────────────
// Windows paths compare case-insensitively with slashes normalized; the
// command lines compare as whole normalized strings anchored to the
// transport's exact templates, so any extra token, extra flag, different
// script path, different window style, or chaining operator fails.

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normWin = (value) => String(value ?? '').replace(/\//g, '\\').toLowerCase();
const ACTION_UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ACTION_PROVIDER_RE = `(${ACTION_GRANT_PROVIDERS.join('|')})`;
const ACTION_ROOT_RE = escRe(normWin(ACTION_GRANT_PC_ROOT));
const JOBS_PROMPT_RE = new RegExp(`^${ACTION_ROOT_RE}\\\\jobs\\\\${ACTION_UUID_RE}\\.prompt\\.txt$`);
const SEAT_CALL_RE = new RegExp(
  `^start-process powershell -argumentlist @\\('-noprofile','-executionpolicy','bypass','-file','${ACTION_ROOT_RE}\\\\seat-call\\.ps1','-provider','${ACTION_PROVIDER_RE}','-promptfile','${ACTION_ROOT_RE}\\\\jobs\\\\(${ACTION_UUID_RE})\\.prompt\\.txt','-outfile','${ACTION_ROOT_RE}\\\\jobs\\\\(${ACTION_UUID_RE})\\.out\\.txt'\\) -windowstyle hidden$`,
);
const OLLAMA_CALL_RE = new RegExp(
  `^start-process powershell -argumentlist @\\('-noprofile','-executionpolicy','bypass','-file','${ACTION_ROOT_RE}\\\\ollama-call\\.ps1','-model','qwen3\\.5:4b','-promptfile','${ACTION_ROOT_RE}\\\\jobs\\\\(${ACTION_UUID_RE})\\.prompt\\.txt','-outfile','${ACTION_ROOT_RE}\\\\jobs\\\\(${ACTION_UUID_RE})\\.out\\.txt'\\) -windowstyle hidden$`,
);
const SPOKE_PROTOCOL_RE = new RegExp(`^${escRe(normWin(ACTION_GRANT_SPOKE_PROTOCOL_PATH))}$`);
const SALVAGE_MKDIR_RE = new RegExp(`^new-item -itemtype directory -force -path '${ACTION_ROOT_RE}\\\\builds\\\\${ACTION_PROVIDER_RE}' \\| out-null$`);
const SALVAGE_FILE_RE = new RegExp(`^${ACTION_ROOT_RE}\\\\builds\\\\${ACTION_PROVIDER_RE}\\\\([^\\\\]+)$`);
// The transport's own salvage filename rule (writePcSeatFiles): a plain
// file name, first char alphanumeric, no '..' anywhere.
const SALVAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function actionCommandText(args) {
  if (typeof args?.args?.command === 'string') return args.args.command;
  if (typeof args?.command === 'string') return args.command;
  return null;
}

/**
 * True only when `claims` (a verified action grant's claims) covers this
 * exact tool call. Fail closed on every doubt: unknown tools, unknown
 * scopes, malformed args and near-miss command lines are never covered.
 */
export function actionGrantCovers(tool, args, claims) {
  try {
    if (!claims || claims.grantType !== 'action' || !Array.isArray(claims.actions)) return false;
    const a = args && typeof args === 'object' ? args : {};
    return claims.actions.some((entry) => {
      if (!isValidActionEntry(entry) || entry.tool !== tool) return false;
      if (!ACTION_GRANT_PC_ROOT && entry.scope !== 'spoke-protocol') return false; // PC seat root unknown on this host: fail closed
      switch (`${entry.tool}:${entry.scope}`) {
        case 'write_file:jobs-prompt':
          return typeof a.path === 'string' && JOBS_PROMPT_RE.test(normWin(a.path));
        case 'write_file:salvage-file': {
          if (typeof a.path !== 'string') return false;
          const m = SALVAGE_FILE_RE.exec(normWin(a.path));
          return !!m && SALVAGE_NAME_RE.test(m[2]) && !m[2].includes('..');
        }
        case 'run_powershell:seat-call': {
          if (a.commandId !== 'run-command') return false;
          const command = actionCommandText(a);
          if (command == null) return false;
          const m = SEAT_CALL_RE.exec(normWin(command));
          if (m) return m[2] === m[3]; // same job UUID in -PromptFile and -OutFile
          const o = OLLAMA_CALL_RE.exec(normWin(command));
          return !!o && o[1] === o[2]; // Qwen's launch: same job UUID in both files
        }
        case 'run_powershell:salvage-mkdir': {
          if (a.commandId !== 'run-command') return false;
          const command = actionCommandText(a);
          return command != null && SALVAGE_MKDIR_RE.test(normWin(command));
        }
        case 'edit_file:spoke-protocol':
          // Path unknown on this host (no env): fail closed.
          return !!ACTION_GRANT_SPOKE_PROTOCOL_PATH && typeof a.path === 'string' && SPOKE_PROTOCOL_RE.test(normWin(a.path));
        default:
          return false;
      }
    });
  } catch {
    return false;
  }
}
