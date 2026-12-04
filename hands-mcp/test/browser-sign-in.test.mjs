// Vault sign-in (Hands browser_sign_in): the catalog and card, the hub's
// single-use tickets, the credential-service vault source (against the real
// credential service handler with a fake vault), the broker, the spoke's
// pipe hand-off to Guard, and the whole road through a real hub: approval
// first, then exactly one login release, never in a result or the audit.
// Every credential here is a fake built at run time.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { createOAuth } from '../src/oauth.mjs';
import { createGuardClient } from '../src/guard-client.mjs';
import { createSpokeHub } from '../src/spoke-hub.mjs';
import { createHands } from '../src/hands.mjs';
import { createApp } from '../src/server.mjs';
import { createSpokeTokens } from '../src/spoke-tokens.mjs';
import { createBrowserCredentialBroker, createCredentialServiceSource, createCredentialTickets, vaultSiteKey } from '../src/browser-credentials.mjs';
import { BROWSER_ACT_TOOLS, BROWSER_OPS, HANDS_GRANT_SCOPES, TOOLS, buildGuardAction, describeHandsAction, handsScopeFor, validateArgs } from '../src/shared/protocol.mjs';
import { createCredentialService } from '../../src/cloud/credential-service.mjs';
import { fetchBrowserCredentialFromHub, pairSpoke, readSpokeConfig, startSpoke } from '../../src/hands/pc-spoke.mjs';
import { authProof, createBrowserBridge, lineReader, writeLine } from '../../src/hands/browser-bridge.mjs';
import { listen, mockGuard, pkce } from './helpers.mjs';

const PASS = 'correct horse battery staple';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAKE_USER = ['troy', 'example.test'].join('@');
const FAKE_PASS = ['fake', 'pass', 'for', 'tests', '42'].join('-');

// ─── Catalog and card ────────────────────────────────────────────────────────

test('catalog: browser_sign_in is a changing tool that always asks a human and maps to Guard fill_login', () => {
  assert.ok(BROWSER_ACT_TOOLS.includes('browser_sign_in'));
  assert.equal(TOOLS.browser_sign_in.mutating, true);
  assert.deepEqual(TOOLS.browser_sign_in.needs, ['guard-browser']);
  assert.equal(BROWSER_OPS.browser_sign_in, 'fill_login');
  assert.equal(HANDS_GRANT_SCOPES.browser_sign_in, undefined, 'no standing grant');
  assert.equal(handsScopeFor('browser_sign_in', { tabId: 1, site: 'x.com' }), null);
  const action = buildGuardAction('browser_sign_in', validateArgs('browser_sign_in', { tabId: 1, site: 'x.com' }));
  assert.ok(action.riskSignals.includes('destructive-intent'));
});

test('args and card: only a tab and a site travel (never a login); the card names the site and says it does not submit', () => {
  const args = validateArgs('browser_sign_in', { tabId: 4, site: 'https://www.LinkedIn.com/login', password: 'nope', username: 'nope' });
  assert.deepEqual(args, { tabId: 4, site: 'www.linkedin.com' });
  assert.throws(() => validateArgs('browser_sign_in', { tabId: 4 }), /site/);
  const card = describeHandsAction('browser_sign_in', args);
  assert.match(card, /browser_sign_in on www\.linkedin\.com/);
  assert.match(card, /Helmian vault/);
  assert.match(card, /does not press Sign in/);
  assert.match(card, /2-step codes and captchas/);
});

// ─── Tickets ─────────────────────────────────────────────────────────────────

test('tickets: single use, bound to one device and one site (www folds in), and they expire', () => {
  let t = 1000;
  const tickets = createCredentialTickets({ ttlMs: 500, now: () => t });
  const a = tickets.issue({ deviceId: 'pc-troy', site: 'www.x.com', requestId: 'r1' });
  assert.match(a, /^vt_[0-9a-f]{48}$/);
  assert.equal(tickets.consume({ ticket: a, deviceId: 'pc-other', site: 'x.com' }), null, 'wrong device');
  assert.equal(tickets.consume({ ticket: a, deviceId: 'pc-troy', site: 'x.com' }), null, 'a failed try burns it');
  const b = tickets.issue({ deviceId: 'pc-troy', site: 'x.com', requestId: 'r2' });
  assert.equal(tickets.consume({ ticket: b, deviceId: 'pc-troy', site: 'linkedin.com' }), null, 'wrong site');
  const c = tickets.issue({ deviceId: 'pc-troy', site: 'x.com', requestId: 'r3' });
  assert.deepEqual(tickets.consume({ ticket: c, deviceId: 'pc-troy', site: 'www.x.com' }), { site: 'x.com', requestId: 'r3' });
  assert.equal(tickets.consume({ ticket: c, deviceId: 'pc-troy', site: 'x.com' }), null, 'used once');
  const d = tickets.issue({ deviceId: 'pc-troy', site: 'x.com', requestId: 'r4' });
  t += 501;
  assert.equal(tickets.consume({ ticket: d, deviceId: 'pc-troy', site: 'x.com' }), null, 'expired');
  assert.equal(vaultSiteKey('localhost'), null);
  assert.equal(vaultSiteKey('WWW.X.com.'), 'x.com');
});

// ─── Vault source: the real credential service handler, fake vault ───────────

function fakeCredentialService({ entries = {}, gate = 'allow' } = {}) {
  const seen = [];
  const vault = {
    storeCredential: async () => ({ accepted: false }),
    revokeCredential: async () => ({ accepted: false }),
    shredTenant: async () => ({ accepted: false }),
    async resolveCredential(input) {
      seen.push(input);
      if (gate === 'ask') return { status: 'guard_approval_required', accepted: false, secretMaterial: 'not_returned', providerInvocation: 'not_performed' };
      const e = entries[input.credentialReference];
      if (!e) return { status: 'credential_not_available', accepted: false, secretMaterial: 'not_returned', providerInvocation: 'not_performed' };
      return { status: 'credential_resolved', accepted: true, credentialKind: 'password', tokenType: 'Password', credential: e.password, username: e.username, secretMaterial: 'adapter_only', providerInvocation: 'not_performed' };
    },
  };
  const serviceToken = ['svc', 'test', 'token', 'not', 'real'].join('-');
  const service = createCredentialService({ vault, serviceToken });
  const fetchImpl = async (url, init) => {
    const r = await service.handle({ method: init.method, path: new URL(url).pathname, headers: init.headers, body: init.body });
    return { status: r.status, ok: r.status < 400, json: async () => r.body };
  };
  return { seen, fetchImpl, serviceToken };
}

const REF = 'vault://tenant/tenant-troy/site:x.com/password';

test('vault source: resolves kind password for site:<host> with reason browser_sign_in, through the real service handler', async () => {
  const svc = fakeCredentialService({ entries: { [REF]: { username: FAKE_USER, password: FAKE_PASS } } });
  const source = createCredentialServiceSource({ url: 'http://cred.internal:8891', serviceToken: svc.serviceToken, tenantId: 'tenant-troy', actorSubject: 'user_troy', fetchImpl: svc.fetchImpl });
  const r = await source.getLogin({ site: 'www.x.com', requestId: 'r1' });
  assert.deepEqual(r, { ok: true, username: FAKE_USER, password: FAKE_PASS });
  assert.equal(svc.seen[0].credentialReference, REF);
  assert.equal(svc.seen[0].providerId, 'site:x.com');
  assert.equal(svc.seen[0].credentialKind, 'password');
  assert.equal(svc.seen[0].reasonClass, 'browser_sign_in');
  const missing = await source.getLogin({ site: 'linkedin.com', requestId: 'r2' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /no vault entry for linkedin\.com/);
  const wrongToken = createCredentialServiceSource({ url: 'http://cred.internal:8891', serviceToken: 'wrong-token-value', tenantId: 'tenant-troy', actorSubject: 'user_troy', fetchImpl: svc.fetchImpl });
  assert.equal((await wrongToken.getLogin({ site: 'x.com' })).ok, false);
});

test('vault source: the vault\'s own Guard gate asking is reported, not waved through; unconfigured source is null', async () => {
  const svc = fakeCredentialService({ gate: 'ask' });
  const source = createCredentialServiceSource({ url: 'http://cred.internal:8891', serviceToken: svc.serviceToken, tenantId: 'tenant-troy', actorSubject: 'user_troy', fetchImpl: svc.fetchImpl });
  const r = await source.getLogin({ site: 'x.com' });
  assert.equal(r.ok, false);
  assert.match(r.error, /its own Executive Guard approval/);
  assert.equal(createCredentialServiceSource({ url: 'http://x', serviceToken: '', tenantId: 't', actorSubject: 'a' }), null);
  const cfg = loadConfig({ PUBLIC_URL: 'http://localhost', AUTH_PASSPHRASE: PASS });
  assert.equal(createCredentialServiceSource(cfg.vault), null, 'off unless all four HANDS_ vault settings are present');
});

// ─── Broker ──────────────────────────────────────────────────────────────────

test('broker: no source -> no tickets and a clear answer; a good ticket releases once; the audit never holds the login', async () => {
  const off = createBrowserCredentialBroker({});
  assert.equal(off.configured, false);
  assert.equal(off.issue({ deviceId: 'pc', site: 'x.com', requestId: 'r' }), null);
  assert.match((await off.fetch({ ticket: 'x', deviceId: 'pc', site: 'x.com' })).error, /not set up/);
  const lines = [];
  const broker = createBrowserCredentialBroker({ source: { getLogin: async () => ({ ok: true, username: FAKE_USER, password: FAKE_PASS }) }, audit: { append: (e) => lines.push(e) } });
  const t = broker.issue({ deviceId: 'pc-troy', site: 'x.com', requestId: 'r1' });
  assert.deepEqual(await broker.fetch({ ticket: t, deviceId: 'pc-troy', site: 'x.com' }), { ok: true, username: FAKE_USER, password: FAKE_PASS });
  assert.equal((await broker.fetch({ ticket: t, deviceId: 'pc-troy', site: 'x.com' })).ok, false, 'second use refused');
  const audit = JSON.stringify(lines);
  assert.ok(!audit.includes(FAKE_PASS) && !audit.includes(FAKE_USER));
  assert.deepEqual(lines.map((l) => l.event), ['browser.credential.released', 'browser.credential.refused']);
});

// ─── Spoke: the pipe hand-off to Guard ──────────────────────────────────────

async function guardClient(sessionPath) {
  const session = JSON.parse(await readFile(sessionPath, 'utf8'));
  const sock = net.connect(session.pipe);
  const inbox = [];
  let ready;
  const isReady = new Promise((r) => { ready = r; });
  sock.on('data', lineReader((m) => {
    if (m.type === 'challenge') { writeLine(sock, { type: 'auth', proof: authProof(session.secret, m.nonce) }); return; }
    if (m.type === 'ready') { ready(); return; }
    inbox.push(m);
  }));
  await isReady;
  return { sock, inbox, send: (m) => writeLine(sock, m) };
}

test('spoke bridge: Guard gets the login once, for the command that is running, and a second ask is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bc-vault-'));
  const sessionPath = join(dir, 'browser-bridge.json');
  const bridge = createBrowserBridge({ sessionPath, pipePath: join(dir, 'b.sock'), plat: 'linux' });
  await bridge.start();
  const g = await guardClient(sessionPath);
  await sleep(20);
  let asked = 0;
  const pending = bridge.request('fill_login', { tabId: 7, site: 'x.com' }, { approval: { decisionId: 'd1' }, credential: async () => { asked += 1; return { ok: true, username: FAKE_USER, password: FAKE_PASS }; } });
  await sleep(30);
  const cmd = g.inbox.find((m) => m.type === 'helmian:browser-command');
  assert.equal(cmd.op, 'fill_login');
  assert.ok(!JSON.stringify(cmd).includes(FAKE_PASS), 'the command itself never carries the login');
  g.send({ type: 'helmian:browser-credential-request', id: 'not-running' });
  g.send({ type: 'helmian:browser-credential-request', id: cmd.id });
  await sleep(30);
  g.send({ type: 'helmian:browser-credential-request', id: cmd.id });
  await sleep(30);
  const answers = g.inbox.filter((m) => m.type === 'helmian:browser-credential');
  assert.equal(answers.length, 3);
  assert.deepEqual(answers.find((a) => a.id === cmd.id && a.ok), { type: 'helmian:browser-credential', id: cmd.id, ok: true, username: FAKE_USER, password: FAKE_PASS });
  assert.equal(answers.filter((a) => a.ok).length, 1, 'one login per command');
  assert.equal(asked, 1);
  g.send({ type: 'helmian:browser-result', id: cmd.id, ok: true, result: { filled: ['username', 'password'], submitted: false } });
  assert.deepEqual(await pending, { ok: true, result: { filled: ['username', 'password'], submitted: false } });
  g.sock.destroy();
  await bridge.stop();
});

test('spoke: fetchBrowserCredentialFromHub sends the ticket with the spoke token and passes back only ok/username/password', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ ok: true, username: FAKE_USER, password: FAKE_PASS, extra: 'dropped' }) }; };
  const r = await fetchBrowserCredentialFromHub({ url: 'https://hub.example', token: 'spoke-token-for-test', fetchImpl }, { ticket: 'vt_abc', site: 'x.com' });
  assert.deepEqual(r, { ok: true, username: FAKE_USER, password: FAKE_PASS });
  assert.equal(calls[0].url, 'https://hub.example/spoke/v1/browser-credential');
  assert.equal(calls[0].init.headers.authorization, 'Bearer spoke-token-for-test');
  assert.deepEqual(JSON.parse(calls[0].init.body), { ticket: 'vt_abc', site: 'x.com' });
  const refused = await fetchBrowserCredentialFromHub({ url: 'https://hub.example', token: 't', fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ ok: false, error: 'that vault ticket is unknown' }) }) }, { ticket: 'x', site: 'x.com' });
  assert.deepEqual(refused, { ok: false, error: 'that vault ticket is unknown' });
});

// ─── The whole road through a real hub ───────────────────────────────────────

async function boot({ guard, guardUrl, browserCredentials }) {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const state = await mkdtemp(join(tmpdir(), 'hands-state-'));
  const config = loadConfig({ PUBLIC_URL: base, AUTH_PASSPHRASE: PASS, HANDS_ENABLED: 'true', STATE_DIR: state, HANDS_HOLD_OPEN_WAIT_MS: '400', GUARD_URL: guardUrl, GUARD_DEVICE_TOKEN: guard.deviceToken, GUARD_PUBLIC_KEY_X: guard.x, GUARD_APPROVAL_WAIT_MS: '300' });
  const oauth = createOAuth({ resourceId: `${base}/mcp`, stateFile: join(state, 'oauth.json') });
  const hub = createSpokeHub({ pollWaitMs: 300, resultWaitMs: 5000 });
  const auditLines = [];
  const audit = { append: (e) => auditLines.push(e) };
  const hands = createHands({ config, guard: createGuardClient({ ...config.guard, pollMs: 50, timeoutMs: 1000 }), hub, audit, browserCredentials });
  server.on('request', createApp({ config, oauth, hands, hub, spokeTokens: createSpokeTokens({ file: join(state, 'spoke.json'), passphrase: PASS }), browserCredentials }));
  return { base, auditLines, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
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

test('hub e2e: browser_sign_in waits for Troy; after Allow the spoke trades its ticket for the login exactly once; nothing leaks into the result or audit', async () => {
  const guard = mockGuard({ mode: 'ask' });
  const g = await listen(guard.handler);
  let released = 0;
  const browserCredentials = createBrowserCredentialBroker({ source: { getLogin: async ({ site }) => { released += 1; return site === 'x.com' ? { ok: true, username: FAKE_USER, password: FAKE_PASS } : { ok: false, status: 404, error: `no vault entry for ${site}` }; } } });
  const app = await boot({ guard, guardUrl: g.url, browserCredentials });
  const token = await connect(app.base, 'hands.act');
  const root = await mkdtemp(join(tmpdir(), 'hands-pc-'));
  const configPath = join(await mkdtemp(join(tmpdir(), 'hands-cfg-')), 'hands-spoke.json');
  await pairSpoke({ url: app.base, passphrase: PASS, roots: [root], configPath, deviceId: 'pc-test' });
  const handedToGuard = [];
  const bridge = {
    calls: [],
    status: () => ({ listening: true, connected: true }), start: async () => ({ listening: true }), stop: async () => {},
    async request(op, args, opts) {
      this.calls.push({ op, args, approval: opts?.approval });
      if (op !== 'fill_login') return { ok: true, result: {} };
      const cred = await opts.credential();
      handedToGuard.push(cred);
      const again = await opts.credential(); // a replay inside the same command
      handedToGuard.push(again);
      return cred.ok ? { ok: true, result: { filled: ['username', 'password'], submitted: false } } : { ok: false, error: cred.error };
    },
  };
  const spoke = startSpoke({ config: { ...(await readSpokeConfig(configPath)), guardPublicKeyX: guard.x, usedDecisionsPath: join(dirname(configPath), 'used.json') }, log: () => {}, browserBridge: bridge });
  await sleep(500);

  const ask = await callTool(app.base, token, 'browser_sign_in', { tabId: 7, site: 'x.com' });
  assert.match(ask.text, /Waiting for a human approval/);
  assert.equal(bridge.calls.length, 0, 'nothing happens in the browser before the Allow');
  assert.equal(released, 0, 'no login leaves the vault before the Allow');
  const requestId = /requestId "([^"]+)"/.exec(ask.text)[1];
  guard.decide([...guard.approvals.keys()][0], true);
  const done = await callTool(app.base, token, 'resume_action', { requestId });
  assert.equal(done.isError, false, done.text);
  assert.match(done.text, /"submitted": false/);
  assert.equal(released, 1, 'exactly one release');
  assert.deepEqual(handedToGuard[0], { ok: true, username: FAKE_USER, password: FAKE_PASS });
  assert.equal(handedToGuard[1].ok, false, 'the ticket does not work twice');
  assert.ok(bridge.calls[0].approval.decisionId);
  for (const blob of [done.text, ask.text, JSON.stringify(app.auditLines)]) assert.ok(!blob.includes(FAKE_PASS) && !blob.includes(FAKE_USER), 'login leaked');

  // A ticket cannot be minted by the spoke: a made-up one is refused.
  const cfg = await readSpokeConfig(configPath);
  const forged = await fetchBrowserCredentialFromHub({ url: app.base, token: cfg.token }, { ticket: 'vt_made_up', site: 'x.com' });
  assert.equal(forged.ok, false);
  const noAuth = await fetch(`${app.base}/spoke/v1/browser-credential`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ticket":"x","site":"x.com"}' });
  assert.equal(noAuth.status, 401);
  spoke.stop();
  await app.close(); await g.close();
});

test('hub e2e: with vault sign-in not set up on the hub, the approved job carries no ticket and Guard is told so; nothing is filled', async () => {
  const guard = mockGuard({ mode: 'ask' });
  const g = await listen(guard.handler);
  const app = await boot({ guard, guardUrl: g.url, browserCredentials: null });
  const token = await connect(app.base, 'hands.act');
  const root = await mkdtemp(join(tmpdir(), 'hands-pc-'));
  const configPath = join(await mkdtemp(join(tmpdir(), 'hands-cfg-')), 'hands-spoke.json');
  await pairSpoke({ url: app.base, passphrase: PASS, roots: [root], configPath, deviceId: 'pc-test' });
  const bridge = {
    status: () => ({ listening: true, connected: true }), start: async () => ({ listening: true }), stop: async () => {},
    async request(op, args, opts) { const c = await opts.credential(); return c.ok ? { ok: true, result: {} } : { ok: false, error: `no credential from the vault for ${args.site}: ${c.error}. Nothing was filled.` }; },
  };
  const spoke = startSpoke({ config: { ...(await readSpokeConfig(configPath)), guardPublicKeyX: guard.x, usedDecisionsPath: join(dirname(configPath), 'used.json') }, log: () => {}, browserBridge: bridge });
  await sleep(500);
  const ask = await callTool(app.base, token, 'browser_sign_in', { tabId: 7, site: 'x.com' });
  const requestId = /requestId "([^"]+)"/.exec(ask.text)[1];
  guard.decide([...guard.approvals.keys()][0], true);
  const done = await callTool(app.base, token, 'resume_action', { requestId });
  assert.equal(done.isError, true);
  assert.match(done.text, /vault sign-in is not set up on the hub/);
  assert.match(done.text, /Nothing was filled/);
  spoke.stop();
  await app.close(); await g.close();
});
