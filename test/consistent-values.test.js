// A computed never keeps a value that its current inputs do not give, in every
// context, read on demand and through an effect.
import assert from "node:assert/strict";
import test from "node:test";

import { AsyncContext } from "../src/reactive-async.js";
import { Context } from "../src/reactive.js";
import { ThreadSafeContext } from "../src/thread-safe.js";

const settled = () => new Promise((resolve) => setImmediate(resolve));

// One face for the contexts. A body gets `use`, which reads a handle and tracks it.
function sync(ctx, isEager) {
  let made = 0;
  return {
    ctx,
    computed: (body) => {
      const computed = ctx.computed((c) => body((h) => c.get(h)));
      return isEager(++made) ? computed.eager() : computed;
    },
    effect: (body) => ctx.effect((c) => void body((h) => c.get(h))),
    read: (h) => ctx.get(h),
  };
}

const contexts = {
  Context: () => sync(new Context(), () => false),
  "Context, eager": () => sync(new Context(), () => true),
  "Context, every other computed eager": () => sync(new Context(), (n) => n % 2 === 0),
  ThreadSafeContext: () => sync(new ThreadSafeContext(), () => false),
  "ThreadSafeContext, eager": () => sync(new ThreadSafeContext(), () => true),
  AsyncContext: () => {
    const ctx = new AsyncContext();
    const use = (c) => (h) => (h.isSource ? c.get(h.handle) : c.getAsync(h.handle));
    return {
      ctx: {
        source: (value) => ({ isSource: true, handle: ctx.source(value) }),
        set: (h, value) => ctx.set(h.handle, value),
        batch: (run) => ctx.batch(run),
      },
      isAsync: true,
      computed: (body) => ({ handle: ctx.computedAsync((c) => body(use(c))) }),
      effect: (body) =>
        ctx.effectAsync(async (c) => {
          await body(use(c));
          return null;
        }),
      read: (h) => ctx.getAsync(h.handle),
    };
  },
};

function random(seed) {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 8) % below;
  };
}

// Combine what `deps` give. The async context awaits each read in turn.
const fold = (g, deps, use, combine) => {
  if (!g.isAsync) return combine(deps.map(use));
  return (async () => {
    const values = [];
    for (const dep of deps) values.push(await use(dep));
    return combine(values);
  })();
};

for (const [name, create] of Object.entries(contexts)) {
  for (const withEffect of [false, true]) {
    const how = withEffect ? "through an effect" : "on demand";

    test(`${name}: a dependency refreshed by another one still counts, ${how}`, async () => {
      const g = create();
      const s = g.ctx.source(0);
      const parity = g.computed((use) => fold(g, [s], use, ([a]) => a % 2));
      const sum = g.computed((use) => fold(g, [parity, s], use, ([a, b]) => (a + b) % 2));
      const both = g.computed((use) => fold(g, [sum, parity], use, (values) => values.join()));
      let seen;
      if (withEffect) g.effect((use) => fold(g, [both], use, ([value]) => (seen = value)));
      await settled();
      assert.equal(withEffect ? seen : await g.read(both), "0,0");
      g.ctx.set(s, 3);
      await settled();
      assert.equal(withEffect ? seen : await g.read(both), "0,1");
    });

    test(`${name}: random graphs agree with a plain recomputation, ${how}`, async () => {
      for (let seed = 1; seed <= 2000; seed++) {
        const next = random(seed * 7919);
        const g = create();
        const values = Array.from({ length: 1 + next(3) }, () => next(4));
        const sources = values.map((value) => g.ctx.source(value));
        const nodes = [...sources];
        const specs = [];
        for (let count = 3 + next(6); count > 0; count--) {
          const deps = Array.from({ length: 1 + next(3) }, () => next(nodes.length));
          const spec = { deps, modulus: 2 + next(2), add: next(3) };
          const combine = (inputs) =>
            inputs.reduce((a, b, i) => a + b * (i + 1), spec.add) % spec.modulus;
          spec.combine = combine;
          specs.push(spec);
          nodes.push(
            g.computed((use) =>
              fold(
                g,
                deps.map((dep) => nodes[dep]),
                use,
                combine,
              ),
            ),
          );
        }
        const expected = () => {
          const all = [...values];
          for (const { deps, combine } of specs) all.push(combine(deps.map((dep) => all[dep])));
          return all;
        };
        let seen;
        if (withEffect) {
          g.effect((use) => fold(g, [nodes.at(-1)], use, ([value]) => (seen = value)));
          await settled();
        }
        for (let step = 0; step < 8; step++) {
          const write = () => {
            const at = next(values.length);
            values[at] = next(6);
            g.ctx.set(sources[at], values[at]);
          };
          if (next(4) === 0) g.ctx.batch(() => [write(), write()]);
          else write();
          const want = expected();
          if (withEffect) {
            if (g.isAsync) await settled();
            assert.equal(seen, want.at(-1), `seed ${seed}, step ${step}, effect`);
          }
          for (let reads = next(3); reads > 0; reads--) {
            const at = values.length + next(specs.length);
            assert.equal(
              await g.read(nodes[at]),
              want[at],
              `seed ${seed}, step ${step}, node ${at}`,
            );
          }
        }
      }
    });
  }

  test(`${name}: a first read that is not tracked still registers the reads below it`, async () => {
    const g = create();
    const s = g.ctx.source(1);
    const double = g.computed((use) => fold(g, [s], use, ([a]) => a * 2));
    assert.equal(await g.read(double), 2);
    g.ctx.set(s, 5);
    assert.equal(await g.read(double), 10);

    // The first read happens inside another computed, through the context.
    const inner = g.computed((use) => fold(g, [s], use, ([a]) => a + 1));
    const outer = g.computed(() => g.read(inner));
    assert.equal(await g.read(outer), 6);
    g.ctx.set(s, 7);
    assert.equal(await g.read(inner), 8);
    assert.equal(await g.read(outer), 6);
  });
}

test("untracked() suppresses only the edge of the computed that uses it", () => {
  const ctx = new Context();
  const s = ctx.source(1);
  const inner = ctx.computed((c) => c.get(s) + 1);
  const outer = ctx.computed((c) => c.untracked().get(inner));
  assert.equal(ctx.get(outer), 2);
  ctx.set(s, 4);
  assert.equal(ctx.get(inner), 5);
  assert.equal(ctx.get(outer), 2);
});
