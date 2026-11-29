// Talks to the Modrinth API and reads enchantment data out of mod jars in the browser.
// Needs JSZip loaded as a global (see index.html).

const API = "https://api.modrinth.com/v2";
const CACHE_PREFIX = "ec:pack:v1:";

export const LOADERS = [
  { id: "fabric", name: "Fabric" },
  { id: "neoforge", name: "NeoForge" },
  { id: "forge", name: "Forge" },
  { id: "quilt", name: "Quilt" },
  { id: "any", name: "Any loader" },
];

async function api(path) {
  const res = await fetch(API + path);
  if (!res.ok) throw new Error(`Modrinth returned ${res.status}`);
  return res.json();
}

export async function searchMods(query, gameVersion, loader, signal) {
  const facets = [["project_type:mod"], [`versions:${gameVersion}`]];
  if (loader !== "any") facets.push([`categories:${loader}`]);
  const params = new URLSearchParams({
    query,
    facets: JSON.stringify(facets),
    limit: "12",
    index: query ? "relevance" : "downloads",
  });
  const res = await fetch(`${API}/search?${params}`, { signal });
  if (!res.ok) throw new Error(`Modrinth returned ${res.status}`);
  return (await res.json()).hits;
}

/** Newest file of a project for a game version and loader (prefers release builds). */
export async function findFile(projectId, gameVersion, loader) {
  const params = new URLSearchParams({ game_versions: JSON.stringify([gameVersion]) });
  if (loader !== "any") params.set("loaders", JSON.stringify([loader]));
  const versions = await api(`/project/${encodeURIComponent(projectId)}/version?${params}`);
  if (!versions.length) return null;
  const v = versions.find((x) => x.version_type === "release") ?? versions[0];
  const file = v.files.find((f) => f.primary) ?? v.files[0];
  return { versionId: v.id, versionNumber: v.version_number, ...file };
}

function readCache(sha1) {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + sha1);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeCache(sha1, pack) {
  try {
    localStorage.setItem(CACHE_PREFIX + sha1, JSON.stringify(pack));
  } catch {
    // Storage full or blocked: the pack just gets re-downloaded next time.
  }
}

/** Downloads (or reads from cache) a mod file and returns its parsed pack. */
export async function loadPack(file, source, onProgress) {
  const sha1 = file.hashes?.sha1 ?? file.url;
  const cached = readCache(sha1);
  if (cached) return { ...cached, source };

  const res = await fetch(file.url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const total = Number(res.headers.get("content-length")) || file.size || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (total) onProgress?.(got / total);
  }
  const pack = await parseJar(new Blob(chunks));
  writeCache(sha1, pack);
  return { ...pack, source };
}

const RE_ENCHANT = /(?:^|\/)data\/([^/]+)\/enchantment\/(.+)\.json$/;
const RE_ITEM_TAG = /(?:^|\/)data\/([^/]+)\/tags\/items?\/(.+)\.json$/;
const RE_ENCH_TAG = /(?:^|\/)data\/([^/]+)\/tags\/enchantments?\/(.+)\.json$/;
const RE_LANG = /(?:^|\/)assets\/([^/]+)\/lang\/en_us\.json$/;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    // Some mods ship JSON with comments or trailing commas
    try {
      return JSON.parse(text.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"));
    } catch {
      return null;
    }
  }
}

/** Reads enchantments, item/enchantment tags and English names from a jar (and jars inside it). */
export async function parseJar(blob, depth = 0, acc = null) {
  const out = acc ?? { enchantments: {}, itemTags: {}, enchantmentTags: {}, names: {}, raw: {} };
  const zip = await globalThis.JSZip.loadAsync(blob);
  const jobs = [];

  zip.forEach((path, entry) => {
    if (entry.dir) return;
    let m;
    if ((m = RE_ENCHANT.exec(path))) {
      jobs.push(entry.async("string").then((t) => {
        const e = parseJson(t);
        if (e && typeof e.max_level === "number") out.raw[`${m[1]}:${m[2]}`] = e;
      }));
    } else if ((m = RE_ITEM_TAG.exec(path)) || (m = RE_ENCH_TAG.exec(path))) {
      const bucket = RE_ITEM_TAG.test(path) ? out.itemTags : out.enchantmentTags;
      jobs.push(entry.async("string").then((t) => {
        const tag = parseJson(t);
        if (!tag || !Array.isArray(tag.values)) return;
        const id = `${m[1]}:${m[2]}`;
        const prev = bucket[id];
        bucket[id] = prev && !tag.replace
          ? { replace: prev.replace, values: [...prev.values, ...tag.values] }
          : { replace: !!tag.replace, values: tag.values };
      }));
    } else if ((m = RE_LANG.exec(path))) {
      jobs.push(entry.async("string").then((t) => {
        const lang = parseJson(t);
        if (lang) out.lang = Object.assign(out.lang ?? {}, lang);
      }));
    } else if (depth < 3 && path.endsWith(".jar")) {
      jobs.push(entry.async("blob").then((inner) => parseJar(inner, depth + 1, out)).catch(() => {}));
    }
  });
  await Promise.all(jobs);
  if (depth > 0) return out;

  // Turn raw enchantment files into the small shape the calculator uses
  const lang = out.lang ?? {};
  for (const [id, e] of Object.entries(out.raw)) {
    out.enchantments[id] = {
      name: componentText(e.description, lang) ?? lang[`enchantment.${id.replace(":", ".")}`] ?? null,
      max: e.max_level,
      cost: e.anvil_cost ?? 1,
      supported: e.supported_items ?? [],
      exclusive: e.exclusive_set ?? null,
    };
  }
  for (const [key, value] of Object.entries(lang)) {
    const m = /^(?:item|block)\.([a-z0-9_-]+)\.([a-z0-9_/]+)$/.exec(key);
    if (m) out.names[`${m[1]}:${m[2]}`] = value;
  }
  delete out.raw;
  delete out.lang;
  return out;
}

function componentText(c, lang) {
  if (typeof c === "string") return c;
  if (c?.translate) return lang[c.translate] ?? c.fallback ?? null;
  if (typeof c?.text === "string") return c.text;
  return null;
}
