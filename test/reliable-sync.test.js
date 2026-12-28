import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assertKey, assertKeyWith, excuseKey, requireFlag } from "./support/assert-key.js";
import { scenarios } from "./support/scenario.js";

import {
  Delta,
  DeltaOp,
  DriverError,
  IpcMessage,
  InMemoryOutbox,
  InMemoryStore,
  NodeSnapshot,
  OrSet,
  OutboxAck,
  Outbox,
  PeerEscalationRung,
  Progress,
  ResyncAction,
  ResyncCoordinator,
  ResyncRequest,
  Snapshot,
  SyncDriver,
  WireLwwRegister,
  WireStamp,
  peerEscalationRung,
  wireStampGreater,
} from "../src/index.js";
import { BarrierCell } from "../src/coordination.js";
import { QueueCell, QueuePushError, VecDequeStorage } from "../src/queue.js";
import { Context } from "../src/reactive.js";

import { specPath } from "./spec-corpus.cjs";

// Replays the canonical lazily-spec/conformance/reliable-sync fixtures against the
// native ResyncCoordinator / InMemoryOutbox / OrSet / WireLwwRegister, and
// round-trips the two control frames (ResyncRequest / OutboxAck) through JSON.
// Cross-language pin with lazily-rs / lazily-kt; backstop lazily-formal ReliableSync.lean.

const specDir = specPath("reliable-sync");

function loadFixture(name) {
  const path = join(specDir, name);
  assert.ok(
    existsSync(path),
    `missing canonical spec fixture ${path} — clone the lazily-spec sibling ` +
      `(git clone https://github.com/lazily-hub/lazily-spec.git ../lazily-spec)`,
  );
  return JSON.parse(readFileSync(path, "utf8"));
}

// Several fixtures here are replayed by NAME rather than by iteration, which is
// exactly the shape #lzscenariocoverage exists for: `liveness_orset_lww.json`
// carries four scenarios and this runner picked three, so the fourth simply never
// ran while both the coverage guard and the key guard stayed green.
//
// The SELECTION deliberately does not book (#lzscenariobodyskip). `.name` is a
// label read, and the `find` above walks past every scenario ahead of the match —
// booking here would credit each of those, and would credit a scenario this
// runner selected and then did nothing with. The booking rides on the scenario's
// payload instead, so it happens when the caller actually replays what it picked.
const scenario = (fx, name) => {
  const found = fx.scenarios.find((s) => s.name === name);
  assert.ok(found, `fixture has no scenario named ${name}`);
  return found;
};
const msg = (wire) => IpcMessage.fromWire(wire);

// -- receiver-side state model ----------------------------------------------
//
// Several fixtures state their outcome as a converged node map (`state_after`,
// `converged_nodes`) or as an op-accounting claim (`ops_lost`, `ops_doubled`).
// Those keys are the only ones that can tell "the coordinator returned Apply"
// apart from "the ops actually landed, once each": a coordinator that returned
// the right action while dropping or doubling the op list satisfies every epoch
// assertion in the corpus. Nothing in this runner folded a frame's ops before,
// so all of them were carried and never read.
//
// `{node: bytes}` is exactly the shape the fixtures use, so no translation layer
// stands between the observation and the claim.
function foldFrame(state, message) {
  if (message.isSnapshot) {
    state.clear();
    for (const node of message.snapshot.nodes) state.set(node.node, [...node.state.bytes]);
    return message.snapshot.nodes.length;
  }
  let applied = 0;
  for (const op of message.delta.ops) {
    if (op.node === undefined || op.payload === undefined) continue;
    state.set(op.node, [...op.payload.bytes]);
    applied += 1;
  }
  return applied;
}

const stateWire = (state) =>
  Object.fromEntries(
    [...state.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => [String(k), v]),
  );

const seedState = (wire) =>
  new Map(Object.entries(wire ?? {}).map(([node, bytes]) => [Number(node), [...bytes]]));

// Every (node, byte) an accepted frame carries, as a multiset, so a lost or
// doubled op is countable rather than merely invisible in the final state.
function opKeysOf(message) {
  if (message.isSnapshot) return [];
  return message.delta.ops
    .filter((op) => op.node !== undefined && op.payload !== undefined)
    .map((op) => `${op.node}=${[...op.payload.bytes].join(",")}`);
}

// -- control-frame serde round-trip -----------------------------------------

test("reliable-sync: ResyncRequest round-trips JSON", () => {
  const m = IpcMessage.resyncRequestMessage(new ResyncRequest({ fromEpoch: 2 }));
  const text = JSON.stringify(m.toWire());
  assert.equal(text, '{"ResyncRequest":{"from_epoch":2}}');
  assert.deepEqual(IpcMessage.decodeJson(text).toWire(), m.toWire());
});

test("reliable-sync: OutboxAck round-trips JSON", () => {
  const m = IpcMessage.outboxAckMessage(new OutboxAck({ throughEpoch: 41 }));
  const text = JSON.stringify(m.toWire());
  assert.equal(text, '{"OutboxAck":{"through_epoch":41}}');
  assert.deepEqual(IpcMessage.decodeJson(text).toWire(), m.toWire());
});

test("reliable-sync: generic Outbox owns cursor, prune, and replay", () => {
  const store = new InMemoryStore();
  const first = new Outbox(store);
  const one = IpcMessage.delta(new Delta({ baseEpoch: 0, epoch: 1 }));
  const two = IpcMessage.delta(new Delta({ baseEpoch: 1, epoch: 2 }));
  first.append(1, one);
  first.append(2, two);
  first.ackThrough(1);

  const reopened = new Outbox(store);
  assert.equal(reopened.ackedThrough, 1);
  assert.deepEqual(reopened.retainedEpochs(), [2]);
  assert.deepEqual(
    reopened.replayFrom(0).map(([epoch, msg]) => [epoch, msg.toWire()]),
    [[2, two.toWire()]],
  );
});

test("reliable-sync: outbox_store_protocol.json", () => {
  const fixture = loadFixture("outbox_store_protocol.json");
  assert.equal(fixture.model, "OutboxStore");

  for (const entry of scenarios(fixture)) {
    const store = new InMemoryStore();
    if (entry.save_cursor !== undefined) {
      const handles = { stale: new Outbox(store), current: new Outbox(store) };
      for (const write of entry.save_cursor) handles[write.handle].ackThrough(write.epoch);
      const observed = new Outbox(store);
      assertKey(entry.expect, "loaded_cursor", observed.ackedThrough, entry.name);
      continue;
    }
    const outbox = new Outbox(store);
    for (const epoch of entry.put_epochs) {
      outbox.append(epoch, IpcMessage.delta(new Delta({ baseEpoch: epoch - 1, epoch })));
    }
    if (entry.scan_after !== undefined) {
      assertKey(
        entry.expect,
        "epochs",
        outbox.replayFrom(entry.scan_after).map(([epoch]) => epoch),
        entry.name,
      );
    }
    for (const epoch of entry.ack_through ?? []) outbox.ackThrough(epoch);
    // `restart` SELECTS what every key below is read from, and is compared against
    // nothing itself (#lzflagcoercion). Truthiness let `"false"` reload from the
    // store while the entry reads as testing the live handle, and let a falsy
    // non-boolean observe the live outbox while the entry reads as testing crash
    // reload — whose cursor and retained suffix match the live ones, so the
    // scenario's whole claim went green over a replay that never restarted.
    const observed = requireFlag(entry.restart, `${entry.name}: restart`, false)
      ? new Outbox(store)
      : outbox;
    // Every key the entry carries is asserted, and an unmodelled one fails the
    // run rather than falling through — `in`, not `!== undefined`, so a key whose
    // canonical value IS `undefined` cannot slip past unchecked.
    for (const key of Object.keys(entry.expect)) {
      switch (key) {
        case "cursor":
          assertKey(entry.expect, "cursor", observed.ackedThrough, entry.name);
          break;
        case "loaded_cursor":
          assertKey(entry.expect, "loaded_cursor", observed.ackedThrough, entry.name);
          break;
        case "retained":
          assertKey(entry.expect, "retained", observed.retainedEpochs(), entry.name);
          break;
        case "epochs":
          break; // asserted above, against the `scan_after` replay
        case "replay":
        case "replay_from_zero":
          assertKey(
            entry.expect,
            key,
            observed.replayFrom(0).map(([epoch]) => epoch),
            entry.name,
          );
          break;
        default:
          assert.fail(`${entry.name}: unknown outbox_store_protocol expectation \`${key}\``);
      }
    }
  }
});

// -- multi_epoch_delta.json -------------------------------------------------

test("reliable-sync: multi_epoch_delta.json", () => {
  const fx = loadFixture("multi_epoch_delta.json");
  assert.equal(fx.kind, "ReliableSync");

  // The fixture's `assertions` block, decoded from the `wire` frame it ships.
  // Neither was touched before: the runner rebuilt bare epoch-only Deltas from
  // the scenarios, so `wire` was never decoded and all five keys — including
  // `op_count`, the one that would notice a dropped op list — went unread.
  const wireDelta = msg(fx.wire).delta;
  for (const key of Object.keys(fx.assertions)) {
    assertKeyWith(fx.assertions, key, (expected) => {
      switch (key) {
        case "base_epoch":
          assert.equal(wireDelta.baseEpoch, expected, key);
          break;
        case "epoch":
          assert.equal(wireDelta.epoch, expected, key);
          break;
        case "span":
          assert.equal(wireDelta.span(), expected, key);
          break;
        case "is_multi_epoch":
          assert.equal(wireDelta.epoch > wireDelta.baseEpoch + 1, expected, key);
          break;
        case "op_count":
          assert.equal(wireDelta.ops.length, expected, key);
          break;
        default:
          assert.fail(`multi_epoch_delta: unknown assertion key \`${key}\``);
      }
    });
  }

  for (const sc of scenarios(fx)) {
    const delta = msg({ Delta: sc.delta }).delta;
    const coord = new ResyncCoordinator(sc.receiver_last_epoch);
    const state = new Map();
    const res = coord.ingestDelta(delta);
    const applied = res.action === ResyncAction.Apply;
    if (applied) foldFrame(state, IpcMessage.delta(delta));

    for (const key of Object.keys(sc.expect)) {
      assertKeyWith(sc.expect, key, (expected) => {
        const where = `${sc.name}: ${key}`;
        switch (key) {
          case "action":
            assert.equal(res.action, ResyncAction[expected], where);
            break;
          case "applied":
            assert.equal(applied, expected, where);
            break;
          case "receiver_last_epoch_after":
            assert.equal(coord.lastEpoch, expected, where);
            break;
          case "request_from":
            assert.equal(res.fromEpoch, expected, where);
            break;
          // last_epoch jumps straight to `epoch`; it never stops at base+1, which
          // is where a receiver that folded the span as a run of unit deltas and
          // advanced per op would land.
          case "atomic_advance":
            assert.equal(
              coord.lastEpoch === delta.epoch && coord.lastEpoch !== delta.baseEpoch + 1,
              expected,
              where,
            );
            break;
          // batch = fold: the same ops delivered as unit deltas must leave the
          // same last_epoch AND the same node state. Comparing epochs alone would
          // pass on a receiver that advanced correctly and applied nothing.
          case "fold_equivalent": {
            const unitCoord = new ResyncCoordinator(sc.receiver_last_epoch);
            const unitState = new Map();
            for (const step of sc.equivalent_unit_fold ?? []) {
              const unit = msg({ Delta: step }).delta;
              if (unitCoord.ingestDelta(unit).action === ResyncAction.Apply) {
                foldFrame(unitState, IpcMessage.delta(unit));
              }
            }
            assert.equal(
              unitCoord.lastEpoch === coord.lastEpoch &&
                JSON.stringify(stateWire(unitState)) === JSON.stringify(stateWire(state)),
              expected,
              where,
            );
            break;
          }
          default:
            assert.fail(`${sc.name}: unknown expectation \`${key}\``);
        }
      });
    }
  }
});

// -- resync_gap_converge.json -----------------------------------------------

test("reliable-sync: resync_gap_converge.json", () => {
  const fx = loadFixture("resync_gap_converge.json");

  const sc = scenario(fx, "drop_suffix_then_resync_converges");
  const coord = new ResyncCoordinator(sc.start_last_epoch);
  const state = new Map();
  let requests = 0;
  for (const frame of sc.inbound) {
    // `dropped` decides whether the frame reaches the receiver at all, and with it
    // whether this entry's `expect_action` and `last_epoch_after` are asserted
    // (#lzflagcoercion). `if ("false")` is TRUE, so a string-spelled flag reads as
    // "this frame was delivered" while the replay drops it and skips both.
    if (requireFlag(frame.dropped, "drop_suffix_then_resync_converges: inbound.dropped", false)) {
      continue;
    }
    const res = coord.ingest(msg(frame.frame));
    if (frame.expect_action === "Apply") {
      assert.equal(res.action, ResyncAction.Apply);
    } else if (frame.expect_action === "RequestSnapshot") {
      requests++;
      assert.equal(res.action, ResyncAction.RequestSnapshot);
      assert.equal(res.fromEpoch, frame.request_from);
    } else {
      assert.equal(res.action, ResyncAction.Ignore);
    }
    if (res.action === ResyncAction.Apply) foldFrame(state, msg(frame.frame));
    assert.equal(coord.lastEpoch, frame.last_epoch_after);
  }

  // The receiver that missed nothing. `equals_no_drop_receiver` is the whole
  // claim of the scenario — that resync CONVERGES, not merely that it stops
  // requesting — and neither it nor `converged_nodes` was read before, so the
  // dropped-suffix receiver's graph was never compared to anything.
  const whole = new ResyncCoordinator(sc.start_last_epoch);
  const wholeState = new Map();
  for (const frame of sc.inbound) {
    if (!frame.frame) continue;
    if (whole.ingest(msg(frame.frame)).action === ResyncAction.Apply) {
      foldFrame(wholeState, msg(frame.frame));
    }
  }

  for (const key of Object.keys(sc.expect)) {
    if (key === "converged_nodes") {
      // The whole-object deep equality IS the key-set check, in both directions
      // (#lzsubblockkeyset): a node the fixture declares and this run never
      // converged, and one this run grew that the fixture omits, each fail here.
      assertKey(sc.expect, key, stateWire(state), `drop_suffix_then_resync_converges: ${key}`);
      continue;
    }
    assertKeyWith(sc.expect, key, (expected) => {
      const where = `drop_suffix_then_resync_converges: ${key}`;
      switch (key) {
        case "final_last_epoch":
          assert.equal(coord.lastEpoch, expected, where);
          break;
        case "resync_requests_emitted":
          assert.equal(requests, expected, where);
          break;
        case "equals_no_drop_receiver":
          assert.equal(
            JSON.stringify(stateWire(state)) === JSON.stringify(stateWire(wholeState)),
            expected,
            where,
          );
          break;
        default:
          assert.fail(`drop_suffix_then_resync_converges: unknown expectation \`${key}\``);
      }
    });
  }

  const single = scenario(fx, "single_request_per_gap");
  const c2 = new ResyncCoordinator(single.start_last_epoch);
  let req2 = 0;
  for (const frame of single.inbound) {
    if (c2.ingest(msg(frame.frame)).action === ResyncAction.RequestSnapshot) req2++;
  }
  for (const key of Object.keys(single.expect)) {
    assertKeyWith(single.expect, key, (expected) => {
      const where = `single_request_per_gap: ${key}`;
      switch (key) {
        case "final_last_epoch":
          assert.equal(c2.lastEpoch, expected, where);
          break;
        case "resync_requests_emitted":
          assert.equal(req2, expected, where);
          break;
        default:
          assert.fail(`single_request_per_gap: unknown expectation \`${key}\``);
      }
    });
  }
});

// -- idempotent_redelivery.json ---------------------------------------------

test("reliable-sync: idempotent_redelivery.json", () => {
  const fx = loadFixture("idempotent_redelivery.json");
  for (const name of ["replayed_delta_is_ignored", "duplicate_current_head_is_ignored"]) {
    const sc = scenario(fx, name);
    const coord = new ResyncCoordinator(sc.start_last_epoch);
    // The state the receiver already holds. Folding it is what makes the
    // redelivery test real: the replayed frame in the first scenario carries
    // node 1 = 99, so a receiver that double-applied would be caught HERE and
    // nowhere else — every epoch assertion in this fixture stays satisfied.
    const state = seedState(sc.state_before);
    for (const frame of sc.inbound) {
      const result = coord.ingest(msg(frame.frame));
      assert.equal(result.action, ResyncAction.Ignore, name);
      if (result.action === ResyncAction.Apply) foldFrame(state, msg(frame.frame));
      assert.equal(coord.lastEpoch, frame.last_epoch_after);
    }
    for (const key of Object.keys(sc.expect)) {
      if (key === "state_after") {
        // Whole-object deep equality against the fixture's own map IS the
        // key-set check, in both directions (#lzsubblockkeyset).
        assertKey(sc.expect, key, stateWire(state), `${name}: ${key}`);
        continue;
      }
      assertKeyWith(sc.expect, key, (expected) => {
        const where = `${name}: ${key}`;
        switch (key) {
          case "final_last_epoch":
            assert.equal(coord.lastEpoch, expected, where);
            break;
          case "net_effect_unchanged":
            assert.equal(
              JSON.stringify(stateWire(state)) ===
                JSON.stringify(stateWire(seedState(sc.state_before))),
              expected,
              where,
            );
            break;
          default:
            assert.fail(`${name}: unknown expectation \`${key}\``);
        }
      });
    }
  }
});

// -- a reference file-backed durable outbox (crash-replay test helper) --------

class FileOutbox {
  constructor(path) {
    this.path = path;
    this.ackedThrough = 0;
    if (!existsSync(path)) writeFileSync(path, "");
  }

  #readAll() {
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => {
        const [epoch, wire] = JSON.parse(l);
        return [epoch, IpcMessage.fromWire(wire)];
      });
  }

  append(epoch, m) {
    appendFileSync(this.path, `${JSON.stringify([epoch, m.toWire()])}\n`);
  }

  ackThrough(epoch) {
    if (epoch > this.ackedThrough) this.ackedThrough = epoch;
    const retained = this.#readAll().filter(([e]) => e > this.ackedThrough);
    writeFileSync(
      this.path,
      retained.map(([e, m]) => `${JSON.stringify([e, m.toWire()])}\n`).join(""),
    );
  }

  replayFrom(cursor) {
    return this.#readAll()
      .filter(([e]) => e > cursor)
      .sort((a, b) => a[0] - b[0]);
  }

  retainedEpochs() {
    return this.#readAll()
      .map(([e]) => e)
      .sort((a, b) => a - b);
  }
}

const framesOf = (sc, key) => sc[key].map((e) => [e.epoch, IpcMessage.fromWire(e.frame)]);

// -- outbox_replay_after_crash.json -----------------------------------------

test("reliable-sync: outbox_replay_after_crash.json", () => {
  const fx = loadFixture("outbox_replay_after_crash.json");
  const sc = scenario(fx, "crash_between_append_and_ack_replays_on_reconnect");
  const appended = framesOf(sc, "appended");
  const ack = sc.ack_through;
  const cursor = sc.reconnect_cursor;

  const dir = mkdtempSync(join(tmpdir(), "lz_outbox_js_"));
  const path = join(dir, "outbox.jsonl");

  const mem = new InMemoryOutbox();
  let file = new FileOutbox(path);
  for (const [e, m] of appended) {
    mem.append(e, m);
    file.append(e, m);
  }
  mem.ackThrough(ack);
  file.ackThrough(ack);

  assertKey(sc.expect, "retained_after_ack", mem.retainedEpochs());
  assertKey(sc.expect, "retained_after_ack", file.retainedEpochs());

  // "crash": reopen the durable file outbox from disk.
  file = new FileOutbox(path);
  const replay = file.replayFrom(cursor);

  const coord = new ResyncCoordinator(cursor);
  const applied = [];
  const landed = [];
  for (const [, m] of replay) {
    if (coord.ingest(m).action === ResyncAction.Apply) {
      applied.push(coord.lastEpoch);
      landed.push(...opKeysOf(m));
    }
  }
  // Every op the sender appended ABOVE the reconnect cursor must land exactly
  // once. Below it, nothing may be re-applied — that is the "doubled" half.
  const owed = appended.filter(([e]) => e > cursor).flatMap(([, m]) => opKeysOf(m));
  const alreadySeen = appended.filter(([e]) => e <= cursor).flatMap(([, m]) => opKeysOf(m));
  const lost = owed.filter((k) => !landed.includes(k)).length;
  const doubled =
    landed.filter((k, i) => landed.indexOf(k) !== i).length +
    landed.filter((k) => alreadySeen.includes(k)).length;

  for (const key of Object.keys(sc.expect)) {
    assertKeyWith(sc.expect, key, (expected) => {
      const where = `${sc.name}: ${key}`;
      switch (key) {
        case "retained_after_ack":
          assert.deepEqual(mem.retainedEpochs(), expected, where);
          break;
        case "replayed_from_cursor":
          assert.deepEqual(
            replay.map(([e]) => e),
            expected,
            where,
          );
          break;
        // Order, not just membership: at-least-once replay that arrives out of
        // order fails the base_epoch chain, and `replayed_from_cursor` compared as
        // a set would not have seen it.
        case "replay_order":
          assert.deepEqual(
            replay.map(([e]) => e),
            expected,
            where,
          );
          break;
        case "receiver_applies":
          assert.deepEqual(applied, expected, where);
          break;
        case "receiver_last_epoch_after":
          assert.equal(coord.lastEpoch, expected, where);
          break;
        case "ops_lost":
          assert.equal(lost, expected, where);
          break;
        case "ops_doubled":
          assert.equal(doubled, expected, where);
          break;
        // The property the whole fixture is named for. At-least-once delivery plus
        // idempotent apply = exactly-once EFFECT; the epoch keys above cannot see
        // it because they never look at the ops.
        case "exactly_once_effect":
          assert.equal(lost === 0 && doubled === 0, expected, where);
          break;
        default:
          assert.fail(`${sc.name}: unknown expectation \`${key}\``);
      }
    });
  }

  // send_failure_retains_frame_for_next_tick
  const sc2 = scenario(fx, "send_failure_retains_frame_for_next_tick");
  const mem2 = new InMemoryOutbox();
  for (const [e, m] of framesOf(sc2, "appended")) mem2.append(e, m);
  // The send is modelled as failing: nothing is acked, so nothing is pruned.
  const resent = mem2.replayFrom(sc2.expect.retained[0] - 1).map(([e]) => e);
  const appendedEpochs = framesOf(sc2, "appended").map(([e]) => e);
  for (const key of Object.keys(sc2.expect)) {
    assertKeyWith(sc2.expect, key, (expected) => {
      const where = `${sc2.name}: ${key}`;
      switch (key) {
        case "retained":
          assert.deepEqual(mem2.retainedEpochs(), expected, where);
          break;
        // Append-before-send: a failed send leaves the frame durable, which is
        // exactly what the pre-outbox bug did not do.
        case "frame_retained_after_failed_send":
          assert.equal(
            appendedEpochs.every((e) => mem2.retainedEpochs().includes(e)),
            expected,
            where,
          );
          break;
        case "resent_on_next_tick":
          assert.deepEqual(resent, expected, where);
          break;
        // The pre-outbox defect: bumping the out-epoch before the send left a hole
        // no later tick could fill. A gap is permanent iff some appended epoch is
        // neither retained nor re-sent.
        case "permanent_gap":
          assert.equal(
            appendedEpochs.some((e) => !resent.includes(e)),
            expected,
            where,
          );
          break;
        default:
          assert.fail(`${sc2.name}: unknown expectation \`${key}\``);
      }
    });
  }

  rmSync(dir, { recursive: true, force: true });
});

// -- liveness_orset_lww.json ------------------------------------------------

const stamp = (o) => new WireStamp({ wallTime: o.wall_time, logical: o.logical, peer: o.peer });

// Fold an OR-set op list into a fresh OrSet, so a scenario can be replayed in
// any order and any number of times.
function foldOrSet(ops, order = (o) => o) {
  const set = new OrSet();
  for (const op of order([...ops])) {
    // No closing arm (#lzscenariobodyskip): an unmatched `op.op` folded NOTHING
    // into the set, and `present`/`tags` were then asserted against a set the
    // fixture's op list never reached.
    if (op.op === "add") set.add(op.tag);
    else if (op.op === "remove") set.removeObserved(op.observed_tags);
    else throw new Error(`unknown OR-set op in fixture: ${op.op}`);
  }
  return set;
}

const reverse = (ops) => ops.reverse();

test("reliable-sync: liveness_orset_lww.json", () => {
  const fx = loadFixture("liveness_orset_lww.json");

  const add = scenario(fx, "open_set_add_wins_over_stale_remove");
  const set = foldOrSet(add.ops);
  for (const key of Object.keys(add.expect)) {
    assertKeyWith(add.expect, key, (expected) => {
      const where = `open_set_add_wins_over_stale_remove: ${key}`;
      switch (key) {
        case "present":
          assert.equal(set.present(), expected, where);
          break;
        // The mechanism, not just the verdict: `present` alone is satisfied by an
        // OR-set that ignores removes entirely. This pins that the doc stays open
        // BECAUSE the remove observed only the earlier tag.
        case "reason": {
          const removed = new Set(add.ops.flatMap((op) => op.observed_tags ?? []));
          const survivor = add.ops.find((op) => op.op === "add" && !removed.has(op.tag));
          assert.ok(survivor, where);
          assert.equal(`add_tag_${survivor.tag}_not_observed_by_remove`, expected, where);
          break;
        }
        // A join semilattice: delivery order cannot change the result.
        case "order_independent":
          assert.equal(foldOrSet(add.ops, reverse).present() === set.present(), expected, where);
          break;
        // Re-delivering every op applies nothing new (state-based idempotence).
        case "redeliver_applied_count": {
          const before = `${[...set.adds].sort()}|${[...set.removes].sort()}`;
          const again = foldOrSet([...add.ops, ...add.ops]);
          const after = `${[...again.adds].sort()}|${[...again.removes].sort()}`;
          assert.equal(before === after ? 0 : 1, expected, where);
          break;
        }
        default:
          assert.fail(`open_set_add_wins_over_stale_remove: unknown expectation \`${key}\``);
      }
    });
  }

  const lww = scenario(fx, "lww_alive_highest_stamp_wins");
  const foldLww = (ops) => {
    const reg = new WireLwwRegister(stamp(ops[0].stamp), ops[0].value);
    for (const op of ops.slice(1)) reg.set(stamp(op.stamp), op.value);
    return reg;
  };
  const reg = foldLww(lww.ops);
  for (const key of Object.keys(lww.expect)) {
    assertKeyWith(lww.expect, key, (expected) => {
      const where = `lww_alive_highest_stamp_wins: ${key}`;
      switch (key) {
        case "value":
          assert.equal(reg.value, expected, where);
          break;
        // Which op won, not just what value survived: a register resolving by
        // arrival order lands on the same value whenever the last write happens to
        // carry the highest stamp, and this fixture is built so it does not.
        case "resolution": {
          assert.equal(expected, "max_stamp", where);
          const winner = lww.ops.reduce((best, op) =>
            wireStampGreater(stamp(op.stamp), stamp(best.stamp)) ? op : best,
          );
          assert.equal(reg.value, winner.value, where);
          break;
        }
        case "order_independent":
          assert.equal(foldLww([...lww.ops].reverse()).value === reg.value, expected, where);
          break;
        default:
          assert.fail(`lww_alive_highest_stamp_wins: unknown expectation \`${key}\``);
      }
    });
  }

  const death = scenario(fx, "whole_editor_death_cascades");
  // `.filter((e) => e.present)` is a truthiness verdict with no `if` in sight
  // (#lzsiblingrunnermasking): the callback's return value IS the decision, so a
  // `"false"` entry read as absent-from-the-open-set while the model kept it, and
  // `live_docs_before` then asserted a doc list the fixture never described. The
  // whole liveness model below is driven from this filter.
  const open = death.open_set
    .filter((e) =>
      requireFlag(e.present, `whole_editor_death_cascades: open_set[${e.key}].present`),
    )
    .map((e) => {
      const [doc, pid] = e.key.split("/");
      return [doc, Number(pid.replace("pid", ""))];
    });
  const alive = new Map();
  for (const [pid, v] of Object.entries(death.alive_before)) {
    alive.set(
      Number(pid),
      new WireLwwRegister(new WireStamp({ wallTime: 1, logical: 0, peer: 1 }), v),
    );
  }
  // `alive.get(p)?.value` is the fixture's own `alive_before` value (and, after the
  // op, the fixture's `op.value`) carried through an LWW register. `=== true` is
  // the shape lazily-go shipped: SILENTLY FALSE for a wrong type rather than an
  // error, so a string-spelled liveness flag dropped every doc of that pid and
  // `live_docs_before` asserted the cascade's own answer before the cascade ran.
  // `?.` still has to mean something, so absent stays a legitimate "not alive".
  const liveDocs = () =>
    [
      ...new Set(
        open
          .filter(([, p]) =>
            requireFlag(alive.get(p)?.value, `whole_editor_death_cascades: alive[${p}]`, false),
          )
          .map(([doc]) => doc),
      ),
    ].sort();
  const liveBefore = liveDocs();
  const op = death.op;
  const pid = Number(op.key.replace("alive/pid", ""));
  alive.get(pid).set(stamp(op.stamp), op.value);
  const live = liveDocs();

  for (const key of Object.keys(death.expect)) {
    assertKeyWith(death.expect, key, (expected) => {
      const where = `whole_editor_death_cascades: ${key}`;
      switch (key) {
        // Checked, not assumed. The "after" set alone does not say the cascade
        // happened — an aggregate that was already {docC} before the death would
        // satisfy it.
        case "live_docs_before":
          assert.deepEqual(liveBefore, [...expected].sort(), where);
          break;
        case "live_docs_after":
          assert.deepEqual(live, [...expected].sort(), where);
          break;
        case "cascade":
          assert.equal(live.length < liveBefore.length, expected, where);
          break;
        case "note":
          // Prose. Carries no assertion, and is consumed here so it cannot hide a
          // key that does.
          assert.equal(typeof expected, "string", where);
          break;
        default:
          assert.fail(`whole_editor_death_cascades: unknown expectation \`${key}\``);
      }
    });
  }

  // This scenario was in the fixture and replayed by nothing: the runner picked
  // its three scenarios by name and the fourth simply never ran, so the derived
  // per-doc aggregate — the property the fixture is FOR — went unchecked.
  const agg = scenario(fx, "derived_live_doc_aggregate_converges_under_retry");
  const foldAggregate = (ops) => {
    const sets = new Map();
    const regs = new Map();
    for (const o of ops) {
      if (o.register_kind === "orset") {
        if (!sets.has(o.key)) sets.set(o.key, new OrSet());
        // The `else` assumed `remove` (#lzscenariobodyskip).
        if (o.op === "add") sets.get(o.key).add(o.tag);
        else if (o.op === "remove") sets.get(o.key).removeObserved(o.observed_tags ?? []);
        else assert.fail(`${agg.name}: unknown OR-set op \`${o.op}\``);
      } else if (o.register_kind === "lww") {
        const existing = regs.get(o.key);
        if (existing) existing.set(stamp(o.stamp), o.value);
        else regs.set(o.key, new WireLwwRegister(stamp(o.stamp), o.value));
      } else {
        assert.fail(`${agg.name}: unknown register_kind \`${o.register_kind}\``);
      }
    }
    const docs = new Set();
    for (const [key, set] of sets) {
      const [doc, pidKey] = key.split("/");
      // `set.present()` is the OR-set's own observation; the register's value is
      // the fixture's `ops[].value`, so it is type-required rather than compared
      // with `=== true`, which is silently false for a wrong type
      // (#lzsiblingrunnermasking). A pid with no `alive/` register is not alive.
      const alivePid = requireFlag(
        regs.get(`alive/${pidKey}`)?.value,
        `${agg.name}: alive/${pidKey}`,
        false,
      );
      if (set.present() && alivePid) docs.add(doc);
    }
    return [...docs].sort();
  };
  const aggregate = foldAggregate(agg.ops);
  for (const key of Object.keys(agg.expect)) {
    assertKeyWith(agg.expect, key, (expected) => {
      const where = `${agg.name}: ${key}`;
      switch (key) {
        case "converged_live_docs":
          assert.deepEqual(aggregate, expected, where);
          break;
        case "order_independent":
          assert.equal(
            JSON.stringify(foldAggregate([...agg.ops].reverse())) === JSON.stringify(aggregate),
            expected,
            where,
          );
          break;
        case "redeliver_applied_count":
          assert.equal(
            JSON.stringify(foldAggregate([...agg.ops, ...agg.ops])) === JSON.stringify(aggregate)
              ? 0
              : 1,
            expected,
            where,
          );
          break;
        // Per-doc isolation: dropping one doc's ops removes only that doc.
        case "per_doc_isolation": {
          const isolated = aggregate.every(
            (doc) =>
              JSON.stringify(foldAggregate(agg.ops.filter((o) => !o.key.startsWith(`${doc}/`)))) ===
              JSON.stringify(aggregate.filter((d) => d !== doc)),
          );
          assert.equal(isolated, expected, where);
          break;
        }
        default:
          assert.fail(`${agg.name}: unknown expectation \`${key}\``);
      }
    });
  }
});

// -- SyncDriver (#sync-driver): the loop-shape mechanism over a scripted seam --
//
// A SimWorld-style deterministic transport pair mirroring lazily-rs: the sink
// records what the driver sends (and can be toggled "down" to model a
// disconnect); the source replays a scripted inbound stream (and can inject one
// read error). No threads, no real socket — every tick is a pure step. The seam
// carries no wire form of its own, so it has no conformance fixture (the
// message-sequence fixtures above already pin the driver's observable behavior);
// these unit tests pin the loop shape the spec § SyncDriver requires.

function makeWire() {
  return { sent: [], inbound: [], up: true, sourceErr: false };
}

// SnapshotProvider that answers ResyncRequest{from} with a snapshot at from + 5.
const snapAhead = { snapshot: (from) => IpcMessage.snapshot(new Snapshot({ epoch: from + 5 })) };
const zeroClock = { nowMillis: () => 0 };

function driverAt(wire, lastEpoch) {
  const sink = {
    send(m) {
      if (!wire.up) return false;
      wire.sent.push(m);
      return true;
    },
  };
  const source = {
    recv() {
      if (wire.sourceErr) {
        wire.sourceErr = false;
        throw new Error("scripted source read failure");
      }
      return wire.inbound.shift() ?? null;
    },
  };
  return new SyncDriver({
    sink,
    source,
    outbox: new InMemoryOutbox(),
    clock: zeroClock,
    provider: snapAhead,
    lastEpoch,
  });
}

const dframe = (base, epoch) => IpcMessage.delta(new Delta({ baseEpoch: base, epoch }));

test("sync-driver: drains append-before-send and retains until acked", () => {
  const wire = makeWire();
  const d = driverAt(wire, 0);
  d.enqueue(1, dframe(0, 1));
  d.enqueue(2, dframe(1, 2));
  let p = d.tick();
  assert.ok(p instanceof Progress);
  assert.equal(p.sent, 2, "both fresh frames pushed to the sink");
  assert.equal(wire.sent.length, 2);
  assert.equal(p.retained, 2, "appended-before-send, retained until acked");
  assert.equal(d.isStalled(), false);

  // Peer proves receipt → the outbox prunes and the resume cursor advances.
  wire.inbound.push(IpcMessage.outboxAckMessage(new OutboxAck({ throughEpoch: 2 })));
  p = d.tick();
  assert.equal(p.peerAckedThrough, 2);
  assert.equal(p.retained, 0, "acked frames pruned");
});

test("sync-driver: retains on send failure and replays on reconnect", () => {
  const wire = makeWire();
  const d = driverAt(wire, 0);
  wire.up = false; // sink down before the first send
  d.enqueue(1, dframe(0, 1));
  let p = d.tick();
  assert.equal(p.sent, 0);
  assert.equal(d.isStalled(), true, "a failed send stalls the driver");
  assert.equal(p.retained, 1, "frame retained in the outbox despite the failure");
  assert.equal(wire.sent.length, 0);
  assert.equal(d.stalledFor(250), 250, "stall duration is a host backoff signal");

  // Transport recovers → the unacked suffix replays from the ack cursor.
  wire.up = true;
  d.onReconnect();
  p = d.tick();
  assert.equal(d.isStalled(), false);
  assert.equal(p.sent, 1, "the retained frame is replayed");
  assert.ok(
    wire.sent.some((m) => m.isDelta && m.delta.epoch === 1),
    "the replayed delta reached the sink",
  );
});

test("sync-driver: applies inbound delta and advertises receiver cursor", () => {
  const wire = makeWire();
  const d = driverAt(wire, 0);
  wire.inbound.push(dframe(0, 1));
  const p = d.tick();
  assert.equal(p.applied.length, 1, "the applied frame is handed to the host");
  assert.equal(d.lastEpoch(), 1);
  assert.ok(
    wire.sent.some((m) => m.isOutboxAck && m.outboxAck.throughEpoch === 1),
    "an OutboxAck advertising the new cursor was sent",
  );
});

test("sync-driver: re-delivery is an idempotent no-op", () => {
  const wire = makeWire();
  const d = driverAt(wire, 0);
  wire.inbound.push(dframe(0, 1));
  assert.equal(d.tick().applied.length, 1);
  // Re-deliver the exact same frame (an outbox replay from the peer).
  wire.inbound.push(dframe(0, 1));
  const p = d.tick();
  assert.equal(p.applied.length, 0, "already-applied re-delivery is ignored");
  assert.equal(d.lastEpoch(), 1, "cursor does not double-advance");
});

test("sync-driver: requests a snapshot on an inbound gap", () => {
  const wire = makeWire();
  const d = driverAt(wire, 2);
  wire.inbound.push(dframe(3, 4)); // base 3 > last 2 → gap
  const p = d.tick();
  assert.equal(p.resyncRequested, true);
  assert.equal(p.applied.length, 0, "the gapped delta is not applied");
  assert.ok(
    wire.sent.some((m) => m.isResyncRequest && m.resyncRequest.fromEpoch === 2),
    "a ResyncRequest at the current cursor was emitted",
  );
});

test("sync-driver: answers a ResyncRequest with a provider snapshot", () => {
  const wire = makeWire();
  const d = driverAt(wire, 0);
  wire.inbound.push(IpcMessage.resyncRequestMessage(new ResyncRequest({ fromEpoch: 2 })));
  const p = d.tick();
  assert.equal(p.snapshotsServed, 1);
  assert.ok(
    wire.sent.some((m) => m.isSnapshot && m.snapshot.epoch === 7),
    "a covering snapshot (from + 5) was sent",
  );
});

test("sync-driver: surfaces a source read error as DriverError", () => {
  const wire = makeWire();
  const d = driverAt(wire, 0);
  wire.sourceErr = true;
  assert.throws(
    () => d.tick(),
    (e) => e instanceof DriverError && e.kind === "Source",
  );
});

test("sync-driver: gap then covering snapshot converges", () => {
  const wire = makeWire();
  const d = driverAt(wire, 2);
  wire.inbound.push(dframe(4, 5)); // gap
  d.tick();
  assert.equal(d.lastEpoch(), 2, "still stuck at the pre-gap cursor");
  wire.inbound.push(IpcMessage.snapshot(new Snapshot({ epoch: 5 })));
  const p = d.tick();
  assert.equal(p.applied.length, 1);
  assert.equal(d.lastEpoch(), 5, "snapshot restored convergence");
});

// -- coalesce_bounds_outbox.json ----------------------------------------------

/** A Snapshot message of a `foldFrame` state. */
const snapshotOf = (epoch, state) =>
  IpcMessage.snapshot(
    new Snapshot({
      epoch,
      nodes: [...state].map(([node, bytes]) => NodeSnapshot.payload(node, "bytes", bytes)),
    }),
  );

/** Assert every key of `block` against the observation of the same name. */
function assertObserved(block, observed, where) {
  assert.deepEqual(Object.keys(observed).sort(), Object.keys(block).sort(), where);
  for (const key of Object.keys(block)) {
    const value = observed[key];
    if (value instanceof Excuse) excuseKey(block, key, value.reason);
    else assertKey(block, key, value, where);
  }
}

class Excuse {
  constructor(reason) {
    this.reason = reason;
  }
}

/** An outbox holding `deltas`, and a receiver at `cursor` that has seen none of them. */
function stalledPeer(deltas, cursor) {
  const outbox = new InMemoryOutbox();
  for (const delta of deltas) outbox.append(delta.epoch, IpcMessage.delta(delta));
  return { outbox, receiver: new ResyncCoordinator(cursor) };
}

/** Deliver every retained frame; returns the actions and the applied messages. */
function deliver(outbox, receiver) {
  const actions = [];
  const applied = [];
  for (const [, message] of outbox.replayFrom(receiver.lastEpoch)) {
    const { action } = receiver.ingest(message);
    actions.push(action);
    if (action === ResyncAction.Apply) applied.push(message);
  }
  return { actions, applied };
}

const foldAll = (messages) => {
  const state = new Map();
  for (const message of messages) foldFrame(state, message);
  return stateWire(state);
};

const queueOps = (messages) => messages.flatMap((m) => m.delta.ops.map((op) => op.toWire()));

test("reliable-sync: coalesce_bounds_outbox.json", () => {
  const fx = loadFixture("coalesce_bounds_outbox.json");
  assert.equal(fx.model, "OutboxCoalesce");

  for (const sc of scenarios(fx)) {
    const from = sc.peer_acked_through;
    const deltas = (sc.appended ?? []).map((wire) => Delta.fromWire(wire));
    switch (sc.name) {
      case "state_suffix_collapses_to_snapshot": {
        const { outbox, receiver } = stalledPeer(deltas, from);
        assert.equal(outbox.retainedDepth(), sc.retained_before);

        const full = deliver(outbox, new ResyncCoordinator(from));
        assert.equal(sc.coalesce.mode, "snapshot_supersede");
        const wire = sc.coalesce.wire.Snapshot;
        const merged = new Map(wire.nodes.map((n) => [n.node, n.payload.Inline]));
        assert.equal(
          outbox.coalesceToSnapshot(wire.epoch, snapshotOf(wire.epoch, merged)),
          !requireFlag(sc.coalesce.declined, `${sc.name}: declined`),
        );
        assert.equal(outbox.retainedDepth(), sc.retained_after);

        const start = receiver.lastEpoch;
        const { actions, applied } = deliver(outbox, receiver);
        assert.deepEqual(
          applied.map((m) => m.isSnapshot),
          [true],
        );
        assertObserved(
          sc.expect,
          {
            receiver_from_last_epoch: start,
            action: actions.join(),
            receiver_last_epoch_after: receiver.lastEpoch,
            graph_equals_full_run:
              JSON.stringify(foldAll(applied)) === JSON.stringify(foldAll(full.applied)),
            effects_observed_identical: new Excuse(
              "the receiver folds node state and runs no effects, so nothing here observes " +
                "one; `graph_equals_full_run` is what the snapshot can be compared on",
            ),
          },
          sc.name,
        );
        break;
      }
      case "oplog_declines_snapshot_fuses_batch": {
        const { outbox, receiver } = stalledPeer(deltas, from);
        assert.equal(outbox.retainedDepth(), sc.retained_before);

        const unit = deliver(outbox, new ResyncCoordinator(from));
        const last = deltas.at(-1).epoch;
        assert.equal(
          !outbox.coalesceToSnapshot(last, snapshotOf(last, new Map())),
          requireFlag(sc.coalesce.declined_snapshot, `${sc.name}: declined_snapshot`),
        );
        assert.equal(outbox.retainedDepth(), sc.retained_before, "declining changes nothing");
        assert.equal(sc.coalesce.mode, "batch_fusion");
        assert.equal(outbox.fuseQueueBatch(), true);
        assert.equal(outbox.retainedDepth(), sc.frames_after);
        assert.deepEqual(outbox.replayFrom(from)[0][1].toWire(), sc.coalesce.wire);

        const start = receiver.lastEpoch;
        const { actions, applied } = deliver(outbox, receiver);
        // Each receiver appends to a queue, so order and count are both visible.
        const consume = (messages) => {
          const queue = new QueueCell(new Context());
          for (const op of queueOps(messages)) queue.tryPush(op.QueuePush.payload.Inline[0]);
          return queue.core.elements();
        };
        const appended = deltas.flatMap((d) => d.ops.map((op) => op.toWire()));
        const text = (ops) => ops.map((op) => JSON.stringify(op));
        const elements = consume(applied);
        assertObserved(
          sc.expect,
          {
            receiver_from_last_epoch: start,
            action: actions.join(),
            receiver_last_epoch_after: receiver.lastEpoch,
            order_preserved: text(queueOps(applied)).join() === text(appended).join(),
            fold_equivalent: elements.join() === consume(unit.applied).join(),
            // Fusing drops no element, so only a full source queue can bound them.
            memory_bounded_by: elements.length === appended.length ? "source_is_full" : "outbox",
            element_multiset_preserved:
              text(queueOps(applied)).sort().join() === text(appended).sort().join(),
          },
          sc.name,
        );
        break;
      }
      case "non_ack_fills_then_ack_drains_cursor_queue": {
        const outbox = new InMemoryOutbox();
        for (const epoch of sc.appended_epochs) outbox.append(epoch, dframe(epoch - 1, epoch));
        assert.equal(outbox.retainedDepth(), sc.retained_before_ack);
        const before = outbox.retainedEpochs();
        outbox.ackThrough(sc.outbox_ack.through_epoch);
        const after = outbox.retainedEpochs();
        const dequeued = before.filter((epoch) => !after.includes(epoch));
        assertObserved(
          sc.expect,
          {
            retained_after_ack: outbox.retainedDepth(),
            retained_epochs_after: after,
            dequeue_is_fifo_front: [...dequeued, ...after].join() === before.join(),
          },
          sc.name,
        );
        break;
      }
      default:
        assert.fail(`coalesce_bounds_outbox: unknown scenario \`${sc.name}\``);
    }
  }
});

test("reliable-sync: a snapshot replaces only the state frames it covers", () => {
  const set = (node, byte) => DeltaOp.cellSet(node, [byte]);
  const delta = (baseEpoch, epoch, ...ops) => new Delta({ baseEpoch, epoch, ops });
  const covering = (epoch) => snapshotOf(epoch, new Map([[1, [epoch]]]));
  const outboxOf = (...deltas) => stalledPeer(deltas, 0).outbox;

  const outbox = outboxOf(delta(0, 1, set(1, 1)), delta(1, 2, set(1, 2)), delta(2, 3, set(2, 3)));
  assert.equal(outbox.coalesceToSnapshot(2, covering(2)), true);
  assert.deepEqual(outbox.retainedEpochs(), [2, 3]);
  const receiver = new ResyncCoordinator(1);
  const { applied } = deliver(outbox, receiver);
  assert.equal(receiver.lastEpoch, 3);
  assert.deepEqual(foldAll(applied), { 1: [2], 2: [3] });

  const declines = (deltas, epoch, snapshot) => {
    const box = outboxOf(...deltas);
    const before = box.replayFrom(0).map(([at, m]) => [at, m.toWire()]);
    assert.equal(box.coalesceToSnapshot(epoch, snapshot), false);
    assert.deepEqual(
      box.replayFrom(0).map(([at, m]) => [at, m.toWire()]),
      before,
    );
  };
  // The delta 1 -> 4 would begin behind a receiver at 3.
  declines([delta(0, 1, set(1, 1)), delta(1, 4, set(2, 4))], 3, covering(3));
  declines([delta(0, 1, set(1, 1))], 1, covering(2));
  declines([delta(0, 1, set(1, 1))], 1, IpcMessage.delta(delta(0, 1)));
  declines([], 1, covering(1));
  for (const op of [DeltaOp.queuePush(7, [1]), DeltaOp.queuePop(7), DeltaOp.queueClose(7)]) {
    declines([delta(0, 1, set(1, 1)), delta(1, 2, op)], 2, covering(2));
  }
  const crdt = new InMemoryOutbox();
  crdt.append(1, IpcMessage.fromWire({ CrdtSync: { frontier: [], ops: [] } }));
  assert.equal(crdt.coalesceToSnapshot(1, covering(1)), false);

  const acked = outboxOf(delta(0, 1, set(1, 1)));
  acked.ackThrough(1);
  assert.equal(acked.coalesceToSnapshot(1, covering(1)), false);
});

test("reliable-sync: only a run of one queue direction is fused", () => {
  const push = (value) => DeltaOp.queuePush(7, [value]);
  const pop = DeltaOp.queuePop(7);
  const fuse = (...opLists) => {
    const deltas = opLists.map((ops, i) => new Delta({ baseEpoch: i, epoch: i + 1, ops }));
    const { outbox } = stalledPeer(deltas, 0);
    const before = queueOps(outbox.replayFrom(0).map(([, m]) => m));
    const fused = outbox.fuseQueueBatch();
    assert.deepEqual(queueOps(outbox.replayFrom(0).map(([, m]) => m)), before);
    return [fused, outbox.retainedEpochs()];
  };
  assert.deepEqual(fuse([push(1)], [push(2), push(3)], [pop], [push(4)]), [true, [2, 3, 4]]);
  assert.deepEqual(fuse([pop], [pop]), [true, [2]]);
  assert.deepEqual(fuse([push(1)], [pop], [push(2)]), [false, [1, 2, 3]]);
  assert.deepEqual(fuse([push(1), pop], [push(2)]), [false, [1, 2]]);
  assert.deepEqual(fuse([DeltaOp.queueClose(7)], [DeltaOp.queueClose(7)]), [false, [1, 2]]);
  assert.deepEqual(fuse([], []), [false, [1, 2]]);
  assert.deepEqual(fuse([DeltaOp.cellSet(1, [1])], [push(1)], [push(2)]), [false, [1, 2, 3]]);

  // A gap in the epochs ends the run.
  const gap = stalledPeer(
    [
      new Delta({ baseEpoch: 0, epoch: 1, ops: [push(1)] }),
      new Delta({ baseEpoch: 2, epoch: 3, ops: [push(2)] }),
    ],
    0,
  );
  assert.equal(gap.outbox.fuseQueueBatch(), false);

  // A store that cannot replace frames in one step keeps them as they are.
  const plain = new InMemoryStore();
  plain.replaceThrough = undefined;
  const outbox = new Outbox(plain);
  for (const epoch of [1, 2]) {
    outbox.append(
      epoch,
      IpcMessage.delta(new Delta({ baseEpoch: epoch - 1, epoch, ops: [push(epoch)] })),
    );
  }
  assert.equal(outbox.fuseQueueBatch(), false);
  assert.deepEqual(outbox.retainedEpochs(), [1, 2]);
});

test("reliable-sync: reclaiming drops the unacked frames and keeps the cursor", () => {
  const outbox = new InMemoryOutbox();
  outbox.reclaimUnacked();
  for (const epoch of [1, 2, 3]) outbox.append(epoch, dframe(epoch - 1, epoch));
  outbox.ackThrough(1);
  outbox.reclaimUnacked();
  assert.equal(outbox.retainedDepth(), 0);
  assert.equal(outbox.ackedThrough, 1);
  outbox.append(4, dframe(3, 4));
  assert.deepEqual(outbox.retainedEpochs(), [4]);
});

// -- liveness_lease_eviction.json ---------------------------------------------

// The fixture calls three unacked frames a full outbox and names no number.
const WATERMARK = 3;

/** One peer channel: the sender's driver and outbox, and the peer's lease and presence. */
function peerChannel(name) {
  const wire = makeWire();
  const driver = driverAt(wire, 0);
  const lease = new WireLwwRegister(new WireStamp({ wallTime: 1, logical: 0, peer: 1 }), true);
  const presence = new OrSet();
  presence.add(`${name}@1`);
  return {
    wire,
    driver,
    lease,
    presence,
    send(epochs) {
      for (const epoch of epochs) driver.enqueue(epoch, dframe(epoch - 1, epoch));
      driver.tick();
    },
    ack(through) {
      wire.inbound.push(IpcMessage.outboxAckMessage(new OutboxAck({ throughEpoch: through })));
      driver.tick();
    },
    expireLease() {
      lease.set(new WireStamp({ wallTime: 2, logical: 0, peer: 1 }), false);
    },
    isFull: () => driver.outbox.retainedDepth() >= WATERMARK,
    rung(health = {}) {
      return peerEscalationRung({
        leaseFresh: lease.value,
        isFull: this.isFull(),
        partitioned: driver.isStalled(),
        ...health,
      });
    },
  };
}

/** A storage backend that takes writes only on the side of a partition with a quorum. */
function quorumStorage(quorum) {
  const storage = new VecDequeStorage();
  return {
    tryPush: (value) => (quorum.isOpen() ? storage.tryPush(value) : QueuePushError.Full),
    tryPop: () => storage.tryPop(),
    len: () => storage.len(),
    isClosed: () => storage.isClosed(),
    close: () => storage.close(),
  };
}

test("reliable-sync: liveness_lease_eviction.json", () => {
  const fx = loadFixture("liveness_lease_eviction.json");
  assert.equal(fx.model, "PartitionEviction");

  for (const sc of scenarios(fx)) {
    switch (sc.name) {
      case "slow_peer_backpressured_not_evicted": {
        const channels = {};
        for (const [name, peer] of Object.entries(sc.peers)) {
          const channel = (channels[name] = peerChannel(name));
          if (!requireFlag(peer.lease_fresh, `${sc.name}: ${name}`)) channel.expireLease();
          channel.send([1, 2, 3]);
          channel.ack(peer.acked_through);
          assert.equal(channel.driver.outbox.retainedDepth(), peer.retained, name);
        }
        const { A, B } = channels;
        // B does not hold A back: A's next frame goes out and is acked while B is full.
        A.send([4]);
        A.ack(4);
        const delivered = A.wire.sent.filter((m) => m.isDelta).map((m) => m.delta.epoch);
        assertObserved(
          sc.expect,
          {
            B_evicted: B.rung() === PeerEscalationRung.Evict,
            B_is_full: B.isFull(),
            A_stalled_by_B:
              A.rung() !== PeerEscalationRung.Healthy || delivered.join() !== "1,2,3,4",
            rung: B.rung(),
          },
          sc.name,
        );
        break;
      }
      case "lease_expiry_evicts_and_reclaims": {
        const peer = sc.peers.B;
        const B = peerChannel("B");
        B.wire.up = false;
        B.send([1]);
        for (const epoch of [2, 3]) B.driver.outbox.append(epoch, dframe(epoch - 1, epoch));
        assert.equal(B.driver.outbox.retainedDepth(), peer.retained_before);
        assert.equal(B.driver.outbox.ackedThrough, peer.acked_through);
        const whileFresh = B.rung();
        assert.equal(whileFresh, PeerEscalationRung.RetainAndReplay);

        if (!requireFlag(peer.lease_fresh, `${sc.name}: B`)) B.expireLease();
        const rung = B.rung();
        if (rung === PeerEscalationRung.Evict) {
          B.presence.removeObserved([...B.presence.adds]);
          B.driver.outbox.reclaimUnacked();
        }
        assertObserved(
          sc.expect,
          {
            B_evicted: rung === PeerEscalationRung.Evict,
            orset_presence_removed: !B.presence.present(),
            outbox_reclaimed: B.driver.outbox.retainedDepth() === 0,
            // The backlog is the same before and after; only the lease changed.
            eviction_gated_on: whileFresh === rung ? "backlog" : "lease_expiry",
            rung,
          },
          sc.name,
        );
        break;
      }
      case "evicted_peer_rejoins_fresh_full_resync": {
        const final = sc.sender_final_epoch;
        // The fixture has no frames, so the sender writes one value per epoch.
        const history = Array.from({ length: final }, (_, i) =>
          IpcMessage.delta(
            new Delta({ baseEpoch: i, epoch: i + 1, ops: [DeltaOp.cellSet(i % 3, [i])] }),
          ),
        );
        const senderState = new Map();
        for (const message of history) foldFrame(senderState, message);

        const wire = makeWire();
        const sender = driverAt(wire, 0);
        sender.provider = { snapshot: () => snapshotOf(final, senderState) };
        wire.up = false;
        for (const message of history) sender.outbox.append(message.delta.epoch, message);
        const presence = new OrSet();
        presence.add("B@1");
        const observedByEviction = [...presence.adds];
        sender.outbox.reclaimUnacked();

        // B is back: it adds itself again before the lagging remove arrives.
        presence.add("B@2");
        presence.removeObserved(observedByEviction);
        const receiver = new ResyncCoordinator(sc.returning_peer_last_epoch);
        wire.up = true;
        wire.inbound.push(
          IpcMessage.resyncRequestMessage(new ResyncRequest({ fromEpoch: receiver.lastEpoch })),
        );
        sender.onReconnect();
        sender.tick();

        const frames = wire.sent.filter((m) => m.isSnapshot || m.isDelta);
        const actions = frames.map((m) => receiver.ingest(m).action);
        assertObserved(
          sc.expect,
          {
            action: actions.join(),
            adopts_snapshot: frames.some((m) => m.isSnapshot),
            replays_stale_cursor: frames.some((m) => m.isDelta),
            receiver_last_epoch_after: receiver.lastEpoch,
            graph_equals_full_run:
              JSON.stringify(foldAll(frames)) === JSON.stringify(foldAll(history)),
            add_wins_over_stale_remove: presence.present(),
          },
          sc.name,
        );
        break;
      }
      case "distributed_queue_minority_blocks_writes_cap": {
        const ctx = new Context();
        const side = (peers) => {
          const quorum = BarrierCell.quorum(ctx, 3);
          for (const peer of peers) quorum.arrive(peer);
          return { quorum, queue: new QueueCell(ctx, {}, quorumStorage(quorum)) };
        };
        const majority = side([1, 2]);
        const minority = side([3]);
        for (const [name, { quorum }] of Object.entries({ majority, minority })) {
          const flag = requireFlag(sc.queue[`${name}_has_quorum`], `${sc.name}: ${name}`);
          assert.equal(quorum.isOpen(), flag, name);
        }
        assert.equal(majority.queue.tryPush("a").returns, null);
        const refused = minority.queue.tryPush("b").returns !== null && minority.queue.len() === 0;

        // The same partition over a state cell: both sides write, and the join agrees.
        const written = (wallTime, peer, value) =>
          new WireLwwRegister(new WireStamp({ wallTime, logical: 0, peer }), value);
        const [left, right] = [written(5, 1, "left"), written(6, 3, "right")];
        const [healedLeft, healedRight] = [written(5, 1, "left"), written(6, 3, "right")];
        healedLeft.join(right);
        healedRight.join(left);

        const B = peerChannel("B");
        B.wire.up = false;
        B.send([1]);
        assertObserved(
          sc.expect,
          {
            minority_writes_blocked: refused,
            // The minority still answers, without the element the majority took.
            minority_reads_may_be_stale: minority.queue.len() < majority.queue.len(),
            peer_dropped_on_partition: B.rung() === PeerEscalationRung.Evict,
            queue_convergence_model: refused ? "CP" : "AP",
            state_cell_convergence_model: healedLeft.value === healedRight.value ? "AP" : "CP",
          },
          sc.name,
        );
        break;
      }
      default:
        assert.fail(`liveness_lease_eviction: unknown scenario \`${sc.name}\``);
    }
  }
});

test("reliable-sync: the escalation rung of a peer", () => {
  const { Healthy, Backpressure, RetainAndReplay, Evict } = PeerEscalationRung;
  for (const [health, rung] of [
    [{ leaseFresh: true }, Healthy],
    [{ leaseFresh: true, isFull: true }, Backpressure],
    [{ leaseFresh: true, partitioned: true }, RetainAndReplay],
    [{ leaseFresh: true, isFull: true, partitioned: true }, RetainAndReplay],
    [{ leaseFresh: true, uncoalescibleOverflow: true }, Evict],
    [{ leaseFresh: false }, Evict],
  ]) {
    assert.equal(peerEscalationRung(health), rung, JSON.stringify(health));
  }
  assert.throws(() => peerEscalationRung({}), TypeError);
  assert.throws(() => peerEscalationRung({ leaseFresh: "false" }), TypeError);
});
