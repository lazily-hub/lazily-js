// The walk under every structural equality in this library. The values come from
// peers and documents, which decide how deeply they nest, so the containers
// still to compare are on an explicit stack.

// A value nested this far may contain itself. From here on, remember the pairs
// already compared, so that the walk ends.
const REMEMBER_AFTER = 10_000;

/**
 * Whether `a` and `b` are equal, where `step(a, b, pending)` compares one level:
 * it returns `false` for a difference and pushes the pairs of nested values that
 * have to be equal too onto `pending`, first one side and then the other.
 */
export function structuralWalk(a, b, step) {
  const pending = [];
  let steps = 0;
  let seen = null;
  for (;;) {
    if (!step(a, b, pending)) return false;
    do {
      if (pending.length === 0) return true;
      b = pending.pop();
      a = pending.pop();
    } while (++steps > REMEMBER_AFTER && alreadyCompared((seen ??= new Map()), a, b));
  }
}

function alreadyCompared(seen, a, b) {
  if (a === null || typeof a !== "object") return false;
  const others = seen.get(a);
  if (others === undefined) {
    seen.set(a, new Set([b]));
    return false;
  }
  if (others.has(b)) return true;
  others.add(b);
  return false;
}
