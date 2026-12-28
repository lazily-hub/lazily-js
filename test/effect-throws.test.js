// What an effect throws leaves the write that ran it. After that every effect
// still runs for later writes: the one that was stopped by a computed or by its
// own cleanup, and the ones that waited behind it.
import assert from "node:assert/strict";
import test from "node:test";

import { AsyncContext } from "../src/reactive-async.js";
import { Context } from "../src/reactive.js";
import { ThreadSafeContext } from "../src/thread-safe.js";

const contexts = { Context, ThreadSafeContext };

// The source, or an error when it is negative.
const checked = (ctx, s) =>
  ctx.computed((c) => {
    if (c.get(s) < 0) throw new Error("computed");
    return c.get(s);
  });

// Whether `run` throws. Only the errors of this file are expected.
const fails = (run) => {
  try {
    run();
  } catch (error) {
    assert.match(error.message, /^(computed|cleanup|effect)$/);
    return true;
  }
  return false;
};

for (const [name, Cx] of Object.entries(contexts)) {
  test(`${name}: an effect runs again after a computed it reads threw`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const value = checked(ctx, s);
    const next = ctx.computed((c) => c.get(value) + 1);
    const direct = [];
    const through = [];
    ctx.effect((c) => void direct.push(c.get(value)));
    ctx.effect((c) => void through.push(c.get(next)));

    assert.throws(() => ctx.set(s, -1), /computed/);
    assert.equal(ctx.isSet(value), false);
    assert.equal(ctx.isSet(next), false);
    assert.throws(() => ctx.set(s, -2), /computed/);
    ctx.set(s, 5);
    ctx.set(s, 6);
    assert.deepEqual(direct, [0, 5, 6]);
    assert.deepEqual(through, [1, 6, 7]);
  });

  test(`${name}: a computed that recovers to its old value runs a stopped effect once`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const value = checked(ctx, s);
    const seen = [];
    ctx.effect((c) => void seen.push(c.get(value)));
    assert.throws(() => ctx.set(s, -1), /computed/);
    ctx.set(s, 0);
    assert.deepEqual(seen, [0, 0]);
    ctx.set(s, 1);
    assert.deepEqual(seen, [0, 0, 1]);
  });

  test(`${name}: an effect whose first run a computed stopped`, () => {
    const ctx = new Cx();
    const s = ctx.source(-1);
    const value = checked(ctx, s);
    const seen = [];
    assert.throws(() => ctx.effect((c) => void seen.push(c.get(value))), /computed/);
    assert.throws(() => ctx.set(s, -2), /computed/);
    ctx.set(s, 5);
    ctx.set(s, 6);
    assert.deepEqual(seen, [5, 6]);
  });

  test(`${name}: a dependency behind the one that threw still reaches the effect`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const t = ctx.source(0);
    const value = checked(ctx, s);
    const twice = ctx.computed((c) => c.get(t) * 2);
    const more = ctx.computed((c) => c.get(twice) + 1);
    const both = ctx.computed((c) => c.get(value) + c.get(more));
    let direct = 0;
    let through = 0;
    ctx.effect((c) => {
      direct++;
      c.get(value);
      c.get(more);
    });
    ctx.effect((c) => {
      through++;
      c.get(both);
    });
    const write = () =>
      ctx.batch(() => {
        ctx.set(s, -1);
        ctx.set(t, 1);
      });
    assert.throws(write, /computed/);
    fails(() => ctx.set(t, 2));
    direct = 0;
    through = 0;
    // One effect stops the flush, so two writes reach both.
    assert.throws(() => ctx.set(t, 3), /computed/);
    assert.throws(() => ctx.set(t, 4), /computed/);
    assert.ok(direct > 0, "the effect that reads both");
    assert.ok(through > 0, "the effect on a computed that reads both");
  });

  test(`${name}: effects that share a computed all run after one threw`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const other = ctx.source(0);
    const doubled = ctx.computed((c) => c.get(s) * 2);
    const seen = [[], []];
    let armed = true;
    for (const values of seen) {
      ctx.effect((c) => {
        const value = c.get(doubled);
        if (value === 2 && armed) {
          armed = false;
          throw new Error("effect");
        }
        values.push(value);
      });
    }
    assert.throws(() => ctx.set(s, 1), /effect/);
    ctx.set(other, 1); // the waiting effect runs with the next write
    assert.deepEqual(seen.map((values) => values.length).sort(), [1, 2]);
    ctx.set(s, 2);
    assert.deepEqual(
      seen.map((values) => values.at(-1)),
      [4, 4],
    );
  });

  test(`${name}: an effect that threw runs again when its computed stays the same`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const parity = ctx.computed((c) => c.get(s) % 2);
    const seen = [];
    let armed = true;
    ctx.effect((c) => {
      const value = c.get(parity);
      if (value === 1 && armed) {
        armed = false;
        throw new Error("effect");
      }
      seen.push(value);
    });
    assert.throws(() => ctx.set(s, 1), /effect/);
    ctx.set(s, 3);
    ctx.set(s, 5);
    assert.deepEqual(seen, [0, 1]);
  });

  test(`${name}: an effect that catches the error follows the computed`, () => {
    const ctx = new Cx();
    const s = ctx.source(-1);
    const value = checked(ctx, s);
    const seen = [[], []];
    for (const values of seen) {
      ctx.effect((c) => {
        try {
          values.push(c.get(value));
        } catch {
          values.push("error");
        }
      });
    }
    ctx.set(s, 5);
    ctx.set(s, 6);
    assert.deepEqual(seen, [
      ["error", 5, 6],
      ["error", 5, 6],
    ]);
  });

  test(`${name}: a computed that catches the error follows the computed`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const on = ctx.source(false);
    const value = checked(ctx, s);
    const fallback = () =>
      ctx.computed((c) => {
        if (!c.get(on)) return "off";
        try {
          return c.get(value);
        } catch {
          return "error";
        }
      });
    const [a, b] = [fallback(), fallback()];
    assert.equal(ctx.get(value), 0);
    assert.equal(ctx.get(a) + ctx.get(b), "offoff");
    ctx.batch(() => {
      ctx.set(s, -1);
      ctx.set(on, true);
    });
    assert.deepEqual([ctx.get(a), ctx.get(b)], ["error", "error"]);
    ctx.set(s, 0); // the value from before the error
    assert.deepEqual([ctx.get(a), ctx.get(b)], [0, 0]);
  });

  test(`${name}: an effect runs again after its cleanup threw`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const seen = [];
    const cleaned = [];
    ctx.effect((c) => {
      const value = c.get(s);
      seen.push(value);
      return () => {
        cleaned.push(value);
        if (value === 0) throw new Error("cleanup");
      };
    });
    assert.throws(() => ctx.set(s, 1), /cleanup/);
    ctx.set(s, 2);
    ctx.set(s, 3);
    assert.deepEqual(seen, [0, 2, 3]);
    assert.deepEqual(cleaned, [0, 2], "every cleanup ran once");
  });

  test(`${name}: an effect that its throwing cleanup disposed stays disposed`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const seen = [];
    const effect = ctx.effect((c) => {
      seen.push(c.get(s));
      return () => {
        ctx.disposeEffect(effect);
        throw new Error("cleanup");
      };
    });
    assert.throws(() => ctx.set(s, 1), /cleanup/);
    const later = [];
    ctx.effect((c) => void later.push(c.get(s))); // may get the same id
    ctx.set(s, 2);
    assert.deepEqual(seen, [0]);
    assert.deepEqual(later, [1, 2]);
  });

  test(`${name}: an eager computed that throws at first is eager, and lazy again`, () => {
    const ctx = new Cx();
    const s = ctx.source(-1);
    const value = checked(ctx, s);
    assert.throws(() => value.eager(), /computed/);
    assert.equal(value.isEager(), true);
    ctx.set(s, 1);
    assert.equal(ctx.isSet(value), true);
    assert.throws(() => ctx.set(s, -1), /computed/);
    ctx.set(s, 2);
    assert.equal(ctx.isSet(value), true);
    value.lazy();
    ctx.set(s, 3);
    assert.equal(ctx.isSet(value), false, "no effect is left behind");
    assert.equal(ctx.dependentCount(value), 0);
  });

  test(`${name}: an effect on a computed that lost a dependency hears of a write`, () => {
    const ctx = new Cx();
    const s = ctx.source(0);
    const gone = ctx.source(0);
    const sum = ctx.computed((c) => c.get(s) + c.get(gone));
    const next = ctx.computed((c) => c.get(sum) + 1);
    ctx.effect((c) => void c.get(next));
    ctx.disposeNode(gone);
    assert.equal(ctx.isSet(next), false);
    assert.throws(() => ctx.set(s, 1), /read after dispose/);
    assert.throws(() => ctx.set(s, 2), /read after dispose/);
  });

  // Computeds over two sources that read what comes before them and throw for
  // some values. After a write that does not throw, every effect has seen what a
  // plain computation gives, unless that is an error.
  test(`${name}: random graphs that throw`, () => {
    let errors = 0;
    for (let seed = 1; seed <= 500; seed++) {
      let state = seed * 7919;
      const random = (below) => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
        return (state >>> 8) % below;
      };
      const compute = (from, read) => {
        let sum = 0;
        for (const r of from) {
          sum += read(r);
          if (sum % 7 === 4) throw new Error("computed");
        }
        return sum % 11;
      };
      const ctx = new Cx();
      const inputs = [0, 0];
      const nodes = inputs.map((value) => ctx.source(value));
      const reads = [[], []];
      for (let count = 3 + random(5); count > 0; count--) {
        const from = Array.from({ length: 1 + random(3) }, () => random(nodes.length));
        reads.push(from);
        nodes.push(ctx.computed((c) => compute(from, (r) => c.get(nodes[r]))));
      }
      const plain = (i) => (i < inputs.length ? inputs[i] : compute(reads[i], plain));
      const seen = new Map();
      for (let i = inputs.length; i < nodes.length; i++) {
        if (random(2)) ctx.effect((c) => void seen.set(i, c.get(nodes[i])));
      }
      for (let step = 0; step < 20; step++) {
        const at = random(inputs.length);
        inputs[at] = (inputs[at] + 1 + random(8)) % 9;
        if (fails(() => ctx.set(nodes[at], inputs[at]))) {
          errors++;
          continue;
        }
        for (const [i, value] of seen) {
          let want;
          if (fails(() => (want = plain(i)))) continue;
          assert.equal(value, want, `seed ${seed}, step ${step}, node ${i}`);
          assert.equal(ctx.get(nodes[i]), want, `seed ${seed}, step ${step}, node ${i}`);
        }
      }
    }
    assert.ok(errors > 100, `${errors} writes threw`);
  });
}

test("AsyncContext: an effect runs again after a computed it reads threw", async () => {
  const ctx = new AsyncContext();
  const s = ctx.source(0);
  const value = ctx.computedAsync(async (c) => {
    if (c.get(s) < 0) throw new Error("computed");
    return c.get(s);
  });
  const seen = [];
  ctx.effectAsync(async (c) => void seen.push(await c.getAsync(value)));
  for (const next of [0, -1, -2, 5, 6]) {
    ctx.set(s, next);
    await ctx.settle();
  }
  assert.deepEqual(seen, [0, 5, 6]);
});

test("AsyncContext: a write during a cleanup that throws still runs the effect", async () => {
  // The error of a cleanup has no caller to go to, so it is an unhandled
  // rejection. Take it here, or it ends the process.
  const unhandled = [];
  const before = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (error) => unhandled.push(error.message));
  try {
    const ctx = new AsyncContext();
    const s = ctx.source(0);
    const seen = [];
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    ctx.effectAsync(async (c) => {
      const value = c.get(s);
      seen.push(value);
      return async () => {
        if (value > 0) return;
        await gate;
        throw new Error("cleanup");
      };
    });
    await ctx.settle();
    ctx.set(s, 1);
    await new Promise((resolve) => setImmediate(resolve)); // the cleanup waits
    ctx.set(s, 2);
    release();
    await ctx.settle();
    assert.deepEqual(seen, [0, 2]);
    ctx.set(s, 3);
    await ctx.settle();
    assert.deepEqual(seen, [0, 2, 3]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, ["cleanup"]);
  } finally {
    process.removeAllListeners("unhandledRejection");
    for (const listener of before) process.on("unhandledRejection", listener);
  }
});
