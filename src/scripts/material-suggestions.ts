import type { Material } from './inventory-types';
import { formatNumber } from './ui';

type Catalog = { materials: Material[]; recentlyUsedMaterialIds: string[] };
type Direction = 'in' | 'out';
type Option = { value: string; label: string };
const collator = new Intl.Collator('zh-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' });
const cache = new WeakMap<Catalog, Partial<Record<Direction, Option[]>>>();

// Only build a list when the field is used. A new bootstrap snapshot gets a fresh cache.
export function materialSuggestions(catalog: Catalog | null, type: Direction) {
  if (!catalog) return [];
  const lists = cache.get(catalog) ?? {};
  const existing = lists[type];
  if (existing) return existing;
  const ranks = new Map((type === 'out' ? catalog.recentlyUsedMaterialIds ?? [] : []).map((id, index) => [id, index]));
  const materials = catalog.materials.filter(m => m.active);
  materials.sort((a, b) => (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size)
    || collator.compare(a.name, b.name));
  const options = materials.map(m => ({
    value: m.name,
    label: [ranks.has(m.id) && '最近使用', m.storageLocation, m.spec, m.category, `开放可用 ${formatNumber(m.availableQuantity)} ${m.unit}`]
      .filter(Boolean).join(' · '),
  }));
  lists[type] = options;
  cache.set(catalog, lists);
  return options;
}
