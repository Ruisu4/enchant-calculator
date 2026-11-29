// Merges vanilla data with enchantments read from mods and answers
// "which enchantments go on this item" and "do these two conflict".

import { VANILLA_DESCRIPTIONS } from "./descriptions.js";

export const BOOK = "@book"; // pseudo item: combine books into one book

export function titleCase(id) {
  const path = id.includes(":") ? id.split(":")[1] : id;
  return path
    .split("/")
    .pop()
    .split("_")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

// Minecraft text can contain § formatting codes (colors, bold): drop them for display
const plain = (s) => (typeof s === "string" ? s.replace(/§./g, "").trim() : s);

const refOf = (entry) => (typeof entry === "string" ? entry : entry?.id);
const asList = (ref) => (ref == null ? [] : Array.isArray(ref) ? ref : [ref]);

export class Registry {
  /**
   * @param {object} vanilla data/vanilla/<version>.json
   * @param {object[]} packs parsed mod packs: {source, enchantments, itemTags, enchantmentTags, names}
   *   where tag values are {replace:boolean, values:[]}
   */
  constructor(vanilla, packs = []) {
    this.enchantments = new Map();
    this.itemTags = new Map();
    this.enchantmentTags = new Map();
    this.names = new Map(Object.entries(vanilla.names));

    for (const [id, e] of Object.entries(vanilla.enchantments)) {
      this.enchantments.set(id, { id, ...e, source: "Minecraft" });
    }
    for (const [id, v] of Object.entries(vanilla.itemTags)) this.itemTags.set(id, [...v]);
    for (const [id, v] of Object.entries(vanilla.enchantmentTags)) this.enchantmentTags.set(id, [...v]);

    for (const pack of packs) {
      for (const [id, name] of Object.entries(pack.names ?? {})) this.names.set(id, plain(name));
      for (const [id, e] of Object.entries(pack.enchantments ?? {})) {
        this.enchantments.set(id, { id, ...e, name: plain(e.name) || titleCase(id), source: pack.source });
      }
      mergeTags(this.itemTags, pack.itemTags);
      mergeTags(this.enchantmentTags, pack.enchantmentTags);
    }

    // Descriptions: the enchantment's own mod first, then any mod that describes it
    // (like Enchantment Descriptions), then our built-in vanilla ones.
    const described = {};
    for (const pack of packs) Object.assign(described, pack.descriptions ?? {});
    for (const e of this.enchantments.values()) {
      e.desc = plain(e.desc) || plain(described[e.id]) || VANILLA_DESCRIPTIONS[e.id] || null;
    }

    this._itemCache = new Map();
    this._enchCache = new Map();
    this._index();
  }

  /** Resolves an item reference (tag, id or list) to item ids; reports tags it could not find. */
  resolveItems(ref) {
    const key = JSON.stringify(ref);
    if (!this._itemCache.has(key)) this._itemCache.set(key, resolve(ref, this.itemTags));
    return this._itemCache.get(key);
  }

  resolveEnchantments(ref) {
    const key = JSON.stringify(ref);
    if (!this._enchCache.has(key)) this._enchCache.set(key, resolve(ref, this.enchantmentTags).ids);
    return this._enchCache.get(key);
  }

  _index() {
    this.items = new Map(); // item id -> enchantment ids
    this.unknownTarget = []; // enchantments whose items could not be worked out
    for (const e of this.enchantments.values()) {
      const { ids, missing } = this.resolveItems(e.supported);
      e.missingTags = missing;
      // Nothing resolved because a tag is missing: we can't tell. Nothing resolved and nothing
      // missing: the enchantment deliberately goes on no item (a placeholder), so hide it.
      if (ids.size === 0 && missing.length) this.unknownTarget.push(e.id);
      for (const item of ids) {
        if (!this.items.has(item)) this.items.set(item, []);
        this.items.get(item).push(e.id);
      }
    }
    // Conflicts are checked both ways in vanilla, so store them symmetrically.
    this.conflicts = new Map();
    const link = (a, b) => {
      if (a === b) return;
      if (!this.conflicts.has(a)) this.conflicts.set(a, new Set());
      this.conflicts.get(a).add(b);
    };
    for (const e of this.enchantments.values()) {
      if (!e.exclusive) continue;
      for (const other of this.resolveEnchantments(e.exclusive)) {
        if (!this.enchantments.has(other)) continue;
        link(e.id, other);
        link(other, e.id);
      }
    }
  }

  nameOf(itemId) {
    if (itemId === BOOK) return "Enchanted Book";
    return this.names.get(itemId) ?? titleCase(itemId);
  }

  /** Display name for a picked item: its group's name ("Sword"), or the item's own name. */
  labelOf(itemId) {
    if (itemId === BOOK) return "Enchanted Book";
    return this.groupOf(itemId)?.name ?? this.nameOf(itemId);
  }

  /**
   * Items grouped by the exact set of enchantments they accept, sorted by name.
   * Material doesn't matter in an anvil, so all swords that take the same enchantments
   * become one "Sword" entry. Returns [{id, name, members: [{id, name}]}], where id is
   * the first member (any member gives the same enchantments).
   */
  itemGroups() {
    if (this._groups) return this._groups;
    const bySet = new Map();
    for (const [id, enchants] of this.items) {
      const key = [...new Set(enchants)].sort().join("|");
      if (!bySet.has(key)) bySet.set(key, []);
      bySet.get(key).push({ id, name: this.nameOf(id) });
    }
    const groups = [...bySet.values()].map((members) => {
      members.sort((a, b) => a.name.localeCompare(b.name));
      return { id: members[0].id, name: groupName(members), members };
    });
    // Two different groups can end up with the same name (say, modded swords that take
    // extra enchantments). Tell them apart by the mods their items come from.
    const counts = new Map();
    for (const g of groups) counts.set(g.name, (counts.get(g.name) ?? 0) + 1);
    for (const g of groups) {
      if (counts.get(g.name) < 2) continue;
      const spaces = [...new Set(g.members.map((m) => m.id.split(":")[0]))];
      if (!(spaces.length === 1 && spaces[0] === "minecraft")) {
        g.name += ` (${spaces.filter((s) => s !== "minecraft").slice(0, 2).join(", ")})`;
      }
    }
    this._groups = groups.sort((a, b) => a.name.localeCompare(b.name));
    return this._groups;
  }

  /** The group an item belongs to. */
  groupOf(itemId) {
    return this.itemGroups().find((g) => g.members.some((m) => m.id === itemId)) ?? null;
  }

  /** Enchantments for an item: {sure: [...], unsure: [...]} (unsure = items couldn't be worked out). */
  enchantmentsFor(itemId) {
    const byName = (a, b) => a.name.localeCompare(b.name);
    if (itemId === BOOK) {
      return { sure: [...this.enchantments.values()].sort(byName), unsure: [] };
    }
    const sure = (this.items.get(itemId) ?? []).map((id) => this.enchantments.get(id)).sort(byName);
    const unsure = this.unknownTarget.map((id) => this.enchantments.get(id)).sort(byName);
    return { sure, unsure };
  }

  conflictsWith(a, b) {
    return this.conflicts.get(a)?.has(b) ?? false;
  }

  /** Every tag referenced by an enchantment's supported items that nothing defines. */
  missingTags() {
    const out = new Set();
    for (const e of this.enchantments.values()) e.missingTags.forEach((t) => out.add(t));
    return [...out];
  }
}

// "Diamond Sword", "Iron Sword", "Wooden Sword" -> "Sword". Falls back to the most common
// last word (helmets plus the turtle shell -> "Helmet"), then to "First item +N".
function groupName(members) {
  if (members.length === 1) return members[0].name;
  const words = members.map((m) => m.name.split(/\s+/));
  const shared = [];
  for (let i = 1; ; i++) {
    const w = words[0].at(-i);
    if (!w || !words.every((ws) => ws.at(-i)?.toLowerCase() === w.toLowerCase())) break;
    shared.unshift(w);
  }
  if (shared.length && shared.length < Math.max(...words.map((w) => w.length))) return shared.join(" ");
  const last = new Map();
  for (const ws of words) last.set(ws.at(-1), (last.get(ws.at(-1)) ?? 0) + 1);
  const ranked = [...last.entries()].sort((a, b) => b[1] - a[1]);
  const [top, n] = ranked[0];
  if (n >= 2 && n * 2 >= members.length) return top;
  // A few kinds of tool that take the same enchantments: "Hoe / Pickaxe / Shovel"
  if (ranked.length <= 3 && ranked.every(([, c]) => c >= 2)) {
    return ranked.map(([w]) => w).sort().join(" / ");
  }
  // Mostly a few kinds plus odds and ends: "Hoe / Pickaxe / Shovel & more"
  const main = ranked.slice(0, 3).filter(([, c]) => c >= 2);
  if (main.length && main.reduce((s, [, c]) => s + c, 0) >= members.length * 0.6) {
    return `${main.map(([w]) => w).sort().join(" / ")} & more`;
  }
  // A mixed bag: name the two shortest (usually the most recognisable)
  const short = [...members].sort((a, b) => a.name.length - b.name.length);
  return `${short[0].name}, ${short[1].name}${members.length > 2 ? ` +${members.length - 2}` : ""}`;
}

function mergeTags(target, tags) {
  for (const [id, tag] of Object.entries(tags ?? {})) {
    if (tag.replace || !target.has(id)) target.set(id, [...tag.values]);
    else target.get(id).push(...tag.values);
  }
}

function resolve(ref, tags) {
  const ids = new Set();
  const missing = new Set();
  const seen = new Set();
  const add = (entry) => {
    const r = refOf(entry);
    if (!r) return;
    if (r.startsWith("#")) {
      const tagId = r.slice(1);
      if (seen.has(tagId)) return;
      seen.add(tagId);
      const values = tags.get(tagId);
      if (!values) {
        // Optional entries ({"id": "#x", "required": false}) are allowed to be missing
        if (typeof entry === "string" || entry.required !== false) missing.add(r);
        return;
      }
      values.forEach(add);
    } else {
      ids.add(r);
    }
  };
  asList(ref).forEach(add);
  // If something resolved, a missing optional-looking tag shouldn't block it
  return { ids, missing: [...missing] };
}
