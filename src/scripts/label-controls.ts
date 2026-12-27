import { $, $$ } from './ui';
import { refreshM3Select } from './ui-controls';
import { labelTemplate } from './label-template.mjs';
import { memberPreference } from './member-preference';

export function setupLabelTemplates(onChange: () => void) {
  const storage = memberPreference('label-template');
  const controls = $$('[data-label-template]').map((root) => ({
    root,
    select: $<HTMLSelectElement>('[data-template-select]', root)!,
    hint: $('[data-template-hint]', root)!,
    fields: $('[data-template-fields]', root)!,
    checks: $$<HTMLInputElement>('[data-label-field]', root),
  }));
  let template = labelTemplate(null);
  let userId = '';
  let unit = false;
  let saved = true;

  function render() {
    for (const { root, select, hint, fields, checks } of controls) {
      const singleUnit = unit && root.dataset.labelTemplate === 'single';
      if (select.value !== template.mode) {
        select.value = template.mode;
        refreshM3Select(select);
      }
      fields.hidden = template.mode !== 'custom';
      for (const check of checks) {
        const key = check.dataset.labelField!;
        check.checked = template.custom.includes(key);
        check.closest('label')!.hidden = singleUnit && ['category', 'spec'].includes(key);
      }
      const description = singleUnit ? '始终显示单件标识和耗材名称。'
        : template.mode === 'compact' ? '仅保留二维码、名称和规格。'
        : '始终保留二维码和耗材名称。';
      hint.textContent = description + (saved ? '单张与批量共用，本浏览器记住选择。' : '仅本次使用，浏览器无法保存。');
    }
  }

  for (const { root, select, checks } of controls) {
    root.addEventListener('change', () => {
      if (!userId) return;
      template = labelTemplate({
        mode: select.value,
        custom: checks.filter((input) => input.checked).map((input) => input.dataset.labelField),
      });
      saved = storage.write(userId, template);
      render();
      onChange();
    });
  }

  return {
    load(id: string, isUnit = false) {
      if (userId !== id) saved = true;
      userId = id;
      unit = isUnit;
      template = labelTemplate(storage.read(id));
      render();
    },
    current: () => template,
  };
}
