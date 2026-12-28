// Memoized semantic tree (cell-model.md § Memoized semantic tree, #lzsemtree).
// One memo slot per node folds (node value, child derived values). Editing one
// node recomputes only its ANCESTOR CHAIN — a sibling subtree's derived slot
// stays cached (incremental, glitch-free). A node edit that does not change
// the folded result MUST NOT re-run a downstream consumer (memo equality guard).
// Cost is proportional to the diff, not the document.
//
// The tree is reactive: each node's value is a `Cell` and its child list is a
// `Cell`, so a SemTree composes over the owning `Context`. Structural growth
// (inserting a brand-new child) requires `build` again (the captured child-slot
// map is fixed at build time, per the lazily-rs/lazily-kt contract); removals
// are covered by incrementality because the parent's child-list cell changes.

import { Context } from "./reactive.js";

export class SemTree {
  #ctx;
  #nodes = new Map(); // id -> node
  #root;

  constructor(ctx, rootSpec, fold) {
    this.#ctx = ctx;
    // Every node of the document, in the order they are found: a list and not a
    // recursion, because the document decides how deep it nests.
    const found = [(this.#root = { spec: rootSpec })];
    for (const node of found) {
      const { value, id, children } = node.spec;
      const kids = [];
      const specs = children?.values ?? {};
      for (const key of children?.order ?? Object.keys(specs)) {
        if (specs[key]) {
          const kid = { spec: specs[key] };
          kids.push(kid);
          found.push(kid);
        }
      }
      this.#nodes.set(id, node);
      node.value = ctx.source(value);
      node.kids = ctx.source(kids); // array of nodes (reactive membership/order)
      // The guarded derived value: subscribes to own value cell, own child-list
      // cell, and each present child's derived slot.
      node.slot = ctx.computed((c) => {
        const v = c.get(node.value);
        const kids = c.get(node.kids);
        // Compute the uncached nodes below first, children before parents and left
        // to right, so that no read nests deeper than one level. The first loop
        // finds them parents first and right to left.
        const stack = [];
        const order = [];
        for (let next = node; next; next = stack.pop()) {
          order.push(next);
          for (const kid of ctx.get(next.kids)) if (!ctx.isSet(kid.slot)) stack.push(kid);
        }
        while (order[1]) ctx.get(order.pop().slot);
        return fold(
          v,
          kids.map((kid) => c.get(kid.slot)),
        );
      });
    }
  }

  static build(ctx, rootSpec, fold) {
    return new SemTree(ctx, rootSpec, fold);
  }

  #node(id, role) {
    const node = this.#nodes.get(id);
    if (!node) {
      throw new RangeError(`SemTree ${role} not present: ${String(id)}`);
    }
    return node;
  }

  // Edit a node's value cell. Only the ancestor chain recomputes.
  setValue(id, value) {
    this.#ctx.set(this.#node(id, "node").value, value);
  }

  // Remove a child from its parent's child-list cell. The parent re-folds over
  // the remaining children (covered by incrementality).
  removeChild(parentId, childId) {
    const { kids } = this.#node(parentId, "parent");
    this.#ctx.set(
      kids,
      this.#ctx.get(kids).filter((kid) => kid.spec.id !== childId),
    );
  }

  // Reactive read of the root derived value.
  value() {
    return this.#ctx.get(this.#root.slot);
  }

  // Reactive read at a node id.
  nodeValue(id) {
    const slot = this.#nodes.get(id)?.slot;
    return slot && this.#ctx.get(slot);
  }

  // Whether a node's derived slot currently has a fresh cached value (testing).
  isCached(id) {
    const slot = this.#nodes.get(id)?.slot;
    return !!slot && this.#ctx.isSet(slot);
  }

  rootHandle() {
    return this.#root.slot;
  }

  nodeHandle(id) {
    return this.#nodes.get(id)?.slot ?? null;
  }
}
