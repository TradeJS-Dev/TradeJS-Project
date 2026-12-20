import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const project = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const configured = process.env.TRADEJS_FRAMEWORK_REPOSITORY_ROOT?.trim();
const framework = path.resolve(
  configured || path.join(project, "../investing"),
);
const cli = path.join(framework, "packages/cli/dist/cli.js");
const args = process.argv.slice(2);
if (
  ![
    "research:core",
    "ai-pocket-search",
    "research:strategy",
    "research:signal",
    "research:market",
    "strategy-release",
  ].includes(args[0])
) {
  throw new Error("Expected a research command");
}
// Keep release operations pinned to the installed Project CLI.
const release = args[0] === "strategy-release";
if (!release && configured && !existsSync(cli))
  throw new Error("Build the configured framework CLI first");
const local = !release && existsSync(cli);
const run = spawnSync(
  local ? process.execPath : path.join(project, "node_modules/.bin/tradejs"),
  local ? [cli, ...args] : args,
  {
    cwd: project,
    stdio: "inherit",
    env: {
      ...process.env,
      PROJECT_CWD: project,
      ...(local ? { TRADEJS_FRAMEWORK_REPOSITORY_ROOT: framework } : {}),
    },
  },
);
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;

const finalStep =
  (args[0] === "research:market" &&
    args[1] === "strategies" &&
    !args.includes("--intake")) ||
  (args[0] === "research:strategy" && args[1] === "run") ||
  (release && args[1] === "retention" && args.includes("--apply"));
if (
  run.status === 0 &&
  finalStep &&
  !args.includes("--help") &&
  process.platform === "darwin"
) {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-B",
      path.join(project, "scripts/compact-research-dependencies.py"),
      ...args,
    ],
    { cwd: project, stdio: ["ignore", "ignore", "inherit"] },
  );
  if (result.status !== 0)
    console.warn(
      "Не удалось проверить дубли зависимостей.",
      result.error?.message ?? "",
    );
}
