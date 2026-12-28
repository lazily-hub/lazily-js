// A scope that ends disposes every member, also when a cleanup throws. The
// caller gets the first error. AsyncContext.dispose() does the same for its cleanups.
import assert from "node:assert/strict";
import test from "node:test";

import { AsyncContext } from "../src/reactive-async.js";
import { Context } from "../src/reactive.js";
import { ThreadSafeContext } from "../src/thread-safe.js";

const effect = { Context: "effect", ThreadSafeContext: "effect", AsyncContext: "effectAsync" };
const computed = {
  Context: "computed",
  ThreadSafeContext: "computed",
  AsyncContext: "computedAsync",
};

// What `run` throws or rejects with, in an array because it can be `undefined`.
const thrown = async (run) => {
  try {
    await run();
  } catch (error) {
    return [error];
  }
  return [];
};

for (const [name, Cx] of Object.entries({ Context, ThreadSafeContext, AsyncContext })) {
  const settle = async (ctx) => ctx.settle?.();

  // One effect for each entry of `errors`. Its cleanup throws that entry, unless
  // the entry is null. A source and a computed come before them in the scope.
  const fill = async (ctx, scope, errors) => {
    const s = ctx.source(0);
    const members = [scope.source(0)];
    members.push(scope[computed[name]]((c) => c.get(s)));
    const runs = errors.map(() => 0);
    const cleaned = [];
    errors.forEach((error, i) => {
      members.push(
        scope[effect[name]]((c) => {
          c.get(s);
          runs[i]++;
          return () => {
            cleaned.push(i);
            if (error !== null) throw error;
          };
        }),
      );
    });
    await settle(ctx);
    return { s, members, runs, cleaned };
  };

  const assertGone = async (ctx, { s, members, runs, cleaned }) => {
    assert.deepEqual(
      cleaned,
      runs.map((_, i) => runs.length - 1 - i),
      "every cleanup ran once, the last effect first",
    );
    assert.deepEqual(
      members.map((node) => ctx.isNodeDisposed(node)),
      members.map(() => true),
    );
    assert.equal(ctx.dependentCount(s), 0);
    ctx.set(s, 1);
    await settle(ctx);
    assert.deepEqual(
      runs,
      runs.map(() => 1),
      "no effect runs again",
    );
  };

  test(`${name}: end() disposes every member when a cleanup throws`, async () => {
    const ctx = new Cx();
    const scope = ctx.scope();
    const error = new Error("cleanup");
    const made = await fill(ctx, scope, [null, error, null]);
    assert.deepEqual(await thrown(() => scope.end()), [error]);
    assert.equal(scope.ended, true);
    assert.equal(scope.size, 0);
    assert.deepEqual(await thrown(() => scope.end()), [], "a second end() does nothing");
    await assertGone(ctx, made);
  });

  test(`${name}: the first of several errors reaches the caller`, async () => {
    // The last effect is disposed first. Any value can be thrown.
    for (const first of [new Error("first"), undefined]) {
      const ctx = new Cx();
      const scope = ctx.scope();
      const made = await fill(ctx, scope, [new Error("third"), new Error("second"), first]);
      const got = await thrown(() => scope.end());
      assert.equal(got.length, 1);
      assert.equal(got[0], first);
      await assertGone(ctx, made);
    }
  });

  test(`${name}: withScope and Symbol.dispose finish the scope too`, async () => {
    const error = new Error("cleanup");
    const ctx = new Cx();
    let made;
    const body = (scope) => {
      made = fill(ctx, scope, [null, error, null]);
      return name === "AsyncContext" ? made : undefined;
    };
    assert.deepEqual(await thrown(() => ctx.withScope(body)), [error]);
    await assertGone(ctx, await made);

    const scope = ctx.scope();
    const again = await fill(ctx, scope, [null, error, null]);
    const key =
      name === "AsyncContext"
        ? (Symbol.asyncDispose ?? Symbol.for("Symbol.asyncDispose"))
        : (Symbol.dispose ?? Symbol.for("Symbol.dispose"));
    assert.deepEqual(await thrown(() => scope[key]()), [error]);
    await assertGone(ctx, again);
  });
}

test("AsyncContext: dispose() runs every cleanup when some throw", async () => {
  // Any value can be thrown, and a cleanup can throw or reject.
  for (const first of [new Error("first"), undefined]) {
    const ctx = new AsyncContext();
    const s = ctx.source(0);
    const cleaned = [];
    const cleanups = [
      () => {},
      () => {
        throw first;
      },
      async () => {
        await null;
        throw new Error("second");
      },
      () => {},
    ];
    cleanups.forEach((cleanup, i) => {
      ctx.effectAsync((c) => {
        c.get(s);
        return () => {
          cleaned.push(i);
          return cleanup();
        };
      });
    });
    await ctx.settle();
    const got = await thrown(() => ctx.dispose());
    assert.deepEqual(cleaned, [0, 1, 2, 3], "every cleanup ran once, in creation order");
    assert.equal(got.length, 1);
    assert.equal(got[0], first);
    assert.deepEqual(await thrown(() => ctx.dispose()), [], "a second dispose() does nothing");
    assert.deepEqual(cleaned, [0, 1, 2, 3]);
  }
});
