# Enchant Calculator

Finds the cheapest anvil order for Minecraft Java Edition enchantments, for vanilla and for
enchantments added by mods on [Modrinth](https://modrinth.com). Live at **https://enchant.ruisu.org**.

- Supports Minecraft **1.21 and newer** (1.21 → 26.x). From 1.21 on, enchantments are plain
  data files inside mods, so the site can read any mod's enchantments, max levels, anvil costs,
  allowed items and conflicts straight from its jar.
- **Modpacks:** search Modrinth modpacks or upload a `.mrpack` file. The calculator switches to
  the pack's Minecraft version and loader and reads every mod at the exact version the pack
  pins, including jars bundled in the pack's overrides folder.
- **Mods folders:** open an instance folder or `mods` folder from any launcher (CurseForge,
  Prism, MultiMC, a server). The jars are read locally and never uploaded. The version and
  loader come from CurseForge's `minecraftinstance.json` or Prism's `mmc-pack.json`, or are
  guessed from the mods themselves. This is how CurseForge packs are supported, since
  CurseForge's API needs a private key.
- Everything runs in the browser and nothing is uploaded; there is no server. Jars over 4 MB
  are read with HTTP range requests, so only the enchantment, tag and language files inside
  them are downloaded. A 300-mod pack imports in about 20 seconds, and parsed mods are
  cached in IndexedDB, so reopening it is instant.
- The optimizer is exact. It tries every combining order (dynamic programming over subsets), so
  the answer is the true minimum total level cost, with every step under 40 levels unless
  creative mode is on.

## How it works

| File | What it does |
| --- | --- |
| `js/optimizer.js` | The anvil cost model and the exact search |
| `js/registry.js` | Merges vanilla and mod data, resolves item and enchantment tags, works out conflicts |
| `js/modrinth.js` | Modrinth search, finding the right file for a version and loader, reading jars (including nested jars), modpack import |
| `js/zip.js` | Zip reader that fetches only the bytes it needs (range requests, built-in deflate) |
| `js/cache.js` | IndexedDB cache of parsed mods |
| `js/app.js` | The page |
| `data/vanilla/*.json` | Vanilla enchantments, tags and names per version, generated from [mcmeta](https://github.com/misode/mcmeta) |

Mods that reference common `c:` item tags get them from Fabric API automatically. Those tags are
defined by the loader, not the mod.

## Development

Needs Node.js 18+. There are no dependencies.

```sh
node scripts/serve.mjs          # http://localhost:5173
node scripts/test-optimizer.mjs # checks the optimizer against brute force
node scripts/build-vanilla.mjs  # refresh data/ when a new Minecraft version comes out
```

When a new Minecraft release comes out, run `build-vanilla.mjs` and commit the new `data/` files.
