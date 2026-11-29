// Builds data/vanilla/<version>.json for every Minecraft release from 1.21 on,
// using the vanilla data mirrored by https://github.com/misode/mcmeta.
// Run with: node scripts/build-vanilla.mjs
import { mkdir, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "data", "vanilla");
const RAW = "https://raw.githubusercontent.com/misode/mcmeta";

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

// 1.21 and later releases (1.21.x and the year-based 26.x+ versions)
function isSupported(id) {
  return /^1\.21(\.\d+)?$/.test(id) || /^[2-9]\d\.\d+(\.\d+)?$/.test(id);
}

const prefix = (map) =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [`minecraft:${k}`, v]));

function textOf(component, lang, fallback) {
  if (typeof component === "string") return component;
  if (component?.translate) return lang[component.translate] ?? component.fallback ?? fallback;
  if (component?.text) return component.text;
  return fallback;
}

async function buildVersion(id) {
  const base = `${RAW}/${id}-summary/data`;
  const [ench, itemTags, enchTags, lang] = await Promise.all([
    getJson(`${base}/enchantment/data.min.json`),
    getJson(`${base}/tag/item/data.min.json`),
    getJson(`${base}/tag/enchantment/data.min.json`),
    getJson(`${RAW}/${id}-assets-json/assets/minecraft/lang/en_us.json`),
  ]);

  const enchantments = {};
  for (const [key, e] of Object.entries(ench)) {
    enchantments[`minecraft:${key}`] = {
      name: textOf(e.description, lang, key),
      max: e.max_level,
      cost: e.anvil_cost,
      supported: e.supported_items,
      exclusive: e.exclusive_set ?? null,
    };
  }

  const tags = {};
  for (const [k, v] of Object.entries(prefix(itemTags))) tags[k] = v.values;
  const etags = {};
  for (const [k, v] of Object.entries(prefix(enchTags))) etags[k] = v.values;

  // Names for every item and block (only the ids, values are small strings)
  const names = {};
  for (const [key, value] of Object.entries(lang)) {
    const m = /^(item|block)\.minecraft\.([a-z0-9_]+)$/.exec(key);
    if (m && !(`minecraft:${m[2]}` in names)) names[`minecraft:${m[2]}`] = value;
  }

  return { version: id, enchantments, itemTags: tags, enchantmentTags: etags, names };
}

const versions = (await getJson(`${RAW}/summary/versions/data.min.json`))
  .filter((v) => v.type === "release" && isSupported(v.id))
  .map((v) => v.id);

await mkdir(OUT, { recursive: true });
const built = [];
for (const id of versions) {
  try {
    const data = await buildVersion(id);
    // Keep only the names of items some enchantment can go on, plus books
    const wanted = new Set(["minecraft:book", "minecraft:enchanted_book"]);
    const resolve = (ref, seen = new Set()) => {
      const out = [];
      const add = (entry) => {
        const r = typeof entry === "string" ? entry : entry?.id;
        if (!r) return;
        if (r.startsWith("#")) {
          if (seen.has(r)) return;
          seen.add(r);
          for (const x of data.itemTags[r.slice(1)] ?? []) add(x);
        } else out.push(r);
      };
      (Array.isArray(ref) ? ref : [ref]).forEach(add);
      return out;
    };
    for (const e of Object.values(data.enchantments)) resolve(e.supported).forEach((i) => wanted.add(i));
    // Mods often add items to vanilla tags, so keep names for anything that is in an item tag too
    for (const values of Object.values(data.itemTags)) resolve(values).forEach((i) => wanted.add(i));
    data.names = Object.fromEntries(Object.entries(data.names).filter(([k]) => wanted.has(k)));
    await writeFile(join(OUT, `${id}.json`), JSON.stringify(data));
    built.push(id);
    console.log(`built ${id}: ${Object.keys(data.enchantments).length} enchantments`);
  } catch (err) {
    console.warn(`skipped ${id}: ${err.message}`);
  }
}
await writeFile(join(ROOT, "data", "versions.json"), JSON.stringify(built));
console.log(`wrote ${built.length} versions`);
