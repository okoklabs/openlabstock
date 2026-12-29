import { $, formatNumber } from './ui';

type Summary = { materialName: string; quantity: number; unit: string; type: 'in' | 'out' };
type Receipt = { requestId: string; state: 'saved' | 'local' | 'unknown'; transaction?: Summary };
type Marker = { id: string; key: string; time: number };
const prefix = 'ols.stock.pending.';
const maxAge = 30 * 86400_000;

// Never persist a draft or replay a write. The server decides whether the
// current member of the current lab may see a receipt for this random UUID.
export function setupStockRecovery(lookup: (id: string, signal: AbortSignal) => Promise<Receipt>) {
  const panel = $('[data-stock-recovery]')!;
  const message = $('strong', panel)!;
  const retry = $<HTMLButtonElement>('[data-check-receipt]', panel)!;
  const done = $<HTMLButtonElement>('[data-ack-receipt]', panel)!;
  let scope = '';
  let markers: Marker[] = [];
  let checking: AbortController | undefined;

  function forget(key: string) {
    try { localStorage.removeItem(key); } catch { /* Session-only retry remains available. */ }
  }

  function mark(id: string) {
    const key = scope + id;
    try {
      if (!scope) return '';
      localStorage.setItem(key, String(Date.now()));
      return key;
    } catch { return ''; }
  }

  function open(member: string) {
    const next = member ? prefix + member + '.' : '';
    if (next === scope) return;
    checking?.abort();
    checking = undefined;
    scope = next;
    markers = [];
    message.textContent = '';
    panel.hidden = true;
    if (!scope) return;
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(prefix)) continue;
        const time = Number(localStorage.getItem(key));
        if (!Number.isFinite(time) || time < Date.now() - maxAge) { forget(key); continue; }
        if (!key.startsWith(scope)) continue;
        const id = key.slice(scope.length);
        if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) markers.push({ id, key, time });
      }
    } catch { return; }
    markers.sort((a, b) => b.time - a.time);
    void check();
  }

  async function check() {
    const marker = markers[0];
    if (checking || !marker) return;
    const controller = checking = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    panel.hidden = false;
    panel.toggleAttribute('data-pending', true);
    retry.hidden = done.hidden = true;
    message.textContent = '正在核对上次登记，请勿重复提交。';
    try {
      const result = await lookup(marker.id, controller.signal);
      if (checking !== controller) return;
      const item = result.transaction;
      if (result.requestId !== marker.id || !['saved', 'local', 'unknown'].includes(result.state)) throw new Error();
      if (result.state === 'unknown') {
        message.textContent = '暂未查到上次登记。请先核对「我的记录」，避免重复登记。';
        return;
      }
      if (!item || !item.materialName || !['in', 'out'].includes(item.type) || !(item.quantity > 0)) throw new Error();
      const action = item.type === 'out' ? '领用' : '入库';
      const state = result.state === 'saved' ? '已保存' : '已在本机保存，请查看同步详情';
      message.textContent = `上次${action} · ${item.materialName} ${formatNumber(item.quantity)} ${item.unit}，${state}。`;
      panel.removeAttribute('data-pending');
      forget(marker.key);
    } catch {
      if (checking === controller) message.textContent = '暂时无法核对上次登记，联网后再试。请勿重复登记。';
    } finally {
      window.clearTimeout(timeout);
      if (checking === controller) {
        checking = undefined;
        retry.hidden = !panel.hasAttribute('data-pending');
        done.textContent = retry.hidden ? '知道了' : '已核对';
        done.hidden = false;
      }
    }
  }

  done.addEventListener('click', () => {
    if (checking || !markers.length) return;
    forget(markers.shift()!.key);
    panel.hidden = true;
    void check();
  });
  retry.addEventListener('click', () => void check());
  window.addEventListener('online', () => {
    if (!panel.hidden && panel.hasAttribute('data-pending')) void check();
  });
  return { open, mark, forget, needsReview: () => markers.length > 1 || (!panel.hidden && panel.hasAttribute('data-pending')) };
}
