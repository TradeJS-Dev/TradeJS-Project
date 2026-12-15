import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import lock from "./package-lock.json" with { type: "json" };

const cwd = import.meta.dirname;
const entry = lock.packages["node_modules/@tradejs/plugin-defillama"];
const opts = { cwd, stdio: "inherit" };
// Only the unpublished mapping needs a local build. npm ci verifies registry pins.
if (entry.resolved.startsWith("file:")) {
  const archive = resolve(cwd, entry.resolved.slice("file:".length));
  execFileSync(
    "yarn",
    [
      "--cwd",
      resolve(cwd, "../../tradejs-plugin-defillama"),
      "pack",
      "-o",
      archive,
    ],
    opts,
  );
  const digest = createHash("sha512")
    .update(readFileSync(archive))
    .digest("base64");
  if (entry.integrity !== "sha512-" + digest)
    throw Error("DefiLlama package differs from the reviewed build");
}
execFileSync(
  "npm",
  ["ci", "--ignore-scripts", "--omit=peer", "--no-audit", "--no-fund"],
  opts,
);
