// One scheduler per bridge: no overlapping scheduled cloud requests.
// Inbound delivery stays gateway-driven. Outbound remains a bounded pull
// fallback; it is parked when there are no links and backs off on failures.
export const ACTIVE_MS = 30_000;
export const IDLE_MS = 120_000;
export const LINKS_MS = 300_000;
export const ACTIVE_WINDOW_MS = 120_000;
const backoff = (failures) => Math.min(900_000, 300_000 * 2 ** Math.min(failures - 1, 2));

export function createBridgePolling({
  refreshLinks, pumpOutbound, hasLinks, canOutbound = () => true,
  onRefresh = () => {}, onError = () => {},
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let timer = null, running = false, stopped = true;
  let nextLinks = Infinity, nextOutbound = Infinity;
  let linkFailures = 0, outboundFailures = 0;
  let linkRetryAt = 0, outboundRetryAt = 0;
  let activeUntil = 0, lastOutbound = -Infinity;

  function schedule() {
    if (stopped || running) return;
    if (timer !== null) clearTimer(timer);
    timer = null;
    const due = Math.min(nextLinks, nextOutbound);
    if (!Number.isFinite(due)) return;
    timer = setTimer(() => { timer = null; void tick(); }, Math.max(0, due - now()));
    timer?.unref?.();
  }

  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      if (now() >= nextLinks) {
        try {
          await refreshLinks();
          linkFailures = 0;
          linkRetryAt = 0;
          nextLinks = now() + LINKS_MS;
          if (!hasLinks()) nextOutbound = Infinity;
          else if (!Number.isFinite(nextOutbound)) nextOutbound = Math.max(now(), outboundRetryAt);
          onRefresh(null);
        } catch (error) {
          linkRetryAt = now() + backoff(++linkFailures);
          nextLinks = linkRetryAt;
          if (Number.isFinite(nextOutbound)) nextOutbound = Math.max(nextOutbound, linkRetryAt);
          onRefresh(error);
        }
      }
      if (!stopped && now() >= nextOutbound) {
        if (!hasLinks()) nextOutbound = Infinity;
        else if (!canOutbound()) nextOutbound = now() + ACTIVE_MS;
        else {
          lastOutbound = now();
          try {
            const sent = await pumpOutbound();
            outboundFailures = 0;
            outboundRetryAt = 0;
            if (Number(sent) > 0) activeUntil = Math.max(activeUntil, now() + ACTIVE_WINDOW_MS);
            nextOutbound = now() + (now() < activeUntil ? ACTIVE_MS : IDLE_MS);
          } catch (error) {
            outboundRetryAt = now() + backoff(++outboundFailures);
            nextOutbound = outboundRetryAt;
            onError(error);
          }
        }
      }
    } finally {
      running = false;
      schedule();
    }
  }

  function wake() {
    if (stopped || !hasLinks() || !canOutbound()) return;
    activeUntil = Math.max(activeUntil, now() + ACTIVE_WINDOW_MS);
    const due = Math.max(now(), lastOutbound + ACTIVE_MS, linkRetryAt, outboundRetryAt);
    nextOutbound = Math.min(nextOutbound, due);
    schedule();
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      nextLinks = now();
      nextOutbound = Infinity;
      schedule();
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
    wake,
  };
}
