// Every benchmark still runs.
//
// The benchmarks sit outside the test suite, so an API rename or a rewritten
// line in `src/reactive.js` used to break them without a red run anywhere. This
// runs each one for real, in its short mode (`BENCH_SMOKE=1`: every case, few
// samples, small sizes). It judges that the cases run, never how fast they are.
//
// The files are discovered, not listed: a new benchmark is covered from its
// first commit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIBRARY = new Set(["harness.mjs"]);
const BENCHMARKS = readdirSync(join(repoRoot, "bench")).filter(
  (name) => name.endsWith(".mjs") && !LIBRARY.has(name),
);

function runNode(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 1 << 26,
    env: { ...process.env, BENCH_SMOKE: "1", BENCH_FORMAT: "json" },
  });
  assert.equal(result.error, undefined, `${args.join(" ")} did not start: ${result.error}`);
  assert.equal(
    result.status,
    0,
    `${args.join(" ")} failed (${result.signal ?? result.status}):\n${result.stdout}${result.stderr}`,
  );
  return result.stdout;
}

// Every number a benchmark reports, so that a NaN or an infinity (which JSON
// spells `null`) in any column is seen.
function assertMeasured(value, path) {
  if (typeof value === "string") return;
  // `scale` has no per-cell figure for the viewport case.
  if (value === null && path.endsWith("viewport_recalc.perCellNs")) return;
  if (typeof value === "number") return assert.ok(Number.isFinite(value), path);
  assert.ok(value !== null && typeof value === "object", `${path} is ${value}`);
  const entries = Object.entries(value);
  assert.ok(entries.length > 0, `${path} is empty`);
  for (const [key, child] of entries) assertMeasured(child, `${path}.${child?.name ?? key}`);
}

test("the bench directory holds benchmarks", () => {
  assert.ok(BENCHMARKS.length > 0, "no benchmark was discovered");
});

for (const name of BENCHMARKS) {
  test(`bench/${name} runs every case`, () => {
    const { smoke, results } = JSON.parse(runNode(["--expose-gc", `bench/${name}`, "--json"]));
    // A benchmark that ignores the short mode would run for minutes here.
    assert.equal(smoke, true, `bench/${name} does not support BENCH_SMOKE`);
    assertMeasured(results, "results");
  });
}

test("BENCHMARKS.md lists exactly the cases that the benchmarks produce", () => {
  runNode(["scripts/run-benchmarks.mjs", "--check"]);
});
