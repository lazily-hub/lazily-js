// The iterative walks against the recursive definitions they replaced.
//
// `deep-walk.test.js` shows that the walks survive depth. This compares results,
// order and errors with the recursive definitions on small random input.

import assert from "node:assert/strict";
import test from "node:test";

import { SourceTree } from "../src/collections.js";
import { structuralEqual } from "../src/effect-cas-core.js";
import {
  LosslessTreeCrdt,
  ROOT,
  TreeVersionFrontier,
  keyBetween,
} from "../src/lossless-tree-crdt.js";
import { decodeMsgpackValue, encodeMsgpackValue } from "../src/msgpack-codec.js";
import { Context } from "../src/reactive.js";
import { ReplayEncodingError, canonicalBytes } from "../src/replay.js";
import { SemTree } from "../src/sem-tree.js";
import { Block, align, blockKey } from "../src/stable-id.js";
import { ChartDef, StateChart } from "../src/statechart.js";
import { TextCrdt } from "../src/text-crdt.js";
import { View } from "../src/view.js";

/** A seeded generator (mulberry32): `random(n)` is an integer below `n`. */
function seeded(seed) {
  let state = seed;
  return (n) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const range = (n) => Array.from({ length: n }, (_, i) => i);
const pick = (random, items) => items[random(items.length)];

function shuffle(random, items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

test("text order and tombstone collection", () => {
  for (const seed of range(100)) {
    const random = seeded(seed);
    const replicas = [1, 2, 3].map((peer) => new TextCrdt(peer));
    for (const step of range(40)) {
      const crdt = pick(random, replicas);
      const action = random(10);
      if (action < 2) crdt.merge(pick(random, replicas));
      else if (action < 4) crdt.delete(random(crdt.len() + 1));
      else crdt.insert(random(crdt.len() + 1), String.fromCharCode(97 + (step % 26)));

      const elements = crdt.deltaSince({});
      const newest = (a, b) => b.id.counter - a.id.counter || b.id.peer - a.id.peer;
      const visit = (origin) =>
        elements
          .filter((e) => e.origin?.counter === origin?.counter && e.origin?.peer === origin?.peer)
          .sort(newest)
          .map((e) => (e.deleted ? "" : e.ch) + visit(e.id))
          .join("");
      assert.equal(crdt.text(), visit(null));
    }

    const crdt = replicas[0];
    let left = crdt.deltaSince({});
    const text = crdt.text();
    for (;;) {
      const origins = new Set(left.map((e) => e.origin && `${e.origin.counter}:${e.origin.peer}`));
      const kept = left.filter(
        (e) =>
          !e.deleted || e.deleted.counter % 3 === 0 || origins.has(`${e.id.counter}:${e.id.peer}`),
      );
      if (kept.length === left.length) break;
      left = kept;
    }
    const before = crdt.deltaSince({}).length;
    assert.equal(
      crdt.gcWith((deleted) => deleted.counter % 3 !== 0),
      before - left.length,
    );
    assert.deepEqual(crdt.deltaSince({}), left);
    assert.equal(crdt.text(), text);
  }
});

function recursiveKeyBetween(lo, hi) {
  const result = [];
  for (let i = 0; i <= (lo?.length ?? 0) + (hi?.length ?? 0) + 2;) {
    const a = lo && i < lo.length ? lo[i] : 0;
    const b = hi ? (i < hi.length ? hi[i] : 0) : 256;
    if (a + 1 < b) return [...result, Math.floor((a + b) / 2)];
    result.push(a);
    i++;
    if (a < b) return [...result, ...recursiveKeyBetween(lo ? lo.slice(i) : [], null)];
  }
  return [...result, 128];
}

test("keys", () => {
  const random = seeded(1);
  const key = () => range(random(6)).map(() => pick(random, [0, 1, 127, 128, 254, 255]));
  for (let i = 0; i < 20_000; i++) {
    const lo = random(5) === 0 ? null : key();
    const hi = random(2) === 0 ? null : key();
    assert.deepEqual(keyBetween(lo, hi), recursiveKeyBetween(lo, hi));
  }
});

test("tree rendering and delivery in any order", () => {
  const rendered = (tree, node) =>
    tree.leafKind(node) === null
      ? tree
          .children(node)
          .map((child) => rendered(tree, child))
          .join("")
      : tree.leafText(node);
  for (const seed of range(150)) {
    const random = seeded(seed);
    const replicas = [new LosslessTreeCrdt(1), new LosslessTreeCrdt(2)];
    const nodes = [ROOT];
    for (const step of range(40)) {
      const tree = pick(random, replicas);
      const node = pick(random, nodes);
      const kids = tree.children(node);
      const leaf = { type: "leaf", leafKind: "Token", text: `<${step}>` };
      const actions = [
        () => tree.tombstoneNode(node),
        () => tree.reorderChild(node, pick(random, nodes)),
        () => tree.editLeaf(node, 1, 1, "xy"),
        () => nodes.push(tree.splitLeaf(node, 1)),
        () => tree.applyUpdate(replicas[tree === replicas[0] ? 1 : 0].diff(tree.frontier())),
        () => nodes.push(tree.createNode(node, null, { type: "element", kind: "e" })),
        () => tree.mergeAdjacentLeaves(kids[0] ?? ROOT, kids[1] ?? ROOT),
        () => nodes.push(tree.createNode(node, pick(random, [null, ...kids]), leaf)),
      ];
      try {
        pick(random, actions)();
      } catch (error) {
        assert.match(error.message, /not found|not a leaf|adjacent|boundary/);
      }
      assert.equal(tree.render(), rendered(tree, ROOT));
    }
    replicas[0].applyUpdate(replicas[1].diff(replicas[0].frontier()));
    replicas[1].applyUpdate(replicas[0].diff(replicas[1].frontier()));
    const { ops } = replicas[0].diff(new TreeVersionFrontier());
    const tree = new LosslessTreeCrdt(3);
    for (const rest = shuffle(random, [...ops]); rest.length > 0;) {
      // Some ops arrive twice.
      tree.applyUpdate({ ops: [...rest.splice(0, 1 + random(30)), pick(random, ops)] });
    }
    assert.deepEqual(tree.diff(new TreeVersionFrontier()).ops, ops);
    assert.equal(tree.render(), rendered(tree, ROOT));
    assert.equal(tree.fork(4).render(), tree.render());
  }
});

test("semantic tree folds, their order, and the source tree", () => {
  for (const seed of range(200)) {
    const random = seeded(seed);
    const below = range(12).map(() => []);
    for (let i = 1; i < 12; i++) below[random(i)].push(i);
    const values = range(12).map(String);
    const spec = (i) => ({
      id: i,
      value: values[i],
      children: {
        order: below[i].map(String),
        values: Object.fromEntries(below[i].map((k) => [k, spec(k)])),
      },
    });
    const source = SourceTree.from(spec(0));
    assert.equal(JSON.stringify(source.snapshot()), JSON.stringify(spec(0)));

    const folds = [];
    const tree = SemTree.build(new Context(), spec(0), (value, kids) => {
      folds.push(value);
      return `${value}(${kids.join(" ")})`;
    });
    const cached = new Set();
    const expected = (i) => {
      if (cached.has(i)) return [];
      cached.add(i);
      return [...below[i].flatMap(expected), values[i]];
    };
    const derived = (i) => `${values[i]}(${below[i].map(derived).join(" ")})`;
    const dirtyFrom = (i) => {
      for (let node = i; node !== -1; node = below.findIndex((kids) => kids.includes(node))) {
        cached.delete(node);
      }
    };
    for (let step = 0; step < 20; step++) {
      const node = random(12);
      if (random(2) === 0) {
        values[node] += "'";
        tree.setValue(node, values[node]);
        dirtyFrom(node);
      } else {
        folds.length = 0;
        assert.equal(tree.nodeValue(node), derived(node));
        assert.deepEqual(folds, expected(node));
      }
      for (let i = 0; i < 12; i++) assert.equal(tree.isCached(i), cached.has(i));
    }
  }
});

test("a computed graph recomputes what changed, once, dependencies first", () => {
  for (const seed of range(300)) {
    const random = seeded(seed);
    const ctx = new Context();
    const sources = range(3).map((i) => ctx.source(i));
    const nodes = [...sources];
    const formulas = sources.map((_, i) => () => ctx.get(sources[i]));
    const runs = [];
    for (let i = 3; i < 14; i++) {
      const reads = range(1 + random(3)).map(() => random(i));
      const modulus = 2 + random(4);
      const compute = (read) => reads.reduce((sum, at) => sum + read(at), 0) % modulus;
      formulas.push(() => compute((at) => formulas[at]()));
      nodes.push(
        ctx.computed((c) => {
          runs.push(i);
          return compute((at) => c.get(nodes[at]));
        }),
      );
    }
    for (let step = 0; step < 20; step++) {
      if (random(2) === 0) {
        ctx.set(pick(random, sources), random(5));
      } else {
        runs.length = 0;
        const at = random(14);
        assert.equal(ctx.get(nodes[at]), formulas[at]());
        assert.equal(new Set(runs).size, runs.length);
      }
    }
  }
});

test("a cycle of computed cells is an error wherever it is entered", () => {
  const ctx = new Context();
  const closed = ctx.source(false);
  const first = ctx.computed((c) => (c.get(closed) ? c.get(last) : 0) + 1);
  const middle = ctx.computed((c) => c.get(first) + 1);
  const last = ctx.computed((c) => c.get(middle) + 1);
  assert.equal(ctx.get(last), 3);
  ctx.set(closed, true);
  for (const node of [last, middle, first]) {
    assert.throws(() => ctx.get(node), /circular dependency/);
  }
  assert.equal(ctx.get(closed), true);
});

test("chart depth and default entry", () => {
  for (const seed of range(200)) {
    const random = seeded(seed);
    const below = range(14).map(() => []);
    const parent = range(14).map((i) => (i === 0 ? null : random(i)));
    const parallel = range(14).map(() => random(2) === 0);
    const states = {};
    for (const i of shuffle(random, range(14))) {
      if (i > 0) below[parent[i]].push(i);
      states[`s${i}`] = { entry: [`+${i}`] };
      if (i > 0) states[`s${i}`].parent = `s${parent[i]}`;
    }
    const initial = below.map((kids) => (kids.length > 0 ? pick(random, kids) : null));
    for (const i of range(14)) {
      if (initial[i] === null) continue;
      if (parallel[i]) states[`s${i}`].parallel = true;
      else states[`s${i}`].initial = `s${initial[i]}`;
    }
    const def = ChartDef.fromChart({ initial: "s0", states });
    const entered = (i) => [
      i,
      ...(parallel[i] ? below[i] : initial[i] === null ? [] : [initial[i]]).flatMap(entered),
    ];
    const checkDepth = (i, depth) => {
      assert.equal(def.depthOf(`s${i}`), depth);
      for (const kid of below[i]) checkDepth(kid, depth + 1);
    };
    checkDepth(0, 0);
    const chart = new StateChart(def);
    assert.deepEqual(
      chart.lastActions(),
      entered(0).map((i) => `+${i}`),
    );
  }
});

test("view expressions and effects", () => {
  const random = seeded(7);
  const signals = { n: 3, t: " é😀 ", f: false };
  const op = (name, ...args) => ({ op: name, args });
  const flag = (depth) =>
    depth === 0
      ? pick(random, [true, false, op("ref", "f")])
      : pick(random, [
          () => op("eq", any(depth - 1), any(depth - 1)),
          () => op("call", "not", flag(depth - 1)),
          () => op("if", flag(depth - 1), flag(0), flag(depth - 1)),
        ])();
  const number = (depth) =>
    depth === 0
      ? pick(random, [random(9) - 4, op("ref", "n")])
      : pick(random, [
          () => op("call", "add", ...range(2 + random(3)).map(() => number(depth - 1))),
          () => op("call", "len", text(depth - 1)),
        ])();
  const text = (depth) =>
    depth === 0
      ? pick(random, ["", " a ", op("ref", "t"), op("lit", "x")])
      : pick(random, [
          () => op("concat", ...range(random(4)).map(() => any(depth - 1))),
          () => op("trim", any(depth - 1)),
        ])();
  const any = (depth) => pick(random, [flag, number, text, () => null])(random(depth + 1));
  const evaluate = (expr, state) => {
    if (expr === null || typeof expr !== "object") return expr;
    const [first, ...rest] = expr.args;
    const at = (i) => evaluate(expr.args[i], state);
    const string = (value) => String(value ?? "");
    if (expr.op === "lit") return first;
    if (expr.op === "ref") return state[first];
    if (expr.op === "if") return at(0) ? at(1) : at(2);
    if (expr.op === "eq") return at(0) === at(1);
    if (expr.op === "concat") return expr.args.map((arg) => string(evaluate(arg, state))).join("");
    if (expr.op === "trim") return string(at(0)).trim();
    if (first === "not") return !at(1);
    if (first === "add") return rest.reduce((sum, arg) => sum + evaluate(arg, state), 0);
    return [...at(1)].length;
  };
  for (let i = 0; i < 1000; i++) {
    const expr = op("concat", any(4), any(4));
    const activate = op(
      "batch",
      op("set", "n", number(3)),
      op("batch", op("set", "t", op("call", "event"))),
    );
    const view = View.install({
      id: "v",
      root: "r",
      signals: Object.fromEntries(Object.entries(signals).map(([k, v]) => [k, { initial: v }])),
      nodes: { r: { role: "button", text: expr, effects: { activate } } },
    });
    assert.equal(view.expressionsJson()["r.text"], evaluate(expr, signals));
    const trace = view.dispatch("r", "activate", "sent");
    assert.deepEqual(
      trace.map((entry) => entry.signal),
      ["n", "t"],
    );
    assert.equal(view.expressionsJson()["r.text"], evaluate(expr, view.signalsJson()));
  }
});

test("the first fault of a view in document order is the one reported", () => {
  const install = (nodes) => () => View.install({ id: "v", root: "r", signals: {}, nodes });
  const op = (name, ...args) => ({ op: name, args });
  for (const [args, message] of [
    [[op("concat", 1.5), { op: "no" }], /non-integer number 1.5/],
    [[op("no"), 1.5], /unknown expression op `no`/],
    [[op("call", "not", op("eq"))], /eq takes two/],
    [[op("call", "not", 3)], /r\.text: not expects a boolean/],
    [[op("call", "event")], /event is illegal outside an effect/],
    [[op("if", 1, 2, 3)], /r\.text: if condition must be a boolean/],
  ]) {
    assert.throws(install({ r: { role: "text", text: op("concat", ...args) } }), { message });
  }
  for (const [children, message] of [
    [{ r: ["a", "b"], a: ["b"], b: [] }, /node `b` has more than one parent/],
    [{ r: ["a"], a: ["b"], b: ["a"] }, /children cycle at `a`/],
    [{ r: ["a", "x"], a: ["y"] }, /children name unknown node `y`/],
    [{ r: [], a: [] }, /a node is not reachable from root/],
  ]) {
    const nodes = Object.entries(children).map(([id, kids]) => [
      id,
      { role: "region", children: kids },
    ]);
    assert.throws(install(Object.fromEntries(nodes)), { message });
  }
});

function randomValue(random, depth) {
  const kind = random(depth > 0 ? 6 : 4);
  if (kind === 0) return pick(random, [0, 1, -1, 127, 128, 70000, 2 ** 40, -40000]);
  if (kind === 1) return pick(random, [null, true, false]);
  if (kind < 4) return pick(random, ["", "k", '"[{\\', "é😀\n", "x".repeat(40)]);
  const items = range(random(4)).map(() => randomValue(random, depth - 1));
  if (kind === 4) return items;
  return Object.fromEntries(items.map((item, i) => [pick(random, ["a", "b", "c"]) + i, item]));
}

test("msgpack values and structural equality", () => {
  const random = seeded(3);
  for (let i = 0; i < 3000; i++) {
    const value = randomValue(random, 5);
    const frame = encodeMsgpackValue(value);
    assert.equal(JSON.stringify(decodeMsgpackValue(frame)), JSON.stringify(value));
    assert.deepEqual(decodeMsgpackValue([0x92, ...frame, ...frame]), [value, value]);
    assert.throws(() => decodeMsgpackValue(frame.subarray(0, -1)), /truncated/);
    assert.throws(() => decodeMsgpackValue([...frame, 0]), /trailing/);

    const other = randomValue(random, 5);
    assert.ok(structuralEqual(value, structuredClone(value)));
    let same = true;
    try {
      assert.deepStrictEqual(value, other);
    } catch {
      same = false;
    }
    assert.equal(structuralEqual(value, other), same);
  }
});

test("exact block matches", () => {
  const random = seeded(11);
  for (let i = 0; i < 2000; i++) {
    const blocks = () => range(random(8)).map(() => Block.text(pick(random, ["a", "b", "c", "d"])));
    const [old, next] = [blocks(), blocks()];
    const used = new Set();
    const expected = next.map((block) => {
      const at = old.findIndex((o, oi) => !used.has(oi) && blockKey(o).equals(blockKey(block)));
      used.add(at);
      return at;
    });
    const { newMatches, removed } = align(old, next);
    assert.deepEqual(
      newMatches.map((m) => m.oldIndex),
      expected,
    );
    assert.deepEqual(
      removed,
      range(old.length).filter((oi) => !used.has(oi)),
    );
  }
});

test("a MessagePack key __proto__ is a field and does not set the prototype", () => {
  const value = JSON.parse('{"a":1,"__proto__":{"polluted":true}}');
  const decoded = decodeMsgpackValue(encodeMsgpackValue(value));
  assert.equal(decoded.polluted, undefined);
  assert.equal(JSON.stringify(decoded), JSON.stringify(value));
});

/** The recursive replay encoding, as text with one character per byte. */
function referenceEncoding(value) {
  const frame = (tag, body) => `${tag}${body.length}:${body}`;
  const latin1 = (bytes) => Buffer.from(bytes).toString("latin1");
  const sorted = (items) => items.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join("");
  if (value === null) return frame("n", "");
  if (typeof value === "boolean") return frame("b", value ? "1" : "0");
  if (typeof value === "bigint") return frame("i", String(value));
  if (typeof value === "string") return frame("s", latin1(value));
  if (typeof value === "number") {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return frame("f", latin1(bytes));
  }
  if (value instanceof Uint8Array) return frame("y", latin1(value));
  if (Array.isArray(value)) return frame("l", value.map(referenceEncoding).join(""));
  if (value instanceof Set) return frame("t", sorted([...value].map(referenceEncoding)));
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return frame("m", sorted(entries.map((entry) => entry.map(referenceEncoding).join(""))));
}

test("replay encoding", () => {
  const random = seeded(17);
  const strings = ["", "a", "ab", "b", "é", "😀", "x".repeat(300)];
  const leaves = [null, true, false, 0, -0, 1.5, NaN, 1n, -20n, 2n ** 64n, ...strings];
  const value = (depth) => {
    const kind = random(depth > 0 ? 8 : 3);
    if (kind < 2) return pick(random, leaves);
    if (kind === 2) return Uint8Array.from(range(random(4)));
    const items = range(random(5)).map(() => value(depth - 1));
    if (kind < 5) return items;
    if (kind === 5) return new Set(items);
    if (kind === 6) return new Map(items.map((item) => [value(depth - 1), item]));
    return Object.fromEntries(items.map((item) => [pick(random, strings), item]));
  };
  for (let i = 0; i < 5000; i++) {
    const sample = value(5);
    assert.equal(Buffer.from(canonicalBytes(sample)).toString("latin1"), referenceEncoding(sample));
  }
});

test("a replay encoding error names the place of the value", () => {
  const cyclic = { a: [0] };
  cyclic.a.push(cyclic);
  for (const [value, message] of [
    [undefined, "value: undefined"],
    [[1, { k: [Symbol("s")] }], "value[1][k][0]: symbol"],
    [new Set([1, undefined]), "value{1}: undefined"],
    [new Map([[[undefined], 1]]), "value[key][0]: undefined"],
    [new Map([[[1, 2], new Date(0)]]), "value[1,2]: Date"],
    [cyclic, "value[a][1]: the observed value is cyclic"],
  ]) {
    assert.throws(
      () => canonicalBytes(value),
      (error) => error instanceof ReplayEncodingError && error.message.startsWith(message),
    );
  }
});
