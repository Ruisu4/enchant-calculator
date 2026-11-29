// Tiny IndexedDB key-value store for parsed mods. Falls back to memory when IndexedDB
// is unavailable (private windows, blocked storage), so the page still works.

const DB = "enchant-calculator";
const STORE = "packs";
const memory = new Map();
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

function run(mode, fn) {
  return openDb().then((db) => new Promise((resolve) => {
    if (!db) return resolve(undefined);
    try {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  }));
}

export async function cacheGet(key) {
  if (memory.has(key)) return memory.get(key);
  const value = await run("readonly", (s) => s.get(key));
  if (value !== undefined) memory.set(key, value);
  return value ?? null;
}

export async function cacheSet(key, value) {
  memory.set(key, value);
  await run("readwrite", (s) => s.put(value, key));
}
