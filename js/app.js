import { Registry, BOOK } from "./registry.js";
import {
  searchMods, searchModpacks, findFile, findModpackFile, loadPack, readModpack, describeFiles,
  loadOverride, loadLocalJar, cachedPack, pool, LOADERS,
} from "./modrinth.js";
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
  status: new Map(), // project id -> {kind, pack, count, versionNumber, message}
  searchMode: "mods", // or "packs"
  modpack: store.get("modpack", null), // {title, icon, slug, version, mcVersion, loader, mods: [...]}
  packZip: null, // the open .mrpack, kept for reading bundled jars this session
  packState: null, // {kind, done, total, packs: [], failed: [], message}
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
  state.packState = null;
  rebuild();
  state.mods.forEach((m) => loadMod(m, token));
  if (packActive()) loadModpack(token);
}

async function loadMod(mod, token = state.loadToken) {
  const set = (s) => {
    if (token !== state.loadToken) return;
    state.status.set(mod.id, s);
    renderMods();
  };
  set({ kind: "loading" });
  try {
    const file = await findFile(mod.id, state.version, state.loader);
    if (!file) {
      const loader = LOADERS.find((l) => l.id === state.loader).name;
      return set({ kind: "none", message: `No ${state.version}${state.loader === "any" ? "" : " " + loader} version` });
    }
    const pack = await loadPack(file, mod.title);
    const { count, tagChanges } = summarize(pack);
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

// What a parsed mod changes: new enchantments, and tag edits that change the rules
// (conflict groups, or which items can take which enchantments).
function summarize(pack) {
  const count = Object.keys(pack.enchantments).length;
  const tagChanges = Object.keys(pack.enchantmentTags).length +
    Object.keys(pack.itemTags).filter((t) => t.startsWith("minecraft:enchantable/")).length;
  return { count, tagChanges };
}

/* ---------- Modpacks ---------- */

const packLabel = (p) => p.mcVersion
  ? `${p.mcVersion}${p.loader === "any" ? "" : " " + (LOADERS.find((l) => l.id === p.loader)?.name ?? p.loader)}`
  : "version not detected";

// A pack with no known version (a bare mods folder) follows whatever version is selected
function packActive() {
  const p = state.modpack;
  if (!p) return false;
  if (!p.mcVersion) return true;
  return p.mcVersion === state.version && (p.loader === "any" || p.loader === state.loader);
}

/* ---------- Mods folders (CurseForge, Prism, any launcher) ---------- */

const FOLDER_LOADERS = [
  [/^neoforge/i, "neoforge"], [/^forge/i, "forge"], [/^fabric/i, "fabric"], [/^quilt/i, "quilt"],
];
const PRISM_LOADERS = {
  "net.neoforged": "neoforge", "net.minecraftforge": "forge",
  "net.fabricmc.fabric-loader": "fabric", "org.quiltmc.quilt-loader": "quilt",
};

// Reads the launcher's instance file, if the user picked the whole instance folder
async function detectInstance(files) {
  const byName = (n) => files.find((f) => f.webkitRelativePath.split("/").length === 2 && f.name === n);
  try {
    const cf = byName("minecraftinstance.json");
    if (cf) {
      const j = JSON.parse(await cf.text());
      const loaderName = j.baseModLoader?.name ?? "";
      return {
        mcVersion: j.gameVersion ?? j.baseModLoader?.minecraftVersion ?? null,
        loader: FOLDER_LOADERS.find(([re]) => re.test(loaderName))?.[1] ?? null,
        title: j.name ?? null,
      };
    }
    const prism = byName("mmc-pack.json");
    if (prism) {
      const comps = JSON.parse(await prism.text()).components ?? [];
      const mc = comps.find((c) => c.uid === "net.minecraft");
      const ld = comps.find((c) => PRISM_LOADERS[c.uid]);
      return { mcVersion: mc?.version ?? null, loader: ld ? PRISM_LOADERS[ld.uid] : null, title: null };
    }
  } catch {
    /* unreadable instance file: fall back to what the mods say */
  }
  return null;
}

async function importFolder(fileList) {
  const all = [...fileList];
  const root = all[0]?.webkitRelativePath.split("/")[0] ?? "Mods folder";
  // Picked an instance folder: use its mods/ subfolder. Picked mods/ itself: use the jars in it.
  const inMods = all.filter((f) => /(^|\/)mods\/[^/]+\.jar$/i.test(f.webkitRelativePath));
  const jars = (inMods.length ? inMods : all.filter((f) => f.webkitRelativePath.split("/").length === 2 && /\.jar$/i.test(f.name)));
  if (!jars.length) {
    state.packState = { kind: "error", message: "No mod jars found. Pick the instance folder or its mods folder." };
    return renderPack();
  }

  const parsed = [];
  const failed = [];
  let done = 0;
  state.packState = { kind: "importing", message: `Reading ${jars.length} mods from your disk…` };
  renderPack();
  await pool(jars, 6, async (file) => {
    try {
      parsed.push({ file, ...(await loadLocalJar(file)) });
    } catch (err) {
      failed.push(file.name);
    }
    done++;
    if (done % 10 === 0) {
      state.packState = { kind: "importing", message: `Reading mods… ${done} of ${jars.length}` };
      renderPack();
    }
  });

  // Version and loader: the launcher's instance file if there is one, else what most mods say
  const instance = await detectInstance(all);
  const vote = (values) => {
    const counts = new Map();
    for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  };
  let mcVersion = instance?.mcVersion ?? null;
  if (!mcVersion) {
    const guess = vote(parsed.map((p) => p.pack.meta?.mc));
    mcVersion = state.versions.includes(guess) ? guess : null;
  }
  const loader = instance?.loader ?? vote(parsed.map((p) => p.pack.meta?.loader)) ?? "any";
  if (mcVersion && !state.versions.includes(mcVersion)) {
    state.packState = {
      kind: "error",
      message: `This instance is for Minecraft ${mcVersion}. The calculator supports ${state.versions.at(-1)} and newer.`,
    };
    return renderPack();
  }

  state.packZip = null;
  state.modpack = {
    kind: "folder",
    title: instance?.title ?? (root.toLowerCase() === "mods" ? "Mods folder" : root),
    icon: "",
    slug: null,
    version: "",
    mcVersion,
    loader,
    mods: [
      ...parsed.map((p) => ({
        key: p.key,
        title: p.pack.meta?.name ?? p.file.name.replace(/\.jar$/i, ""),
        local: true,
      })),
      ...failed.map((name) => ({ key: `failed:${name}`, title: name.replace(/\.jar$/i, ""), local: true })),
    ],
  };
  store.set("modpack", state.modpack);
  if (mcVersion) {
    state.version = mcVersion;
    store.set("version", state.version);
    $("#version").value = state.version;
  }
  if (loader !== "any") {
    state.loader = loader;
    store.set("loader", state.loader);
    $("#loader").value = state.loader;
  }
  await loadVersion();
}

async function importModpack(getInfo, meta) {
  state.packState = { kind: "importing", message: "Reading the modpack…" };
  renderPack();
  try {
    const info = await getInfo();
    if (!state.versions.includes(info.mcVersion)) {
      throw new Error(`This pack is for Minecraft ${info.mcVersion}. The calculator supports ${state.versions.at(-1)} and newer.`);
    }
    state.packState = { kind: "importing", message: `Looking up ${info.mods.length} mods on Modrinth…` };
    renderPack();
    const known = await describeFiles(info.mods.map((m) => m.sha1).filter(Boolean)).catch(() => ({}));
    const fileName = (path) => path.split("/").pop().replace(/\.jar$/i, "");
    const key = `${meta.slug ?? info.name}@${info.version}`;
    const mods = [
      ...info.mods.map((m) => ({
        key: m.sha1 ?? m.path,
        title: known[m.sha1]?.title ?? fileName(m.path),
        slug: known[m.sha1]?.slug ?? null,
        file: { url: m.url, size: m.size, sha1: m.sha1 },
      })),
      ...info.overrides.map((path) => ({ key: `override:${key}:${path}`, title: fileName(path), override: path })),
    ];
    state.packZip = info.zip;
    state.modpack = {
      title: meta.title ?? info.name,
      icon: meta.icon ?? "",
      slug: meta.slug ?? null,
      version: info.version,
      mcVersion: info.mcVersion,
      loader: info.loader,
      mods,
    };
    store.set("modpack", state.modpack);
    state.version = info.mcVersion;
    state.loader = info.loader;
    store.set("version", state.version);
    store.set("loader", state.loader);
    $("#version").value = state.version;
    $("#loader").value = state.loader;
    $("#mod-results").hidden = true;
    await loadVersion();
  } catch (err) {
    const message = err.message === "Not a zip file"
      ? "That file isn't a modpack. Export your pack as a Modrinth .mrpack file and try again."
      : err.message || "Couldn't read that modpack";
    state.packState = { kind: "error", message };
    renderPack();
  }
}

async function loadModpack(token) {
  const pack = state.modpack;
  const ps = { kind: "loading", done: 0, total: pack.mods.length, packs: [], failed: [] };
  state.packState = ps;
  renderPack();
  let lastRender = 0;
  await pool(pack.mods, 8, async (mod) => {
    try {
      const parsed = mod.override
        ? await loadOverride(state.packZip, mod.override, mod.key, mod.title)
        : mod.local ? await cachedPack(mod.key, mod.title)
        : mod.file?.url ? await loadPack(mod.file, mod.title) : null;
      if (!parsed) {
        const why = mod.key.startsWith("failed:") ? "not a readable jar"
          : mod.local ? "open the folder again to read it"
          : mod.override ? "bundled in the pack: import it again to read it"
          : "no download link";
        ps.failed.push({ title: mod.title, why });
      }
      else ps.packs.push({ mod, pack: parsed, ...summarize(parsed) });
    } catch (err) {
      ps.failed.push({ title: mod.title, why: err.message });
    }
    ps.done++;
    if (token === state.loadToken && performance.now() - lastRender > 150) {
      lastRender = performance.now();
      renderPack();
    }
  });
  if (token !== state.loadToken) return;
  ps.kind = "ready";
  rebuild();
}

function removeModpack() {
  state.modpack = null;
  state.packZip = null;
  state.packState = null;
  store.set("modpack", null);
  rebuild();
}

function renderPack() {
  const box = $("#pack-box");
  const p = state.modpack;
  const ps = state.packState;
  // Importing a new pack, or an import that failed: show just that message
  if (!p || ps?.kind === "importing" || ps?.kind === "error") {
    box.innerHTML = ps?.message
      ? `<div class="pack"><div class="pack-body"><p class="${ps.kind === "error" ? "mod-meta bad" : "mod-meta"}">${esc(ps.message)}</p></div></div>`
      : "";
    return;
  }
  const head = `<div class="mod">
      ${p.icon ? `<img class="mod-icon" src="${esc(p.icon)}" alt="" loading="lazy">` : `<span class="mod-icon"></span>`}
      <div style="min-width:0">
        <div class="mod-name">${p.slug ? `<a href="https://modrinth.com/modpack/${esc(p.slug)}" target="_blank" rel="noopener">${esc(p.title)}</a>` : esc(p.title)}</div>
        <div class="mod-meta">${p.kind === "folder" ? "Mods folder" : "Modpack"} · ${esc(packLabel(p))} · ${p.mods.length} mods</div>
      </div>
      <button class="btn ghost" type="button" data-remove-pack aria-label="Remove ${esc(p.title)}">Remove</button>
    </div>`;
  let body;
  if (!packActive()) {
    body = `<p>This pack is for ${esc(packLabel(p))}.</p>
      <button class="btn" type="button" data-switch-pack>Switch to ${esc(packLabel(p))}</button>`;
  } else if (!ps || ps.kind === "loading" || ps.kind === "importing") {
    const done = ps?.done ?? 0;
    const total = ps?.total ?? p.mods.length;
    body = `<p class="mod-meta">Reading mods… ${done} of ${total}</p>
      <div class="progress"><span style="width:${total ? Math.round((done / total) * 100) : 0}%"></span></div>`;
  } else {
    const changed = ps.packs.filter((x) => x.count || x.tagChanges).sort((a, b) => b.count - a.count || a.mod.title.localeCompare(b.mod.title));
    const enchants = changed.reduce((s, x) => s + x.count, 0);
    const what = (x) => [
      x.count ? `${x.count} enchantment${x.count === 1 ? "" : "s"}` : "",
      x.tagChanges ? "changes which items or enchantments combine" : "",
    ].filter(Boolean).join(", ");
    body = `<p class="mod-meta ok">${enchants} modded enchantment${enchants === 1 ? "" : "s"} from ${changed.length} mod${changed.length === 1 ? "" : "s"}</p>
      ${changed.length ? `<details><summary>Mods that affect enchanting</summary><ul>
        ${changed.map((x) => `<li><b>${esc(x.mod.title)}</b>: ${what(x)}</li>`).join("")}
      </ul></details>` : ""}
      ${ps.failed.length ? `<details><summary>${ps.failed.length} mod${ps.failed.length === 1 ? "" : "s"} couldn't be read</summary><ul>
        ${ps.failed.map((f) => `<li><b>${esc(f.title)}</b>: ${esc(f.why)}</li>`).join("")}
      </ul></details>` : ""}`;
  }
  box.innerHTML = `<div class="pack">${head}<div class="pack-body">${body}</div></div>`;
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
  if (packActive() && state.packState?.kind === "ready") {
    for (const x of state.packState.packs) packs.push(x.pack);
  }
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
  renderPack();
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
  const packs = state.searchMode === "packs";
  const request = packs
    ? searchModpacks(query, state.versions, searchAbort.signal)
    : searchMods(query || "enchant", state.version, state.loader, searchAbort.signal);
  request
    .then((hits) => {
      if (!hits.length) {
        box.innerHTML = `<div class="empty">${packs ? "No 1.21+ modpacks found." : `No mods found for ${esc(state.version)}.`}</div>`;
        return;
      }
      if (packs) {
        box.innerHTML = hits.map((h) => `<div class="result">
          ${h.icon_url ? `<img class="mod-icon" src="${esc(h.icon_url)}" alt="" loading="lazy">` : `<span class="mod-icon"></span>`}
          <div style="min-width:0">
            <div class="mod-name">${esc(h.title)}</div>
            <div class="mod-meta">by ${esc(h.author)} · ${fmt(h.downloads)} downloads</div>
          </div>
          <button class="btn" type="button" data-import="${esc(h.project_id)}" data-slug="${esc(h.slug)}"
            data-title="${esc(h.title)}" data-icon="${esc(h.icon_url ?? "")}">Import</button>
        </div>`).join("");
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
    if (s.kind === "loading") meta = `<div class="mod-meta">Reading mod file…</div>`;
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
  const groups = [
    { id: BOOK, name: "Enchanted Book", members: [{ id: BOOK, name: "Enchanted Book" }] },
    ...state.registry.itemGroups(),
  ];
  const matches = (g) =>
    !filter || g.name.toLowerCase().includes(filter) ||
    g.members.some((m) => m.name.toLowerCase().includes(filter) || m.id.includes(filter));
  const shown = groups.filter(matches);
  const total = groups.reduce((s, g) => s + g.members.length, 0) - 1;
  $("#item-count").textContent = `${groups.length - 1} kinds · ${total} items`;
  $("#item-list").innerHTML = shown.length
    ? shown.map((g) => {
        const spaces = [...new Set(g.members.map((m) => m.id.split(":")[0]))];
        const ns = spaces.length === 1 && spaces[0] !== "minecraft" && g.id !== BOOK ? spaces[0] : "";
        const many = g.members.length > 1;
        const tip = many ? `Any of: ${g.members.map((m) => m.name).join(", ")}` : g.id;
        const selected = g.members.some((m) => m.id === state.item);
        return `<button class="item" type="button" role="option" data-item="${esc(g.id)}" aria-selected="${selected}" title="${esc(tip)}">${esc(g.name)}${many ? `<span class="ns">×${g.members.length}</span>` : ""}${ns ? `<span class="ns">${esc(ns)}</span>` : ""}</button>`;
      }).join("")
    : `<p class="placeholder">No items match “${esc(filter)}”.</p>`;
}

function selectItem(id) {
  if (id === state.item) return;
  // Clicking the group that's already picked (via another member) shouldn't reset choices
  if (id !== BOOK && state.registry.groupOf(id)?.members.some((m) => m.id === state.item)) return;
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
  // The description shows as a tooltip on hover/focus, and inline on touch screens
  const desc = e.desc ? `<span class="ench-desc">${esc(e.desc)}</span>` : "";
  return `<div class="ench ${level ? "on" : ""} ${blocker ? "blocked" : ""}"${e.desc ? ` data-desc="${esc(e.desc)}"` : ""}>
    <button class="ench-name" type="button" data-toggle="${esc(e.id)}" ${blocker ? "disabled" : ""}>
      <strong>${esc(e.name)}</strong>${source}
      <span class="ench-sub">${sub}</span>
      ${desc}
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
  $("#ench-title").textContent = `Enchantments for ${state.registry.labelOf(state.item)}`;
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
  pending = { picks, isBook, itemName: state.registry.labelOf(state.item), priorWork: state.priorWork, creative: state.creative };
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

  document.querySelectorAll(".seg [data-mode]").forEach((b) => b.addEventListener("click", () => {
    state.searchMode = b.dataset.mode;
    document.querySelectorAll(".seg [data-mode]").forEach((x) => x.setAttribute("aria-pressed", x === b));
    const packs = state.searchMode === "packs";
    search.placeholder = packs ? "Search Modrinth modpacks…" : "Search Modrinth mods…";
    $("#upload-row").hidden = !packs;
    search.focus();
  }));
  $("#pack-file").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (file) importModpack(() => readModpack(file), {});
  });
  $("#pack-folder").addEventListener("change", (e) => {
    const files = e.target.files;
    if (files.length) importFolder(files).finally(() => { e.target.value = ""; });
  });
  $("#pack-box").addEventListener("click", (e) => {
    if (e.target.closest("[data-remove-pack]")) removeModpack();
    if (e.target.closest("[data-switch-pack]")) {
      state.version = state.modpack.mcVersion;
      if (state.modpack.loader !== "any") state.loader = state.modpack.loader;
      store.set("version", state.version);
      store.set("loader", state.loader);
      $("#version").value = state.version;
      $("#loader").value = state.loader;
      loadVersion();
    }
  });

  $("#mod-results").addEventListener("click", (e) => {
    const imp = e.target.closest("[data-import]");
    if (imp) {
      const meta = { slug: imp.dataset.slug, title: imp.dataset.title, icon: imp.dataset.icon };
      $("#mod-results").hidden = true;
      importModpack(async () => {
        const file = await findModpackFile(imp.dataset.import, state.versions);
        if (!file) throw new Error(`${meta.title} has no version for Minecraft 1.21 or newer.`);
        const info = await readModpack(file);
        return { ...info, version: info.version || file.versionNumber };
      }, meta);
      return;
    }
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
