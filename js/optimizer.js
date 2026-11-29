// Finds the cheapest order to combine enchanted books onto an item in a Java Edition anvil.
//
// Anvil rules used (Java Edition, 1.21+):
//   step cost = sum over the sacrifice's enchantments of (level x book multiplier)
//             + prior work penalty of the left input + prior work penalty of the right input
//   prior work penalty = 2^n - 1, where n is how many anvil uses the input has had
//   the result's n = max(n_left, n_right) + 1
//   book multiplier = max(1, floor(anvil_cost / 2)) since every sacrifice here is a book
//   a step costing 40 levels or more is "Too Expensive!" in survival
//
// The search is exact: dynamic programming over every subset of inputs and every prior
// work count, so it always returns the true minimum total level cost.

export const MAX_BOOKS = 13;

const penalty = (n) => (1 << n) - 1;

/**
 * @param {object} input
 * @param {{priorWork:number}|null} input.item  the item being enchanted (null = just combine books)
 * @param {{level:number, multiplier:number}[]} input.books  one book per enchantment
 * @param {number} [input.maxStep=39]  most levels a single step may cost (Infinity for creative)
 * @returns {{total:number, finalWork:number, maxStepCost:number, tree:object}|null}
 */
export function optimize({ item, books, maxStep = 39 }) {
  const n = books.length;
  if (n === 0) return null;
  if (n > MAX_BOOKS) throw new Error(`At most ${MAX_BOOKS} enchantments at once`);
  if (!item && n === 1) {
    return { total: 0, finalWork: 0, maxStepCost: 0, tree: { leaf: "book", index: 0, work: 0 } };
  }

  const itemBit = item ? 1 << n : 0;
  const bookMask = (1 << n) - 1;
  const full = bookMask | itemBit;
  const size = full + 1;
  const P = n + 2 + (item ? item.priorWork : 0); // prior work counts tracked per subset

  const value = new Float64Array(1 << n);
  for (let m = 1; m <= bookMask; m++) {
    const low = m & -m;
    const i = 31 - Math.clz32(low);
    value[m] = value[m ^ low] + books[i].level * books[i].multiplier;
  }

  const cost = new Float64Array(size * P).fill(Infinity);
  const fromA = new Int32Array(size * P);
  const fromPA = new Int8Array(size * P);
  const fromPB = new Int8Array(size * P);

  for (let i = 0; i < n; i++) cost[(1 << i) * P] = 0;
  if (item) cost[itemBit * P + item.priorWork] = 0;

  const relax = (mask, A, B) => {
    const vB = value[B];
    for (let pa = 0; pa < P; pa++) {
      const cA = cost[A * P + pa];
      if (cA === Infinity) continue;
      for (let pb = 0; pb < P; pb++) {
        const cB = cost[B * P + pb];
        if (cB === Infinity) continue;
        const step = vB + penalty(pa) + penalty(pb);
        if (step > maxStep) continue;
        const pr = Math.max(pa, pb) + 1;
        if (pr >= P) continue;
        const t = cA + cB + step;
        const k = mask * P + pr;
        if (t < cost[k]) {
          cost[k] = t;
          fromA[k] = A;
          fromPA[k] = pa;
          fromPB[k] = pb;
        }
      }
    }
  };

  for (let mask = 1; mask <= full; mask++) {
    if ((mask & (mask - 1)) === 0) continue; // single input: a leaf
    if (mask & itemBit) {
      // The item always sits in the left slot; the right slot is a (combined) book.
      const part = mask & bookMask;
      for (let s = (part - 1) & part; ; s = (s - 1) & part) {
        relax(mask, s | itemBit, part ^ s);
        if (s === 0) break;
      }
    } else {
      // Two books: either can go on the left.
      for (let A = (mask - 1) & mask; A > 0; A = (A - 1) & mask) relax(mask, A, mask ^ A);
    }
  }

  let best = -1;
  for (let p = 0; p < P; p++) {
    const c = cost[full * P + p];
    if (c !== Infinity && (best < 0 || c < cost[full * P + best])) best = p;
  }
  if (best < 0) return null;

  let maxStepCost = 0;
  const build = (mask, p) => {
    if ((mask & (mask - 1)) === 0) {
      return mask === itemBit
        ? { leaf: "item", work: p }
        : { leaf: "book", index: 31 - Math.clz32(mask), work: 0 };
    }
    const k = mask * P + p;
    const A = fromA[k];
    const B = mask ^ A;
    const pa = fromPA[k];
    const pb = fromPB[k];
    const stepCost = value[B] + penalty(pa) + penalty(pb);
    maxStepCost = Math.max(maxStepCost, stepCost);
    return { left: build(A, pa), right: build(B, pb), cost: stepCost, work: p, mask };
  };

  const tree = build(full, best);
  return { total: cost[full * P + best], finalWork: best, maxStepCost, tree };
}

/** Flattens a result tree into the steps a player does, in a valid order. */
export function toSteps(tree) {
  const steps = [];
  const walk = (node) => {
    if (node.leaf) return node;
    walk(node.left);
    walk(node.right);
    steps.push(node);
    return node;
  };
  walk(tree);
  return steps;
}

/** Book multiplier from an enchantment's anvil_cost. */
export const bookMultiplier = (anvilCost) => Math.max(1, Math.floor(anvilCost / 2));
