import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  rmSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./research_queue.py", import.meta.url));
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "research-queue-"));
  const env = { ...process.env };
  delete env.TRADEJS_NIGHTLY_RUN;
  delete env.TRADEJS_RESEARCH_LEASE;
  const run = (args, extra = {}) =>
    spawnSync("python3", ["-I", "-B", script, ...args], {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: 10000,
    });
  const child = (args, extra = {}) =>
    spawn("python3", ["-I", "-B", script, ...args], {
      cwd,
      env: { ...env, ...extra },
      stdio: ["ignore", "ignore", "pipe"],
    });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = (name) => join(cwd, name);
  const reserve = (id) =>
    run([
      "reserve",
      "--event",
      id,
      "--at",
      "2026-01-01T22:00:00Z",
    ]).stdout.trim();
  return { file, reserve, run, child };
}
test("a verified result survives a crash before rename, changed evidence cannot silently rerun", (t) => {
  const { file, run } = fixture(t);
  writeFileSync(file("plan"), "one");
  const cmd = [
    "run",
    "--key",
    "a",
    "--input",
    "plan",
    "--result",
    "result",
    "--",
    process.execPath,
    "-e",
    "require('node:fs').writeFileSync('result','ok',{flag:'wx'})",
  ];
  const first = run(cmd);
  assert.equal(first.status, 0, first.stderr);
  const receipt = file("data/research/.queue/receipts/a.json");
  renameSync(receipt, receipt.replace(/\.json$/, ".pending"));
  assert.equal(run(cmd).status, 0);
  assert.ok(existsSync(receipt));
  writeFileSync(file("result"), "changed");
  assert.match(run(cmd).stderr, /Changed inputs/);
  writeFileSync(file("result"), "ok");
  writeFileSync(file("plan"), "two");
  assert.match(run(cmd).stderr, /Changed inputs/);
  assert.equal(
    run(["run", "--", process.execPath, "-e", "process.exit(7)"]).status,
    7,
  );
});
test("manual runs serialize, distinct nights can overlap and duplicate deliveries cannot", async (t) => {
  const { file, run, child, reserve } = fixture(t);
  const day = file("data/research/nightly/2026-01-02");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, "summary.md"), "legacy");
  const one = reserve("one"),
    two = reserve("two");
  assert.ok(one.endsWith("2026-01-02/run-02"));
  assert.equal(reserve("one"), one);
  assert.ok(two.endsWith("run-03"));
  const start = (id, env = {}) => {
    const p = child(
      [
        "run",
        "--",
        process.execPath,
        "-e",
        "const fs=require('node:fs');fs.writeFileSync(process.argv[1],'started');let attempts=0;const timer=setInterval(()=>{if(fs.existsSync('release')||attempts++>300)clearInterval(timer)},30)",
        id,
      ],
      env,
    );
    return once(p, "exit");
  };
  const ready = async (name) => {
    for (let i = 0; i < 100 && !existsSync(file(name)); i++) await wait(40);
    assert.ok(existsSync(file(name)), name);
  };
  const manual = start("first");
  await ready("first");
  const later = start("second");
  const night = start("night", { TRADEJS_NIGHTLY_RUN: one });
  await ready("night");
  const other = start("other", { TRADEJS_NIGHTLY_RUN: two });
  await ready("other");
  const dup = run(["run", "--", "true"], { TRADEJS_NIGHTLY_RUN: one });
  assert.notEqual(dup.status, 0);
  assert.match(dup.stderr, /already has/);
  assert.ok(!existsSync(file("second")));
  const status = JSON.parse(run(["status"]).stdout);
  assert.equal(status.nightly.length, 2);
  assert.equal(status.manual.length, 2);
  writeFileSync(file("release"), "yes");
  for (const result of [manual, later, night, other])
    assert.equal((await result)[0], 0);
  assert.ok(existsSync(file("second")));
  assert.deepEqual(JSON.parse(run(["status"]).stdout).manual, []);
  writeFileSync(join(one, "completed.json"), "{}");
  assert.match(
    run(["run", "--", "true"], { TRADEJS_NIGHTLY_RUN: one }).stderr,
    /already complete/,
  );
  assert.match(
    run(["run", "--", "true"], { TRADEJS_NIGHTLY_RUN: day }).stderr,
    /reserved/,
  );
});

test("ten frozen decisions and one causal follow-up survive removal of temporary inputs", (t) => {
  const { reserve, file } = fixture(t);
  const run = reserve("event"),
    day = 86400000;
  const call = (action, dir = run) =>
    spawnSync(
      "python3",
      [
        "-B",
        fileURLToPath(new URL("./research-nightly.py", import.meta.url)),
        action,
      ],
      {
        cwd: file("."),
        encoding: "utf8",
        env: { ...process.env, TRADEJS_NIGHTLY_RUN: dir },
      },
    );
  const success = (action) => {
    const p = call(action);
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  };
  const save = (path, value, dir = run) =>
    writeFileSync(join(dir, path), JSON.stringify(value));
  const hash = (name) =>
    createHash("sha256")
      .update(readFileSync(join(run, name)))
      .digest("hex");
  const questions = Array.from("abcdefghij", (id) => ({
    id,
    kind: "signal",
    strategy: "Example",
    family: "test-" + id,
    mechanism: "effect-" + id,
    primaryCohort: "LONG",
    horizon: "1h",
    control: "matched",
    why: "historical result",
    metric: "net",
    rejectIf: "below 1",
    minEvents: 30,
    minEffect: 1,
    maxDrawdown: 100,
  }));
  const inputs = {
    market: "data",
    code: "program",
    config: "parameters",
    execution: "fees",
    universe: "list",
  };
  const plan = {
    risk: 10,
    triggerId: "event",
    start: 400 * day,
    end: 765 * day,
    snapshot: "example",
    capital: 10000,
    followRule: "test cause of failure",
    multipleTesting: "Holm",
    inputs,
    studies: questions,
  };
  const catalog = {
    schema: "tradejs-research-catalog/v1",
    issues: [],
    families: {},
    studies: [
      { start: 398 * day, end: 403 * day, hypothesis: { family: "test-a" } },
    ],
    exposures: [{ start: 401 * day, end: 404 * day, family: "older" }],
  };
  for (const p of Object.values(inputs)) save(p, { p });
  save("catalog.json", catalog);
  save("plan.json", plan);
  assert.match(call("freeze").stderr, /Repeat without parent/);
  questions[0].parent = "prior";
  questions[0].newEvidence = "new interval";
  save("plan.json", plan);
  const frozen = success("freeze");
  assert.equal(frozen.coveredDays, 4);
  save("data", "altered");
  assert.match(call("freeze").stderr, /Frozen inputs/);
  save("data", { p: "data" });
  const other = reserve("other");
  for (const p of Object.values(inputs)) save(p, { p }, other);
  save("catalog.json", catalog, other);
  save("plan.json", { ...plan, triggerId: "other" }, other);
  assert.match(call("freeze", other).stderr, /Repeat without parent/);
  const decision = (q) => ({
    id: q.id,
    binding: hash("frozen.json"),
    start: plan.start,
    end: plan.end,
    controlInputs: frozen.binding.inputs,
    candidateInputs: frozen.binding.inputs,
    evidence: { result: q.id + "/metrics" },
    events: 50,
    changed: 40,
    economics: "diagnostic",
    verdict: "rejected",
    reason: "negative",
  });
  for (const q of questions) {
    mkdirSync(join(run, q.id));
    save(q.id + "/metrics", { effect: -1 });
    save(q.id + "/decision.json", decision(q));
  }
  const first = decision(questions[0]);
  save("a/decision.json", { ...first, candidateInputs: {} });
  assert.match(call("priority").stderr, /Mismatched/);
  save("a/decision.json", { ...first, economics: "full" });
  assert.match(call("priority").stderr, /Incomplete costs/);
  save("a/decision.json", {
    ...first,
    verdict: "requires-confirmation",
    effect: 5,
    drawdown: 5,
  });
  assert.ok(success("priority").options.includes("replication"));
  save("a/decision.json", first);
  assert.deepEqual(success("priority").options, ["failure-cause"]);
  const next = { ...questions[0], id: "check" };
  const follow = {
    parent: "a",
    start: plan.start,
    end: plan.end,
    mode: "replication",
    studies: [next],
    inputs,
  };
  save("follow.json", follow);
  assert.match(call("follow").stderr, /failure-cause/);
  follow.mode = "failure-cause";
  save("follow.json", follow);
  success("follow");
  mkdirSync(join(run, "check"));
  save("check/metrics", { effect: -1 });
  save("check/decision.json", { ...decision(next), verdict: "blocked" });
  assert.match(call("finish").stderr, /Blocked/);
  save("check/decision.json", {
    ...decision(next),
    followSha256: hash("follow.json"),
  });
  save("summary.md", "complete");
  assert.equal(success("finish").primary, 10);
  rmSync(join(run, "data"));
  assert.equal(success("verify").status, "completed");
  save("a/decision.json", { ...first, reason: "changed" });
  assert.match(call("verify").stderr, /Changed decision/);
});
