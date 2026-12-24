import { inventoryTargetFromQrText } from '../../packages/core/src/domain/inventory/qr.mjs';

// Keyboard-mode readers and ordinary keyboards share the same events. Recognise
// complete labels; for ambiguous card numbers require a fast burst AND Enter.
export function installWarehouseReader(register: HTMLElement,
  onLabel: (label: string) => void, onUnexpected: () => void) {
  let keys = '';
  let start = 0;
  let last = 0;
  let before = '';
  let caret: number | null = null;
  function reset() {
    keys = before = '';
    caret = null;
  }
  window.addEventListener('blur', reset);
  document.addEventListener('focusin', reset);
  document.addEventListener('pointerdown', reset);
  document.addEventListener('visibilitychange', reset);
  document.addEventListener('keydown', event => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || document.hidden || event.isComposing ||
      event.ctrlKey || event.metaKey || event.altKey || event.repeat) return reset();
    // A reader's Enter must never activate a dialog action, even when focused.
    if (target.closest('dialog[open]')) {
      if (event.key === 'Enter' && target.closest('button')) event.preventDefault();
      return reset();
    }
    if (register.hidden || (!register.contains(target) && target !== document.body) ||
        target.isContentEditable || target.closest('textarea, [role="textbox"]')) return reset();
    const field = target instanceof HTMLInputElement && target.type !== 'radio' ? target : null;
    if (event.key === 'Shift') return;
    if (event.timeStamp - last > 200) reset();
    last = event.timeStamp;
    if (event.key === 'Enter' && keys) {
      const value = keys;
      const label = inventoryTargetFromQrText(value);
      const card = /^[a-z0-9][a-z0-9:_-]{5,127}$/i.test(value) &&
        (/\d/.test(value) || /^[a-f]+$/i.test(value)) && last - start <= value.length * 35;
      const reader = label || card || /^OLS1[A-F0-9]{32}$/i.test(value);
      if (!field || reader) {
        event.preventDefault();
        event.stopPropagation();
        if (field) {
          field.value = before;
          if (caret !== null) field.setSelectionRange(caret, caret);
          field.dispatchEvent(new Event('input', { bubbles: true }));
        }
        reset();
        if (label) onLabel(value);
        else onUnexpected();
      } else reset();
      return;
    }
    if (!/^[!-~]$/.test(event.key) || keys.length >= 2048) return reset();
    if (!keys) {
      start = last;
      before = field?.value ?? '';
      caret = field?.selectionStart ?? null;
    }
    keys += event.key;
    if (target instanceof HTMLSelectElement) event.preventDefault();
  }, true);
  return reset;
}
