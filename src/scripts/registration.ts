import { $, $$, formatNumber } from './ui';
import { closeM3Menus } from './ui-controls';
import type { Material } from './inventory-types';
import { addQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';

type Direction = 'in' | 'out';
type Entry = { type: Direction; item?: Material; first?: boolean; fromForm?: boolean };
type RegistrationHost = {
  context: () => { user: { role: string }; pairedTerminal?: boolean; warehouseSelection?: boolean; recentDestinations?: string[] } | null;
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
  const destination = $<HTMLInputElement>('#material-person')!;
  const destinations = $('[data-destinations]', form)!;
  function showDestinations(enabled: boolean) {
    const values = enabled ? host.context()?.recentDestinations ?? [] : [];
    destinations.replaceChildren();
    destinations.hidden = !values.length;
    if (!values.length) return;
    const label = document.createElement('span');
    label.textContent = '最近';
    destinations.append(label);
    for (const value of values.slice(0, 3)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button';
      button.textContent = button.title = value;
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => {
        destination.value = value;
        destination.dispatchEvent(new Event('input', { bubbles: true }));
        destination.focus();
      });
      destinations.append(button);
    }
  }
  // The counterparty input is shared by two directions. Keep the two drafts separate.
  const parties = { in: '', out: '' };
  function changeDirection(type: Direction) {
    const before = host.direction();
    if (before === type) return;
    parties[before] = destination.value;
    destination.value = parties[type];
  }
  form.addEventListener('reset', () => {
    parties.in = parties.out = '';
    showDestinations(false);
  });

  const warehouse = $<HTMLSelectElement>('#registration-warehouse')!;
  const hint = $('#material-hint')!;

  const suffix = $('#registration-unit')!;
  const customUnit = $<HTMLInputElement>('#material-unit')!;
  const measure = $('.quantity-measure', form)!;
  const quantityLabel = $('label[for="material-quantity"]', form)!;

  function setUnit(item: Material | undefined, creating: boolean) {
    const selected = item?.trackingMode === 'quantity' ? item : undefined;
    showDestinations(Boolean(selected) && host.direction() === 'out');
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
    host.show(item ? fieldAfterSelection(item) : null);
    return true;
  }

  function fieldAfterSelection(material?: Material) {
    if (material?.trackingMode !== 'quantity') return entryQuantity;
    if (host.context()?.warehouseSelection && warehouse.disabled) return hint;
    if (host.direction() !== 'out') return entryQuantity;
    const amount = entryQuantity.valueAsNumber;
    const available = host.stock(material, false);
    return amount > 0 && available !== undefined && amount <= available && addQuantity(available, -amount) !== null
      ? destination : entryQuantity;
  }

  // Enter on a complete name confirms the selection, never the stock movement.
  entryName.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || host.direction() !== 'out') return;
    const material = host.selection();
    if (material?.trackingMode !== 'quantity') return;
    event.preventDefault();
    closeM3Menus();
    fieldAfterSelection(material).focus();
  });

  function suggestRegistrationAmount(material?: Material) {
    const outbound = host.direction() === 'out';
    const available = outbound && material?.trackingMode === 'quantity' ? host.stock(material, false) : undefined;
    if (entryQuantity.dataset.suggested && entryQuantity.value === '1') entryQuantity.value = '';
    delete entryQuantity.dataset.suggested;
    if (available !== undefined && available >= 1 && !entryQuantity.value && !entryQuantity.validity.badInput) {
      entryQuantity.value = '1';
      entryQuantity.dataset.suggested = 'true';
    }
    // Only an explicit choice advances the form. Typing an exact match must not move the caret.
    const next = fieldAfterSelection(material);
    entryName.dataset.nextField = next.id;
    warehouse.dataset.nextField = warehouse.value ? next.id : '';
    // A pending choice parks on the stock hint. Don't steal focus if the user moved on.
    if (document.activeElement === hint && !warehouse.disabled && modal.classList.contains('open')) {
      const picker = $('.m3-select-trigger', warehouse.parentElement!);
      (warehouse.value ? next : picker)?.focus();
    }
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
  warehouse.addEventListener('change', () => suggestRegistrationAmount(host.selection()));
  $('#material-quantity')?.addEventListener('input', () => {
    delete entryQuantity.dataset.suggested;
    updateQuantityPreview(host.selection());
  });
  for (const button of $$<HTMLButtonElement>('[data-amount-step]', form)) {
    button.addEventListener('mousedown', event => {
      // Pointer adjustments should keep the destination caret and keyboard in place.
      if (event.button === 0 && document.activeElement === destination) event.preventDefault();
    });
    button.addEventListener('click', () => {
      const next = steppedAmount(button, host.selection());
      if (next === null) return;
      entryQuantity.value = String(next);
      entryQuantity.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  return { open, suggest: suggestRegistrationAmount, setUnit, matchesUnit, changeDirection };
}
