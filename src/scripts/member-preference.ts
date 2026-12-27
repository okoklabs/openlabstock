// Keep non-sensitive display choices separate on a shared workstation.
export function memberPreference(name: string) {
  let fallback: { key: string; value: unknown } | undefined;
  const keyFor = (id: string) => 'ols:' + name + ':' + id;
  return {
    read(id: string): unknown {
      const key = keyFor(id);
      if (fallback?.key === key) return fallback.value;
      try {
        return JSON.parse(localStorage.getItem(key) ?? 'null');
      } catch {
        return null;
      }
    },
    write(id: string, value: unknown) {
      const key = keyFor(id);
      try {
        localStorage.setItem(key, JSON.stringify(value));
        fallback = undefined;
        return true;
      } catch {
        fallback = { key, value };
        return false;
      }
    },
  };
}
