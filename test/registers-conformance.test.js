// Replays collections/registers_convergence.json: LWW, MV and PnCounter, and the
// projection of each into a reactive cell.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { Context } from "../src/reactive.js";
import { HlcStamp, LwwRegister, MvRegister, PnCounter } from "../src/seq-crdt.js";

import { specPath } from "./spec-corpus.cjs";
import { assertKey, excuseKey, subBlock } from "./support/assert-key.js";
import { scenarios } from "./support/scenario.js";

const stampOf = ({ wall, logical, peer }) => new HlcStamp(wall, logical, peer);

const kinds = {
  lww: {
    seed: (seed) => new LwwRegister(seed.value, stampOf(seed)),
    fork: (register) => new LwwRegister(register.value, register.stamp),
    ops: { set: (register, op) => register.set(op.value, stampOf(op)) },
    value: (register) => register.value,
  },
  mv: {
    seed: () => new MvRegister(),
    fork: (register) => register.clone(),
    ops: { set: (register, op) => register.set(op.value, op.peer) },
    // A set: the corpus does not pin an order for concurrent values.
    value: (register) => register.values().sort(),
  },
  pncounter: {
    seed: () => new PnCounter(),
    fork: (register) => register.clone(),
    ops: {
      incr: (register, op) => register.increment(op.peer, op.amount),
      decr: (register, op) => register.decrement(op.peer, op.amount),
    },
    value: (register) => register.value(),
  },
};

// A register with the cell that shows its value and an effect on that cell.
function replica(kind, register) {
  const ctx = new Context();
  const cell = ctx.source(kind.value(register));
  let runs = 0;
  ctx.effect((c) => {
    c.get(cell);
    runs++;
  });
  return {
    register,
    shown: () => ctx.get(cell),
    fork: () => replica(kind, kind.fork(register)),
    apply(op) {
      assert.ok(Object.hasOwn(kind.ops, op.op), `unknown op ${op.op}`);
      kind.ops[op.op](register, op);
      ctx.set(cell, kind.value(register));
    },
    merge(other) {
      const before = runs;
      const changed = register.mergeFrom(other.register);
      if (changed) ctx.set(cell, kind.value(register));
      assert.equal(runs - before, changed ? 1 : 0, "a merge reruns dependents iff it changed");
      assert.deepEqual(ctx.get(cell), kind.value(register), "an unreported change");
      return changed;
    },
  };
}

test("registers_convergence.json", () => {
  const path = join(specPath("collections"), "registers_convergence.json");
  const fixture = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(fixture.model, "Registers");
  let replayed = 0;
  for (const scenario of scenarios(fixture)) {
    const kind = kinds[scenario.register];
    const world = { a: replica(kind, kind.seed(scenario.seed)) };
    let changed;
    for (const step of scenario.steps) {
      if (step.fork) world[step.fork] = world.a.fork();
      else if (step.merge) changed = world[step.merge.into].merge(world[step.merge.from]);
      else world[step.on].apply(step);
    }

    const { expect, id } = scenario;
    excuseKey(expect, "note", "prose restating the scenario");
    for (const key of ["value_on", "values_on"]) {
      if (!(key in expect)) continue;
      const block = subBlock(expect, key, id);
      for (const name of Object.keys(block)) assertKey(block, name, world[name].shown(), id);
    }
    if ("stamp_on" in expect) {
      const block = subBlock(expect, "stamp_on", id);
      for (const name of Object.keys(block)) {
        const { wallTime: wall, logical, peer } = world[name].register.stamp;
        assertKey(block, name, { wall, logical, peer }, id);
      }
    }
    if ("changed" in expect) assertKey(expect, "changed", changed, id);
    replayed++;
  }
  assert.equal(replayed, 9);
});

test("a multi-value register does not bring back a superseded value", () => {
  const old = new MvRegister();
  old.set("first", 1);
  const other = old.clone();
  other.set("second", 2);
  const a = old.clone();
  a.mergeFrom(other);
  a.set("third", 1);
  a.set("fourth", 1);
  for (const stale of [old, other]) {
    assert.equal(a.mergeFrom(stale), false);
    assert.deepEqual(a.values(), ["fourth"]);
    const behind = stale.clone();
    assert.equal(behind.mergeFrom(a), true);
    assert.deepEqual(behind.values(), ["fourth"]);
  }
});

test("a merge reports a change of the value only", () => {
  const a = new MvRegister();
  a.set({ x: 1 }, 1);
  const b = a.clone();
  b.set({ x: 1 }, 2);
  assert.equal(a.mergeFrom(b), false);
  b.set({ x: 2 }, 2);
  assert.equal(a.mergeFrom(b), true);
  assert.deepEqual(a.values(), [{ x: 2 }]);

  const up = new PnCounter();
  const balanced = up.clone();
  balanced.increment(2, 3);
  balanced.decrement(2, 3);
  assert.equal(up.mergeFrom(balanced), false);
  assert.throws(() => up.increment(1, -1), RangeError);
});

test("multi-value registers converge in any order of merges", () => {
  let state = 7;
  const next = (below) => (state = (state * 48271) % 2147483647) % below;
  for (let round = 0; round < 200; round++) {
    const replicas = [1, 2, 3].map(() => new MvRegister());
    for (let step = 0; step < 12; step++) {
      const at = next(3);
      if (next(2)) replicas[at].set(`${round}:${step}`, at + 1);
      else replicas[at].mergeFrom(replicas[next(3)]);
    }
    const results = [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2, 1],
    ].map((order) => {
      const merged = new MvRegister();
      for (const at of order) merged.mergeFrom(replicas[at]);
      return merged.values().sort();
    });
    assert.deepEqual(results[1], results[0]);
    assert.deepEqual(results[2], results[0]);
  }
});
