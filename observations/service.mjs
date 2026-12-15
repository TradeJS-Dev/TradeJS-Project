// User-scoped macOS collector. The plist contains paths only, never the environment.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname } from "node:path";
import { meetings, day } from "./plan.mjs";

if (process.platform !== "darwin") throw Error("macOS launchd required");
const label = "dev.tradejs.local-observations";
const domain = "gui/" + process.getuid();
const target = domain + "/" + label;
const file = resolve(homedir(), "Library/LaunchAgents", label + ".plist");
const project = resolve(import.meta.dirname, "..");
const logDir = resolve(project, "data/observations");
const command = resolve(import.meta.dirname, "run.mjs");
const launch = (...args) =>
  execFileSync("/bin/launchctl", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
function loaded() {
  try {
    return launch("print", target);
  } catch (e) {
    if (e.status === 113 || e.status === 3) return "";
    throw e;
  }
}
// One hourly wake for daily data and retries. During the two local dates
// spanning each meeting window launchd wakes every minute. UTC guards in the
// collector keep calls inside the verified interval, including after sleep.
const schedule = [{ Minute: 5 }];
for (const event of meetings) {
  const first = new Date(event.eventAt - day);
  const last = new Date(event.eventAt - 1);
  for (
    const d = new Date(first.getFullYear(), first.getMonth(), first.getDate());
    d <= last;
    d.setDate(d.getDate() + 1)
  ) {
    schedule.push({ Month: d.getMonth() + 1, Day: d.getDate() });
  }
}
const plist = {
  Label: label,
  ProgramArguments: [process.execPath, command, "tick"],
  WorkingDirectory: project,
  RunAtLoad: true,
  StartCalendarInterval: schedule,
  ProcessType: "Background",
  StandardOutPath: resolve(logDir, "collection.log"),
  StandardErrorPath: resolve(logDir, "errors.log"),
};
const mode = process.argv[2];
if (!["install", "remove", "status"].includes(mode))
  throw Error("Expected install, status or remove");
const existing = loaded();
if (existing && !existing.includes(command))
  throw Error("Another checkout owns the service");
if (existsSync(file)) {
  const old = JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]),
  );
  if (old.Label !== label || old.ProgramArguments?.[1] !== command)
    throw Error("Unexpected LaunchAgent definition");
}
if (mode === "install") {
  if (
    !existsSync(
      resolve(
        import.meta.dirname,
        "node_modules/@tradejs/plugin-defillama/package.json",
      ),
    )
  )
    throw Error("Run yarn observations:setup first");
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const xml = execFileSync(
    "/usr/bin/plutil",
    ["-convert", "xml1", "-o", "-", "-"],
    { input: JSON.stringify(plist) },
  );
  if (existing) launch("bootout", target);
  writeFileSync(file, xml, { mode: 0o600 });
  launch("bootstrap", domain, file);
} else if (mode === "remove") {
  if (existing) launch("bootout", target);
  if (existsSync(file)) unlinkSync(file);
}
const current = loaded();
console.log({
  target,
  loaded: !!current,
  logDir,
  lastExit: current.match(/last exit code = (.*)/)?.[1],
});
if (mode !== "remove" && !current) process.exitCode = 1;
