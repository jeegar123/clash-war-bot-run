// In-memory stand-in for lib/db.js with the database's own rules: null deletes,
// undefined is an error, reads return copies.
export function memoryDb(initial = {}) {
  const root = structuredClone(initial);
  const get = (path) => path.split('/').reduce((node, key) => node?.[key], root) ?? null;
  const put = (path, value) => {
    const check = (v) => {
      if (v === undefined || Number.isNaN(v)) throw new Error(`Bad value at ${path}`);
      if (v && typeof v === 'object') Object.values(v).forEach(check);
    };
    check(value);
    const keys = path.split('/');
    const last = keys.pop();
    const parent = keys.reduce((node, key) => (node[key] ??= {}), root);
    if (value === null) delete parent[last];
    else parent[last] = structuredClone(value);
  };
  return {
    root,
    writes: [],
    async get(path) { return structuredClone(get(path)); },
    async update(updates) {
      this.writes.push(updates);
      Object.entries(updates).forEach(([path, value]) => put(path, value));
    },
    async create(path, value) {
      if (get(path) === null) put(path, value);
      return structuredClone(get(path));
    },
    async take(path) {
      const value = structuredClone(get(path));
      put(path, null);
      return value;
    },
  };
}
