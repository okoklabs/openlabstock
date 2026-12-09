// Canonical material-name comparison shared by all storage adapters.
export function normalizedMaterialName(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase('zh-CN')
    .replace(/[\s\-_/\\()（）\[\]【】]+/g, '');
}
