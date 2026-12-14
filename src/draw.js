// Uniform single-cycle assignment (pure) — see plan-impl.md §5.3

/**
 * Uniformly random permutation (Fisher–Yates) of a copy of `items`.
 * @template T
 * @param {readonly T[]} items
 * @param {(maxExclusive:number)=>number} randomInt
 * @returns {T[]}
 */
export function shuffle(items, randomInt) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1); // 0 <= j <= i
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Seat everyone in a uniformly random circle, then each person gives to the
 * next one. Every n-cycle comes from exactly n rotations of the seating, so
 * all (n-1)! cycles are equally likely.
 * @param {readonly string[]} ids  length >= 2
 * @param {(maxExclusive:number)=>number} randomInt
 * @returns {Map<string,string>} giver id -> receiver id
 */
export function assign(ids, randomInt) {
  if (ids.length < 2) throw new RangeError('need at least 2 ids');
  const a = shuffle(ids, randomInt);
  return new Map(a.map((id, k) => [id, a[(k + 1) % a.length]]));
}
