# Enchant Calculator

Finds the cheapest anvil order for Minecraft Java Edition enchantments, for vanilla and for
enchantments added by mods on [Modrinth](https://modrinth.com). Live at **https://enchant.ruisu.org**.

- Supports Minecraft **1.21 and newer** (1.21 → 26.x). From 1.21 on, enchantments are plain
  data files inside mods, so the site can read any mod's enchantments, max levels, anvil costs,
  allowed items and conflicts straight from its jar.
- Everything runs in the browser: mods are downloaded from Modrinth's CDN and unzipped locally.
  Nothing is uploaded and there is no server.
- The optimizer is exact. It tries every combining order (dynamic programming over subsets), so
  the answer is the true minimum total level cost, with every step under 40 levels unless
  creative mode is on.

## How it works

| File | What it does |
| --- | --- |
| `js/optimizer.js` | The anvil cost model and the exact search |
| `js/registry.js` | Merges vanilla and mod data, resolves item and enchantment tags, works out conflicts |
| `js/modrinth.js` | Modrinth search, finding the right file for a version and loader, reading jars (including nested jars) |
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
