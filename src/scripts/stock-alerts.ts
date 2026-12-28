import { compareStockAlerts, stockAlertSummary } from '../../packages/core/src/domain/inventory/stock-alert.mjs';
import { $, escapeHtml, formatNumber, initial } from './ui';
import { memberPreference } from './member-preference';
import { stockReads } from './stock-reads.mjs';
import type { Material, ExpiryAlert } from './inventory-types';

export type AlertPreferences = { showOutOfStock: boolean; showLowStock: boolean; showExpiry: boolean };
type AlertState = {
  materials: Material[];
  expiryAlerts: ExpiryAlert[];
  user: { id: string; role: string };
  settings: { alertPreferences?: AlertPreferences };
};

const checks = {
  showOutOfStock: $<HTMLInputElement>('[data-alert-show-out-of-stock]')!,
  showLowStock: $<HTMLInputElement>('[data-alert-show-low-stock]')!,
  showExpiry: $<HTMLInputElement>('[data-alert-show-expiry]')!,
};

export function fillAlertPreferences(settings?: AlertPreferences) {
  for (const key of Object.keys(checks) as (keyof AlertPreferences)[]) checks[key].checked = settings?.[key] !== false;
}

export function readAlertPreferences() {
  return {
    showOutOfStock: checks.showOutOfStock.checked,
    showLowStock: checks.showLowStock.checked,
    showExpiry: checks.showExpiry.checked,
  };
}

function stockAlertLabel(material: Material) {
  if (material.availableQuantity <= 0) return '无可用库存';
  return material.availableQuantity === material.safetyStock ? '已到安全线' : '低于安全线';
}

function stockRow(material: Material) {
  const unit = escapeHtml(material.unit);
  return `<tr>
    <td><div class="stock-item"><span class="item-avatar">${escapeHtml(initial(material.name))}</span>
      <span><strong>${escapeHtml(material.name)}</strong><span>${escapeHtml([material.category, material.spec].filter(Boolean).join(' · '))}</span></span>
    </div></td>
    <td class="stock-number stock-low">${formatNumber(material.availableQuantity)} ${unit}</td>
    <td>${formatNumber(material.safetyStock)} ${unit}</td>
    <td><span class="status-chip low">${stockAlertLabel(material)}</span></td>
  </tr>`;
}

function stockItem(material: Material, unread: boolean, viewer: boolean) {
  const unit = escapeHtml(material.unit);
  const name = escapeHtml(material.name);
  const action = viewer || material.trackingMode !== 'quantity' ? '查看明细' : '登记入库';
  return `<div class="notification-item">
    <span>${escapeHtml(initial(material.name))}</span>
    <div><strong>${name}</strong>${unread ? '<em class="stock-unread">未读</em>' : ''}
      <small>${stockAlertLabel(material)} · 安全库存 ${formatNumber(material.safetyStock)} ${unit}</small>
    </div>
    <div class="stock-alert-quantity"><b>可用 ${formatNumber(material.availableQuantity)} ${unit}</b>
      <button class="text-button" type="button" data-alert-restock="${escapeHtml(material.id)}" aria-label="${action}，${name}">${action}</button>
    </div>
  </div>`;
}

function expiryItem(alert: ExpiryAlert) {
  const status = alert.status === 'expired' ? '已过期，请处置' : `即将到期 · ${alert.expiryDate}（剩 ${alert.daysRemaining} 天）`;
  return `<div class="notification-item expiry-${escapeHtml(alert.status)}">
    <span>${escapeHtml(initial(alert.materialName))}</span>
    <div><strong>${escapeHtml(alert.materialName)} · ${escapeHtml(alert.inventoryUnitLabel)}</strong><small>${escapeHtml(status)}</small></div>
    <b>${formatNumber(alert.quantity)} ${escapeHtml(alert.unit)}</b>
  </div>`;
}

export function setupStockAlerts(onMaterial: (id: string) => void) {
  const storage = memberPreference('stock-read');
  const list = $('[data-notification-list]')!;
  const actions = $('[data-stock-actions]')!;
  const mark = $<HTMLButtonElement>('[data-stock-read]')!;
  let userId = '';
  let viewer = false;
  let stock: Material[] = [];
  let expiry: ExpiryAlert[] = [];
  let unread = 0;
  let saved = true;

  function updateDot() {
    const quiet = !unread && !expiry.length && $('[data-protection-notice]')!.hidden;
    $('[data-notification-dot]')?.classList.toggle('is-hidden', quiet);
    $('[data-open-notifications]')?.setAttribute('aria-label', unread ? '库存通知，待补货未读 ' + unread + ' 条' : '库存通知');
  }

  function showNotifications(markAll = false) {
    const previous = storage.read(userId);
    const reads = stockReads(stock, previous, markAll);
    if (markAll || (previous && JSON.stringify(previous) !== JSON.stringify(reads))) {
      saved = storage.write(userId, reads);
    }
    unread = stock.length - Object.keys(reads).length;
    actions.hidden = !stock.length;
    mark.hidden = !unread;
    $('[data-stock-unread]')!.textContent = `${stock.length} 种待补货 · ${unread ? unread + ' 条未读' : '全部已读'}${saved ? '' : '（仅本次有效）'}`;
    list.innerHTML = [
      ...expiry.map(expiryItem),
      ...stock.map((item) => stockItem(item, !Object.hasOwn(reads, item.id), viewer)),
    ].join('') || '<div class="empty-note">当前没有库存或有效期预警</div>';
    updateDot();
  }

  mark.addEventListener('click', () => { if (userId) showNotifications(true); });
  list.addEventListener('click', (event) => {
    const id = (event.target as Element).closest<HTMLElement>('[data-alert-restock]')?.dataset.alertRestock;
    if (id && stock.some((item) => item.id === id)) onMaterial(id);
  });

  function render(state: AlertState) {
    const summary = stockAlertSummary(state.materials, state.expiryAlerts ?? [], state.settings.alertPreferences);
    stock = summary.stock.sort(compareStockAlerts);
    expiry = summary.expiry;
    if (userId !== state.user.id) saved = true;
    userId = state.user.id;
    viewer = state.user.role === 'viewer';
    const { total } = summary.dashboard;
    $('[data-low-stock-count]')!.textContent = String(total);
    const message = total ? `${total} 个品类需要关注库存或有效期。` : '当前没有库存或有效期预警。';
    const notice = $('[data-low-stock-notice]');
    if (notice) notice.textContent = message;
    $('[data-sidebar-stock-note]')!.textContent = message;
    $('[data-alert-notice]')!.hidden = total === 0;
    $('[data-alert-summary]')!.classList.toggle('has-alerts', total > 0);
    $('.low-stock-panel')!.hidden = stock.length === 0;
    $('[data-low-stock-panel-subtitle]')!.textContent = `共 ${stock.length} 种耗材需要补货`;
    $('[data-low-stock-body]')!.innerHTML = stock.map(stockRow).join('');
    showNotifications();
    return summary.dashboard;
  }

  function clear() {
    userId = '';
    stock = [];
    expiry = [];
    unread = 0;
    actions.hidden = true;
    list.replaceChildren();
    $('[data-low-stock-body]')!.replaceChildren();
  }

  function inventoryFilter() {
    if (!expiry.length && stock.length) return 'low';
    if (!stock.length && expiry.length && expiry.every((alert) => alert.status === expiry[0].status)) return expiry[0].status;
    return 'active';
  }

  return { render, updateDot, inventoryFilter, clear };
}
