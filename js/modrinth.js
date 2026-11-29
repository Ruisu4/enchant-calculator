// Talks to the Modrinth API, reads enchantment data out of mod jars, and imports modpacks.
import { Zip, UrlSource, BlobSource, decodeText } from "./zip.js";
import { cacheGet, cacheSet } from "./cache.js";

const API = "https://api.modrinth.com/v2";
const PARSER = "v4"; // bump when the parsed shape changes, so old cache entries are ignored

export const LOADERS = [
  { id: "fabric", name: "Fabric" },
  { id: "neoforge", name: "NeoForge" },
  { id: "forge", name: "Forge" },
  { id: "quilt", name: "Quilt" },
  { id: "any", name: "Any loader" },
];

const PACK_LOADERS = { "fabric-loader": "fabric", neoforge: "neoforge", forge: "forge", "quilt-loader": "quilt" };

async function api(path, init) {
  const res = await fetch(API + path, init);
  if (!res.ok) throw new Error(`Modrinth returned ${res.status}`);
  return res.json();
}

/* ---------- Search ---------- */

export async function searchMods(query, gameVersion, loader, signal) {
  const facets = [["project_type:mod"], [`versions:${gameVersion}`]];
  if (loader !== "any") facets.push([`categories:${loader}`]);
  return search(query, facets, signal);
}

export async function searchModpacks(query, gameVersions, signal) {
  return search(query, [["project_type:modpack"], gameVersions.map((v) => `versions:${v}`)], signal);
}

async function search(query, facets, signal) {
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
  return { versionId: v.id, versionNumber: v.version_number, url: file.url, size: file.size, sha1: file.hashes?.sha1 };
}

/* ---------- Reading mods ---------- */

/** Parsed enchantment data for a mod file, from cache or by reading just the parts we need. */
export async function loadPack(file, source) {
  const key = `${PARSER}:${file.sha1 ?? file.url}`;
  let pack = await cacheGet(key);
  if (!pack) {
    pack = await parseZip(await Zip.open(new UrlSource(file.url, file.size)));
    await cacheSet(key, pack);
  }
  return { ...pack, source };
}

const RE_ENCHANT = /(?:^|\/)data\/([^/]+)\/enchantment\/(.+)\.json$/;
const RE_ITEM_TAG = /(?:^|\/)data\/([^/]+)\/tags\/items?\/(.+)\.json$/;
const RE_ENCH_TAG = /(?:^|\/)data\/([^/]+)\/tags\/enchantments?\/(.+)\.json$/;
const RE_LANG = /(?:^|\/)assets\/([^/]+)\/lang\/en_us\.json$/;
// Item tags that decide what can be enchanted. If a mod adds items to these, we want their names.
const RE_ENCHANTABLE_TAG =
  /^(minecraft:(enchantable\/|swords|axes|pickaxes|shovels|hoes|.*armor)|c:(enchantables|tools|armors|.*weapon|.*armor))/;
const MAX_NESTED_DOWNLOAD = 8 * 1024 * 1024;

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
export async function parseZip(zip) {
  const out = { enchantments: {}, itemTags: {}, enchantmentTags: {}, names: {} };
  const raw = {};
  const langs = [];
  out.meta = await readMeta(zip);
  await collect(zip, out, raw, langs, 0);

  // Only download language files when this jar has something worth naming
  const ids = new Set();
  for (const [id, tag] of Object.entries(out.itemTags)) {
    if (!RE_ENCHANTABLE_TAG.test(id)) continue;
    for (const v of tag.values) {
      const r = typeof v === "string" ? v : v?.id;
      if (r && !r.startsWith("#")) ids.add(r);
    }
  }
  const lang = {};
  // Enchantment Descriptions (namespace "enchdesc") ships descriptions for other mods' enchantments
  const describesOthers = langs.some((l) => l.name.includes("assets/enchdesc/"));
  if (Object.keys(raw).length || ids.size || describesOthers) {
    for (const { zip: z, name } of langs) {
      const text = await z.readText(name).catch(() => null);
      Object.assign(lang, parseJson(text ?? "") ?? {});
    }
  }

  for (const [id, e] of Object.entries(raw)) {
    const key = e.description?.translate ?? `enchantment.${id.replace(":", ".")}`;
    out.enchantments[id] = {
      name: componentText(e.description, lang) ?? lang[key] ?? null,
      desc: lang[`${key}.desc`] ?? lang[`${key}.description`] ?? null,
      max: e.max_level,
      cost: e.anvil_cost ?? 1,
      supported: e.supported_items ?? [],
      exclusive: e.exclusive_set ?? null,
    };
  }
  // Descriptions in this jar for enchantments from anywhere (vanilla or other mods)
  out.descriptions = {};
  for (const [key, text] of Object.entries(lang)) {
    const m = /^enchantment\.([a-z0-9_-]+)\.([a-z0-9_./-]+?)\.desc(?:ription)?$/.exec(key);
    if (m && typeof text === "string") out.descriptions[`${m[1]}:${m[2]}`] = text;
  }
  for (const id of ids) {
    const [ns, path] = id.split(":");
    const name = lang[`item.${ns}.${path}`] ?? lang[`block.${ns}.${path}`];
    if (name) out.names[id] = name;
  }
  return out;
}

async function collect(zip, out, raw, langs, depth) {
  const wanted = [];
  const nested = [];
  for (const name of zip.names()) {
    if (RE_ENCHANT.test(name) || RE_ITEM_TAG.test(name) || RE_ENCH_TAG.test(name)) wanted.push(name);
    else if (RE_LANG.test(name)) langs.push({ zip, name });
    else if (depth < 3 && name.endsWith(".jar")) nested.push(name);
  }

  const files = await zip.readMany(wanted);
  for (const [path, bytes] of files) {
    const json = parseJson(decodeText(bytes));
    if (!json) continue;
    let m;
    if ((m = RE_ENCHANT.exec(path))) {
      if (typeof json.max_level === "number") raw[`${m[1]}:${m[2]}`] = json;
    } else if ((m = RE_ITEM_TAG.exec(path)) || (m = RE_ENCH_TAG.exec(path))) {
      if (!Array.isArray(json.values)) continue;
      const bucket = RE_ITEM_TAG.test(path) ? out.itemTags : out.enchantmentTags;
      const id = `${m[1]}:${m[2]}`;
      const prev = bucket[id];
      bucket[id] = prev && !json.replace
        ? { replace: prev.replace, values: [...prev.values, ...json.values] }
        : { replace: !!json.replace, values: json.values };
    }
  }

  for (const name of nested) {
    const en = zip.entries.get(name);
    if (en.method !== 0 && en.compSize > MAX_NESTED_DOWNLOAD) continue; // big compressed library
    try {
      const inner = await zip.openNested(name);
      if (inner) await collect(inner, out, raw, langs, depth + 1);
    } catch {
      /* unreadable nested jar: skip it */
    }
  }
}

const META_FILES = {
  "fabric.mod.json": "fabric",
  "quilt.mod.json": "quilt",
  "META-INF/neoforge.mods.toml": "neoforge",
  "META-INF/mods.toml": "forge",
};

/** The mod's display name, loader and the Minecraft version it says it needs. */
async function readMeta(zip) {
  const file = Object.keys(META_FILES).find((f) => zip.entries.has(f));
  if (!file) return null;
  const text = await zip.readText(file).catch(() => null);
  if (!text) return null;
  const meta = { loader: META_FILES[file], name: null, mc: null };
  if (file.endsWith(".json")) {
    const j = parseJson(text) ?? {};
    const info = j.quilt_loader?.metadata ?? j;
    meta.name = typeof info.name === "string" ? info.name : null;
    const deps = j.depends ?? {};
    const dep = Array.isArray(j.quilt_loader?.depends)
      ? j.quilt_loader.depends.find((d) => d?.id === "minecraft")?.versions
      : deps.minecraft;
    meta.mc = lowestVersion(Array.isArray(dep) ? dep.join(" ") : dep);
  } else {
    meta.name = /^\s*displayName\s*=\s*"([^"]+)"/m.exec(text)?.[1] ?? null;
    const block = /modId\s*=\s*"minecraft"[\s\S]*?versionRange\s*=\s*"([^"]+)"/.exec(text);
    meta.mc = lowestVersion(block?.[1]);
  }
  return meta;
}

// ">=1.21.1", "~1.21", "[1.21.1,1.22)" -> the first version mentioned
function lowestVersion(s) {
  if (typeof s !== "string") return null;
  return /(\d+\.\d+(?:\.\d+)?)/.exec(s)?.[1] ?? null;
}

/** Parses a jar from the user's disk, cached by name, size and date. */
export async function loadLocalJar(file) {
  const key = `${PARSER}:local:${file.name}:${file.size}:${file.lastModified}`;
  let pack = await cacheGet(key);
  if (!pack) {
    pack = await parseZip(await Zip.open(new BlobSource(file)));
    await cacheSet(key, pack);
  }
  return { key, pack };
}

/** Parsed data cached earlier under `key` (local jars can't be re-read after a reload). */
export async function cachedPack(key, source) {
  const pack = await cacheGet(key);
  return pack ? { ...pack, source } : null;
}

function componentText(c, lang) {
  if (typeof c === "string") return c;
  if (c?.translate) return lang[c.translate] ?? c.fallback ?? null;
  if (typeof c?.text === "string") return c.text;
  return null;
}

/* ---------- Modpacks ---------- */

/** The newest file of a Modrinth modpack made for one of the given game versions. */
export async function findModpackFile(projectId, gameVersions) {
  const versions = await api(`/project/${encodeURIComponent(projectId)}/version`);
  const v = versions.find((x) => x.game_versions.some((g) => gameVersions.includes(g)));
  if (!v) return null;
  const file = v.files.find((f) => f.primary) ?? v.files[0];
  return { versionNumber: v.version_number, url: file.url, size: file.size };
}

/**
 * Opens a .mrpack (from a URL or an uploaded file) and lists its mods.
 * Returns {name, version, mcVersion, loader, mods: [{path, sha1, url, size}], overrides: [path], zip}
 */
export async function readModpack(src) {
  const zip = await Zip.open(src instanceof Blob ? new BlobSource(src) : new UrlSource(src.url, src.size));
  const text = await zip.readText("modrinth.index.json");
  if (!text) {
    if (zip.entries.has("manifest.json")) {
      throw new Error("That's a CurseForge pack. Only Modrinth packs (.mrpack) can be imported.");
    }
    throw new Error("No modrinth.index.json found. Is this a .mrpack file?");
  }
  const index = JSON.parse(text);
  const deps = index.dependencies ?? {};
  const loaderKey = Object.keys(PACK_LOADERS).find((k) => deps[k]);
  const mods = (index.files ?? [])
    .filter((f) => /^mods\/[^/]+\.jar$/i.test(f.path))
    .map((f) => ({ path: f.path, sha1: f.hashes?.sha1, url: f.downloads?.[0], size: f.fileSize }));
  const overrides = zip.names().filter((n) => /^(client-|server-)?overrides\/mods\/[^/]+\.jar$/i.test(n));
  return {
    name: index.name ?? "Modpack",
    version: index.versionId ?? "",
    mcVersion: deps.minecraft ?? null,
    loader: loaderKey ? PACK_LOADERS[loaderKey] : "any",
    mods,
    overrides,
    zip,
  };
}

/** Looks up Modrinth project titles and icons for mod files by their hashes. */
export async function describeFiles(sha1s) {
  const byHash = {};
  if (!sha1s.length) return byHash;
  const versions = await api("/version_files", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hashes: sha1s, algorithm: "sha1" }),
  });
  const projectIds = [...new Set(Object.values(versions).map((v) => v.project_id))];
  const projects = {};
  for (let i = 0; i < projectIds.length; i += 100) {
    const chunk = projectIds.slice(i, i + 100);
    for (const p of await api(`/projects?ids=${encodeURIComponent(JSON.stringify(chunk))}`)) projects[p.id] = p;
  }
  for (const [hash, v] of Object.entries(versions)) {
    const p = projects[v.project_id];
    byHash[hash] = {
      id: v.project_id,
      slug: p?.slug,
      title: p?.title ?? v.name,
      icon: p?.icon_url ?? "",
      versionNumber: v.version_number,
    };
  }
  return byHash;
}

/** Parses a jar bundled inside a modpack's overrides folder and caches it under `key`. */
export async function loadOverride(packZip, path, key, source) {
  let pack = await cacheGet(key);
  if (!pack && packZip) {
    pack = await parseZip(await packZip.openNested(path));
    await cacheSet(key, pack);
  }
  return pack ? { ...pack, source } : null;
}

/** Runs async jobs with limited parallelism. */
export async function pool(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
