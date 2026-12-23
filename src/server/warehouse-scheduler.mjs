// The database owns retries. This worker only schedules one HTTP exchange at a time.
const maxUploadsPerTick = 8;

export function createWarehouseScheduler({ upload, pull, canRun = () => true, now = () => performance.now(), random = Math.random }) {
  let active;
  let failures = 0;
  let retryAt = 0;
  let pullAt = 0;
  let directoryDue = 0;
  let generation = 0;
  let connection = 'checking';

  function snapshot() {
    const retryInSeconds = Number.isFinite(retryAt) && retryAt > 0
      ? Math.max(0, Math.ceil((retryAt - now()) / 1000)) : null;
    return { connection, retryInSeconds };
  }

  function resume() {
    generation++;
    connection = 'checking';
    failures = retryAt = pullAt = directoryDue = 0;
  }

  async function run(view, config, epoch) {
    let result;
    let pending = false;
    let pullInterval = 5_000;
    try {
      let head = view.warehouseSync.head({ forUpload: true });
      pending = head?.state === 'pending';
      if (!pending || (directoryDue && now() >= directoryDue && view.warehouseSync.directoryRevision)) {
        if (!pending && now() < pullAt) return;
        // A blocked queue refreshes only members, never inventory balances.
        if (head?.state === 'conflict') pullInterval = 60_000;
        if (pending) directoryDue = now() + 60_000;
        result = await pull(view, config, () => epoch === generation);
        if (result === 'online' && epoch === generation) directoryDue = head ? now() + 60_000 : 0;
      } else {
        // Only advance after the previous receipt is committed locally. Bound each burst
        // so a long backlog cannot monopolize the receiver or delay maintenance.
        for (let sent = 1; sent <= maxUploadsPerTick; sent++) {
          result = await upload(view, config, head);
          if (epoch !== generation) return;
          if (result !== 'online') break;
          // A later failure in this burst starts a new streak.
          failures = retryAt = pullAt = 0;
          if (!directoryDue) directoryDue = now() + 60_000;
          connection = 'online';
          if (sent === maxUploadsPerTick || !canRun()) break;
          const next = view.warehouseSync.head({ forUpload: true });
          if (next?.state !== 'pending' || next.operationId === head.operationId) break;
          head = next;
        }
      }
    } catch (error) {
      result = 'attention';
      console.error('Warehouse sync worker failed:', error.message);
    }
    // A successful manual connection test supersedes an older request's cooldown.
    if (epoch !== generation) return;
    connection = result?.connection ?? result ?? 'attention';
    if (result === 'online') {
      failures = retryAt = 0;
      pullAt = pending ? 0 : now() + pullInterval;
    } else if (result === 'unauthorized') {
      retryAt = Infinity;
    } else if (connection === 'attention') {
      retryAt = now() + 60_000;
    } else {
      // Equal jitter keeps simultaneous reconnects apart even at the cap.
      const ceiling = Math.min(60_000, 2_000 * 2 ** Math.min(failures++, 5));
      const jitter = random();
      const localDelay = ceiling * (1 + jitter) / 2;
      // Spread workers even when many terminals received the same server deadline.
      const hintedDelay = result?.retryAfterMs ? Math.min(900_000, result.retryAfterMs + jitter * 5000) : 0;
      retryAt = now() + Math.max(localDelay, hintedDelay);
    }
  }

  function tick(view, config) {
    if (active || config?.mode !== 'terminal' || now() < retryAt || !canRun()) return active;
    active = run(view, config, generation).finally(() => { active = undefined; });
    return active;
  }

  return { tick, resume, snapshot, drain: () => active };
}
