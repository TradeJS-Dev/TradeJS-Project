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

function nightlyFixture(t) {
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
  const tracks = [
    ...Array(3).fill("discovery"),
    ...Array(4).fill("improvement"),
    "portfolio",
    "portfolio",
    "exploration",
  ];
  const questions = Array.from("abcdefghij", (id, i) => ({
    id,
    track: tracks[i],
    kind:
      { improvement: "core", portfolio: "portfolio" }[tracks[i]] ?? "signal",
    baseline: "deployed",
    source: "observations",
    observation: "30 recurring events in development",
    decision: "change the entry rule",
    costCheck: "25 bps gross vs 15 bps costs",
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
    observations: "observations.json",
  };
  const plan = {
    risk: 10,
    triggerId: "event",
    start: 400 * day,
    end: 765 * day,
    snapshot: "example",
    capital: 10000,
    followRule: "after-results",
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
  questions[0].parent = "prior";
  questions[0].newEvidence = "new interval";
  save("plan.json", plan);
  const decision = (q) => {
    const binding = JSON.parse(readFileSync(join(run, "frozen.json"))).binding;
    return {
      id: q.id,
      binding: hash("frozen.json"),
      start: plan.start,
      end: plan.end,
      controlInputs: binding.inputs,
      candidateInputs: binding.inputs,
      evidence: { result: q.id + "/metrics" },
      events: 50,
      changed: 40,
      economics: "diagnostic",
      verdict: "rejected",
      reason: "negative",
    };
  };
  const record = (q, extra = {}) => {
    mkdirSync(join(run, q.id));
    save(q.id + "/metrics", { effect: -1 });
    save(q.id + "/decision.json", { ...decision(q), ...extra });
  };
  return {
    run,
    reserve,
    call,
    success,
    save,
    hash,
    questions,
    inputs,
    plan,
    catalog,
    decision,
    record,
    day,
  };
}

test("new events need observations, four strategy and two portfolio comparisons, and no preset follow-up", (t) => {
  const { run, call, save, questions, plan } = nightlyFixture(t);
  const reject = (changes, error) => {
    save("plan.json", { ...plan, ...changes });
    assert.match(call("freeze").stderr, error);
    assert.ok(!existsSync(join(run, "frozen.json")));
  };
  const change = (id, patch) => ({
    studies: questions.map((q) => (q.id === id ? { ...q, ...patch } : q)),
  });
  reject({ followRule: "change the exit after one hour" }, /only after ten/);
  reject(
    { studies: questions.map((q) => ({ ...q, track: "discovery" })) },
    /4\/3\/2\/1/,
  );
  reject(change("d", { kind: "signal" }), /strategy comparison/);
  reject(change("h", { kind: "signal" }), /portfolio replay/);
  reject(change("a", { source: "missing" }), /Observation source/);
  reject(change("a", { costCheck: " " }), /costCheck/);
  reject(change("a", { parent: null }), /Repeat without parent/);
  save("follow.json", { parent: "a" });
  reject({}, /Premature/);
});

test("an existing protocol 2 manifest resumes without rewriting its plan", (t) => {
  const { hash, plan, save, success, inputs } = nightlyFixture(t);
  save("plan.json", {
    ...plan,
    followRule: "test cause of failure",
    studies: plan.studies.map((q) => ({
      ...q,
      track: undefined,
      kind: "signal",
    })),
  });
  save("frozen.json", {
    binding: {
      protocol: 2,
      plan: hash("plan.json"),
      event: hash("event.json"),
      catalog: hash("catalog.json"),
      inputs: Object.fromEntries(
        Object.entries(inputs).map(([k, v]) => [k, hash(v)]),
      ),
    },
  });
  assert.equal(success("freeze").binding.protocol, 2);
});

test("ten frozen decisions and one causal follow-up survive removal of temporary inputs", (t) => {
  const {
    run,
    reserve,
    call,
    success,
    save,
    hash,
    questions,
    inputs,
    plan,
    catalog,
    decision,
    record,
  } = nightlyFixture(t);
  const frozen = success("freeze");
  assert.equal(frozen.binding.protocol, 3);
  assert.equal(frozen.coveredDays, 4);
  save("data", "altered");
  assert.match(call("freeze").stderr, /Frozen inputs/);
  save("data", { p: "data" });
  const other = reserve("other");
  for (const p of Object.values(inputs)) save(p, { p }, other);
  save("catalog.json", catalog, other);
  save("plan.json", { ...plan, triggerId: "other" }, other);
  assert.match(call("freeze", other).stderr, /Repeat without parent/);
  for (const q of questions) record(q);
  const first = decision(questions[0]);
  save("a/decision.json", { ...first, candidateInputs: {} });
  assert.match(call("priority").stderr, /Mismatched/);
  save("a/decision.json", { ...first, economics: "full" });
  assert.match(call("priority").stderr, /Incomplete costs/);
  save("a/decision.json", { ...first, verdict: "blocked" });
  assert.match(call("priority").stderr, /Blocked/);
  save("a/decision.json", first);
  save("follow.json", { parent: "a" });
  assert.match(call("priority").stderr, /Premature/);
  rmSync(join(run, "follow.json"));
  const priority = success("priority");
  assert.deepEqual(priority.options, ["failure-cause"]);
  const savedPriority = readFileSync(join(run, "priority.json"));
  assert.deepEqual(JSON.parse(savedPriority), priority);
  save("a/decision.json", { ...first, reason: "changed" });
  assert.match(call("priority").stderr, /Frozen evidence/);
  save("a/decision.json", first);
  assert.deepEqual(success("priority"), priority);
  const next = { ...questions[0], id: "check" };
  const follow = {
    parent: "a",
    start: plan.start,
    end: plan.end,
    mode: "replication",
    studies: [next],
    selectionReason: "The main loss was concentrated in one week",
    inputs: { ...inputs, priority: "priority.json" },
  };
  save("follow.json", follow);
  assert.match(call("follow").stderr, /failure-cause/);
  follow.mode = "failure-cause";
  save("follow.json", follow);
  save("a/decision.json", { ...first, reason: "changed" });
  assert.match(call("follow").stderr, /current priority/);
  save("a/decision.json", first);
  save("follow.json", { ...follow, selectionReason: "" });
  assert.match(call("follow").stderr, /selectionReason/);
  save("follow.json", follow);
  assert.match(call("finish").stderr, /Freeze the follow-up/);
  success("follow");
  const followInputs = JSON.parse(
    readFileSync(join(run, "follow-frozen.json")),
  ).inputs;
  mkdirSync(join(run, "check"));
  save("check/metrics", { effect: -1 });
  save("check/decision.json", { ...decision(next), verdict: "blocked" });
  assert.match(call("finish").stderr, /Blocked/);
  save("check/decision.json", {
    ...decision(next),
    controlInputs: followInputs,
    candidateInputs: followInputs,
    followSha256: hash("follow.json"),
  });
  save("summary.md", "complete");
  const receipt = success("finish");
  assert.equal(receipt.primary, 10);
  assert.equal(receipt.levels.main.unrated, 10);
  assert.equal(receipt.levels.follow.level, null);
  assert.equal(receipt.score.full, 0);
  assert.equal(receipt.score.diagnostic, 10);
  assert.equal(receipt.priority.replication, "not-tested");
  rmSync(join(run, "data"));
  assert.equal(success("verify").status, "completed");
  save("priority.json", {});
  assert.match(call("verify").stderr, /Changed priority/);
  writeFileSync(join(run, "priority.json"), savedPriority);
  save("a/decision.json", { ...first, reason: "changed" });
  assert.match(call("verify").stderr, /Changed decision/);
});

test("cash profit, beating a losing control and lower drawdown are distinct, replication keeps the rule", (t) => {
  const {
    run,
    success,
    call,
    save,
    hash,
    questions,
    inputs,
    plan,
    decision,
    record,
    day,
  } = nightlyFixture(t);
  success("freeze");
  const cash = {
    economics: "full",
    fees: true,
    slippage: true,
    funding: true,
    replayed: true,
    requestedRisk: 10,
    plannedLoss: 9.9,
    availableRisk: 100,
    netPnl: -15,
    controlPnl: -30,
    drawdown: 60,
    controlDrawdown: 70,
  };
  const gain = {
    ...cash,
    netPnl: 90,
    controlPnl: 100,
    effect: 10,
    verdict: "requires-confirmation",
    reason: "Smaller drawdown within the profit limit",
  };
  for (const q of questions)
    record(q, q.id === "d" ? gain : q.id === "e" ? cash : {});
  const parent = questions[3];
  save("d/decision.json", { ...decision(parent), ...gain, controlPnl: null });
  assert.match(call("priority").stderr, /controlPnl/);
  save("d/decision.json", { ...decision(parent), ...gain });
  const priority = success("priority");
  assert.deepEqual(priority.score, {
    full: 2,
    diagnostic: 8,
    profitable: 1,
    beatControl: 1,
    deployedComparisons: 2,
    improvements: 1,
    improvedStrategies: ["Example"],
  });
  assert.ok(priority.options.includes("replication"));
  const next = { ...parent, id: "replica" };
  const follow = {
    parent: "d",
    selectionReason: "Only profitable rule that lowers drawdown",
    mode: "replication",
    studies: [next],
    start: plan.start - 365 * day,
    end: plan.start,
    inputs: { ...inputs, priority: "priority.json" },
  };
  save("follow.json", { ...follow, parent: "e" });
  assert.match(call("follow").stderr, /promising parent/);
  save("follow.json", {
    ...follow,
    start: follow.start + day,
    end: follow.end + day,
  });
  assert.match(call("follow").stderr, /Overlapping/);
  save("follow.json", { ...follow, studies: [{ ...next, minEffect: 0 }] });
  assert.match(call("follow").stderr, /Replication changed minEffect/);
  save("follow.json", {
    ...follow,
    inputs: { ...follow.inputs, execution: "parameters" },
  });
  assert.match(call("follow").stderr, /Replication changed execution/);
  save("follow.json", follow);
  success("follow");
  const manifest = JSON.parse(
    readFileSync(join(run, "follow-frozen.json")),
  ).inputs;
  record(next, {
    ...gain,
    controlInputs: manifest,
    candidateInputs: manifest,
    start: follow.start,
    end: follow.end,
    followSha256: hash("follow.json"),
  });
  save("summary.md", "complete");
  const receipt = success("finish");
  assert.deepEqual(receipt.score, priority.score);
  assert.equal(receipt.priority.replication, "repeated");
  assert.deepEqual(success("verify"), receipt);
  save("completed.json", {
    ...receipt,
    score: { ...receipt.score, profitable: 2 },
  });
  assert.match(call("verify").stderr, /Changed score/);
});

function readinessFixture(
  t,
  { fresh = false, overlap = false, history = false } = {},
) {
  const f = nightlyFixture(t);
  const { run, save, hash, questions, plan, inputs, success, record, day } = f;
  const parent = questions[3];
  parent.policy = "skip";
  plan.start = 3000 * day;
  plan.end = plan.start + 365 * day;
  save("plan.json", plan);
  if (history) {
    const catalog = JSON.parse(readFileSync(join(run, "catalog.json")));
    const start = plan.end - 2190 * day;
    catalog.exposures.push({ start, end: start + day });
    save("catalog.json", catalog);
  }
  assert.equal(success("freeze").binding.levelsVersion, 1);
  const cash = {
    economics: "full",
    replayed: true,
    fees: true,
    slippage: true,
    funding: true,
    requestedRisk: 10,
    plannedLoss: 9.9,
    availableRisk: 20,
    effect: 10,
    netPnl: 30,
    controlPnl: 20,
    drawdown: 30,
    controlDrawdown: 35,
    verdict: "requires-confirmation",
  };
  for (const q of questions)
    record(
      q,
      q === parent ? { ...cash, events: 3, verdict: "insufficient-data" } : {},
    );
  const priority = success("priority");
  assert.deepEqual(priority.replicationParents, [parent.id]);
  assert.equal(priority.score.improvements, 0);
  const next = { ...parent, id: "replica" };
  const end = overlap ? plan.start : plan.end - 1825 * day;
  const follow = {
    parent: parent.id,
    selectionReason: "Check an uncertain gain without changing the policy",
    mode: "replication",
    studies: [next],
    start: end - 365 * day,
    end,
    inputs: { ...inputs, priority: "priority.json" },
  };
  save("follow.json", { ...follow, studies: [{ ...next, policy: "reverse" }] });
  assert.match(f.call("follow").stderr, /Replication changed trading rule/);
  save("follow.json", follow);
  success("follow");
  const shared = JSON.parse(
    readFileSync(join(run, "follow-frozen.json")),
  ).inputs;
  record(next, {
    ...cash,
    controlInputs: shared,
    candidateInputs: shared,
    start: follow.start,
    end: follow.end,
    followSha256: hash("follow.json"),
    untouched: fresh,
  });
  save("summary.md", "research");
  function extend(n, { gap = false, pass = true, loss = false } = {}) {
    const folder = n + "y";
    const dir = folder + "/" + parent.id;
    mkdirSync(join(run, dir), { recursive: true });
    const files = Object.fromEntries(
      ["universe", "config", "code", "execution"].map((k) => [
        k,
        "../" + inputs[k],
      ]),
    );
    const sums = Object.fromEntries(
      Object.keys(files).map((k) => [k, hash(inputs[k])]),
    );
    const start = plan.end - n * 365 * day;
    save(folder + "/plan.json", {
      ...plan,
      start,
      originalSha256: hash("plan.json"),
      followSha256: hash("follow.json"),
      studies: [parent],
      inputs: files,
    });
    save(folder + "/frozen.json", {
      binding: { inputs: sums, plan: hash(folder + "/plan.json") },
    });
    const binding = hash(folder + "/frozen.json");
    if (gap) {
      save(dir + "/incomplete.json", {
        binding,
        id: parent.id,
        available: [plan.start, plan.end],
        gaps: [[start, plan.start]],
        reason: "cache begins later",
      });
      return;
    }
    const arm = (pnl) => ({
      full: { ALL: { pnl: n * pnl } },
      ...Object.fromEntries(
        ["I", "II", "III", "IV", "V"]
          .slice(0, n)
          .map((k) => [k, { ALL: { pnl } }]),
      ),
    });
    const net = loss ? 1 : 3;
    save(dir + "/statistics.json", {
      thresholds: {
        delta: true,
        risk: true,
        trade: true,
        week: true,
        instrument: true,
        adjusted: pass,
        stress: true,
        newPeriod: false,
      },
      windows: { candidate: arm(net), control: arm(2) },
    });
    save(dir + "/decision.json", {
      ...cash,
      id: parent.id,
      binding,
      start,
      end: plan.end,
      candidateInputs: sums,
      controlInputs: sums,
      netPnl: n * net,
      controlPnl: n * 2,
      effect: n * (net - 2),
      events: 50,
      changed: 40,
      metrics: hash(dir + "/statistics.json"),
    });
  }
  return { ...f, extend };
}

test("sparse annual gains get extended, failed long economics withdraw the level", (t) => {
  const { success, call, extend } = readinessFixture(t);
  const preview = success("levels");
  assert.equal(preview.deployed.promising, 1);
  assert.equal(preview.main.total, 10);
  assert.equal(preview.follow.replicationOf, "d");
  assert.deepEqual(preview.pending, ["3y/d"]);
  assert.match(call("finish").stderr, /Missing extended research/);
  extend(3, { loss: true });
  const result = success("finish").levels;
  assert.equal(result.deployed.annualEdge, 1);
  assert.equal(result.studies[3].level, null);
  assert.equal(result.studies[3]["3y"].status, "failed");
  assert.deepEqual(result.pending, []);
});

test("a failed adjusted threshold stops expansion despite a profitable replay", (t) => {
  const { success, extend } = readinessFixture(t);
  extend(3, { pass: false });
  assert.equal(success("finish").levels.deployed.promising, 1);
});

test("five years are mandatory after passing three, missing history remains explicit", (t) => {
  const { success, call, extend } = readinessFixture(t, { fresh: true });
  extend(3);
  assert.deepEqual(success("levels").pending, ["5y/d"]);
  assert.match(call("finish").stderr, /5y\/d/);
  extend(5, { gap: true });
  const result = success("finish").levels;
  assert.equal(result.deployed["forward-candidate"], 1);
  assert.equal(result.studies[3]["5y"].status, "incomplete");
  assert.equal(result.deployed.confirmed, 0);
});

for (const options of [
  {},
  { fresh: true, overlap: true },
  { fresh: true, history: true },
  { fresh: true },
]) {
  test(
    "confirmation needs untouched dates outside all replays " +
      JSON.stringify(options),
    (t) => {
      const { call, success, extend, save } = readinessFixture(t, options);
      extend(3);
      extend(5);
      const receipt = success("finish");
      const level =
        options.fresh && !options.overlap && !options.history
          ? "confirmed"
          : "forward-candidate";
      assert.equal(receipt.levels.deployed[level], 1);
      assert.equal(receipt.levels.studies[3].level, level);
      assert.deepEqual(success("verify"), receipt);
      save("5y/d/statistics.json", {});
      assert.match(call("verify").stderr, /Changed extension metrics/);
    },
  );
}

test("a failed fifth year window cannot be hidden behind the three year pass", (t) => {
  const { success, extend } = readinessFixture(t, { fresh: true });
  extend(3);
  extend(5, { pass: false });
  const result = success("finish").levels;
  assert.equal(result.studies[3].level, "promising");
  assert.deepEqual(result.studies[3]["5y"].failed, ["adjusted"]);
});

test("drawdown-only gains require a predeclared profit budget", (t) => {
  const { questions, record, plan, success, save } = nightlyFixture(t);
  questions[3].maxProfitLoss = 10;
  questions[4].maxProfitLoss = 9;
  save("plan.json", plan);
  success("freeze");
  for (const q of questions)
    record(q, {
      economics: "full",
      fees: true,
      slippage: true,
      funding: true,
      replayed: true,
      requestedRisk: 10,
      plannedLoss: 9,
      availableRisk: 20,
      netPnl: 90,
      controlPnl: 100,
      drawdown: 50,
      controlDrawdown: 70,
    });
  assert.deepEqual(success("priority").replicationParents, ["d"]);
});

test("old protocol 3 freezes retain their original format", (t) => {
  const { success, save } = nightlyFixture(t);
  const old = success("freeze");
  delete old.binding.levelsVersion;
  save("frozen.json", old);
  assert.deepEqual(success("freeze"), old);
});
