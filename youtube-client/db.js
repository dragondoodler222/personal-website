// Tiny IndexedDB wrapper. Stores:
//  lists     {id, name, items:[meta], created, builtin?}
//  remote    {id, title, author, count, savedAt}        saved YouTube playlists
//  subs      {authorId, author, thumb, addedAt}
//  history   {id, meta, watchedAt, position, duration}
//  downloads {id, meta, audioOnly, quality, folderId, status, progress, size, ...}
//  blobs     {key, blob}                                 `${id}:a`, `${id}:v`, `${id}:t`
//  folders   {id, name, created}
//  cache     {key, value, time}
const NAME = 'tube';
const VERSION = 1;
const STORES = {
  lists: 'id', remote: 'id', subs: 'authorId', history: 'id',
  downloads: 'id', blobs: 'key', folders: 'id', cache: 'key',
};

let dbp;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      for (const [name, keyPath] of Object.entries(STORES)) {
        if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath });
      }
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

async function run(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    let out;
    if (req) req.onsuccess = () => { out = req.result; };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const get = (s, k) => run(s, 'readonly', (st) => st.get(k));
export const all = (s) => run(s, 'readonly', (st) => st.getAll());
export const put = (s, v) => run(s, 'readwrite', (st) => st.put(v));
export const del = (s, k) => run(s, 'readwrite', (st) => st.delete(k));
export const clear = (s) => run(s, 'readwrite', (st) => st.clear());
export const storeNames = Object.keys(STORES);

export async function cacheGet(key, maxAgeMs = Infinity) {
  const row = await get('cache', key);
  if (!row || Date.now() - row.time > maxAgeMs) return null;
  return row.value;
}
export const cacheSet = (key, value) => put('cache', { key, value, time: Date.now() });
