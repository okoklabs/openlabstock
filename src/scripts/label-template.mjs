export const optionalLabelFields = {
  brand: '系统名称',
  category: '分类',
  spec: '规格',
  instruction: '扫码提示',
  identifier: '短编号',
};
const standard = Object.keys(optionalLabelFields);
const compact = ['spec'];

export function labelTemplate(value) {
  const mode = ['compact', 'custom'].includes(value?.mode) ? value.mode : 'standard';
  const custom = Array.isArray(value?.custom)
    ? standard.filter((field) => value.custom.includes(field))
    : [...standard];
  return { mode, custom };
}

export function labelContent(template, material, unit, brand, instruction) {
  const { mode, custom } = labelTemplate(template);
  const fields = mode === 'custom' ? custom : mode === 'compact' ? compact : standard;
  return {
    title: unit?.displayLabel || material.name,
    brand: fields.includes('brand') ? brand : '',
    detail: unit ? material.name : [
      fields.includes('category') && material.category,
      fields.includes('spec') && material.spec,
    ].filter(Boolean).join(' · '),
    instruction: fields.includes('instruction') ? instruction : '',
    identifier: fields.includes('identifier') ? unit?.id ?? material.id : '',
  };
}
