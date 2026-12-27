export const $ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => root.querySelector<T>(selector);
export const $$ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => [...root.querySelectorAll<T>(selector)];
export const escapeHtml = (value: unknown) => String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character] ?? character);
export const initial = (name: string) => [...name.trim()][0] || '员';
const stockNumber = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 17 });
export const formatNumber = (value: number) => Math.abs(value) > 0 && Math.abs(value) < 1e-12
  ? String(value) : stockNumber.format(value);

export function onFormSubmit(form: HTMLFormElement | null, submit: (form: HTMLFormElement) => void) {
  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    submit(form);
  });
}
