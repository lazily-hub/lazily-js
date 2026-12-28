// Walks whose depth follows the data are limited by memory, not by the stack.
//
// Text, trees, charts, views and frames come from a peer or a document, so their
// depth does too. Every case here threw a RangeError, aborted the process, or took
// minutes while these walks recursed once per level or rescanned their input.

import assert from "node:assert/strict";
import test from "node:test";

import { SourceTree } from "../src/collections.js";
import { structuralEqual } from "../src/effect-cas-core.js";
import { IpcMessage, ReceiptMessage } from "../src/index.js";
import {
  LosslessTreeCrdt,
  ROOT,
  TreeVersionFrontier,
  keyBetween,
} from "../src/lossless-tree-crdt.js";
import { decodeMsgpackValue, encodeMsgpackValue } from "../src/msgpack-codec.js";
import { AsyncContext } from "../src/reactive-async.js";
import { Context } from "../src/reactive.js";
import { SemTree } from "../src/sem-tree.js";
import { HlcStamp, LwwRegister, Position, SeqCrdt } from "../src/seq-crdt.js";
import { Block, align } from "../src/stable-id.js";
import { ChartBuilder, ChartDef, StateBuilder, StateChart } from "../src/statechart.js";
import { TextCrdt } from "../src/text-crdt.js";
import { View } from "../src/view.js";

const DEEP = 20_000;

const range = (n) => Array.from({ length: n }, (_, i) => i);

function nested(depth, wrap, inner) {
  let value = inner;
  for (let i = 0; i < depth; i++) value = wrap(value, i);
  return value;
}

// -- text ---------------------------------------------------------------------

test("text whose characters are one chain of origins", () => {
  const text = range(DEEP)
    .map((i) => String.fromCharCode(97 + (i % 26)))
    .join("");
  const id = (i) => ({ counter: i, peer: 1 + (i % 2) });
  const ops = [...text].map((ch, i) => ({
    id: id(i + 1),
    ch,
    origin: i === 0 ? null : id(i),
    deleted: null,
  }));
  const crdt = new TextCrdt(3);
  crdt.applyDelta(ops);
  assert.equal(crdt.text(), text);
  const fork = crdt.fork(4);
  fork.insert(DEEP / 2, "|");
  crdt.merge(fork);
  assert.equal(crdt.text(), `${text.slice(0, DEEP / 2)}|${text.slice(DEEP / 2)}`);
});

test("a chain of tombstones is collected in one pass", () => {
  const id = (i) => ({ counter: i, peer: 1 });
  const crdt = new TextCrdt(2);
  crdt.applyDelta(
    range(DEEP).map((i) => ({
      id: id(i + 1),
      ch: "x",
      origin: i === 0 ? null : id(i),
      deleted: id(DEEP + i + 1),
    })),
  );
  assert.equal(
    crdt.gcWith((deleted) => deleted.counter > DEEP + 10),
    DEEP - 10,
  );
  assert.equal(crdt.tombstoneCount(), 10);
});

// -- keys and trees -------------------------------------------------------------

test("a key as long as its neighbour", () => {
  const long = new Array(200_000).fill(255);
  const same = (a, b) => assert.ok(Buffer.from(a).equals(Buffer.from(b)));
  same(keyBetween(long, null), [...long, 128]);
  same(keyBetween([0, ...long], [1]), [0, ...long, 128]);

  const seq = new SeqCrdt(1);
  seq.insertBack("a", 0, 1);
  // The entry of a peer that sent the long key.
  const { set } = LwwRegister.prototype;
  LwwRegister.prototype.set = function (value, stamp) {
    return set.call(this, value instanceof Position ? new Position(long, 1) : value, stamp);
  };
  try {
    seq.moveBetween("a", null, null, 2);
  } finally {
    LwwRegister.prototype.set = set;
  }
  seq.insertBack("b", 1, 3);
  assert.deepEqual(seq.order(), ["a", "b"]);
});

for (const shape of ["nested", "nested, in reverse", "wide"]) {
  test(`a large tree from a peer: ${shape}`, () => {
    const wide = shape === "wide";
    const op = (i, parent, frac, seed) => {
      const id = { counter: i, peer: 1 };
      const up = parent === 0 ? ROOT : { counter: parent, peer: 1 };
      return { id, kind: { type: "CreateNode", id, parent: up, sort: { frac, peer: 1 }, seed } };
    };
    const ops = range(DEEP).map((i) =>
      op(i + 1, wide ? 0 : i, [Math.floor(i / 200), i % 200, 1], { type: "element", kind: "e" }),
    );
    ops.push(op(DEEP + 1, DEEP, [128], { type: "leaf", leafKind: "Raw", text: "leaf" }));
    if (shape === "nested, in reverse") ops.reverse();

    const tree = new LosslessTreeCrdt(2);
    tree.applyUpdate({ ops });
    assert.equal(tree.render(), "leaf");
    assert.equal(tree.diff(new TreeVersionFrontier()).ops.length, DEEP + 1);
    assert.equal(tree.children(ROOT).length, wide ? DEEP : 1);
    assert.equal(tree.fork(3).render(), "leaf");
  });
}

// -- semantic trees -------------------------------------------------------------

const deepSpec = () =>
  nested(
    DEEP,
    (child, i) => ({ id: i + 1, value: 1, children: { order: ["k"], values: { k: child } } }),
    { id: 0, value: 1 },
  );
const sum = (value, kids) => kids.reduce((a, b) => a + b, value);

test("a deep semantic tree", () => {
  const ctx = new Context();
  const tree = SemTree.build(ctx, deepSpec(), sum);
  const seen = [];
  ctx.effect((c) => {
    seen.push(c.get(tree.rootHandle()));
  });
  tree.setValue(0, 5);
  assert.deepEqual(seen, [DEEP + 1, DEEP + 5]);
  assert.equal(tree.value(), DEEP + 5);
});

test("a fold that throws at the bottom of a deep semantic tree", () => {
  const ctx = new Context();
  const tree = SemTree.build(ctx, deepSpec(), (value, kids) => {
    if (value < 0) throw new Error("negative");
    return sum(value, kids);
  });
  tree.setValue(0, -1);
  const seen = [];
  assert.throws(
    () =>
      ctx.effect((c) => {
        seen.push(c.get(tree.rootHandle()));
      }),
    /negative/,
  );
  tree.setValue(0, 2);
  assert.equal(tree.value(), DEEP + 2);
});

test("a semantic tree with many children under one node", () => {
  const kids = range(200_000).map((i) => [`k${i}`, { id: i + 1, value: 1 }]);
  const spec = { id: 0, value: 1, children: { values: Object.fromEntries(kids) } };
  assert.equal(SemTree.build(new Context(), spec, sum).value(), 200_001);
});

test("a deep source tree", () => {
  const tree = SourceTree.from(deepSpec());
  let node = tree.snapshot();
  for (let i = DEEP; i > 0; i--) {
    assert.equal(node.id, i);
    node = node.children.values.k;
  }
  assert.deepEqual(node, { id: 0, value: 1, children: { order: [], values: {} } });
});

// -- the kernel -----------------------------------------------------------------

test("a write below a long chain of computed cells", () => {
  const ctx = new Context();
  const source = ctx.source(0);
  let last = source;
  for (let i = 0; i < DEEP; i++) {
    const below = last;
    last = ctx.computed((c) => c.get(below) + 1);
    ctx.get(last);
  }
  ctx.set(source, 1);
  assert.equal(ctx.get(last), DEEP + 1);
});

// -- charts ---------------------------------------------------------------------

test("a deeply nested chart", () => {
  const states = {};
  for (let i = 0; i < DEEP; i++) {
    states[`s${i}`] = {
      ...(i > 0 && { parent: `s${i - 1}` }),
      ...(i < DEEP - 1 && { initial: `s${i + 1}` }),
    };
  }
  const leaf = `s${DEEP - 1}`;
  states[leaf].on = { restart: "s0" };
  const def = ChartDef.fromChart({ initial: "s0", states });
  assert.equal(def.depthOf(leaf), DEEP - 1);
  const chart = new StateChart(def);
  assert.deepEqual(chart.activeLeaves(), [leaf]);
  assert.ok(chart.send("restart"));
  assert.deepEqual(chart.activeLeaves(), [leaf]);
});

test("a chart with a cycle is refused", () => {
  const refused = (states, message) =>
    assert.throws(() => ChartDef.fromChart({ initial: "r", states }), {
      name: "TypeError",
      message,
    });
  refused({ r: {}, a: { parent: "b" }, b: { parent: "a" } }, "state a: parent states form a cycle");
  refused(
    { r: { initial: "a" }, a: { parent: "r", initial: "r" } },
    "state r: initial states form a cycle",
  );
  refused(
    { r: { on: { go: "a" } }, a: { parent: "r", initial: "a" } },
    "state a: initial states form a cycle",
  );
  refused(
    { r: { parallel: true }, a: { parent: "r" }, b: { parent: "r", initial: "r" } },
    "state r: initial states form a cycle",
  );
  assert.throws(
    () =>
      new ChartBuilder()
        .state(StateBuilder.compound("r", "a"))
        .state(StateBuilder.compound("a", "r").parent("r"))
        .build(),
    /initial states form a cycle/,
  );
});

// -- views ----------------------------------------------------------------------

const view = (nodes) =>
  View.install({ id: "v", root: "n0", signals: { s: { initial: 1 } }, nodes });

test("deeply nested view nodes", () => {
  const nodes = {};
  for (let i = 0; i < DEEP; i++) {
    nodes[`n${i}`] = { role: "region", children: i < DEEP - 1 ? [`n${i + 1}`] : [] };
  }
  assert.deepEqual(
    view(nodes)
      .layoutJson()
      .map((entry) => entry.id),
    Object.keys(nodes),
  );
});

test("deeply nested view expressions and effects", () => {
  const text = nested(DEEP, (arg) => ({ op: "concat", args: [arg] }), { op: "ref", args: ["s"] });
  const activate = nested(DEEP, (arg) => ({ op: "batch", args: [arg] }), {
    op: "set",
    args: ["s", 7],
  });
  const installed = view({ n0: { role: "button", text, effects: { activate } } });
  assert.deepEqual(installed.expressionsJson(), { "n0.text": "1" });
  assert.deepEqual(installed.dispatch("n0", "activate", null), [
    { op: "set", signal: "s", value: 7 },
  ]);
  assert.deepEqual(installed.expressionsJson(), { "n0.text": "7" });
});

// -- frames ---------------------------------------------------------------------

const deepArray = "[".repeat(DEEP) + "]".repeat(DEEP);
const deepMap = '{"a":'.repeat(DEEP) + "1" + "}".repeat(DEEP);
const withField = (frame, value) => frame.replace('"$"', value);
const codecs = {
  json: (text) => IpcMessage.decodeJson(text),
  msgpack: (text) => IpcMessage.decodeMsgpack(encodeMsgpackValue(JSON.parse(text))),
};

for (const [codec, decode] of Object.entries(codecs)) {
  test(`deeply nested frames: ${codec}`, () => {
    const refused = (text) => assert.throws(() => decode(text), TypeError);
    for (const deep of [deepArray, deepMap]) {
      refused(deep);
      // A field from a newer peer is ignored, whatever it holds.
      const newer = decode(withField('{"Snapshot":{"epoch":7,"new":"$"}}', deep));
      assert.equal(newer.snapshot.epoch, 7);
      refused(withField('{"Delta":{"base_epoch":"$","epoch":2,"ops":[]}}', deep));
      for (const node of [
        '{"node":"$","type_tag":"t","state":"Opaque"}',
        '{"node":1,"type_tag":"$","state":"Opaque"}',
        '{"node":1,"type_tag":"t","state":"$"}',
        '{"node":1,"type_tag":"t","state":{"SharedBlob":{"offset":0,"len":1,"generation":1,"epoch":1,"checksum":1,"backend":"$"}}}',
      ]) {
        refused(withField(`{"Snapshot":{"epoch":7,"nodes":[${node}]}}`, deep));
      }
    }
  });
}

test("a deeply nested receipt outcome is refused", () => {
  const receipt =
    '{"receipt_id":"a","causation_id":"b","observer":"c","generation":1,"outcome":"$"}';
  assert.throws(
    () =>
      ReceiptMessage.decodeJson(
        withField(`{"CausalReceipts":{"receipts":[${receipt}]}}`, deepArray),
      ),
    /unknown receipt outcome: object/,
  );
});

test("the schemaless msgpack view of a deep value is complete", () => {
  const frame = Buffer.concat([Buffer.alloc(DEEP, 0x91), Buffer.from([5])]);
  let value = decodeMsgpackValue(frame);
  assert.ok(Buffer.from(encodeMsgpackValue(value)).equals(frame));
  for (let i = 0; i < DEEP; i++) [value] = value;
  assert.equal(value, 5);
  assert.throws(() => decodeMsgpackValue(frame.subarray(0, DEEP)), /truncated frame/);
  assert.throws(
    () => decodeMsgpackValue(Buffer.concat([Buffer.from([0x81]), frame, Buffer.from([1])])),
    /string keys/,
  );
});

test("wide numbers share one frame", () => {
  const nodes = [200, 201, 40000, 40001, 70000, 70001, 1099511627776, 202];
  const wire = {
    Delta: { base_epoch: 300, epoch: 301, ops: nodes.map((node) => ({ Invalidate: { node } })) },
  };
  const frame = IpcMessage.fromWire(wire).encodeMsgpack();
  assert.deepEqual(decodeMsgpackValue(frame), wire);
  assert.deepEqual(IpcMessage.decodeMsgpack(frame).toWire(), wire);
});

// -- equality -------------------------------------------------------------------

test("equality of deeply nested values", async () => {
  const value = (inner) => nested(DEEP, (v, i) => (i % 2 ? [v] : { v }), inner);
  assert.ok(structuralEqual(value(1), value(1)));
  assert.ok(!structuralEqual(value(1), value(2)));

  const older = new LwwRegister(value(1), new HlcStamp(1, 0, 1));
  assert.equal(older.mergeFrom(new LwwRegister(value(1), new HlcStamp(2, 0, 1))), false);
  assert.equal(older.mergeFrom(new LwwRegister(value(2), new HlcStamp(3, 0, 1))), true);

  const ctx = new AsyncContext();
  const cell = ctx.source(value(1));
  ctx.set(cell, value(2));
  assert.ok(structuralEqual(ctx.get(cell), value(2)));
});

test("equality of values that contain themselves ends", () => {
  const cycle = (length, end) => {
    const first = { end };
    let node = first;
    for (let i = 1; i < length; i++) node = node.next = { end };
    node.next = first;
    return first;
  };
  assert.ok(structuralEqual(cycle(2, 0), cycle(3, 0)));
  assert.ok(!structuralEqual(cycle(2, 0), cycle(3, 1)));
});

// -- length prefixes --------------------------------------------------------------

test("a length prefix that its frame cannot hold is refused at once", () => {
  const huge = ["dfffffffff", "ddffffffff", "dbffffffff", "c6ffffffff", "dcffff".repeat(DEEP)];
  const name = (text) => Buffer.from([0xa0 + text.length, ...Buffer.from(text)]).toString("hex");
  const start = process.memoryUsage().rss;
  for (const value of huge) {
    for (const before of [
      "",
      `81${name("Snapshot")}82${name("epoch")}07${name("new")}`,
      `81${name("Snapshot")}82${name("epoch")}07${name("nodes")}`,
    ]) {
      const frame = Buffer.from(before + value, "hex");
      assert.throws(() => decodeMsgpackValue(frame), /truncated frame|not msgpack `bin`/);
      assert.throws(() => IpcMessage.decodeMsgpack(frame), /truncated frame|not msgpack `bin`/);
    }
  }
  assert.ok(process.memoryUsage().rss - start < 256 * 2 ** 20);
});

// -- block alignment --------------------------------------------------------------

test("aligning many unchanged blocks", () => {
  const blocks = range(DEEP).map((i) => Block.text(`block ${i}`));
  const { newMatches, removed } = align(blocks, [...blocks].reverse());
  assert.ok(newMatches.every((m, i) => m.kind === "same" && m.oldIndex === DEEP - 1 - i));
  assert.deepEqual(removed, []);
});
