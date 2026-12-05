// Watch link, production (live browser view Bite 2, 2026-11-12).
//
// The executor side of the live browser view. It keeps one producer
// connection to the watch service and wraps the shared browser kit:
// every page the driver opens gets a DevTools screencast attached at
// page creation, before the driver restores state or navigates, but
// only while a watcher is connected. Four rules hold throughout:
//
//   - No watcher connected: no screencast is started and the drive
//     is exactly the drive the unmodified executor runs.
//   - The stream never gates the work. A frame is acknowledged to
//     Chrome (Page.screencastFrameAck) only after it has been handed
//     to the watch service and a watcher's acknowledgement has come
//     back. If no acknowledgement comes within ackTimeoutMs, the
//     frame is dropped, the screencast for that page stops, and the
//     drive proceeds untouched.
//   - Frame ids on the wire are namespaced per cast
//     ("<castId>:<sessionId>"): each page's DevTools session counts
//     its own frame ids from 1, so two casts of one seat (two
//     drives running at once) would otherwise collide, and a
//     watcher's ack for one cast's frame could be matched to the
//     other cast, starving it until the ack timeout killed its
//     stream (measured 2026-11-15: the second cast of a pair died
//     no-ack in ~3 s in both Nov 14 proof runs and in the two-cast
//     harness). The pane echoes the id opaquely and the watch
//     service relays it untouched, so the namespace survives the
//     whole loop with no change on either side.
//   - The frame budget is enforced here, in the ack: a frame is
//     acknowledged to Chrome at most once per minFrameIntervalMs
//     (66 ms, an effective 15 frames per second while the page
//     changes; raised from 125 ms / 8 fps on 2026-11-15 after the
//     relay and Chrome legs measured far inside the old budget:
//     relay ack round trip ~2 ms on the box, Chrome ack-to-frame
//     ~25 to 50 ms). Chrome sends the next frame only after the
//     ack, so pacing the ack caps the rate at the source: a
//     never-still page (a loading chat page measured 30 to 35 raw
//     frames per second in Bite 1) cannot flood the road.
//   - Every screencast step is wrapped so an error is counted and
//     logged, never thrown into the driver's turn. A lost watch
//     service is "stream offers off", never a failed drive; the
//     executor's reconnect supervisor calls connect() again and this
//     module makes that safe (one connection, one attempt in flight).
//
// Take control (Bite 4, 2026-11-14): the watch service owns the
// seat's drive lease and mirrors its state here as {type:'lease'}
// messages. Two things ride on that mirror:
//   - checkpoint(): the executor hands it to drivers as
//     ctx.yieldPoint. It resolves at once while no lease stands;
//     while a customer drives, it waits, so the driver takes no
//     further page action between its steps until hand-back. A
//     hard cap (leaseWaitCapMs) is a backstop only: the service
//     expires an idle lease in 60 s, and the cap exists so a wedged
//     flag can never wedge a turn forever.
//   - Input dispatch: the service forwards the lease holder's
//     input ({type:'input'}). The link dispatches it at once,
//     through the watched page's existing CDP session. Input that
//     arrives while the mirror says no lease stands is dropped and
//     counted: the service is the authority, this mirror is the
//     backstop, and the failure direction is closed. Input is
//     never buffered or queued for later delivery.
import net from 'node:net';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function createWatchLink({
  host = '127.0.0.1',
  port = 8899,
  seat = 'mistral',
  tenant = null,
  producerToken = null,
  log = () => {},
  ackTimeoutMs = 10_000,
  attachTimeoutMs = 1_500,
  minFrameIntervalMs = 66,
  leaseWaitCapMs = 10 * 60_000,
  leasePollMs = 25,
} = {}) {
  const stats = {
    castStarted: 0,
    castStartErrors: 0,
    skippedNoWatcher: 0,
    framesHandedOff: 0,
    framesAcked: 0,
    framesPaced: 0,
    framesDroppedNoAck: 0,
    castStoppedWatcherGone: 0,
    castStoppedNoAck: 0,
    castStoppedPageClosed: 0,
    castStoppedOther: 0,
    leaseChanges: 0,
    inputsReceived: 0,
    inputsDispatched: 0,
    inputsDroppedNoLease: 0,
    inputsDroppedNoCast: 0,
    inputsDroppedBadKind: 0,
    inputErrors: 0,
    checkpointsWaited: 0,
  };

  // The drive lease mirror (Bite 4): the watch service is the
  // authority; this flag only ever makes the executor more
  // conservative, never less. leaseWaiters are checkpoint() calls
  // parked while a lease stands.
  let leaseActive = false;
  let leaseHolder = null;
  const leaseWaiters = new Set();

  function wakeLeaseWaiters() {
    for (const resolve of [...leaseWaiters]) {
      leaseWaiters.delete(resolve);
      resolve();
    }
  }

  function setLease(active, holder) {
    const was = leaseActive;
    leaseActive = Boolean(active);
    leaseHolder = leaseActive ? (holder ?? null) : null;
    stats.leaseChanges += 1;
    if (was !== leaseActive) {
      log(`watch-link(${seat}): drive lease ${leaseActive ? `held by ${leaseHolder ?? 'a watcher'}` : 'released'}; the driver ${leaseActive ? 'yields between steps' : 'runs on'}`);
    }
    if (!leaseActive) wakeLeaseWaiters();
  }

  // The yield seam handed to drivers as ctx.yieldPoint: resolves
  // at once while nobody drives; while a lease stands it waits for
  // hand-back, the link closing, or the backstop cap.
  async function checkpoint() {
    if (!leaseActive) return;
    stats.checkpointsWaited += 1;
    const deadline = Date.now() + leaseWaitCapMs;
    while (leaseActive && Date.now() < deadline) {
      await new Promise((resolve) => {
        leaseWaiters.add(resolve);
        setTimeout(() => { leaseWaiters.delete(resolve); resolve(); }, leasePollMs).unref?.();
      });
    }
    if (leaseActive) log(`watch-link(${seat}): checkpoint cap reached with the lease still standing; the turn proceeds`);
  }

  let socket = null;
  let connected = false;
  let connectPromise = null;
  let watcherCount = 0;
  const casts = new Map(); // page -> cast record
  let nextCastId = 1; // wire namespace per cast; see the header note
  // Every page the kit hands out, in open order (Bite 3). The
  // executor's watch offers read it through pageState(), and a
  // watcher who arrives while a drive is already running gets a
  // cast attached to the pages that are already open, not only to
  // pages opened afterwards.
  const openPages = new Set();
  // The last page address announced per page, so repeat
  // navigations to the same address never re-send it. Cleared when
  // a new watcher arrives, so a late joiner still learns the
  // address of the page already on screen.
  const pageInfoSent = new Map();

  function send(message) {
    if (!connected || !socket || socket.destroyed) return false;
    try { socket.write(`${JSON.stringify(message)}\n`); return true; } catch { return false; }
  }

  // The page address a frame cannot carry (Bite 3): the link sends
  // one small page message per navigation, so the pane's address
  // bar can follow the agent's page. Only http(s) pages have an
  // address worth showing; anything else stays unannounced.
  function safePageUrl(page) {
    try {
      const url = String(page.url() ?? '');
      return /^https?:\/\//i.test(url) ? url : null;
    } catch { return null; }
  }

  async function announcePage(page) {
    const url = safePageUrl(page);
    if (!url || pageInfoSent.get(page) === url) return;
    pageInfoSent.set(page, url);
    let title = '';
    try { title = String(await page.title() ?? ''); } catch { title = ''; }
    if (pageInfoSent.get(page) !== url) return;
    send({ type: 'page', seat, url, title });
  }

  function ackToChrome(cast) {
    if (cast.stopped || cast.pendingAckSessionId == null) return;
    const sessionId = cast.pendingAckSessionId;
    cast.pendingAckSessionId = null;
    cast.pendingAckWireId = null;
    cast.lastAckAt = Date.now();
    stats.framesAcked += 1;
    cast.cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  }

  // Input dispatch (Bite 4): the watched page is the most
  // recently attached live cast for this seat. Events go out in
  // arrival order over the cast's own CDP session; Chrome runs
  // the commands of one session in send order.
  function dispatchInput(message) {
    stats.inputsReceived += 1;
    if (!leaseActive) { stats.inputsDroppedNoLease += 1; return; }
    const live = [...casts.values()].filter((cast) => !cast.stopped);
    const cast = live[live.length - 1];
    if (!cast) { stats.inputsDroppedNoCast += 1; return; }
    const send = (method, params) => cast.cdp.send(method, params).catch((err) => {
      stats.inputErrors += 1;
      log(`watch-link(${seat}): input dispatch failed (${method}): ${err?.message ?? err}`);
    });
    const mouse = (type, extra = {}) => send('Input.dispatchMouseEvent', { type, x: message.x, y: message.y, ...extra });
    switch (message.kind) {
      case 'click':
        mouse('mousePressed', { button: 'left', clickCount: 1 });
        mouse('mouseReleased', { button: 'left', clickCount: 1 });
        break;
      case 'move':
        mouse('mouseMoved');
        break;
      case 'wheel':
        mouse('mouseWheel', { deltaX: message.deltaX, deltaY: message.deltaY });
        break;
      case 'text':
        send('Input.insertText', { text: message.text });
        break;
      case 'key': {
        const base = { key: message.key };
        if (message.code != null) base.code = message.code;
        if (typeof message.key === 'string' && message.key.length === 1) base.text = message.key;
        send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
        send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        break;
      }
      default:
        stats.inputsDroppedBadKind += 1;
        return;
    }
    stats.inputsDispatched += 1;
  }

  function handleServiceMessage(message) {
    if (message.type === 'lease') {
      if (typeof message.seat === 'string' && message.seat !== seat) return;
      setLease(Boolean(message.active), message.holder ?? null);
      return;
    }
    if (message.type === 'input') {
      dispatchInput(message);
      return;
    }
    if (message.type === 'watchers') {
      if (typeof message.seat === 'string' && message.seat !== seat) return;
      const before = watcherCount;
      watcherCount = Number(message.count) || 0;
      if (before !== watcherCount) log(`watch-link(${seat}): watchers ${before} -> ${watcherCount}`);
      if (watcherCount === 0) {
        for (const cast of [...casts.values()]) void stopCast(cast, 'watcher-gone');
      }
      if (before === 0 && watcherCount > 0) {
        // A watcher arrived while a drive may already be running:
        // attach casts to the pages that are already open, and
        // re-announce their addresses so the new watcher learns
        // the page on screen at once (Bite 3).
        for (const page of openPages) {
          pageInfoSent.delete(page);
          void announcePage(page);
          if (!casts.has(page) && connected) void attach(page);
        }
      }
      return;
    }
    if (message.type === 'ack') {
      for (const cast of casts.values()) {
        if (cast.pendingAckWireId != null && String(cast.pendingAckWireId) === String(message.sessionId)) {
          if (cast.ackTimer) { clearTimeout(cast.ackTimer); cast.ackTimer = null; }
          // The frame budget: hold the Chrome ack until the minimum
          // interval since the last ack has passed. The frame is
          // already handed off and watcher-acknowledged; only the
          // release to Chrome waits, which is what throttles Chrome.
          const wait = Math.max(0, (cast.lastAckAt ?? 0) + minFrameIntervalMs - Date.now());
          if (wait > 0) {
            stats.framesPaced += 1;
            if (cast.paceTimer) clearTimeout(cast.paceTimer);
            cast.paceTimer = setTimeout(() => { cast.paceTimer = null; ackToChrome(cast); }, wait);
            cast.paceTimer.unref?.();
          } else {
            ackToChrome(cast);
          }
          return;
        }
      }
    }
  }

  function connect(timeoutMs = 2_000) {
    if (connected) return Promise.resolve(true);
    if (connectPromise) return connectPromise;
    connectPromise = new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (!settled) { settled = true; connectPromise = null; resolve(ok); }
      };
      try {
        socket = net.createConnection({ host, port }, () => {
          connected = true;
          send({ type: 'hello', role: 'producer', seat, tenant, token: producerToken });
          log(`watch-link(${seat}): connected to watch service as producer`);
          done(true);
        });
      } catch {
        log(`watch-link(${seat}): watch service unreachable; drives run unwatched`);
        done(false);
        return;
      }
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          try { handleServiceMessage(JSON.parse(line)); } catch { /* a bad line never stops a drive */ }
        }
      });
      socket.on('error', () => { connected = false; done(false); });
      socket.on('close', () => {
        if (connected) log(`watch-link(${seat}): watch service connection closed; stream offers off`);
        connected = false;
        watcherCount = 0;
        // The lease authority is gone with the connection: clear
        // the mirror so a parked checkpoint never outlives it.
        setLease(false, null);
        for (const cast of [...casts.values()]) void stopCast(cast, 'service-gone');
        done(false);
      });
      setTimeout(() => done(connected), timeoutMs).unref?.();
    });
    return connectPromise;
  }

  async function stopCast(cast, reason) {
    if (cast.stopped) return;
    cast.stopped = true;
    if (cast.ackTimer) { clearTimeout(cast.ackTimer); cast.ackTimer = null; }
    if (cast.paceTimer) { clearTimeout(cast.paceTimer); cast.paceTimer = null; }
    cast.pendingAckSessionId = null;
    cast.pendingAckWireId = null;
    if (reason === 'watcher-gone') stats.castStoppedWatcherGone += 1;
    else if (reason === 'no-ack') stats.castStoppedNoAck += 1;
    else if (reason === 'page-closed') stats.castStoppedPageClosed += 1;
    else stats.castStoppedOther += 1;
    casts.delete(cast.page);
    try { await cast.cdp.send('Page.stopScreencast'); } catch { /* page may already be gone */ }
    try { await cast.cdp.detach(); } catch { /* page may already be gone */ }
    log(`watch-link(${seat}): screencast stopped (${reason})`);
  }

  function onFrame(cast, event) {
    if (cast.stopped) return;
    const { sessionId, metadata, data } = event ?? {};
    if (sessionId == null || !data) return;
    // A previous frame still waiting on its ack means the watcher has
    // fallen behind; Chrome holds one frame in flight per ack, so
    // this should not happen, but never queue pictures up: drop.
    if (cast.pendingAckSessionId != null) { stats.framesDroppedNoAck += 1; return; }
    const wireId = `${cast.id}:${sessionId}`;
    const handed = send({ type: 'frame', seat, sessionId: wireId, metadata, data });
    if (!handed) { void stopCast(cast, 'service-gone'); return; }
    stats.framesHandedOff += 1;
    cast.pendingAckSessionId = sessionId;
    cast.pendingAckWireId = wireId;
    cast.ackTimer = setTimeout(() => {
      // No watcher acknowledgement came back: the frame drops, the
      // stream for this page stops, and the drive proceeds untouched.
      cast.pendingAckSessionId = null;
      cast.pendingAckWireId = null;
      stats.framesDroppedNoAck += 1;
      log(`watch-link(${seat}): no watcher ack in time; dropping stream for this page`);
      void stopCast(cast, 'no-ack');
    }, ackTimeoutMs);
    cast.ackTimer.unref?.();
  }

  async function attach(page) {
    let cdp = null;
    try {
      cdp = await page.createCDPSession();
      const cast = {
        page, cdp, id: nextCastId++, stopped: false, pendingAckSessionId: null, pendingAckWireId: null, ackTimer: null, paceTimer: null, lastAckAt: 0,
      };
      casts.set(page, cast);
      cdp.on('Page.screencastFrame', (event) => onFrame(cast, event));
      await cdp.send('Page.enable').catch(() => {});
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 70,
        maxWidth: 1280,
        maxHeight: 900,
        everyNthFrame: 1,
      });
      stats.castStarted += 1;
      page.once('close', () => { void stopCast(cast, 'page-closed'); });
      void announcePage(page);
      log(`watch-link(${seat}): screencast started on new page (watcher connected)`);
    } catch (err) {
      stats.castStartErrors += 1;
      log(`watch-link(${seat}): screencast start failed, drive continues without a stream: ${err?.message ?? err}`);
      if (cdp) { try { await cdp.detach(); } catch { /* nothing to detach */ } }
    }
  }

  // Wraps the shared browser kit. Every other kit function passes
  // straight through; newPage attaches the screencast at page
  // creation, before the driver navigates, and only while a watcher
  // is connected. The attach is bounded by attachTimeoutMs so a hung
  // DevTools call can never stall the drive, and it never throws.
  function wrapKit(baseKit) {
    return Object.freeze({
      ...baseKit,
      newPage: async (browser) => {
        const page = await baseKit.newPage(browser);
        openPages.add(page);
        try { page.once('close', () => { openPages.delete(page); pageInfoSent.delete(page); }); } catch { /* a page without events simply never announces */ }
        try {
          page.on('framenavigated', (frame) => {
            try { if (frame === page.mainFrame()) void announcePage(page); } catch { /* no main frame yet */ }
          });
        } catch { /* a page without events simply never announces */ }
        if (watcherCount > 0 && connected) {
          await Promise.race([attach(page), sleep(attachTimeoutMs)]);
        } else {
          stats.skippedNoWatcher += 1;
        }
        return page;
      },
    });
  }

  return Object.freeze({
    connect,
    wrapKit,
    stats,
    config: Object.freeze({ ackTimeoutMs, attachTimeoutMs, minFrameIntervalMs, leaseWaitCapMs, leasePollMs }),
    watcherCount: () => watcherCount,
    connected: () => connected,
    // The Bite 4 yield seam and its read side, for the executor's
    // ctx wiring and for proofs.
    checkpoint,
    leaseActive: () => leaseActive,
    // What the executor's watch offer reports (Bite 3): whether
    // this seat's browser has a page open right now, and the
    // address of the most recently opened one.
    pageState: () => {
      const pages = [...openPages];
      if (!pages.length) return { open: false, url: null };
      return { open: true, url: safePageUrl(pages[pages.length - 1]) };
    },
    async close() {
      setLease(false, null);
      wakeLeaseWaiters();
      for (const cast of [...casts.values()]) await stopCast(cast, 'link-close');
      try { socket?.destroy(); } catch { /* already gone */ }
      connected = false;
    },
  });
}
