// Merges vanilla data with enchantments read from mods and answers
// "which enchantments go on this item" and "do these two conflict".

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

  /** Items with at least one applicable enchantment, sorted by name. */
  itemList() {
    return [...this.items.keys()]
      .map((id) => ({ id, name: this.nameOf(id) }))
      .sort((a, b) => a.name.localeCompare(b.name));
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
