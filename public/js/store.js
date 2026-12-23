// All persistence lives in this browser: settings in localStorage, papers and
// reviews in IndexedDB. Nothing here talks to the network.
const KEY = 'simreview.settings';
export const DEFAULTS = {
  baseUrl: '', apiKey: '', model: '', mode: 'auto', accessCode: '',
  thinking: 'default', thinkingStyle: 'auto', extraBody: '', temperature: '', maxTokens: '', contextTokens: 100000, concurrency: 2,
  method: 'panel', venue: 'Simulated Conference 2026', reviewers: 3, mix: 'random', language: 'English', meta: true,
  extra: '', vision: false, visionPages: 10,
};
export const getSettings = () => {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { ...DEFAULTS }; }
};
export const saveSettings = (s) => localStorage.setItem(KEY, JSON.stringify(s));

let dbp;
const open = () => (dbp ||= new Promise((ok, no) => {
  const r = indexedDB.open('simreview', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('subs', { keyPath: 'id' });
    r.result.createObjectStore('files', { keyPath: 'id' });
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => { dbp = null; no(r.error); };
}));
async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((ok, no) => {
    const x = db.transaction(stores, mode);
    const req = fn(...stores.map((s) => x.objectStore(s)));
    x.oncomplete = () => ok(req?.result);
    x.onerror = x.onabort = () => no(x.error);
  });
}
export const listSubs = () => tx(['subs'], 'readonly', (s) => s.getAll());
export const getSub = (id) => tx(['subs'], 'readonly', (s) => s.get(id));
export const getFiles = (id) => tx(['files'], 'readonly', (f) => f.get(id));
export const putSub = (sub) => tx(['subs'], 'readwrite', (s) => s.put(sub));
export const createSub = (sub, files) =>
  tx(['subs', 'files'], 'readwrite', (s, f) => { f.put({ id: sub.id, ...files }); return s.put(sub); });
export const deleteSub = (id) => tx(['subs', 'files'], 'readwrite', (s, f) => { s.delete(id); return f.delete(id); });
export async function clearAll() {
  await tx(['subs', 'files'], 'readwrite', (s, f) => { s.clear(); return f.clear(); });
  localStorage.removeItem(KEY);
}
