// Identifiers and exact material selection stay separate from loose search.
const fold = text => text.normalize('NFKC').toLowerCase();

export function materialSearch(query) {
  const terms = fold(query).trim().split(/\s+/).filter(Boolean);
  return (...fields) => {
    if (!terms.length) return true;
    // Match "20ml" against "20 mL" without joining adjacent fields.
    const text = fold(fields.join('\n')).replace(/[^\S\n]+/g, '');
    return terms.every(term => text.includes(term));
  };
}
