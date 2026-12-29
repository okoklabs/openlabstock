import { $, $$, formatNumber } from './ui';
import type { Material } from './inventory-types';
import { addQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';

type Direction = 'in' | 'out';
type Entry = { type: Direction; item?: Material; first?: boolean; fromForm?: boolean };
type RegistrationHost = {
  context: () => { user: { role: string }; pairedTerminal?: boolean; warehouseSelection?: boolean } | null;
  pending: () => boolean;
  uncertain: () => boolean;
  configure: (type: Direction, first?: boolean) => void;
  show: (focus: HTMLElement | null) => void;
  info: (id: string) => void;
  detail: (id: string) => void;
  message: (text: string) => void;
  direction: () => Direction;
  selection: () => Material | undefined;
  stock: (item: Material, inbound: boolean) => number | undefined;
};

export function materialForLabel(materials: Material[], id: string) {
  const label = id.toLowerCase();
  return materials.find(item => item.id === id || item.id === label)
    ?? materials.find(item => item.previousLabels?.includes(label));
}

// All workbench entry points share this form. Shared-terminal authentication
// and the server-side idempotency key stay outside the presentation layer.
export function setupRegistration(host: RegistrationHost) {
  const modal = $('[data-modal="transaction"]')!;
  const form = $<HTMLFormElement>('[data-transaction-form]')!;
  const entryName = $<HTMLInputElement>('#material-name')!;
  const entryQuantity = $<HTMLInputElement>('#material-quantity')!;

  const suffix = $('#registration-unit')!;
  const customUnit = $<HTMLInputElement>('#material-unit')!;
  const measure = $('.quantity-measure', form)!;
  const quantityLabel = $('label[for="material-quantity"]', form)!;

  function setUnit(item: Material | undefined, creating: boolean) {
    const selected = item?.trackingMode === 'quantity' ? item : undefined;
    suffix.textContent = selected?.unit ?? '';
    suffix.dataset.materialId = selected?.id ?? '';
    suffix.hidden = !selected;
    customUnit.disabled = customUnit.hidden = !creating;
    customUnit.required = creating;
    quantityLabel.textContent = creating ? '数量和单位' : '数量';
    if (!creating) customUnit.value = '';
    measure.classList.toggle('custom-unit', creating);
    measure.classList.toggle('fixed-unit', Boolean(selected));
  }

  function matchesUnit(item: Material) {
    return suffix.dataset.materialId === item.id && suffix.textContent === item.unit;
  }

  measure.addEventListener('click', event => {
    if (event.target === measure || event.target === suffix) entryQuantity.focus();
  });

  function open({ type, item, first, fromForm }: Entry) {
    const context = host.context();
    if (!context || host.pending()) return false;
    if (item && !item.active) {
      host.message(`耗材“${item.name}”已归档，请先由管理员恢复`);
      return false;
    }
    if (item && item.trackingMode !== 'quantity') {
      modal.classList.remove('open');
      host.detail(item.id);
      return false;
    }
    if (context.user.role === 'viewer') {
      if (item) host.info(item.id);
      return false;
    }
    // A scan from the open form belongs to that draft. Other named entries
    // start clean, even when the previous entry came from a different route.
    if (item && !fromForm) form.reset();
    if (item) entryName.value = item.name;
    host.configure(type, first);
    modal.classList.toggle('prefilled', Boolean(item && !fromForm));
    host.show(item ? entryQuantity : null);
    if (item) requestAnimationFrame(() => {
      if (modal.classList.contains('open') && document.activeElement === entryQuantity) entryQuantity.select();
    });
    return true;
  }

  function suggestRegistrationAmount(material?: Material) {
    const outbound = host.direction() === 'out';
    const available = outbound && material?.trackingMode === 'quantity' ? host.stock(material, false) : undefined;
    if (entryQuantity.dataset.suggested && entryQuantity.value === '1') entryQuantity.value = '';
    delete entryQuantity.dataset.suggested;
    if (available !== undefined && available >= 1 && !entryQuantity.value && !entryQuantity.validity.badInput) {
      entryQuantity.value = '1';
      entryQuantity.dataset.suggested = 'true';
    }
    // The autocomplete reads this only when the user commits a selection.
    // Typing a matching name, scanning and asynchronous balance refreshes never move focus.
    entryName.dataset.nextField = entryQuantity.dataset.suggested && available !== undefined && available >= 1
      ? 'material-person' : 'material-quantity';
    updateQuantityPreview(material);
  }

  function steppedAmount(button: HTMLButtonElement, item?: Material) {
    const value = entryQuantity.value ? entryQuantity.valueAsNumber : 0;
    if (entryQuantity.disabled || entryQuantity.validity.badInput || value < 0) return null;
    const next = addQuantity(value, Number(button.dataset.amountStep));
    if (next === null || next <= 0) return null;
    if (button.dataset.amountStep === '1' && host.direction() === 'out' && item) {
      const available = host.stock(item, false);
      if (available === undefined || next > available) return null;
    }
    return next;
  }

  function updateQuantityPreview(item?: Material) {
    for (const button of $$<HTMLButtonElement>('[data-amount-step]')) {
      button.disabled = steppedAmount(button, item) === null;
    }
    const tools = $('[data-out-tools]')!;
    const inbound = host.direction() === 'in';
    const stock = item && host.stock(item, inbound);
    tools.hidden = !item || item.trackingMode !== 'quantity' || stock === undefined;
    if (tools.hidden || !item || stock === undefined) return;
    const amount = entryQuantity.valueAsNumber;
    const balance = $('[data-out-balance]', tools)!;
    const left = amount > 0 ? addQuantity(stock, inbound ? amount : -amount) : null;
    const action = inbound ? '确认入库' : '确认领用';
    const label = action + ' ' + formatNumber(amount) + ' ' + item.unit;
    $('[data-transaction-submit-label]')!.textContent = host.uncertain()
      ? '保存记录' : left !== null && left >= 0 && label.length <= 16 ? label : action;
    const scope = host.context()?.pairedTerminal ? '按本机记录，' : host.context()?.warehouseSelection ? '所选仓库' : '';
    tools.hidden = !(amount > 0);
    balance.classList.toggle('insufficient', left !== null && left < 0);
    balance.textContent = left === null ? '请核对数量精度'
      : inbound ? `${scope}入库后共 ${formatNumber(left)} ${item.unit}`
      : left < 0 ? `${scope}库存不足，最多可领 ${formatNumber(stock)} ${item.unit}`
        : `${scope}领用后还剩 ${formatNumber(left)} ${item.unit}`;
  }
  $('#registration-warehouse')?.addEventListener('change', () => suggestRegistrationAmount(host.selection()));
  $('#material-quantity')?.addEventListener('input', () => {
    delete entryQuantity.dataset.suggested;
    updateQuantityPreview(host.selection());
  });
  $$<HTMLButtonElement>('[data-amount-step]').forEach(button => button.addEventListener('click', () => {
    const next = steppedAmount(button, host.selection());
    if (next === null) return;
    entryQuantity.value = String(next);
    entryQuantity.dispatchEvent(new Event('input', { bubbles: true }));
  }));

  return { open, suggest: suggestRegistrationAmount, setUnit, matchesUnit };
}
