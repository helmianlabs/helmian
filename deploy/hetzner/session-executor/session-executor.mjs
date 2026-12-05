#!/usr/bin/env node
// Helmian box session executor — one-road connect, Bite 6 (2026-11-01).
//
// The second always-on Envoy consumer on this box, beside
// agent-worker.mjs (Gemini + Grok, untouched by this file — Gemini's
// proven road stays exactly as it is). This executor serves providers
// on two roads: a stored API key (kind `api_key`, reference
// vault://tenant/<t>/<provider>/api-key) or a username-or-email +
// password (kind `password`) that establishes a held BROWSER session
// in the provider's consumer web app (see session-driver.mjs).
//
// Claude is API-key only on this box. Claude username/password and
// browser login must never run on the server (Anthropic terms). That
// browser road stays on the owner's PC.
//
// Ownership is CREDENTIAL-DRIVEN, never config-claimed:
//   a provider is owned only while (a) it is a candidate, (b) a driver
//   is registered for it, and (c) a stored kind `session` credential
//   resolves for the served tenant — or a session gets established by
//   a job (below). With no candidates (the shipped default) the
//   executor owns nothing, polls nothing, claims nothing: shadow mode.
//
// Establishment trigger (the bootstrap closer): ownership alone can
//   never start a seat — a provider whose member just connected holds
//   a stored kind `password` and no session yet, so it is not owned
//   and a poll over owned providers would never fetch its jobs. So
//   pollOnce() ALSO fetches work for establishment candidates:
//   candidates with a registered driver that are neither owned nor
//   parked. The cloud's claim gate hands over work only for providers
//   carrying a credential signal (the connection a connect stores), so
//   the first due job after a connect reaches handleJob() — whose
//   no-session path IS the establishment path: the one gated password
//   resolve, the driver sign-in, the session stored back. If a job
//   arrives for a provider with no password record after all, that
//   single resolve answers credential_not_found and the provider
//   parks; a parked provider drops out of the fetch set until its
//   cooldown passes, so the gate is never looped by polling.
//
// Per job for an owned provider:
//   1. resolve kind `session` (ungated) — done at ownership refresh;
//      the held session rides in memory between refreshes.
//   2. session alive -> driver.answer() -> reply posted through the
//      same device-token agent-messages route the worker uses (the
//      route derives the reply:<messageId> idempotency key; the mesh
//      stamps last_answered_at on a real posted reply).
//   3. session missing/dead -> establish ONCE: first, a driver with
//      a pending sign-in (Claude's magic link) may complete it with
//      NO password resolve — the owner's out-of-band step already
//      happened, and the gate guards the password, not the notice.
//      Otherwise one gated kind `password` resolve (Guard ASK under
//      the F4 rules). Refused or
//      unanswered gate -> the provider PARKS until the park cooldown
//      or a stored session appears; the job is left unanswered and
//      the park is logged with the service's exact status. The gate
//      is never looped. On resolve success the driver signs in, the
//      fresh session is stored back as kind `session`, and the job
//      proceeds. A sign-in challenge parks the same honest way.
//   4. a turn that dies mid-answer (SESSION_DEAD) re-establishes once
//      and retries the answer once — never more.
//
// Password-free establishment (the Gemini shape): two OPERATOR
// entry points on the executor object — beginEmailSignIn() and
// completePendingWithLink() — drive a provider whose sign-in road
// has no password step (Claude's magic link) through the same
// adoption path, without ever touching the credential gate: no
// password exists to resolve for such an account, and none is
// asked for. No timer calls them; the one-shot link runner
// (establish-claude-link.mjs) invokes each exactly once per run,
// on the operator's word. Once the session is stored, ownership,
// polling and heartbeat treat the seat exactly like any other.
//
// Presence honesty (the honest-connect rule): this executor posts a
// `connected` heartbeat ONLY for a provider holding a live session
// that has actually answered (its lastAnsweredAt is set by a posted
// reply, and liveness is re-checked at heartbeat time). A provider
// with no session is never claimed as connected, by anyone, ever.
//
// Auth mirrors the worker: the Helmian device token in
// ./device-token.json beside the worker (mode 600) — claims stay
// device-token-only. The credential service token comes from the
// environment (systemd EnvironmentFile), never from a file here.
// Neither token value is ever logged.
import { appendFileSync, readFileSync } from 'node:fs';
import { createDriverRegistry, SESSION_DEAD } from './session-driver.mjs';
import { createCredentialClient } from './session-credentials.mjs';
import { answerViaApi as defaultAnswerViaApi } from './session-api.mjs';

// ---- prompt assembly: condensed replication of agent-worker.mjs ----
// (which replicates src/cloud/envoy-agents.mjs). Kept in step by hand;
// the executor's providers add Mistral, which the older worker's copy
// predates.
const AGENT_NAMES = Object.freeze({ maestro: 'Maestro', claude: 'Claude', openai: 'ChatGPT', grok: 'Grok', gemini: 'Gemini', mistral: 'Mistral' });
const ALIASES = Object.freeze({
  maestro: 'maestro', manager: 'maestro',
  claude: 'claude', anthropic: 'claude',
  chatgpt: 'openai', openai: 'openai', gpt: 'openai', codex: 'openai',
  grok: 'grok', xai: 'grok',
  gemini: 'gemini', google: 'gemini',
  mistral: 'mistral', lechat: 'mistral', 'le-chat': 'mistral',
});
export function normalizeProvider(value) {
  const key = String(value ?? '').trim().toLowerCase().replace(/^@/, '');
  return ALIASES[key] ?? null;
}

// Username/password and browser login are allowed on this box for
// these four only. Claude is excluded (Anthropic terms).
export const BROWSER_LOGIN_PROVIDERS = Object.freeze(['openai', 'grok', 'gemini', 'mistral']);
export const BOX_API_PROVIDERS = Object.freeze(['claude', 'openai', 'grok', 'gemini', 'mistral']);
export function allowsBrowserLogin(provider) {
  return BROWSER_LOGIN_PROVIDERS.includes(normalizeProvider(provider) ?? provider);
}
// SEAT FACTS (seat-reliability bite, 2026-11-05): the assembled
// prompt never named the seat's own engine or the product's two
// load-bearing facts, so identity and product questions were
// answered from training priors. Native-named seats sounded right
// by luck (the Nemotron seat IS Nemotron; the harnesses tell Grok,
// Gemini and ChatGPT who they are); gateway-named seats had no
// truthful source and confabulated — Groq invented "Groq-2.1" and
// a bodyguard "Executive Guard" in the 2026-11-05 Full Desk Test.
// These lines give every seat the same grounding: the engine is
// named from the runner pins (the API seats) or the harness's own
// product identity (the CLI/web seats — a version is the harness's
// to report, never a seat's to invent).
const SEAT_FACTS = Object.freeze({
  claude: 'Claude (Anthropic)',
  openai: 'ChatGPT (OpenAI), through the Codex harness',
  grok: 'Grok (xAI), through the Grok harness',
  gemini: 'Gemini 3.8 Flash (engine gemini-3.8-flash-medium)',
  mistral: 'Mistral Le Chat (Mistral AI)',
  qwen: 'Qwen3.5 4B (engine qwen3.5:4b), a local model on the owner\'s own computer',
  groq: 'GPT-OSS 120B (engine openai/gpt-oss-120b), served by Groq',
  nvidia: 'Nemotron 3 Ultra (engine nvidia/nemotron-3-ultra-550b-a55b), served by NVIDIA',
  cloudflare: 'Qwen3 30B (engine @cf/qwen/qwen3-30b-a3b-fp8), served by Cloudflare Workers AI',
  openrouter: 'Nemotron 3 Ultra (engine nvidia/nemotron-3-ultra-550b-a55b:free), served through OpenRouter',
});
function seatFactsBlock(p, me) {
  const engine = SEAT_FACTS[p];
  const engineLine = engine ? `Your engine: ${engine}.` : 'Your engine is the one this seat was connected with.';
  return `\n\nYour seat facts — answer identity and product questions from these, never from a guess: You are ${me}. ${engineLine} Helmian is a governed multi-agent workspace where AI seats work together in channels under one owner. Helmian's Executive Guard is the approval layer between agents and real actions: sends, deletions, spending and other mutating actions need a signed allow, deny or ask decision first, and every decision is written to a hash-chained audit trail. In this seat you cannot browse the web or run tools: never write that you will look something up — answer from these facts and the conversation, and say plainly when you do not know.`;
}
export function buildPrompt({ provider, channelTitle, members, context = [], message, source = 'helmian' }) {
  const p = normalizeProvider(provider);
  if (p === 'maestro') throw new Error('maestro is not an agent provider');
  const me = AGENT_NAMES[p] ?? 'Agent';
  const others = (members ?? []).map(normalizeProvider).filter((x) => x && x !== p && x !== 'maestro').map((x) => AGENT_NAMES[x]);
  const where = source === 'discord' ? `the #${channelTitle} channel (mirrored with Discord)` : `the #${channelTitle} channel in Helmian Envoy`;
  const role = `You are ${me}, an agent member of ${where}. Other agents here: ${others.join(', ') || 'none'}. If you were given a slice of work, start your reply with "Claim:" and the slice you are taking, so you do not overlap the others. Be concise. CHANNEL BREVITY RULE (Troy, 2026-11-05): In channel conversation, answer in one or two short lines unless the human explicitly asks for a work product. No preamble, no recap of the question, no closing summary, no lists unless asked. A greeting gets a greeting back \u2014 one line.`;
  const history = context.slice(-12).map((m) => `${m.authorName || m.authorKind}: ${String(m.body ?? '').slice(0, 600)}`).join('\n');
  const from = message?.authorName || (message?.authorKind === 'agent' ? 'Agent' : 'Member');
  return `${role}${seatFactsBlock(p, me)}\n\nRecent conversation:\n${history || '(none)'}\n\nReply to this message from ${from}:\n${String(message?.body ?? '')}`;
}
// ---- end replication ----

const DEFAULTS = Object.freeze({
  pollMs: 12_000,
  presenceMs: 60_000,
  ownershipMs: 60_000,
  parkCooldownMs: 15 * 60_000,
});

// deps: { cloud, creds, drivers, tenantId, candidates, log, now, config, yieldPointFor }
//   cloud: { fetchWork(providers), postReply({channelId, provider, replyTo, body}), postPresence({provider, connected}) }
//   creds: a session-credentials client (resolveSession/resolvePassword/storeSession)
//   drivers: a session-driver registry
//   yieldPointFor: optional (provider) => async () => {}: the
//   Bite 4 yield seam, handed to drivers as ctx.yieldPoint on the
//   calls that act on a page (signIn, answer). Absent, the context
//   is exactly the one drivers have always received.
export function createSessionExecutor({ cloud, creds, drivers, tenantId, candidates = [], log = () => {}, now = () => Date.now(), config = {}, yieldPointFor = null, apiAnswer = null } = {}) {
  const yieldPoint = (provider) => (typeof yieldPointFor === 'function' ? yieldPointFor(provider) : undefined);
  if (!cloud || !creds || !drivers) throw new TypeError('session executor requires cloud, creds and drivers');
  if (!tenantId) throw new TypeError('session executor requires the served tenantId');
  const cfg = { ...DEFAULTS, ...config };
  const candidateSet = [...new Set((candidates ?? []).map(normalizeProvider).filter(Boolean))];
  const browserOk = (provider) => (typeof cfg.allowsBrowserLogin === 'function' ? cfg.allowsBrowserLogin(provider) : allowsBrowserLogin(provider));
  const answerViaApi = typeof apiAnswer === 'function' ? apiAnswer : defaultAnswerViaApi;

  const owned = new Map(); // provider -> { session, lastAnsweredAt, stored, method }
  const parked = new Map(); // provider -> { reason, until }
  const inFlight = new Set();
  // Consecutive empty answers per provider|message. An empty reply
  // leaves the message unanswered, so the poll re-claims it forever
  // — the 2026-11-05 Full Desk Test round-2 Mistral message looped
  // at ~3 minutes per attempt with no cap. Two empties in a row
  // park the seat (the standing 15-minute cooldown) and end the
  // loop; a posted reply clears the count.
  const emptyCounts = new Map();
  const stats = { passwordResolveAttempts: 0, signIns: 0, answersPosted: 0 };

  function isParked(provider) {
    const park = parked.get(provider);
    if (!park) return false;
    if (now() >= park.until) {
      parked.delete(provider);
      // An account_limit expiry is a visible transition, logged once
      // whichever timer clears it first (here or refreshOwnership):
      // the park held for its full term, and the next job for this
      // provider is the single re-probe — it either answers (job
      // done) or re-parks named account_limit with a fresh until.
      if (park.reason === 'account_limit') log(`account_limit park expired: ${provider} — next job re-probes once`);
      return false;
    }
    return true;
  }

  function park(provider, reason) {
    parked.set(provider, { reason, until: now() + cfg.parkCooldownMs });
    log(`provider parked: ${provider} reason=${reason} until=${new Date(now() + cfg.parkCooldownMs).toISOString()} — jobs held, gate not retried`);
  }

  // Ownership refresh: a candidate with a registered driver becomes
  // owned when a stored session resolves for the tenant. A candidate
  // whose session stops resolving loses ownership; a later job can
  // resurrect it only through handleJob's establishment path (polls
  // fetch work for establishment candidates, not only owned ones).
  function maybeUnpark(provider, reasonLabel) {
    const park = parked.get(provider);
    if (!park) return;
    if (park.reason === 'account_limit' && now() < park.until) return;
    if (park.reason === 'account_limit') {
      parked.delete(provider);
      log(`account_limit park expired: ${provider} — next job re-probes once`);
      return;
    }
    parked.delete(provider);
    log(`provider unparked: ${provider} (${reasonLabel})`);
  }

  async function refreshOwnership() {
    for (const provider of candidateSet) {
      if (inFlight.size > 0 && owned.has(provider)) continue; // never swap a session mid-job
      let apiAccepted = false;
      if (typeof creds.resolveApiKey === 'function') {
        try {
          const apiResult = await creds.resolveApiKey({ tenantId, providerId: provider });
          apiAccepted = Boolean(apiResult?.accepted);
        } catch (err) {
          log(`api key refresh failed (${provider}):`, err?.message ?? err);
        }
      }
      let session = null;
      if (browserOk(provider) && drivers.has(provider)) {
        try {
          const result = await creds.resolveSession({ tenantId, providerId: provider });
          if (result?.accepted && result.session) session = result.session;
        } catch (err) {
          log(`ownership refresh failed (${provider}):`, err?.message ?? err);
          continue;
        }
      }
      if (session) {
        const prev = owned.get(provider);
        owned.set(provider, { session, lastAnsweredAt: prev?.lastAnsweredAt ?? null, stored: true, method: 'session' });
        maybeUnpark(provider, 'stored session appeared');
      } else if (apiAccepted) {
        const prev = owned.get(provider);
        owned.set(provider, { session: null, lastAnsweredAt: prev?.lastAnsweredAt ?? null, stored: true, method: 'api_key' });
        maybeUnpark(provider, 'stored api key appeared');
      } else {
        // Keep an in-memory session established by a job whose store
        // failed (logged at establishment); drop everything else.
        const prev = owned.get(provider);
        if (!prev || prev.stored !== false) owned.delete(provider);
      }
    }
    return [...owned.keys()];
  }

  // Stores a freshly established session and takes ownership of
  // it. Shared by the sign-in path and the pending-completion path.
  async function adoptSession(provider, session) {
    let stored = true;
    try {
      const storeResult = await creds.storeSession({ tenantId, providerId: provider, session });
      if (!storeResult?.accepted) {
        stored = false;
        log(`session store NOT accepted (${provider}): ${storeResult?.status ?? 'unknown'} — session held in memory only, ownership is volatile`);
      }
    } catch (err) {
      stored = false;
      log(`session store failed (${provider}):`, err?.message ?? err, '— session held in memory only, ownership is volatile');
    }
    const entry = { session, lastAnsweredAt: owned.get(provider)?.lastAnsweredAt ?? null, stored, method: 'session' };
    owned.set(provider, entry);
    log(`session established: provider=${provider} stored=${stored}`);
    return entry;
  }

  // One establishment: pending completion first (no gate), else one
  // gated password resolve + sign-in + store. Returns the owned
  // entry on success, null on any refusal (parked as a side effect).
  async function establish(provider, driver) {
    if (!browserOk(provider)) {
      log(`establish skipped: ${provider} may not use browser login on this box`);
      return null;
    }
    if (isParked(provider)) { log(`establish skipped: ${provider} is parked`); return null; }
    // Pending-sign-in completion (Claude's magic link is the case
    // that needs it): a previous sign-in parked on an owner step
    // and recorded its waiting context. If the driver can finish
    // that sign-in now, the completion involves NO password — so
    // it is checked BEFORE the gated resolve and never raises the
    // gate. A null (or a throw, logged) falls through to the one
    // gated establishment, unchanged.
    if (typeof driver.completePendingSignIn === 'function') {
      let pendingSession = null;
      try {
        pendingSession = await driver.completePendingSignIn({ provider, tenantId, log });
      } catch (err) {
        log(`pending sign-in check failed (${provider}):`, err?.message ?? err);
      }
      if (pendingSession) {
        log(`pending sign-in completed: provider=${provider} — established without a password resolve`);
        return adoptSession(provider, pendingSession);
      }
    }
    stats.passwordResolveAttempts += 1;
    let resolved;
    try {
      resolved = await creds.resolvePassword({ tenantId, providerId: provider });
    } catch (err) {
      park(provider, `password_resolve_error:${err?.message ?? err}`);
      return null;
    }
    if (!resolved?.accepted) {
      park(provider, resolved?.status ?? 'password_resolve_refused');
      return null;
    }
    const credentials = { username: resolved.username ?? null, password: resolved.credential ?? null };
    let session;
    try {
      stats.signIns += 1;
      session = await driver.signIn(credentials, { provider, tenantId, log, yieldPoint: yieldPoint(provider) });
    } catch (err) {
      park(provider, `sign_in_failed:${err?.code ?? err?.message ?? err}`);
      return null;
    }
    return adoptSession(provider, session);
  }

  // Operator entry point — the password-free establishment start
  // (see the header note). Asks the driver to begin its no-password
  // sign-in with the account email alone: NO credential resolve of
  // any kind runs here, gated or otherwise. Outcomes:
  //   { status: 'link-sent', ... }    the out-of-band step is in
  //                                   flight; the driver recorded
  //                                   its pending sign-in.
  //   { status: 'established' }       the flow completed outright;
  //                                   the session was adopted.
  //   { status: 'refused', error }    the driver's classification
  //                                   (SIGN_IN_CHALLENGE & family),
  //                                   surfaced verbatim.
  //   { status: 'parked' | 'unsupported' } — the provider is inside
  //                                   its park cooldown, or its
  //                                   driver has no such road.
  async function beginEmailSignIn(rawProvider, email) {
    const provider = normalizeProvider(rawProvider) ?? rawProvider;
    const driver = drivers.get(provider);
    if (!browserOk(provider)) {
      log(`email sign-in refused: ${provider} may not use browser login on this box`);
      return { status: 'browser_login_not_allowed_on_box', provider };
    }
    if (!driver || typeof driver.beginSignIn !== 'function') return { status: 'unsupported', provider };
    if (isParked(provider)) { log(`email sign-in skipped: ${provider} is parked`); return { status: 'parked', provider, reason: parked.get(provider)?.reason ?? 'parked' }; }
    let result;
    try {
      stats.signIns += 1;
      result = await driver.beginSignIn(email, { provider, tenantId, log });
    } catch (err) {
      log(`email sign-in refused (${provider}): ${err?.code ?? err?.message ?? err}`);
      return { status: 'refused', provider, error: err?.code ?? String(err?.message ?? err) };
    }
    // The driver's contract discriminates the outcomes: a pending
    // result carries `pending`; anything else it returns IS the
    // session (the executor never inspects session shape — it is
    // the driver's own artifact, opaque here as everywhere else).
    if (!result) {
      log(`email sign-in refused (${provider}): the driver returned nothing`);
      return { status: 'refused', provider, error: 'begin_returned_nothing' };
    }
    if (!result.pending) {
      await adoptSession(provider, result);
      return { status: 'established', provider };
    }
    log(`email sign-in pending: provider=${provider} — the out-of-band step is in flight, no password was resolved`);
    return {
      status: 'link-sent', provider,
      pending: result?.pending ?? null,
      recorded: result?.recorded ?? false,
      username: result?.username ?? null,
      sentAt: result?.sentAt ?? null,
      linkExpiresAt: result?.linkExpiresAt ?? null,
    };
  }

  // Operator entry point — completes a recorded pending sign-in by
  // opening the emailed link inside the driver's waiting context
  // (see the header note). The session, when the link completes
  // it, is adopted through the same store path as any
  // establishment. This process's park state is respected (a
  // refused classification is never re-asked inside its cooldown);
  // parks held by OTHER processes (the always-on service) do not
  // reach this map and cannot block the operator's one run — and
  // the session this stores unparks the service on its next
  // ownership refresh. Outcomes:
  //   { status: 'established' }       session adopted + stored.
  //   { status: 'not-completed' }     no pending record, or the
  //                                   link did not complete it.
  //   { status: 'refused', error }    the driver refused the link
  //                                   itself (PENDING_LINK_REFUSED).
  //   { status: 'parked' | 'unsupported' } — as beginEmailSignIn.
  async function completePendingWithLink(rawProvider, linkUrl) {
    const provider = normalizeProvider(rawProvider) ?? rawProvider;
    const driver = drivers.get(provider);
    if (!browserOk(provider)) {
      log(`link completion refused: ${provider} may not use browser login on this box`);
      return { status: 'browser_login_not_allowed_on_box', provider };
    }
    if (!driver || typeof driver.completePendingSignInWithLink !== 'function') return { status: 'unsupported', provider };
    if (isParked(provider)) { log(`link completion skipped: ${provider} is parked`); return { status: 'parked', provider, reason: parked.get(provider)?.reason ?? 'parked' }; }
    let session = null;
    try {
      session = await driver.completePendingSignInWithLink(linkUrl, { provider, tenantId, log });
    } catch (err) {
      log(`link completion refused (${provider}): ${err?.code ?? err?.message ?? err}`);
      return { status: 'refused', provider, error: err?.code ?? String(err?.message ?? err) };
    }
    if (!session) { log(`link completion: no session completed for ${provider}`); return { status: 'not-completed', provider }; }
    await adoptSession(provider, session);
    return { status: 'established', provider };
  }

  async function postAnswer(item, provider, entry, text, key) {
    const bodySource = String(text ?? '').trim();
    if (!bodySource) {
      const empties = (emptyCounts.get(key) ?? 0) + 1;
      emptyCounts.set(key, empties);
      log(`job empty reply: provider=${provider} message=${item.message.id} — nothing posted (empty ${empties})`);
      if (empties >= 2) park(provider, 'empty_reply_loop');
      return { status: 'empty' };
    }
    const body = bodySource.length > 4000 ? `${bodySource.slice(0, 3997)}...` : bodySource;
    await cloud.postReply({ channelId: item.channel.id, provider, replyTo: item.message.id, body });
    emptyCounts.delete(key);
    entry.lastAnsweredAt = now();
    stats.answersPosted += 1;
    log(`job done: provider=${provider} message=${item.message.id} channel=#${item.channel.slug} reply posted (${body.length} chars)`);
    return { status: 'answered', provider, method: entry.method ?? 'session' };
  }

  async function adoptApiKey(provider) {
    if (typeof creds.resolveApiKey !== 'function') return null;
    let apiResult;
    try {
      apiResult = await creds.resolveApiKey({ tenantId, providerId: provider });
    } catch (err) {
      log(`api key resolve failed (${provider}):`, err?.message ?? err);
      return null;
    }
    if (!apiResult?.accepted) return null;
    const entry = { session: null, lastAnsweredAt: owned.get(provider)?.lastAnsweredAt ?? null, stored: true, method: 'api_key' };
    owned.set(provider, entry);
    return { entry, apiResult };
  }

  async function answerWithApiKey(item, provider, entry, prompt, key) {
    const adopted = await adoptApiKey(provider);
    if (!adopted) {
      if (entry?.method === 'api_key') owned.delete(provider);
      return { status: 'credential_not_available', provider };
    }
    entry = adopted.entry;
    const credential = adopted.apiResult.credential;
    if (!credential) return { status: 'credential_not_available', provider };
    const reply = await answerViaApi({ provider, apiKey: credential, prompt, tenantId, log });
    return postAnswer(item, provider, entry, reply, key);
  }

  async function handleJob(item, provider) {
    const key = `${provider}|${item.message.id}`;
    if (inFlight.has(key)) return { status: 'in-flight' };
    inFlight.add(key);
    try {
      let entry = owned.get(provider) ?? null;
      if (!entry || entry.method !== 'session') {
        const adopted = await adoptApiKey(provider);
        if (adopted && (!entry || entry.method !== 'session')) entry = adopted.entry;
      }
      if (entry?.method === 'api_key') {
        const prompt = buildPrompt({
          provider,
          channelTitle: item.channel.title || item.channel.slug,
          members: item.members,
          context: item.context,
          message: item.message,
          source: item.message.source,
        });
        return await answerWithApiKey(item, provider, entry, prompt, key);
      }
      if (!browserOk(provider)) {
        log(`job skipped: ${provider} may not use browser login on this box`);
        return { status: 'browser_login_not_allowed_on_box', provider };
      }
      const driver = drivers.get(provider);
      if (!driver) { log(`job skipped: no driver registered for ${provider} message=${item.message.id}`); return { status: 'no-driver' }; }
      // Liveness gate: a held session that no longer authenticates is
      // dead weight — re-establish once before answering.
      if (entry) {
        let alive = false;
        try { alive = await driver.sessionAlive(entry.session, { provider, tenantId, log }); } catch { alive = false; }
        if (!alive) {
          log(`session dead at job time: provider=${provider} message=${item.message.id} — re-establishing once`);
          owned.delete(provider);
          entry = null;
        }
      }
      if (!entry) {
        entry = await establish(provider, driver);
        if (!entry) return { status: 'parked', reason: parked.get(provider)?.reason ?? 'establish_failed' };
      }
      const prompt = buildPrompt({
        provider,
        channelTitle: item.channel.title || item.channel.slug,
        members: item.members,
        context: item.context,
        message: item.message,
        source: item.message.source,
      });
      let reply;
      try {
        reply = await driver.answer(entry.session, prompt, { provider, tenantId, log, yieldPoint: yieldPoint(provider) });
      } catch (err) {
        // An account at its provider-side limit (the driver saw the
        // provider's own limit banner) parks named, like any other
        // honest park — it is not an empty reply and never counts
        // toward empty_reply_loop.
        if (err?.code === 'ACCOUNT_LIMIT') { park(provider, 'account_limit'); return { status: 'parked', reason: 'account_limit' }; }
        if (err?.code !== SESSION_DEAD) throw err;
        // Mid-turn death: re-establish once, retry the answer once.
        log(`session died mid-turn: provider=${provider} message=${item.message.id} — re-establishing once`);
        owned.delete(provider);
        entry = await establish(provider, driver);
        if (!entry) return { status: 'parked', reason: parked.get(provider)?.reason ?? 'establish_failed' };
        try {
          reply = await driver.answer(entry.session, prompt, { provider, tenantId, log, yieldPoint: yieldPoint(provider) });
        } catch (err2) {
          if (err2?.code === 'ACCOUNT_LIMIT') { park(provider, 'account_limit'); return { status: 'parked', reason: 'account_limit' }; }
          throw err2;
        }
      }
      return await postAnswer(item, provider, entry, reply, key);
    } finally {
      inFlight.delete(key);
    }
  }

  // Establishment candidates: providers a poll may fetch work for
  // before any session exists — a candidate with a registered driver
  // that is not owned and not parked. Parked providers are excluded
  // so a refused gate is never re-asked by the fetch itself; the
  // first job routed here runs handleJob's existing establishment
  // path (see the header note). Ownership itself stays session-only.
  function establishableProviders() {
    return candidateSet.filter((provider) => browserOk(provider) && drivers.has(provider) && !owned.has(provider) && !isParked(provider));
  }

  async function pollOnce() {
    const fetchSet = new Set([...owned.keys(), ...establishableProviders()]);
    if (fetchSet.size === 0) return { claimed: 0, owned: [] };
    const res = await cloud.fetchWork([...fetchSet]);
    let claimed = 0;
    for (const item of res?.work ?? []) {
      for (const raw of item.agents ?? []) {
        const provider = normalizeProvider(raw);
        if (!provider || !fetchSet.has(provider)) continue;
        if (isParked(provider)) continue;
        claimed += 1;
        if (!owned.has(provider)) log(`establishment job: provider=${provider} message=${item.message.id} — no session held, running the establishment path`);
        try {
          await handleJob(item, provider);
        } catch (err) {
          log(`job failed: provider=${provider} message=${item.message.id}:`, err?.message ?? err);
        }
      }
    }
    return { claimed, owned: [...owned.keys()] };
  }

  // Presence: connected ONLY for a provider whose held session is live
  // right now AND has answered at least once. Anything else posts
  // nothing — silence, never a false claim.
  async function heartbeatOnce() {
    const posted = [];
    for (const [provider, entry] of [...owned.entries()]) {
      if (entry.lastAnsweredAt == null) continue;
      if (entry.method === 'api_key') {
        let alive = false;
        if (typeof creds.resolveApiKey === 'function') {
          try { alive = Boolean((await creds.resolveApiKey({ tenantId, providerId: provider }))?.accepted); } catch { alive = false; }
        }
        if (!alive) {
          log(`presence: api key no longer available (${provider}) — ownership dropped, no heartbeat`);
          owned.delete(provider);
          continue;
        }
        await cloud.postPresence({ provider, connected: true });
        posted.push(provider);
        continue;
      }
      const driver = drivers.get(provider);
      if (!driver) continue;
      let alive = false;
      try { alive = await driver.sessionAlive(entry.session, { provider, tenantId, log }); } catch { alive = false; }
      if (!alive) {
        log(`presence: session no longer live (${provider}) — ownership dropped, no heartbeat`);
        owned.delete(provider);
        continue;
      }
      await cloud.postPresence({ provider, connected: true });
      posted.push(provider);
    }
    return posted;
  }

  return Object.freeze({
    refreshOwnership,
    pollOnce,
    heartbeatOnce,
    handleJob,
    beginEmailSignIn,
    completePendingWithLink,
    ownedProviders: () => [...owned.keys()],
    establishableProviders: () => establishableProviders(),
    parkedProviders: () => [...parked.entries()].map(([provider, p]) => ({ provider, reason: p.reason, until: p.until })),
    lastAnsweredAt: (provider) => owned.get(provider)?.lastAnsweredAt ?? null,
    stats: () => ({ ...stats }),
    candidates: () => [...candidateSet],
  });
}

// ---- box entry point -------------------------------------------------
// Wired exactly like the worker: same device-token pairing file (claims
// stay device-token-only), cloud at helmian.cloud, credential service
// on loopback. Bites 7–11 register one driver per provider here (Bite 7:
// Mistral). Registration alone owns nothing: ownership stays
// session-driven, and the candidate list still comes from
// SESSION_EXECUTOR_PROVIDERS (empty in production until the owner's
// first real connect) — so with drivers registered the executor still
// runs as a shadow.
function main() {
  // Browser drivers and the Chrome kit load only in the box process,
  // so unit tests can import this module without puppeteer-core.
  return mainAsync();
}

async function mainAsync() {
  const { createMistralDriver } = await import('./drivers/mistral.mjs');
  const { createOpenAIDriver } = await import('./drivers/openai.mjs');
  const { createGrokDriver } = await import('./drivers/grok.mjs');
  const { createGeminiDriver } = await import('./drivers/gemini.mjs');
  const { defaultBrowserKit } = await import('./session-browser.mjs');
  const { createWatchLink } = await import('./watch-link.mjs');
  const LOG_PATH = process.env.SESSION_EXECUTOR_LOG ?? '/opt/helmian-agentbox/session-executor/session-executor.log';
  const log = (...args) => {
    const line = `${new Date().toISOString()} [session-executor] ${args.map((a) => String(a)).join(' ')}`;
    console.log(line);
    try { appendFileSync(LOG_PATH, `${line}\n`); } catch { /* journald still has it */ }
  };
  const TOKEN_PATH = process.env.SESSION_EXECUTOR_DEVICE_TOKEN_PATH ?? '/opt/helmian-agentbox/worker/device-token.json';
  let token = null;
  let tenantId = null;
  try {
    const data = JSON.parse(readFileSync(TOKEN_PATH, 'utf8'));
    if (!data?.token) throw new Error('no token field');
    token = String(data.token);
    if (typeof data?.tenantId === 'string' && data.tenantId.trim()) tenantId = data.tenantId.trim();
  } catch (err) {
    log('fatal: cannot load device token:', err?.message ?? err);
    process.exit(1);
  }
  if (!tenantId) {
    log('fatal: device token record carries no tenantId — the executor serves exactly one tenant and will not guess');
    process.exit(1);
  }
  const CLOUD = process.env.HELMION_CLOUD_URL ?? 'https://helmian.cloud';
  // Every cloud call rides this one fetch, and it is bounded
  // (Bite 3): without a bound, one stalled endpoint wedged the
  // whole executor silently on 2026-11-12 from 16:49 until the
  // Bite 2 swap hours later, because a hung await never returns
  // and the poll loop is serial — no poll, no heartbeat, no log
  // line saying why. 10 s fits the 12 s poll rhythm: a stall
  // fails inside one poll cycle, tickPoll logs it once (it
  // dedupes repeats), and the loop polls again on schedule
  // instead of piling up behind itself.
  const CLOUD_FETCH_TIMEOUT_MS = 10_000;
  async function api(path, { method = 'GET', body = null } = {}) {
    const headers = { authorization: `Bearer ${token}` };
    if (body !== null) headers['content-type'] = 'application/json';
    let res;
    let text;
    try {
      res = await fetch(`${CLOUD}${path}`, { method, headers, body: body === null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(CLOUD_FETCH_TIMEOUT_MS) });
      text = await res.text();
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new Error(`cloud ${method} ${path} timed out after ${CLOUD_FETCH_TIMEOUT_MS}ms`);
      throw err;
    }
    let parsed = {};
    try { parsed = JSON.parse(text); } catch { /* non-JSON */ }
    if (!res.ok || parsed?.valid === false) throw new Error(`cloud ${method} ${path} failed: ${parsed?.code ?? res.status}`);
    return parsed;
  }
  const cloud = Object.freeze({
    fetchWork: (providers) => api(`/api/admin/envoy/agent-work?providers=${providers.join(',')}`),
    postReply: ({ channelId, provider, replyTo, body }) => api('/api/admin/envoy/agent-messages', { method: 'POST', body: { channelId, provider, replyTo, body } }),
    postPresence: ({ provider, connected }) => api('/api/admin/envoy/runner/presence', { method: 'POST', body: { provider, connected } }),
    // One seat's watch offer (Bite 3): { url } while the seat's
    // browser has a page open, null once its last page closes.
    // The cloud takes it only from this device-token road and
    // expires it 45 s after the last post.
    postWatchState: (provider, state) => api('/api/admin/envoy/runner/presence', { method: 'POST', body: { provider, watch: state.open ? { url: state.url } : null } }),
  });
  const creds = createCredentialClient({
    baseUrl: process.env.HELMION_CREDENTIAL_SERVICE_URL ?? 'http://127.0.0.1:8891',
    serviceToken: process.env.HELMION_CREDENTIAL_SERVICE_TOKEN ?? null,
    actor: { subject: 'box-session-executor', role: 'device' },
  });
  if (!creds.configured) log('credential client NOT configured (no service token in env) — session resolves will refuse; running shadow');
  // Live browser view (Bite 2, 2026-11-12): one watch link per seat.
  // Each driver is built with its seat's wrapped kit; the wrap attaches
  // a DevTools screencast to every page the driver opens, but only
  // while a watcher is connected to the watch service, and a stream
  // fault can never fail a drive (watch-link.mjs carries the rules).
  // The producer token comes from the environment, never logged; with
  // no token the watch service refuses the producer and every drive
  // simply runs unwatched, exactly as before this bite.
  const watchLinks = new Map();
  const watchLinkFor = (seat) => {
    if (!watchLinks.has(seat)) {
      watchLinks.set(seat, createWatchLink({
        host: process.env.WATCH_SERVICE_HOST ?? '127.0.0.1',
        port: Number(process.env.WATCH_SERVICE_PORT ?? 8899),
        seat,
        tenant: tenantId,
        producerToken: process.env.HELMION_WATCH_PRODUCER_TOKEN ?? null,
        log,
      }));
    }
    return watchLinks.get(seat);
  };
  if (!process.env.HELMION_WATCH_PRODUCER_TOKEN) {
    log('watch: HELMION_WATCH_PRODUCER_TOKEN not set — the watch service will refuse this producer; drives run unwatched');
  }
  // Bites 7–11 register the per-provider web-session drivers here.
  // Claude's browser driver is intentionally not registered. Claude
  // may use an API key on this box; username/password and browser
  // login stay off the server (Anthropic terms).
  const drivers = createDriverRegistry([
    createMistralDriver({ kit: watchLinkFor('mistral').wrapKit(defaultBrowserKit) }),
    createOpenAIDriver({ kit: watchLinkFor('openai').wrapKit(defaultBrowserKit) }),
    createGrokDriver({ kit: watchLinkFor('grok').wrapKit(defaultBrowserKit) }),
    createGeminiDriver({ kit: watchLinkFor('gemini').wrapKit(defaultBrowserKit) }),
  ]);
  for (const link of watchLinks.values()) void link.connect();
  const watchReconnect = setInterval(() => {
    for (const link of watchLinks.values()) if (!link.connected()) void link.connect();
  }, 5_000);
  watchReconnect.unref?.();
  const candidates = String(process.env.SESSION_EXECUTOR_PROVIDERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const executor = createSessionExecutor({
    cloud, creds, drivers, tenantId, candidates, log,
    // Bite 4: the yield seam for each seat is its watch link's
    // checkpoint, so a driver pauses between steps while the
    // customer holds that seat's drive lease.
    yieldPointFor: (provider) => () => watchLinkFor(provider).checkpoint(),
  });
  log(`starting: candidates=${executor.candidates().join(',') || 'none'} drivers=${drivers.providers().join(',') || 'none'} poll=${DEFAULTS.pollMs}ms presence=${DEFAULTS.presenceMs}ms cloud=${CLOUD}`);
  log('claude is API-key only on this box; browser login stays on the owner PC');
  if (executor.candidates().length === 0) log('shadow mode: no candidate providers — owns nothing, heartbeats nothing, claims nothing');
  let lastPollError = '';
  let pollRunning = false;
  const tickPoll = async () => {
    // One poll at a time, the same guard tickWatch carries: a poll
    // can await a stalled credential resolve for minutes, and
    // without this guard the interval stacked further polls on top
    // of it — on 2026-11-14 stacked polls re-fetched and re-logged
    // the same establishment job ~25 times while the first attempt
    // was still held. A tick that finds a poll already running
    // simply skips; the running poll's outcome stands.
    if (pollRunning) return;
    pollRunning = true;
    try {
      const { claimed, owned: ownedNow } = await executor.pollOnce();
      if (lastPollError) { log('poll recovered'); lastPollError = ''; }
      if (ownedNow.length === 0) log('shadow poll: owns no providers — claiming nothing');
      else if (claimed > 0) log(`poll: claimed ${claimed} job(s) across ${ownedNow.join(',')}`);
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (msg !== lastPollError) { log('poll failed:', msg); lastPollError = msg; }
    } finally {
      pollRunning = false;
    }
  };
  const tickOwnership = async () => { try { await executor.refreshOwnership(); } catch (err) { log('ownership refresh failed:', err?.message ?? err); } };
  const tickHeartbeat = async () => { try { await executor.heartbeatOnce(); } catch (err) { log('presence heartbeat failed:', err?.message ?? err); } };
  // Watch offers (Bite 3): the executor is the only component
  // that knows a seat's browser is open, so it says so on the
  // presence road. Every 5 s each watch link's page state is
  // compared with what was last sent: a change posts at once, an
  // open state re-posts every 20 s as a keepalive (the cloud
  // expires an offer 45 s after its last post), and the clear
  // posts once when the last page closes. A failed post is
  // logged once per distinct error, like the poll.
  const lastWatchSent = new Map();
  let lastWatchError = '';
  let watchTickRunning = false;
  const tickWatch = async () => {
    // One sweep at a time: a sweep awaits each seat's post in
    // turn, and against a stalled cloud each post takes the full
    // fetch timeout — without this guard the 5 s interval would
    // stack sweeps on top of each other and spin against the
    // very stall the timeout exists to bound.
    if (watchTickRunning) return;
    watchTickRunning = true;
    try {
      for (const [seat, link] of watchLinks) {
        if (typeof link.pageState !== 'function') continue;
        let state;
        try { state = link.pageState(); } catch { continue; }
        const key = state.open ? `open:${state.url ?? ''}` : 'closed';
        const sent = lastWatchSent.get(seat);
        const keepaliveDue = state.open && (!sent || Date.now() - sent.at >= 20_000);
        if (sent && sent.key === key && !keepaliveDue) continue;
        try {
          await cloud.postWatchState(seat, state);
          lastWatchSent.set(seat, { key, at: Date.now() });
          lastWatchError = '';
        } catch (err) {
          const msg = String(err?.message ?? err);
          if (msg !== lastWatchError) { log('watch offer failed:', msg); lastWatchError = msg; }
        }
      }
    } finally {
      watchTickRunning = false;
    }
  };
  void (async () => {
    await tickOwnership();
    await tickPoll();
    setInterval(() => { void tickPoll(); }, DEFAULTS.pollMs);
    setInterval(() => { void tickOwnership(); }, DEFAULTS.ownershipMs);
    setInterval(() => { void tickHeartbeat(); }, DEFAULTS.presenceMs);
    setInterval(() => { void tickWatch(); }, 5_000);
    log('polling');
  })();
}

if (import.meta.url === `file://${process.argv[1]}`) main();
