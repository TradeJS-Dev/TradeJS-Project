import test from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tradejs-compact-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = (name, value) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      typeof value === "string" ? value : JSON.stringify(value),
    );
    return path;
  };
  mkdirSync(join(root, "scripts"));
  for (const script of ["research.mjs", "compact-research-dependencies.py"])
    copyFileSync(
      new URL("./" + script, import.meta.url),
      join(root, "scripts", script),
    );
  file(
    "packages/cli/dist/cli.js",
    "require('node:assert').strictEqual(process.env.PROJECT_CWD, process.cwd()); console.log('framework'); process.exitCode = Number(process.env.RESULT);",
  );
  chmodSync(
    file("node_modules/.bin/tradejs", "#!/bin/sh\necho installed\n"),
    0o755,
  );
  const study = "data/research/trial";
  const deps = "output/trial/runtime/node_modules";
  const source = file("node_modules/lib/item", "original".repeat(4096));
  const target = file(deps + "/lib/item", "original".repeat(4096));
  const mark = (status) =>
    file(study + "/retention-status.json", { status, planHash: "bound" });
  mark("completed");
  file(study + "/status.json", {
    active: null,
    failed: [],
    total: 1,
    completed: ["one"],
    planHash: "bound",
  });
  const run = (args, code = 0) => {
    const result = spawnSync(
      process.execPath,
      ["./scripts/research.mjs", ...args.split(" ")],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          TRADEJS_FRAMEWORK_REPOSITORY_ROOT: root,
          RESULT: String(code),
        },
      },
    );
    assert.equal(result.status, code, result.stderr);
    assert.equal(
      result.stdout.trim(),
      args.startsWith("strategy-release") ? "installed" : "framework",
    );
    return result.stderr;
  };
  return { file, root, deps, study, source, target, mark, run };
}

const market =
  "research:market strategies --study trial --runtimeDir output/trial/runtime";
const mac = { skip: process.platform !== "darwin" };

test("only completed and idle research can compact its own installation", (t) => {
  const { file, study, target, mark, run } = fixture(t);
  const before = lstatSync(target);
  run(market, 1);
  run(market + " --intake");
  run(market + " --help");
  run(market + "-elsewhere");
  mark("pending");
  run(market);
  mark("completed");
  file(study + "/study.lock", "123");
  run(market);
  assert.equal(lstatSync(target).ino, before.ino);
});

test(
  "APFS shares verified bytes once and keeps each copy independently writable",
  mac,
  (t) => {
    const { file, root, deps, source, target, run } = fixture(t);
    file("node_modules/lib/different", "123");
    const other = file(deps + "/lib/different", "789");
    const linked = file(deps + "/lib/linked", "original".repeat(4096));
    linkSync(linked, join(root, "outside"));
    file("node_modules/lib/linked", "original".repeat(4096));
    const symlink = join(root, deps, "lib/symlink");
    symlinkSync(source, symlink);
    file("node_modules/lib/symlink", "original".repeat(4096));
    const before = [target, other, linked, symlink, source].map((p) =>
      lstatSync(p),
    );
    assert.match(run(market), /"sharedFiles": 1/);
    const clone = lstatSync(target);
    assert.notEqual(clone.ino, before[0].ino);
    assert.notEqual(clone.ino, before[4].ino);
    assert.equal(clone.mtimeMs, before[0].mtimeMs);
    assert.deepEqual(readFileSync(target), readFileSync(source));
    assert.deepEqual(
      [other, linked, symlink, source].map((p) => lstatSync(p).ino),
      before.slice(1).map((s) => s.ino),
    );
    assert.match(run(market), /"sharedFiles": 0/);
    assert.equal(lstatSync(target).ino, clone.ino);
    writeFileSync(target, "changed");
    assert.equal(readFileSync(source, "utf8"), "original".repeat(4096));
  },
);

test(
  "an open installation is skipped, then matched to an archived version",
  mac,
  (t) => {
    const { file, source, target, run } = fixture(t);
    file("output/trial/runtime/yarn.lock", "same lock");
    file("output/previous/runtime/yarn.lock", "same lock");
    file("data/research/previous/retention-status.json", {
      status: "completed",
    });
    const reference = file(
      "output/previous/runtime/node_modules/lib/item",
      readFileSync(target, "utf8"),
    );
    writeFileSync(source, "upgraded".repeat(4096));
    const before = lstatSync(target).ino;
    const fd = openSync(target, "r");
    try {
      assert.match(run(market), /Пропускаю занятые зависимости/);
      assert.equal(lstatSync(target).ino, before);
    } finally {
      closeSync(fd);
    }
    assert.match(run(market), /"sharedFiles": 1/);
    assert.deepEqual(readFileSync(target), readFileSync(reference));
    assert.equal(readFileSync(source, "utf8"), "upgraded".repeat(4096));
  },
);

test(
  "release retention stays on installed CLI and requires applied research receipt",
  mac,
  (t) => {
    const { file, target, run } = fixture(t);
    const cmd = "strategy-release retention --input inventory.json";
    const research = {
      status: "completed",
      researchId: "trial",
      completedAt: 1,
    };
    file("inventory.json", { research });
    const before = lstatSync(target).ino;
    run(cmd + " --apply");
    file("inventory.json.receipt.json", {
      schema: "tradejs-research-cleanup-receipt/v1",
      ...research,
      files: [{ removed: true }],
    });
    run(cmd);
    assert.equal(lstatSync(target).ino, before);
    assert.match(run(cmd + " --apply"), /"sharedFiles": 1/);
  },
);

test(
  "strategy runs require both the final state and completed retention",
  mac,
  (t) => {
    const { file, run } = fixture(t);
    const cmd = "research:strategy run --spec plan.json";
    file("plan.json", { core: { researchId: "trial" } });
    file("data/research/strategy/trial/retention-status.json", {
      status: "completed",
    });
    file("data/research/strategy/trial/state.json", { status: "running" });
    assert.equal(run(cmd), "");
    file("data/research/strategy/trial/state.json", { status: "completed" });
    assert.match(run(cmd), /"sharedFiles": 1/);
  },
);
