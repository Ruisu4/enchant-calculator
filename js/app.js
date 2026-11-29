import { Registry, BOOK } from "./registry.js";
import { searchMods, findFile, loadPack, LOADERS } from "./modrinth.js";
import { toSteps, bookMultiplier, MAX_BOOKS } from "./optimizer.js";

const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ROMAN = ["0", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
const roman = (n) => (n <= 10 ? ROMAN[n] : String(n));
const fmt = (n) => new Intl.NumberFormat().format(n);

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem("ec:" + key);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem("ec:" + key, JSON.stringify(value));
    } catch {
      /* storage unavailable */
    }
  },
};

const state = {
  versions: [],
  version: null,
  loader: store.get("loader", "fabric"),
  mods: store.get("mods", []), // [{id, slug, title, icon}]
  status: new Map(), // project id -> {kind, progress, pack, count, versionNumber, message}
  common: null, // {kind, pack}
  vanilla: null,
  registry: null,
  item: store.get("item", "minecraft:diamond_sword"),
  picks: new Map(), // enchantment id -> level
  priorWork: 0,
  creative: store.get("creative", false),
  loadToken: 0,
};

/* ---------- Loading data ---------- */

async function init() {
  state.versions = await (await fetch("data/versions.json")).json();
  const saved = store.get("version", null);
  state.version = state.versions.includes(saved) ? saved : state.versions[0];

  $("#version").innerHTML = state.versions.map((v) => `<option>${esc(v)}</option>`).join("");
  $("#version").value = state.version;
  $("#loader").innerHTML = LOADERS.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
  $("#loader").value = state.loader;
  $("#prior-work").innerHTML = Array.from({ length: 6 }, (_, n) =>
    `<option value="${n}">${n === 0 ? "None (fresh item)" : `${n} (+${2 ** n - 1} levels each step)`}</option>`).join("");
  $("#creative").checked = state.creative;

  bindEvents();
  await loadVersion();
}

async function loadVersion() {
  const token = ++state.loadToken;
  $("#ench-list").innerHTML = `<p class="placeholder">Loading ${esc(state.version)} data…</p>`;
  const vanilla = await (await fetch(`data/vanilla/${encodeURIComponent(state.version)}.json`)).json();
  if (token !== state.loadToken) return;
  state.vanilla = vanilla;
  state.common = null;
  state.status.clear();
  rebuild();
  state.mods.forEach((m) => loadMod(m, token));
}

async function loadMod(mod, token = state.loadToken) {
  const set = (s) => {
    if (token !== state.loadToken) return;
    state.status.set(mod.id, s);
    renderMods();
  };
  set({ kind: "loading", progress: 0 });
  try {
    const file = await findFile(mod.id, state.version, state.loader);
    if (!file) {
      const loader = LOADERS.find((l) => l.id === state.loader).name;
      return set({ kind: "none", message: `No ${state.version}${state.loader === "any" ? "" : " " + loader} version` });
    }
    const pack = await loadPack(file, mod.title, (p) => set({ kind: "loading", progress: p }));
    const count = Object.keys(pack.enchantments).length;
    // Mods can also change rules without adding enchantments, e.g. by editing conflict tags
    const tagChanges = Object.keys(pack.enchantmentTags).length +
      Object.keys(pack.itemTags).filter((t) => t.startsWith("minecraft:enchantable/")).length;
    set({
      kind: count || tagChanges ? "ready" : "empty",
      pack,
      count,
      tagChanges,
      versionNumber: file.versionNumber,
      message: count || tagChanges ? null : "No 1.21+ enchantment data found in this mod",
    });
    if (token === state.loadToken) rebuild();
  } catch (err) {
    set({ kind: "error", message: err.message || "Couldn't load this mod" });
  }
}

// Mods often say "goes on #c:..." items. Those common tags are defined by the loader,
// not the mod, so borrow them from Fabric API (NeoForge uses the same names).
async function loadCommonTags() {
  if (state.common) return;
  const token = state.loadToken;
  state.common = { kind: "loading" };
  renderCommon();
  try {
    const file = await findFile("fabric-api", state.version, "fabric");
    if (!file) throw new Error("no Fabric API build for this version");
    const pack = await loadPack(file, "Common tags");
    if (token !== state.loadToken) return;
    state.common = { kind: "ready", pack: { ...pack, enchantments: {} } };
    rebuild();
  } catch (err) {
    if (token !== state.loadToken) return;
    state.common = { kind: "error", message: err.message };
    renderCommon();
  }
}

function rebuild() {
  const packs = [];
  if (state.common?.kind === "ready") packs.push(state.common.pack);
  for (const mod of state.mods) {
    const s = state.status.get(mod.id);
    if (s?.kind === "ready") packs.push(s.pack);
  }
  state.registry = new Registry(state.vanilla, packs);

  if (!state.common && state.registry.missingTags().some((t) => t.startsWith("#c:"))) loadCommonTags();

  const items = state.registry.items;
  if (state.item !== BOOK && !items.has(state.item)) state.item = null;
  for (const id of [...state.picks.keys()]) {
    if (!state.registry.enchantments.has(id)) state.picks.delete(id);
  }
  renderMods();
  renderCommon();
  renderItems();
  renderEnchantments();
  calculate();
}

/* ---------- Mods ---------- */

let searchAbort = null;
let searchTimer = null;

function runSearch() {
  const query = $("#mod-search").value.trim();
  searchAbort?.abort();
  searchAbort = new AbortController();
  const box = $("#mod-results");
  box.hidden = false;
  box.innerHTML = `<div class="empty">Searching…</div>`;
  searchMods(query || "enchant", state.version, state.loader, searchAbort.signal)
    .then((hits) => {
      if (!hits.length) {
        box.innerHTML = `<div class="empty">No mods found for ${esc(state.version)}.</div>`;
        return;
      }
      box.innerHTML = hits.map((h) => {
        const added = state.mods.some((m) => m.id === h.project_id);
        return `<div class="result">
          ${h.icon_url ? `<img class="mod-icon" src="${esc(h.icon_url)}" alt="" loading="lazy">` : `<span class="mod-icon"></span>`}
          <div style="min-width:0">
            <div class="mod-name">${esc(h.title)}</div>
            <div class="mod-meta">by ${esc(h.author)} · ${fmt(h.downloads)} downloads</div>
          </div>
          <button class="btn" type="button" data-add="${esc(h.project_id)}" data-slug="${esc(h.slug)}"
            data-title="${esc(h.title)}" data-icon="${esc(h.icon_url ?? "")}" ${added ? "disabled" : ""}>${added ? "Added" : "Add"}</button>
        </div>`;
      }).join("");
    })
    .catch((err) => {
      if (err.name !== "AbortError") box.innerHTML = `<div class="empty">Couldn't reach Modrinth: ${esc(err.message)}</div>`;
    });
}

function addMod(mod) {
  if (state.mods.some((m) => m.id === mod.id)) return;
  state.mods.push(mod);
  store.set("mods", state.mods);
  loadMod(mod);
}

function removeMod(id) {
  state.mods = state.mods.filter((m) => m.id !== id);
  state.status.delete(id);
  store.set("mods", state.mods);
  rebuild();
}

function renderMods() {
  $("#mod-list").innerHTML = state.mods.map((m) => {
    const s = state.status.get(m.id) ?? { kind: "loading", progress: 0 };
    let meta;
    if (s.kind === "loading") meta = `<div class="mod-meta">Reading mod file…</div><div class="progress"><span style="width:${Math.round((s.progress ?? 0) * 100)}%"></span></div>`;
    else if (s.kind === "ready") {
      const what = s.count
        ? `${s.count} enchantment${s.count === 1 ? "" : "s"}`
        : `Changes enchantment rules (${s.tagChanges} tag${s.tagChanges === 1 ? "" : "s"})`;
      meta = `<div class="mod-meta ok">${what} · ${esc(s.versionNumber)}</div>`;
    }
    else meta = `<div class="mod-meta bad" title="${esc(s.message)}">${esc(s.message)}</div>`;
    return `<li class="mod">
      ${m.icon ? `<img class="mod-icon" src="${esc(m.icon)}" alt="" loading="lazy">` : `<span class="mod-icon"></span>`}
      <div style="min-width:0">
        <div class="mod-name"><a href="https://modrinth.com/mod/${esc(m.slug)}" target="_blank" rel="noopener">${esc(m.title)}</a></div>
        ${meta}
      </div>
      <button class="btn ghost" type="button" data-remove="${esc(m.id)}" aria-label="Remove ${esc(m.title)}">Remove</button>
    </li>`;
  }).join("");
}

function renderCommon() {
  const el = $("#common-tags");
  const c = state.common;
  el.hidden = !c;
  if (!c) return;
  el.textContent =
    c.kind === "loading" ? "Loading common item tags (c:) so modded enchantments land on the right items…"
    : c.kind === "ready" ? "Common item tags (c:) loaded from Fabric API, so modded enchantments land on the right items."
    : `Couldn't load common item tags (${c.message}). Some modded enchantments may be listed under "Might apply".`;
}

/* ---------- Items ---------- */

function renderItems() {
  const filter = $("#item-filter").value.trim().toLowerCase();
  const all = [{ id: BOOK, name: "Enchanted Book" }, ...state.registry.itemList()];
  const shown = all.filter((i) => !filter || i.name.toLowerCase().includes(filter) || i.id.includes(filter));
  $("#item-count").textContent = `${all.length} items`;
  $("#item-list").innerHTML = shown.length
    ? shown.map((i) => {
        const ns = i.id.includes(":") ? i.id.split(":")[0] : "";
        return `<button class="item" type="button" role="option" data-item="${esc(i.id)}" aria-selected="${i.id === state.item}" title="${esc(i.id)}">${esc(i.name)}${ns && ns !== "minecraft" ? `<span class="ns">${esc(ns)}</span>` : ""}</button>`;
      }).join("")
    : `<p class="placeholder">No items match “${esc(filter)}”.</p>`;
}

function selectItem(id) {
  if (id === state.item) return;
  state.item = id;
  state.picks.clear();
  store.set("item", id);
  renderItems();
  renderEnchantments();
  calculate();
}

/* ---------- Enchantments ---------- */

function blockerOf(id) {
  for (const other of state.picks.keys()) {
    if (other !== id && state.registry.conflictsWith(id, other)) return other;
  }
  return null;
}

function enchRow(e) {
  const level = state.picks.get(e.id) ?? 0;
  const blocker = level ? null : blockerOf(e.id);
  const blockerName = blocker ? state.registry.enchantments.get(blocker).name : "";
  const sub = blocker
    ? `Conflicts with ${esc(blockerName)}`
    : `Book cost ×${bookMultiplier(e.cost)} per level${e.max > 1 ? ` · max ${roman(e.max)}` : ""}`;
  const source = e.source === "Minecraft" ? "" : `<span class="badge">${esc(e.source)}</span>`;
  let levels;
  if (e.max <= 10) {
    levels = Array.from({ length: e.max }, (_, i) => i + 1)
      .map((l) => `<button class="lvl" type="button" data-ench="${esc(e.id)}" data-level="${l}" aria-pressed="${level === l}" ${blocker ? "disabled" : ""} aria-label="${esc(e.name)} ${roman(l)}">${roman(l)}</button>`)
      .join("");
  } else {
    levels = `<input class="lvl-input" type="number" min="0" max="${e.max}" value="${level || ""}" placeholder="0–${e.max}" data-ench-input="${esc(e.id)}" ${blocker ? "disabled" : ""} aria-label="${esc(e.name)} level">`;
  }
  return `<div class="ench ${level ? "on" : ""} ${blocker ? "blocked" : ""}">
    <button class="ench-name" type="button" data-toggle="${esc(e.id)}" ${blocker ? "disabled" : ""}>
      <strong>${esc(e.name)}</strong>${source}
      <span class="ench-sub">${sub}</span>
    </button>
    <div class="levels">${levels}</div>
  </div>`;
}

function renderEnchantments() {
  const list = $("#ench-list");
  if (!state.item) {
    $("#ench-title").textContent = "Enchantments";
    list.innerHTML = `<p class="placeholder">Pick an item to see its enchantments.</p>`;
    return;
  }
  $("#ench-title").textContent = `Enchantments for ${state.registry.nameOf(state.item)}`;
  const { sure, unsure } = state.registry.enchantmentsFor(state.item);
  let html = sure.map(enchRow).join("") || `<p class="placeholder">No enchantments go on this item.</p>`;
  if (unsure.length) {
    html += `<div class="ench-group">Might apply: couldn't work out which items these go on</div>`;
    html += unsure.map(enchRow).join("");
  }
  list.innerHTML = html;
}

function setPick(id, level) {
  const e = state.registry.enchantments.get(id);
  if (!e) return;
  if (!level || state.picks.get(id) === level) state.picks.delete(id);
  else state.picks.set(id, Math.min(e.max, Math.max(1, level)));
  renderEnchantments();
  calculate();
}

/* ---------- Calculation ---------- */

const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
let jobId = 0;
let pending = null;

worker.onmessage = ({ data }) => {
  if (data.id !== jobId || !pending) return;
  renderResult(data, pending);
};

function calculate() {
  const picks = [...state.picks.entries()].map(([id, level]) => {
    const e = state.registry.enchantments.get(id);
    return { id, level, name: e.name, multiplier: bookMultiplier(e.cost) };
  });
  const box = $("#result");
  if (!state.item || !picks.length) {
    pending = null;
    box.innerHTML = `<p class="placeholder">Choose some enchantments and the cheapest anvil order shows up here.</p>`;
    return;
  }
  if (picks.length > MAX_BOOKS) {
    pending = null;
    box.innerHTML = `<p class="note">That's ${picks.length} enchantments. The calculator handles up to ${MAX_BOOKS} at once.</p>`;
    return;
  }
  const isBook = state.item === BOOK;
  if (isBook && picks.length === 1) {
    pending = null;
    box.innerHTML = `<p class="placeholder">Pick at least two enchantments to combine into one book.</p>`;
    return;
  }
  pending = { picks, isBook, itemName: state.registry.nameOf(state.item), priorWork: state.priorWork, creative: state.creative };
  box.innerHTML = `<p class="spinner">Working out the best order…</p>`;
  worker.postMessage({
    id: ++jobId,
    input: {
      item: isBook ? null : { priorWork: state.priorWork },
      books: picks.map((p) => ({ level: p.level, multiplier: p.multiplier })),
      maxStep: state.creative ? Infinity : 39,
    },
  });
}

function renderResult({ result, error }, ctx) {
  const box = $("#result");
  if (error) {
    box.innerHTML = `<p class="note">${esc(error)}</p>`;
    return;
  }
  if (!result) {
    box.innerHTML = `<p class="note">There's no order where every step stays under 40 levels, so survival would show “Too Expensive!” at some point.
      Try fewer enchantments or lower levels${ctx.priorWork ? ", use a fresh item" : ""}, or turn on creative mode.</p>`;
    return;
  }

  const label = (p) => `${esc(p.name)}${state.registry.enchantments.get(p.id)?.max > 1 || p.level > 1 ? " " + roman(p.level) : ""}`;
  const books = (node, acc = []) => {
    if (node.leaf === "book") acc.push(node.index);
    else if (!node.leaf) { books(node.left, acc); books(node.right, acc); }
    return acc;
  };
  const hasItem = (node) => node.leaf === "item" || (!node.leaf && (hasItem(node.left) || hasItem(node.right)));
  const slot = (node) => {
    const list = books(node).map((i) => label(ctx.picks[i])).join(", ");
    const work = node.work ? ` <small>· used ${node.work}×</small>` : "";
    if (hasItem(node)) {
      return `<span class="slot item-slot">${esc(ctx.itemName)}${list ? ` <small>(${list})</small>` : ""}${work}</span>`;
    }
    return `<span class="slot">Book: ${list}${work}</span>`;
  };

  const steps = toSteps(result.tree);
  const nextPenalty = 2 ** result.finalWork - 1;
  box.innerHTML = `
    <div class="stats">
      <div class="stat xp"><b>${fmt(result.total)}</b><span>total levels</span></div>
      <div class="stat"><b>${steps.length}</b><span>anvil step${steps.length === 1 ? "" : "s"}</span></div>
      <div class="stat"><b>${result.maxStepCost}</b><span>most in one step</span></div>
      <div class="stat"><b>${nextPenalty}</b><span>extra levels on next use</span></div>
    </div>
    ${result.maxStepCost >= 40 ? `<p class="note">Some steps cost 40+ levels. That only works in creative mode.</p>` : ""}
    <ol class="steps">
      ${steps.map((s) => `<li class="step">
        <div class="slots">${slot(s.left)}<span class="plus">+</span>${slot(s.right)}</div>
        <span class="cost ${s.cost >= 40 ? "too" : ""}">${s.cost} lvl${s.cost === 1 ? "" : "s"}</span>
      </li>`).join("")}
    </ol>
    <p class="books">You need ${ctx.picks.length} enchanted book${ctx.picks.length === 1 ? "" : "s"}, one per enchantment${ctx.isBook ? "" : `, plus the ${esc(ctx.itemName)}`}. Put the left one in the anvil's first slot.</p>`;
}

/* ---------- Events ---------- */

function bindEvents() {
  $("#version").addEventListener("change", (e) => {
    state.version = e.target.value;
    store.set("version", state.version);
    $("#mod-results").hidden = true;
    loadVersion();
  });
  $("#loader").addEventListener("change", (e) => {
    state.loader = e.target.value;
    store.set("loader", state.loader);
    $("#mod-results").hidden = true;
    loadVersion();
  });

  const search = $("#mod-search");
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 250);
  });
  search.addEventListener("focus", runSearch);
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape") $("#mod-results").hidden = true;
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search")) $("#mod-results").hidden = true;
  });

  $("#mod-results").addEventListener("click", (e) => {
    const b = e.target.closest("[data-add]");
    if (!b) return;
    addMod({ id: b.dataset.add, slug: b.dataset.slug, title: b.dataset.title, icon: b.dataset.icon });
    b.disabled = true;
    b.textContent = "Added";
  });
  $("#mod-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-remove]");
    if (b) removeMod(b.dataset.remove);
  });

  $("#item-filter").addEventListener("input", renderItems);
  $("#item-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-item]");
    if (b) selectItem(b.dataset.item);
  });

  $("#ench-list").addEventListener("click", (e) => {
    const lvl = e.target.closest("[data-level]");
    if (lvl) return setPick(lvl.dataset.ench, Number(lvl.dataset.level));
    const t = e.target.closest("[data-toggle]");
    if (t) {
      const id = t.dataset.toggle;
      setPick(id, state.picks.has(id) ? 0 : state.registry.enchantments.get(id).max);
    }
  });
  $("#ench-list").addEventListener("change", (e) => {
    const input = e.target.closest("[data-ench-input]");
    if (input) setPick(input.dataset.enchInput, Number(input.value) || 0);
  });

  $("#clear").addEventListener("click", () => {
    state.picks.clear();
    renderEnchantments();
    calculate();
  });
  $("#prior-work").addEventListener("change", (e) => {
    state.priorWork = Number(e.target.value);
    calculate();
  });
  $("#creative").addEventListener("change", (e) => {
    state.creative = e.target.checked;
    store.set("creative", state.creative);
    calculate();
  });
}

init().catch((err) => {
  $("#ench-list").innerHTML = `<p class="note">Couldn't start: ${esc(err.message)}</p>`;
});
