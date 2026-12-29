import { materialSearch } from './material-search.mjs';
import { $, $$ } from './ui';

// Follow the tablist's current orientation. Mobile settings use ordinary
// navigation buttons, so arrow keys are left to the browser in that mode.
export function bindTabNavigation(list: HTMLElement) {
  list.addEventListener('keydown', (event) => {
    if (list.getAttribute('role') !== 'tablist' || event.altKey || event.ctrlKey || event.metaKey) return;
    const vertical = list.getAttribute('aria-orientation') === 'vertical';
    const tabs = $$<HTMLButtonElement>(':scope > [role="tab"]:not([hidden]):not(:disabled)', list);
    const current = tabs.findIndex((tab) => tab === event.target);
    if (current < 0) return;
    const keys: Record<string, number> = {
      [vertical ? 'ArrowUp' : 'ArrowLeft']: (current + tabs.length - 1) % tabs.length,
      [vertical ? 'ArrowDown' : 'ArrowRight']: (current + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const next = tabs[keys[event.key]];
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.click();
  });
}

type M3SelectController = {
  root: HTMLElement;
  trigger: HTMLButtonElement;
  value: HTMLElement;
  menu: HTMLElement;
};

const m3SelectControllers = new WeakMap<HTMLSelectElement, M3SelectController>();
let selectMenuSequence = 0;

export function closeM3Menus(except?: HTMLElement) {
  $$<HTMLElement>('.m3-select.open, .m3-autocomplete.open').forEach((root) => {
    if (root === except) return;
    root.classList.remove('open');
    $<HTMLButtonElement>('.m3-select-trigger', root)?.setAttribute('aria-expanded', 'false');
    $<HTMLInputElement>('.m3-autocomplete-input', root)?.setAttribute('aria-expanded', 'false');
  });
}

function focusAfterChoice(control: HTMLInputElement | HTMLSelectElement, fallback: HTMLElement) {
  const next = document.getElementById(control.dataset.nextField ?? '');
  if (next && next.getClientRects().length && !next.matches(':disabled')) next.focus();
  else fallback.focus();
}

export function refreshM3Select(select: HTMLSelectElement) {
  const controller = m3SelectControllers.get(select);
  if (!controller) return;
  const selected = select.selectedOptions[0];
  controller.value.textContent = selected?.textContent?.trim() || '请选择';
  controller.trigger.disabled = select.disabled;
  controller.trigger.setAttribute('aria-label', `${select.labels?.[0]?.textContent?.trim() || select.getAttribute('aria-label') || '选择'}：${controller.value.textContent}`);
  controller.menu.replaceChildren();
  [...select.options].forEach((option, index) => {
    if (option.hidden) return;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'm3-select-option';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(option.selected));
    item.dataset.optionIndex = String(index);
    item.disabled = option.disabled;
    item.classList.toggle('selected', option.selected);
    const label = document.createElement('span');
    label.textContent = option.textContent;
    const check = document.createElement('span');
    check.className = 'm3-select-check';
    check.setAttribute('aria-hidden', 'true');
    item.append(label, check);
    item.addEventListener('click', () => {
      select.selectedIndex = index;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      closeM3Menus();
      focusAfterChoice(select, controller.trigger);
    });
    item.addEventListener('keydown', (event) => {
      const options = $$<HTMLButtonElement>('.m3-select-option:not(:disabled)', controller.menu);
      const current = options.indexOf(item);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        options[(current + offset + options.length) % options.length]?.focus();
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        options[event.key === 'Home' ? 0 : options.length - 1]?.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeM3Menus();
        controller.trigger.focus();
      }
    });
    controller.menu.append(item);
  });
}

function revealMenu(menu: HTMLElement) {
  if (!menu.closest('[data-modal="stocktake-create"], .qr-modal, .batch-label-modal')) return;
  requestAnimationFrame(() => {
    if (menu.parentElement?.classList.contains('open')) menu.scrollIntoView({ block: 'nearest' });
  });
}

function setM3SelectOpen(select: HTMLSelectElement, open: boolean) {
  const controller = m3SelectControllers.get(select);
  if (!controller || select.disabled) return;
  closeM3Menus(open ? controller.root : undefined);
  controller.root.classList.toggle('open', open);
  controller.trigger.setAttribute('aria-expanded', String(open));
  if (open) {
    refreshM3Select(select);
    requestAnimationFrame(() => {
      $<HTMLButtonElement>('.m3-select-option.selected', controller.menu)?.focus();
      revealMenu(controller.menu);
    });
  }
}

export function enhanceM3Select(select: HTMLSelectElement) {
  if (m3SelectControllers.has(select)) return;
  const root = document.createElement('div');
  root.className = `m3-select ${select.classList.contains('filter-select') ? 'toolbar-select' : 'field-select'}`;
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'm3-select-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const value = document.createElement('span');
  value.className = 'm3-select-value';
  const chevron = document.createElement('span');
  chevron.className = 'm3-select-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  trigger.append(value, chevron);
  const menu = document.createElement('div');
  menu.className = 'm3-select-menu';
  menu.id = `m3-select-menu-${++selectMenuSequence}`;
  menu.setAttribute('role', 'listbox');
  trigger.setAttribute('aria-controls', menu.id);
  select.before(root);
  root.append(select, trigger, menu);
  select.dataset.m3Enhanced = 'true';
  select.hidden = true;
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');
  m3SelectControllers.set(select, { root, trigger, value, menu });
  trigger.addEventListener('click', () => setM3SelectOpen(select, !root.classList.contains('open')));
  trigger.addEventListener('keydown', (event) => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      setM3SelectOpen(select, true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeM3Menus();
    }
  });
  select.addEventListener('change', () => refreshM3Select(select));
  select.labels?.forEach((label) => label.addEventListener('click', (event) => {
    event.preventDefault();
    trigger.focus();
  }));
  refreshM3Select(select);
}

export function enhanceM3Selects() {
  $$<HTMLSelectElement>('select').forEach(enhanceM3Select);
}

type Suggestion = { value: string; label: string };
type SuggestionSource = () => Suggestion[];

function renderM3Autocomplete(input: HTMLInputElement, source?: SuggestionSource) {
  const root = input.closest<HTMLElement>('.m3-autocomplete');
  const menu = root ? $<HTMLElement>('.m3-autocomplete-menu', root) : null;
  const sourceId = input.dataset.listSource;
  const datalist = sourceId ? document.getElementById(sourceId) as HTMLDataListElement | null : null;
  if (!root || !menu || !datalist) return;
  if (input.readOnly || input.disabled) {
    closeM3Menus();
    return;
  }
  const query = input.value.trim().toLowerCase();
  const match = sourceId === 'material-options' ? materialSearch(query) : null;
  const options: Suggestion[] = [];
  const candidates = source ? source() : datalist.options;
  for (const option of candidates) {
    if (query && !(match ? match(option.value, option.label) : `${option.value} ${option.label}`.toLowerCase().includes(query))) continue;
    options.push(option);
    if (options.length === 8) break;
  }
  menu.replaceChildren();
  options.forEach((option) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'm3-select-option m3-autocomplete-option';
    item.setAttribute('role', 'option');
    const content = document.createElement('span');
    const name = document.createElement('strong');
    name.textContent = option.value;
    content.append(name);
    if (option.label && option.label !== option.value) {
      const meta = document.createElement('small');
      meta.textContent = option.label;
      content.append(meta);
    }
    item.append(content);
    item.addEventListener('click', () => {
      input.value = option.value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      closeM3Menus();
      if (input.isConnected && input.getClientRects().length) {
        focusAfterChoice(input, input);
        if (document.activeElement === input) closeM3Menus();
      }
    });
    item.addEventListener('keydown', (event) => {
      const items = $$<HTMLButtonElement>('.m3-autocomplete-option', menu);
      const current = items.indexOf(item);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        items[(current + offset + items.length) % items.length]?.focus();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        item.click();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        input.focus();
        closeM3Menus();
      }
    });
    menu.append(item);
  });
  const exactMatch = input.hasAttribute('data-collapse-exact') && Array.prototype.some.call(candidates, (option: Suggestion) => option.value === input.value.trim());
  const shouldOpen = options.length > 0 && !exactMatch;
  closeM3Menus(shouldOpen ? root : undefined);
  root.classList.toggle('open', shouldOpen);
  input.setAttribute('aria-expanded', String(shouldOpen));
  if (shouldOpen) revealMenu(menu);
}

export function enhanceM3Autocomplete(input: HTMLInputElement, source?: SuggestionSource) {
  if (input.dataset.listSource || !input.list?.id) return;
  const sourceId = input.list.id;
  const root = document.createElement('div');
  root.className = 'm3-autocomplete';
  const menu = document.createElement('div');
  menu.className = 'm3-select-menu m3-autocomplete-menu';
  menu.id = `m3-autocomplete-menu-${++selectMenuSequence}`;
  menu.setAttribute('role', 'listbox');
  input.before(root);
  root.append(input, menu);
  input.dataset.listSource = sourceId;
  input.removeAttribute('list');
  input.classList.add('m3-autocomplete-input');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', menu.id);
  input.setAttribute('aria-expanded', 'false');
  input.addEventListener('focus', () => renderM3Autocomplete(input, source));
  input.addEventListener('input', () => renderM3Autocomplete(input, source));
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      renderM3Autocomplete(input, source);
      requestAnimationFrame(() => $<HTMLButtonElement>('.m3-autocomplete-option', menu)?.focus());
    } else if (event.key === 'Escape' && root.classList.contains('open')) {
      event.preventDefault();
      event.stopPropagation();
      closeM3Menus();
    }
  });
}

export function enhanceM3Autocompletes() {
  $$<HTMLInputElement>('input[list]').forEach(input => enhanceM3Autocomplete(input));
}

const materialRippleSelector = '.button, .icon-button, .text-button, .material-info-trigger, .nav-item, .quick-action, .segment, .m3-select-trigger, .m3-select-option, .inventory-command-item, .stocktake-batch-row, .mobile-nav button';
document.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const target = (event.target as Element).closest<HTMLElement>(materialRippleSelector);
  if (!target || target.matches(':disabled') || target.getAttribute('aria-disabled') === 'true') return;
  const rect = target.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const radius = Math.hypot(Math.max(x, rect.width - x), Math.max(y, rect.height - y));
  const ripple = document.createElement('span');
  ripple.className = 'm3-ripple';
  ripple.setAttribute('aria-hidden', 'true');
  ripple.style.width = `${radius * 2}px`;
  ripple.style.height = `${radius * 2}px`;
  ripple.style.left = `${x - radius}px`;
  ripple.style.top = `${y - radius}px`;
  target.append(ripple);
  ripple.addEventListener('animationend', () => ripple.remove(), { once: true });
});

/** Binary commands use pressed state for both rendering and accessibility. */
export function setSwitchValue(attribute: string, value: string) {
  for (const button of $$<HTMLButtonElement>('[' + attribute + ']')) {
    button.setAttribute('aria-pressed', String(button.getAttribute(attribute) === value));
  }
}
