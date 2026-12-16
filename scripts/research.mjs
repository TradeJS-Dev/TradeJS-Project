import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const configured = process.env.TRADEJS_FRAMEWORK_REPOSITORY_ROOT?.trim();
const framework = path.resolve(
  configured || path.join(project, "../investing"),
);
const cli = path.join(framework, "packages/cli/dist/cli.js");
const args = process.argv.slice(2);
if (
  ![
    "research:core",
    "research:strategy",
    "research:signal",
    "research:market",
  ].includes(args[0])
) {
  throw new Error("Expected a research command");
}
if (configured && !existsSync(cli))
  throw new Error("Build the configured framework CLI first");
const local = existsSync(cli);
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
