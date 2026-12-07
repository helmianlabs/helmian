import test from 'node:test';
import assert from 'node:assert/strict';
import { createBridgePolling, ACTIVE_MS, IDLE_MS, LINKS_MS } from '../poll-scheduler.mjs';

function harness({ linked = true, ready = true, refreshFail = false, outboundFail = false, sent = 0 } = {}) {
  let clock = 1_000_000, timer = null, serial = 0;
  const calls = [];
  const state = { linked, ready, refreshFail, outboundFail, sent };
  const poll = createBridgePolling({
    now: () => clock,
    setTimer: (fn, delay) => (timer = { fn, at: clock + delay, id: ++serial }),
    clearTimer: (id) => { if (timer === id) timer = null; },
    refreshLinks: async () => { calls.push(['links', clock]); if (state.refreshFail) throw Error('refresh'); },
    pumpOutbound: async () => { calls.push(['outbound', clock]); if (state.outboundFail) throw Error('outbound'); return state.sent; },
    hasLinks: () => state.linked,
    canOutbound: () => state.ready,
  });
  async function advance(ms) {
    const end = clock + ms;
    while (timer && timer.at <= end) {
      clock = timer.at;
      const { fn } = timer;
      timer = null;
      fn();
      // Drain the refresh/pump microtasks before following the next timer.
      await new Promise(resolve => setImmediate(resolve));
    }
    clock = end;
  }
  poll.start();
  return { state, calls, poll, advance, count: name => calls.filter(c => c[0] === name).length };
}

test('idle linked bridge: outbound every two minutes, links every five', async () => {
  const h = harness();
  await h.advance(0);
  assert.equal(h.count('outbound'), 1);
  await h.advance(IDLE_MS - 1);
  assert.equal(h.count('outbound'), 1);
  await h.advance(1);
  assert.equal(h.count('outbound'), 2);
  await h.advance(LINKS_MS - IDLE_MS);
  assert.equal(h.count('links'), 2);
  assert.equal(h.count('outbound'), 3);
});

test('no links: no outbound requests; confirmation wakes a parked bridge', async () => {
  const h = harness({ linked: false });
  await h.advance(LINKS_MS);
  assert.equal(h.count('links'), 2);
  assert.equal(h.count('outbound'), 0);
  h.state.linked = true;
  h.poll.wake();
  await h.advance(0);
  assert.equal(h.count('outbound'), 1);
  for (let i = 0; i < 100; i++) h.poll.wake();
  await h.advance(ACTIVE_MS - 1);
  assert.equal(h.count('outbound'), 1);
  await h.advance(1);
  assert.equal(h.count('outbound'), 2);
});

test('outbound failure backs off even when inbound traffic wakes the loop', async () => {
  const h = harness({ outboundFail: true });
  await h.advance(0);
  assert.equal(h.count('outbound'), 1);
  h.poll.wake();
  await h.advance(299_999);
  assert.equal(h.count('outbound'), 1);
  h.state.outboundFail = false;
  await h.advance(1);
  assert.equal(h.count('outbound'), 2);
});

test('failed link refresh prevents outbound until successful refresh', async () => {
  const h = harness({ refreshFail: true });
  await h.advance(0);
  h.poll.wake();
  await h.advance(299_999);
  assert.equal(h.count('outbound'), 0);
  h.state.refreshFail = false;
  await h.advance(1);
  assert.equal(h.count('outbound'), 1);
});

test('active delivery is limited to one poll per thirty seconds', async () => {
  const h = harness({ sent: 1 });
  await h.advance(0);
  await h.advance(ACTIVE_MS - 1);
  assert.equal(h.count('outbound'), 1);
  await h.advance(1);
  assert.equal(h.count('outbound'), 2);
  h.poll.stop();
  await h.advance(LINKS_MS * 2);
  assert.equal(h.count('outbound'), 2);
});

test('unready gateway does not poll outbound and recovers', async () => {
  const h = harness({ ready: false });
  await h.advance(ACTIVE_MS * 2);
  assert.equal(h.count('outbound'), 0);
  h.state.ready = true;
  h.poll.wake();
  await h.advance(0);
  assert.equal(h.count('outbound'), 1);
});

test('one in-flight request: wake cannot start another scheduled call', async () => {
  let pending, timer, now = 1000, calls = 0;
  const p = createBridgePolling({
    refreshLinks: async () => {}, hasLinks: () => true,
    pumpOutbound: async () => { calls++; await new Promise(r => { pending = r; }); return 0; },
    now: () => now, setTimer: (fn, ms) => (timer = { fn, ms }),
    clearTimer: (t) => { if (timer === t) timer = null; },
  });
  p.start(); const fn = timer.fn; timer = null; fn();
  await new Promise(r => setImmediate(r));
  assert.equal(calls, 1);
  now += ACTIVE_MS * 3;
  p.wake(); p.wake();
  assert.equal(timer, null);
  assert.equal(calls, 1);
  pending();
  await new Promise(r => setImmediate(r));
  assert.ok(timer.ms >= ACTIVE_MS);
  p.stop();
});
