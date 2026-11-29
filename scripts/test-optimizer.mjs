// Checks the optimizer against a brute-force search over every combining tree.
// Run with: node scripts/test-optimizer.mjs
import { optimize, toSteps } from "../js/optimizer.js";

const penalty = (n) => 2 ** n - 1;

// Every way to combine a list of nodes, respecting "item stays on the left".
function brute(nodes, maxStep) {
  if (nodes.length === 1) return nodes[0].total;
  let best = Infinity;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = 0; j < nodes.length; j++) {
      if (i === j) continue;
      const a = nodes[i], b = nodes[j];
      if (b.isItem) continue; // the item can never be the sacrifice
      const step = b.value + penalty(a.work) + penalty(b.work);
      if (step > maxStep) continue;
      const merged = {
        isItem: a.isItem,
        value: a.value + b.value,
        work: Math.max(a.work, b.work) + 1,
        total: a.total + b.total + step,
      };
      const rest = nodes.filter((_, k) => k !== i && k !== j);
      best = Math.min(best, brute([...rest, merged], maxStep));
    }
  }
  return best;
}

let seed = 7;
const rand = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);

let checked = 0;
for (let trial = 0; trial < 300; trial++) {
  const n = 1 + rand(5);
  const books = Array.from({ length: n }, () => ({ level: 1 + rand(5), multiplier: 1 + rand(4) }));
  const hasItem = rand(4) !== 0;
  const item = hasItem ? { priorWork: rand(3) } : null;
  const maxStep = rand(3) === 0 ? Infinity : 39;
  if (!hasItem && n === 1) continue;

  const nodes = books.map((b) => ({ isItem: false, value: b.level * b.multiplier, work: 0, total: 0 }));
  if (item) nodes.push({ isItem: true, value: 0, work: item.priorWork, total: 0 });
  const expected = brute(nodes, maxStep);
  const got = optimize({ item, books, maxStep });
  const gotTotal = got ? got.total : Infinity;
  if (gotTotal !== expected) {
    console.error("MISMATCH", JSON.stringify({ item, books, maxStep, expected, gotTotal }));
    process.exit(1);
  }
  if (got) {
    // The steps must add up to the total and each must respect the limit.
    const sum = toSteps(got.tree).reduce((s, st) => s + st.cost, 0);
    if (sum !== got.total || got.maxStepCost > maxStep) {
      console.error("BAD STEPS", JSON.stringify({ item, books, sum, got }));
      process.exit(1);
    }
  }
  checked++;
}

// Known case: a fresh diamond sword with Sharpness V, Looting III, Unbreaking III,
// Mending, Sweeping Edge III, Fire Aspect II, Knockback II (vanilla multipliers).
const sword = optimize({
  item: { priorWork: 0 },
  books: [
    { level: 5, multiplier: 1 }, // sharpness
    { level: 3, multiplier: 2 }, // looting
    { level: 3, multiplier: 1 }, // unbreaking
    { level: 1, multiplier: 2 }, // mending
    { level: 3, multiplier: 2 }, // sweeping edge
    { level: 2, multiplier: 2 }, // fire aspect
    { level: 2, multiplier: 1 }, // knockback
  ],
});
console.log(`sword: ${sword.total} levels, ${toSteps(sword.tree).length} steps, max step ${sword.maxStepCost}`);

// Speed check with the maximum book count
const t0 = performance.now();
optimize({
  item: { priorWork: 0 },
  books: Array.from({ length: 13 }, (_, i) => ({ level: 1 + (i % 5), multiplier: 1 + (i % 4) })),
  maxStep: Infinity,
});
console.log(`13 books: ${(performance.now() - t0).toFixed(0)} ms`);
console.log(`ok: ${checked} random cases match brute force`);
