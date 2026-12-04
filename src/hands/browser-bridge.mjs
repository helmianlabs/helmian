// Helmian hands: the spoke's end of Guard browser control.
//
// The Hands browser_* tools run in the user's own signed-in Chrome through the
// Helmian Guard extension. Chrome only lets an extension talk to a local
// program through Native Messaging, and it launches that program itself
// (bin/helmian-browser-host.mjs, registered as "com.helmian.browser"). So the
// spoke listens on a LOCAL pipe (a Windows named pipe, or a Unix socket
// elsewhere — never a TCP port) and the native host connects to it.
//
//   hub job ──> spoke executor ──> this bridge ──pipe──> native host ──stdio──> Guard
//
// Who may connect: the pipe name is random per start, and a client must
// answer an HMAC challenge with the per-start secret the spoke writes to
// %APPDATA%\Helmian\browser-bridge.json (the user's own profile; the spoke's
// file tools already refuse that folder). One host is active at a time.
//
// This channel is separate from AutoNudge (com.helmian.spoke / the Scribe
// spoke's IPC); it carries only helmian:browser-* messages.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { homedir, platform, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const BROWSER_CAPABILITY = 'guard-browser';
export const BROWSER_COMMAND_TYPE = 'helmian:browser-command';
export const BROWSER_RESULT_TYPE = 'helmian:browser-result';
export const BROWSER_HELLO_TYPE = 'helmian:browser-hello';
// Vault sign-in: Guard asks for the login of the command it is running; the
// spoke answers once, on the same connection, and never logs the answer.
export const BROWSER_CREDENTIAL_REQUEST_TYPE = 'helmian:browser-credential-request';
export const BROWSER_CREDENTIAL_TYPE = 'helmian:browser-credential';
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

export function defaultBrowserSessionPath() {
  const base = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return join(base, 'Helmian', 'browser-bridge.json');
}

export function defaultPipePath(id, plat = platform()) {
  return plat === 'win32' ? `\\\\.\\pipe\\helmian-browser-${id}` : join(tmpdir(), `helmian-browser-${id}.sock`);
}

export function authProof(secret, nonce) {
  return createHmac('sha256', String(secret)).update(`helmian-browser-v1:${nonce}`).digest('hex');
}

function proofMatches(secret, nonce, proof) {
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) return false;
  const want = Buffer.from(authProof(secret, nonce), 'hex');
  return timingSafeEqual(want, Buffer.from(proof, 'hex'));
}

/** Newline-delimited JSON over a stream, with a size cap. */
export function lineReader(onMessage, onError = () => {}) {
  let buf = '';
  return (chunk) => {
    buf += chunk.toString('utf8');
    if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) { buf = ''; onError(new Error('message too large')); return; }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { onError(new Error('bad JSON')); continue; }
      onMessage(msg);
    }
  };
}

export function writeLine(sock, msg) {
  sock.write(`${JSON.stringify(msg)}\n`);
}

/**
 * Start the pipe server. Returns { start, stop, request, status }.
 * request(op, args, { approval, timeoutMs }) resolves with the extension's
 * { ok, result?, error? } or rejects when no Guard is connected or it times out.
 */
export function createBrowserBridge({
  sessionPath = defaultBrowserSessionPath(),
  pipePath = null,
  netImpl = net,
  log = () => {},
  plat = platform(),
} = {}) {
  const secret = randomBytes(32).toString('hex');
  const id = randomBytes(12).toString('hex');
  const path = pipePath || defaultPipePath(id, plat);
  let server = null;
  let active = null; // { sock, hello }
  let seq = 0;
  const pending = new Map();

  function failAll(reason) {
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    pending.clear();
  }

  async function answerCredential(sock, id) {
    const p = pending.get(id);
    let reply;
    if (!p || typeof p.credential !== 'function' || p.credentialUsed) {
      reply = { ok: false, error: 'no vault sign-in is waiting for that command' };
    } else {
      p.credentialUsed = true; // one login per approved command
      try { reply = await p.credential(); } catch (e) { reply = { ok: false, error: e?.message || 'vault request failed' }; }
    }
    const out = reply?.ok === true
      ? { type: BROWSER_CREDENTIAL_TYPE, id, ok: true, username: String(reply.username ?? ''), password: String(reply.password ?? '') }
      : { type: BROWSER_CREDENTIAL_TYPE, id, ok: false, error: String(reply?.error || 'not available').slice(0, 300) };
    reply = null;
    if (active?.sock === sock) { try { writeLine(sock, out); } catch { /* host gone */ } }
    out.password = '';
    out.username = '';
  }

  function onConnection(sock) {
    const nonce = randomBytes(16).toString('hex');
    let authed = false;
    const authTimer = setTimeout(() => { if (!authed) sock.destroy(); }, 5000);
    const read = lineReader((msg) => {
      if (!authed) {
        if (msg?.type === 'auth' && proofMatches(secret, nonce, msg.proof)) {
          authed = true;
          clearTimeout(authTimer);
          if (active && active.sock !== sock) { try { active.sock.destroy(); } catch {} }
          active = { sock, hello: null, connectedAt: new Date().toISOString() };
          writeLine(sock, { type: 'ready' });
          log('Guard browser host connected');
        } else {
          sock.destroy();
        }
        return;
      }
      if (msg?.type === BROWSER_HELLO_TYPE) {
        if (active?.sock === sock) active.hello = { version: String(msg.version || ''), protocol: Number(msg.protocol) || 0 };
        return;
      }
      if (msg?.type === BROWSER_CREDENTIAL_REQUEST_TYPE && msg.id != null) {
        void answerCredential(sock, String(msg.id));
        return;
      }
      if (msg?.type === BROWSER_RESULT_TYPE && msg.id != null) {
        const p = pending.get(String(msg.id));
        if (!p) return;
        pending.delete(String(msg.id));
        clearTimeout(p.timer);
        const { type: _t, id: _i, ...rest } = msg;
        p.resolve(rest);
      }
    }, () => sock.destroy());
    sock.on('data', read);
    sock.on('error', () => {});
    sock.on('close', () => {
      clearTimeout(authTimer);
      if (active?.sock === sock) {
        active = null;
        failAll('the Guard browser host disconnected before answering');
        log('Guard browser host disconnected');
      }
    });
    writeLine(sock, { type: 'challenge', nonce, protocol: 1 });
  }

  async function start() {
    if (server) return status();
    if (plat !== 'win32') await rm(path, { force: true }).catch(() => {});
    server = netImpl.createServer(onConnection);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.off('error', reject); resolve(); });
    });
    await mkdir(dirname(sessionPath), { recursive: true });
    await writeFile(sessionPath, JSON.stringify({ pipe: path, secret, pid: process.pid, startedAt: new Date().toISOString(), protocol: 1 }), { mode: 0o600 });
    log(`Guard browser bridge listening (${plat === 'win32' ? 'named pipe' : 'unix socket'})`);
    return status();
  }

  async function stop() {
    failAll('the spoke stopped');
    if (active) { try { active.sock.destroy(); } catch {} active = null; }
    if (server) { await new Promise((r) => server.close(() => r())); server = null; }
    try {
      const cur = JSON.parse(await readFile(sessionPath, 'utf8'));
      if (cur?.pipe === path) await rm(sessionPath, { force: true });
    } catch { /* already gone */ }
  }

  function request(op, args = {}, { approval = null, timeoutMs = 25000, credential = null } = {}) {
    if (!active) {
      return Promise.reject(new Error('Guard browser control is not connected on this PC. In Chrome: Helmian Guard popup > Browser control > turn it on and allow the site; the browser host must be installed (node bin/hands-spoke.mjs browser-host install --extension-id <Guard id>).'));
    }
    seq += 1;
    const reqId = `b${Date.now().toString(36)}${seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(reqId); reject(new Error(`Guard did not answer browser ${op} within ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
      pending.set(reqId, { resolve, reject, timer, credential: typeof credential === 'function' ? credential : null, credentialUsed: false });
      try {
        writeLine(active.sock, { type: BROWSER_COMMAND_TYPE, id: reqId, op, args, ...(approval ? { approval } : {}) });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(e);
      }
    });
  }

  function status() {
    return { listening: Boolean(server), connected: Boolean(active), guard: active?.hello || null };
  }

  return { start, stop, request, status, get pipePath() { return path; } };
}

/** Client side (the native host): read the session file, connect, authenticate. */
export async function connectToSpoke({ sessionPath = defaultBrowserSessionPath(), netImpl = net } = {}) {
  let session;
  try { session = JSON.parse(await readFile(sessionPath, 'utf8')); } catch {
    throw new Error('the Helmian hands spoke is not running on this PC (no browser bridge session file)');
  }
  if (!session?.pipe || !session?.secret) throw new Error('browser bridge session file is incomplete');
  const sock = netImpl.connect(session.pipe);
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { sock.destroy(); reject(new Error('the spoke did not finish the handshake')); }, 5000);
    let ready = false;
    let handler = null;
    const queued = [];
    const read = lineReader((msg) => {
      if (!ready) {
        if (msg?.type === 'challenge') { writeLine(sock, { type: 'auth', proof: authProof(session.secret, msg.nonce) }); return; }
        if (msg?.type === 'ready') { ready = true; clearTimeout(t); resolve({ sock, onMessage: (fn) => { handler = fn; for (const m of queued.splice(0)) fn(m); }, send: (m) => writeLine(sock, m) }); }
        return;
      }
      if (handler) handler(msg); else queued.push(msg);
    });
    sock.on('data', read);
    sock.on('close', () => { if (!ready) { clearTimeout(t); reject(new Error('the spoke closed the connection during the handshake')); } });
  });
}
