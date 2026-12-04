// Guard browser control (Hands browser_* tools), end to end on the spoke side:
// the shared catalog and approval card, the hub's read/act split through the
// real MCP path, the PC executor's Guard gate, the local pipe bridge with its
// HMAC handshake, the native host relay, and the host registration.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { createOAuth } from '../src/oauth.mjs';
import { createGuardClient } from '../src/guard-client.mjs';
import { createSpokeHub } from '../src/spoke-hub.mjs';
import { createAudit } from '../src/audit.mjs';
import { createHands } from '../src/hands.mjs';
import { createApp } from '../src/server.mjs';
import { createSpokeTokens } from '../src/spoke-tokens.mjs';
import {
  BROWSER_ACT_TOOLS, BROWSER_CAPABILITY, BROWSER_READ_TOOLS, HANDS_GRANT_SCOPES, TOOLS,
  buildGuardAction, describeHandsAction, guardActionHash, handsScopeFor, validateArgs,
} from '../src/shared/protocol.mjs';
import { decideComputeRoute } from '../../src/core/compute-routing.mjs';
import { createExecutor, pairSpoke, readSpokeConfig, startSpoke } from '../../src/hands/pc-spoke.mjs';
import { authProof, connectToSpoke, createBrowserBridge } from '../../src/hands/browser-bridge.mjs';
import { buildHostManifest, buildLauncher, installBrowserHost, isExtensionId } from '../../src/hands/browser-host-install.mjs';
import { encodeNativeMessage, isBrowserMessage, nativeMessageDecoder, runBrowserHost } from '../../bin/helmian-browser-host.mjs';
import { listen, mockGuard, pkce } from './helpers.mjs';

const PASS = 'correct horse battery staple';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GUARD_ID = 'abcdefghijklmnopabcdefghijklmnop';

// ─── Catalog and approval card ───────────────────────────────────────────────

test('catalog: reads are read-only, changes are mutating, all need the guard-browser capability', () => {
  assert.deepEqual([...BROWSER_READ_TOOLS], ['browser_tabs', 'browser_read', 'browser_wait', 'browser_screenshot']);
  assert.deepEqual([...BROWSER_ACT_TOOLS], ['browser_focus', 'browser_navigate', 'browser_click', 'browser_type', 'browser_sign_in']);
  for (const t of [...BROWSER_READ_TOOLS, ...BROWSER_ACT_TOOLS]) assert.deepEqual(TOOLS[t].needs, [BROWSER_CAPABILITY], t);
});

test('catalog: no standing grant can ever cover a browser action (each one asks a human)', () => {
  for (const t of BROWSER_ACT_TOOLS) {
    assert.equal(HANDS_GRANT_SCOPES[t], undefined, t);
    assert.equal(handsScopeFor(t, { site: 'x.com', tabId: 1, selector: 'a', label: 'a', text: 'a', url: 'https://x.com/' }), null, t);
    const action = buildGuardAction(t, validateArgs(t, { tabId: 1, site: 'x.com', selector: '#a', label: 'Post', text: 'hi', url: 'https://x.com/' }));
    assert.ok(action.riskSignals.includes('destructive-intent'), `${t} must route to Guard's human-approval rule`);
  }
});

test('args: site is normalized to a host, https only, label required, sizes capped', () => {
  assert.equal(validateArgs('browser_click', { tabId: 2, site: 'https://WWW.LinkedIn.com/feed', selector: 'button', label: 'Post' }).site, 'www.linkedin.com');
  assert.throws(() => validateArgs('browser_click', { tabId: 2, site: 'x.com', selector: 'button' }), /label is required/);
  assert.throws(() => validateArgs('browser_click', { tabId: 2, site: '127.0.0.1', selector: 'b', label: 'b' }), /website host/);
  assert.throws(() => validateArgs('browser_navigate', { url: 'http://x.com/' }), /only https/);
  assert.throws(() => validateArgs('browser_type', { tabId: 1, site: 'x.com', selector: '#c', text: 'x'.repeat(5001) }), /longer than 5000/);
  assert.throws(() => validateArgs('browser_read', { tabId: 1, mode: 'cookies' }), /mode must be/);
  assert.throws(() => validateArgs('browser_wait', { tabId: 1, selector: '#a', timeoutMs: 60000 }), /timeoutMs/);
});

test('card: a posting click names the site and quotes the exact text that will post', () => {
  const args = validateArgs('browser_click', { tabId: 7, site: 'x.com', selector: '[data-testid="tweetButton"]', label: 'Post', postText: 'Shipping DairyForge today.' });
  const card = describeHandsAction('browser_click', args);
  assert.match(card, /on x\.com/);
  assert.match(card, /THIS POSTS\/SUBMITS on x\.com: "Shipping DairyForge today\."/);
  const typed = describeHandsAction('browser_type', validateArgs('browser_type', { tabId: 7, site: 'news.ycombinator.com', selector: 'textarea', text: 'Nice write-up' }));
  assert.equal(typed, 'hands browser_type on news.ycombinator.com into textarea: "Nice write-up"');
});

test('card: text that looks like a secret is never quoted (length only), and the hash still binds it', () => {
  const args = validateArgs('browser_type', { tabId: 1, site: 'x.com', selector: '#c', text: 'password: Hunter2!x' });
  const card = describeHandsAction('browser_type', args);
  assert.ok(!card.includes('Hunter2'), card);
  assert.match(card, /19 characters; text not shown/);
  const other = validateArgs('browser_type', { tabId: 1, site: 'x.com', selector: '#c', text: 'password: Hunter3!x' });
  assert.notEqual(guardActionHash(buildGuardAction('browser_type', args)), guardActionHash(buildGuardAction('browser_type', other)));
});

test('routing: a PC that does not report guard-browser is refused before Guard is asked', () => {
  const pc = { online: true, lastSeenAt: new Date().toISOString(), capabilities: ['local-files', 'pc-browser'] };
  const r = decideComputeRoute({ job: { needs: [BROWSER_CAPABILITY], toolsMode: 'write', pinned: 'pc' }, presence: { pc } });
  assert.equal(r.outcome, 'refuse');
  assert.match(r.reason, /guard-browser/);
  const ok = decideComputeRoute({ job: { needs: [BROWSER_CAPABILITY], toolsMode: 'read-only', pinned: 'pc' }, presence: { pc: { ...pc, capabilities: [...pc.capabilities, BROWSER_CAPABILITY] } } });
  assert.equal(ok.target, 'pc');
});

// ─── PC executor ─────────────────────────────────────────────────────────────

function fakeBridge(answer = (op, args) => ({ ok: true, result: { op, args } })) {
  const calls = [];
  return {
    calls,
    status: () => ({ listening: true, connected: true }),
    start: async () => ({ listening: true }),
    stop: async () => {},
    request: async (op, args, opts) => { calls.push({ op, args, approval: opts?.approval ?? null }); return answer(op, args); },
  };
}

test('executor: a browser read runs with no Guard decision and never carries an approval', async () => {
  const bridge = fakeBridge(() => ({ ok: true, result: { title: 'Example Domain' } }));
  const exec = createExecutor({ roots: [tmpdir()], browserBridge: bridge });
  const r = await exec.execute({ tool: 'browser_read', args: { tabId: 4, mode: 'text' } });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(JSON.parse(r.output), { title: 'Example Domain' });
  assert.deepEqual(bridge.calls, [{ op: 'read', args: { tabId: 4, mode: 'text', maxChars: 20000 }, approval: null }]);
});

test('executor: a browser change is refused without a verified Guard decision and the browser is never touched', async () => {
  const guard = mockGuard();
  const bridge = fakeBridge();
  const args = { tabId: 4, site: 'example.com', selector: 'a', label: 'More information' };
  assert.match((await createExecutor({ roots: [tmpdir()], browserBridge: bridge }).execute({ tool: 'browser_click', args, guardDecision: null })).error, /no Executive Guard key is pinned/);
  assert.match((await createExecutor({ roots: [tmpdir()], browserBridge: bridge, guardPublicKeyX: guard.x }).execute({ tool: 'browser_click', args, guardDecision: null })).error, /malformed/);
  const iat = Math.floor(Date.now() / 1000);
  const forOther = guard.forge({ decisionId: 'd-other', verdict: 'allow', actionHash: guardActionHash(buildGuardAction('browser_click', validateArgs('browser_click', { ...args, label: 'Delete' }))), deviceId: 'hands-mcp', nonce: 'n'.repeat(20), iat, exp: iat + 300, approvalId: 'a', decidedBy: 'troy' });
  assert.match((await createExecutor({ roots: [tmpdir()], browserBridge: bridge, guardPublicKeyX: guard.x }).execute({ tool: 'browser_click', args, nonce: 'n'.repeat(20), guardDecision: forOther })).error, /different arguments/);
  assert.equal(bridge.calls.length, 0);
});

test('executor: an approved change reaches Guard once, with the decision named; a replay is refused', async () => {
  const guard = mockGuard();
  const bridge = fakeBridge(() => ({ ok: true, result: { clicked: true } }));
  const exec = createExecutor({ roots: [tmpdir()], browserBridge: bridge, guardPublicKeyX: guard.x, usedDecisionsPath: join(await mkdtemp(join(tmpdir(), 'bc-used-')), 'used.json') });
  const args = validateArgs('browser_click', { tabId: 4, site: 'x.com', selector: '#post', label: 'Post', postText: 'hello' });
  const iat = Math.floor(Date.now() / 1000);
  const env = guard.forge({ decisionId: 'd-1', verdict: 'allow', actionHash: guardActionHash(buildGuardAction('browser_click', args)), deviceId: 'hands-mcp', nonce: 'n'.repeat(20), iat, exp: iat + 300, approvalId: 'appr-1', decidedBy: 'troy' });
  const job = { tool: 'browser_click', args, nonce: 'n'.repeat(20), guardDecision: env };
  const r = await exec.execute(job);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.execution.status, 'succeeded');
  assert.deepEqual(bridge.calls[0].approval, { decisionId: 'd-1', approvalId: 'appr-1', tool: 'browser_click' });
  assert.match((await exec.execute(job)).error, /already used/);
  assert.equal(bridge.calls.length, 1);
});

test('executor: a Guard refusal comes back as an error, and without a bridge the call says why', async () => {
  const refused = createExecutor({ roots: [tmpdir()], browserBridge: fakeBridge(() => ({ ok: false, error: 'Browser control is off in Helmian Guard.' })) });
  assert.match((await refused.execute({ tool: 'browser_tabs', args: {} })).error, /^Guard: Browser control is off/);
  assert.match((await createExecutor({ roots: [tmpdir()] }).execute({ tool: 'browser_tabs', args: {} })).error, /not running in this spoke/);
});

// ─── Through the real hub: read is immediate, a change waits for a human ─────

async function boot({ guard, guardUrl }) {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const state = await mkdtemp(join(tmpdir(), 'hands-state-'));
  const config = loadConfig({ PUBLIC_URL: base, AUTH_PASSPHRASE: PASS, HANDS_ENABLED: 'true', STATE_DIR: state, HANDS_HOLD_OPEN_WAIT_MS: '400', GUARD_URL: guardUrl, GUARD_DEVICE_TOKEN: guard.deviceToken, GUARD_PUBLIC_KEY_X: guard.x, GUARD_APPROVAL_WAIT_MS: '300' });
  const oauth = createOAuth({ resourceId: `${base}/mcp`, stateFile: join(state, 'oauth.json') });
  const hub = createSpokeHub({ pollWaitMs: 300, resultWaitMs: 3000 });
  const audit = createAudit(null);
  const hands = createHands({ config, guard: createGuardClient({ ...config.guard, pollMs: 50, timeoutMs: 1000 }), hub, audit });
  server.on('request', createApp({ config, oauth, hands, hub, spokeTokens: createSpokeTokens({ file: join(state, 'spoke.json'), passphrase: PASS }) }));
  return { base, audit, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

async function connect(base, scope) {
  const reg = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'test-ai', redirect_uris: ['https://client.example/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) })).json();
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://client.example/cb', code_challenge: challenge, code_challenge_method: 'S256', scope, state: 's1' });
  const page = await (await fetch(`${base}/authorize?${q}`, { redirect: 'manual' })).text();
  const pendingId = /name="pending_id" value="([^"]+)"/.exec(page)[1];
  const ok = await fetch(`${base}/consent`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ pending_id: pendingId, action: 'approve', passphrase: PASS }) });
  const code = new URL(ok.headers.get('location')).searchParams.get('code');
  const tok = await (await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: 'https://client.example/cb' }) })).json();
  return tok.access_token;
}

let rpcId = 0;
async function callTool(base, token, name, args = {}) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
  const body = await res.json();
  assert.ok(body.result, JSON.stringify(body));
  return { text: body.result.content.map((c) => c.text).join('\n'), isError: body.result.isError === true };
}

test('hub: browser_read runs at once with no Guard ask; browser_click waits for Troy, then runs exactly once', async () => {
  const guard = mockGuard({ mode: 'ask' });
  const g = await listen(guard.handler);
  const app = await boot({ guard, guardUrl: g.url });
  const token = await connect(app.base, 'hands.act');
  const root = await mkdtemp(join(tmpdir(), 'hands-pc-'));
  const configPath = join(await mkdtemp(join(tmpdir(), 'hands-cfg-')), 'hands-spoke.json');
  await pairSpoke({ url: app.base, passphrase: PASS, roots: [root], configPath, deviceId: 'pc-test' });
  const bridge = fakeBridge((op) => ({ ok: true, result: op === 'read' ? { title: 'Example Domain' } : { clicked: true } }));
  const spoke = startSpoke({ config: { ...(await readSpokeConfig(configPath)), guardPublicKeyX: guard.x, usedDecisionsPath: join(dirname(configPath), 'used.json') }, log: () => {}, browserBridge: bridge });
  await sleep(500);

  const read = await callTool(app.base, token, 'browser_read', { tabId: 1 });
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /Example Domain/);
  assert.equal(guard.calls.filter((c) => c.url === '/v1/decisions').length, 0, 'a read never asks Guard');

  const click = await callTool(app.base, token, 'browser_click', { tabId: 1, site: 'example.com', selector: 'a', label: 'More information' });
  assert.match(click.text, /Waiting for a human approval/);
  assert.equal(bridge.calls.filter((c) => c.op === 'click').length, 0, 'nothing clicked before the approval');
  const requestId = /requestId "([^"]+)"/.exec(click.text)[1];
  guard.decide([...guard.approvals.keys()][0], true);
  const resumed = await callTool(app.base, token, 'resume_action', { requestId });
  assert.equal(resumed.isError, false, resumed.text);
  assert.match(resumed.text, /clicked/);
  const clicks = bridge.calls.filter((c) => c.op === 'click');
  assert.equal(clicks.length, 1);
  assert.ok(clicks[0].approval.decisionId);
  spoke.stop();
  await app.close(); await g.close();
});

// ─── Local pipe bridge + native host ─────────────────────────────────────────

async function realBridge() {
  const dir = await mkdtemp(join(tmpdir(), 'bc-pipe-'));
  const sessionPath = join(dir, 'browser-bridge.json');
  const bridge = createBrowserBridge({ sessionPath, pipePath: join(dir, 'b.sock'), plat: 'linux' });
  await bridge.start();
  return { bridge, sessionPath, dir };
}

test('bridge: with no Guard connected a request fails cleanly; the session file holds the pipe and secret', async () => {
  const { bridge, sessionPath } = await realBridge();
  const session = JSON.parse(await readFile(sessionPath, 'utf8'));
  assert.ok(session.pipe && /^[0-9a-f]{64}$/.test(session.secret));
  assert.equal(bridge.status().connected, false);
  await assert.rejects(bridge.request('tabs', {}), /not connected/);
  await bridge.stop();
  await assert.rejects(readFile(sessionPath, 'utf8'), /ENOENT/, 'stop removes its own session file');
});

test('bridge: a client without the secret is dropped; the real host relays a command and its result', async () => {
  const { bridge, sessionPath } = await realBridge();
  // Wrong proof: dropped, never becomes the active host.
  const session = JSON.parse(await readFile(sessionPath, 'utf8'));
  const bad = net.connect(session.pipe);
  bad.resume(); // drain the challenge so the close is seen
  await new Promise((r) => bad.once('connect', r));
  bad.write(`${JSON.stringify({ type: 'auth', proof: authProof('wrong-secret', 'x') })}\n`);
  await new Promise((r) => bad.once('close', r));
  assert.equal(bridge.status().connected, false);

  // The real native host, with Chrome's stdio replaced by streams.
  const chromeIn = new PassThrough();
  const chromeOut = new PassThrough();
  const fromHost = [];
  chromeOut.on('data', nativeMessageDecoder((m) => fromHost.push(m)));
  await runBrowserHost({ input: chromeIn, output: chromeOut, connect: () => connectToSpoke({ sessionPath }), onExit: () => {} });
  chromeIn.write(encodeNativeMessage({ type: 'helmian:browser-hello', version: '1.2.0', protocol: 1 }));
  await sleep(50);
  assert.equal(bridge.status().connected, true);
  assert.deepEqual(bridge.status().guard, { version: '1.2.0', protocol: 1 });

  const pending = bridge.request('read', { tabId: 1 }, { timeoutMs: 2000 });
  await sleep(50);
  const cmd = fromHost.find((m) => m.type === 'helmian:browser-command');
  assert.equal(cmd.op, 'read');
  chromeIn.write(encodeNativeMessage({ type: 'helmian:spoke-wake-receipt', id: cmd.id, ok: true })); // not ours: never relayed
  chromeIn.write(encodeNativeMessage({ type: 'helmian:browser-result', id: cmd.id, ok: true, result: { title: 'Example Domain' } }));
  assert.deepEqual(await pending, { ok: true, result: { title: 'Example Domain' } });
  chromeIn.end();
  await sleep(50);
  assert.equal(bridge.status().connected, false);
  await bridge.stop();
});

test('host: only helmian:browser-* messages pass', () => {
  assert.equal(isBrowserMessage({ type: 'helmian:browser-result' }), true);
  assert.equal(isBrowserMessage({ type: 'helmian:spoke-wake' }), false);
  assert.equal(isBrowserMessage(null), false);
});

test('install: manifest allows only the Guard extension id; registration is per-user (HKCU)', async () => {
  assert.equal(isExtensionId(GUARD_ID), true);
  assert.equal(isExtensionId('chrome-extension://x'), false);
  assert.throws(() => buildHostManifest({ hostPath: 'C:\\h.cmd', extensionIds: ['nope'] }), /32 letters/);
  const m = buildHostManifest({ hostPath: 'C:\\h.cmd', extensionIds: [GUARD_ID] });
  assert.deepEqual(m.allowed_origins, [`chrome-extension://${GUARD_ID}/`]);
  assert.equal(m.name, 'com.helmian.browser');
  assert.equal(buildLauncher({ nodePath: 'C:\\node.exe', hostScript: 'C:\\h.mjs' }), '@echo off\r\n"C:\\node.exe" "C:\\h.mjs" %*\r\n');
  const writes = [];
  const regs = [];
  const spawnImpl = (cmd, args) => {
    regs.push([cmd, ...args]);
    const child = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  const r = await installBrowserHost({ extensionIds: [GUARD_ID], dir: 'C:\\H', nodePath: 'C:\\node.exe', hostScript: 'C:\\h.mjs', spawnImpl, writeFileImpl: async (p, c) => writes.push([p, c]), mkdirImpl: async () => {}, plat: 'win32' });
  assert.equal(writes.length, 2);
  assert.equal(regs.length, 1);
  assert.deepEqual(regs[0].slice(0, 3), ['reg.exe', 'add', 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.helmian.browser']);
  assert.deepEqual(r.allowedOrigins, [`chrome-extension://${GUARD_ID}/`]);
  await assert.rejects(installBrowserHost({ extensionIds: [GUARD_ID], plat: 'linux' }), /Windows-only/);
});
