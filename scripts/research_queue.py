"""Local POSIX queue for Project research. State is private to the canonical project."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import time
from contextlib import contextmanager
from zoneinfo import ZoneInfo

ROOT = Path.cwd()
DATA = ROOT / "data/research"
QUEUE = DATA / ".queue"
NIGHTS = DATA / "nightly"
RUN_ENV = "TRADEJS_NIGHTLY_RUN"
LEASE = "TRADEJS_RESEARCH_LEASE"


def read(path):
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return {}


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    with tmp.open("w") as out:
        json.dump(value, out, ensure_ascii=False, indent=2)
        out.flush()
        os.fsync(out.fileno())
    os.replace(tmp, path)


def hashes(files):
    result = {}
    for name in files:
        file = Path(name)
        if file.is_symlink() or not file.is_file() or file.stat().st_size == 0:
            raise ValueError(f"Missing, empty or unsafe evidence: {name}")
        h = hashlib.sha256()
        with file.open("rb") as src:
            for chunk in iter(lambda: src.read(1048576), b""):
                h.update(chunk)
        result[str(file.resolve())] = h.hexdigest()
    return result


@contextmanager
def lock(path, wait=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except BlockingIOError:
            yield None
        else:
            yield stream.fileno()


def reserve(event, at):
    instant = dt.datetime.fromisoformat(at.replace("Z", "+00:00"))
    if not instant.tzinfo or not event.strip():
        raise ValueError("Expected event id and timestamp with timezone")
    day = NIGHTS / str(instant.astimezone(ZoneInfo("Europe/Moscow")).date())
    with lock(QUEUE / "events.lock"):
        for marker in sorted(NIGHTS.glob("*/run-*/event.json")):
            if read(marker).get("event") == event:
                return marker.parent
        day.mkdir(parents=True, exist_ok=True)
        previous = 0
        for folder in [day, *sorted(day.glob("run-*"))]:
            if folder == day:
                if not any((day / f).exists() for f in ("plan.json", "summary.md", "trials.json", "completed.json")):
                    continue
                previous = max(previous, 1)
            elif re.fullmatch(r"run-\d+", folder.name):
                previous = max(previous, int(folder.name[4:]))
            else:
                continue
            plan = read(folder / "plan.json")
            if event in (plan.get("triggerId"), plan.get("event")):
                return folder
        folder = day / f"run-{previous + 1:02d}"
        folder.mkdir()
        write(folder / "event.json", {"event": event, "at": at, "created": time.time()})
        return folder


def alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def tickets():
    for path in sorted(QUEUE.glob("tickets/*.json")):
        row = read(path)
        if alive(row.get("pid")) or alive(row.get("worker")):
            yield path, row


def legacy():
    # Bridge only unwrapped, pre-existing queues under this project's research root.
    processes = subprocess.check_output(["ps", "-axww", "-o", "pid=,args="], text=True)
    pattern = re.compile(r"^\s*(\d+)\s+(?:\S*/)?(?:zsh|bash|node|python[\d.]*)\s+(?:-\S+\s+)*" +
                         re.escape(str(DATA)) + r"/(?!nightly/)[^ ]+/(?:queue\.zsh|run\.cjs|fit\.py|worker\.cjs)(?:\s|$)")
    return [int(m[1]) for line in processes.splitlines() if (m := pattern.match(line))]


def resources():
    if shutil.disk_usage(ROOT).free < 12 * 1024**3:
        return "disk"
    if sys.platform == "darwin":
        report = subprocess.check_output(["memory_pressure", "-Q"], text=True)
        match = re.search(r"(\d+)%", report)
        if match and int(match[1]) < 15:
            return "memory"
    return None


def readonly(cmd):
    if "--help" in cmd and len(cmd) >= 2 and (cmd[0] == "tradejs" or cmd[1] == "./scripts/research.mjs"):
        return True
    return (len(cmd) >= 4 and cmd[1] == "./scripts/research.mjs" and
            (cmd[2], cmd[3]) in {("research:core", "catalog"), ("research:core", "history"),
                                ("research:market", "status"), ("research:strategy", "status")})


def nightly():
    if not os.getenv(RUN_ENV):
        return None
    folder = Path(os.environ[RUN_ENV]).resolve()
    if folder.parent.parent != NIGHTS or not re.fullmatch(r"run-\d+", folder.name) or not read(folder/"event.json").get("event"):
        raise ValueError("Expected a reserved nightly run")
    return folder


def execute(args, cmd, directory, fd, ticket, state):
    receipt = None
    if args.key:
        if not re.fullmatch(r"[\w.-]+", args.key) or not args.input or not args.result:
            raise ValueError("A keyed stage requires a safe --key, --input and --result")
        receipt = directory / "receipts" / (args.key + ".json")
        binding = {"commandSha256": hashlib.sha256(json.dumps(cmd).encode()).hexdigest(),
                   "inputs": hashes(args.input), "results": sorted(str(Path(p).resolve()) for p in args.result)}
        pending = receipt.with_suffix(".pending")
        for file in (receipt, pending):
            if not file.exists():
                continue
            saved = read(file)
            if saved.get("binding") != binding or saved.get("outputs") != hashes(args.result):
                raise ValueError("Changed inputs or outputs for frozen stage " + args.key)
            if file == pending:
                os.replace(pending, receipt)
            print("Verified stage already complete:", args.key, file=sys.stderr)
            return 0
        if any(Path(name).exists() for name in args.result):
            raise ValueError("Unverified output exists. Inspect the interrupted stage before resuming.")
    env = {**os.environ, LEASE: str(os.getpid())}
    for key in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS",
                "VECLIB_MAXIMUM_THREADS", "GOMAXPROCS"):
        env[key] = "1"
    with subprocess.Popen(cmd, env=env, pass_fds=(fd,)) as process:
        state.update(worker=process.pid, started=time.time(), phase="running")
        write(ticket, state)
        signal.signal(signal.SIGTERM, lambda *_: process.terminate())
        while True:
            try:
                code = process.wait(timeout=15)
                break
            except subprocess.TimeoutExpired:
                write(ticket, dict(state, updated=time.time()))
    if code == 0 and receipt:
        if hashes(args.input) != binding["inputs"]:
            raise ValueError("Inputs changed during execution")
        write(pending, {"binding": binding, "outputs": hashes(args.result), "finished": time.time()})
        os.replace(pending, receipt)
    return code if code >= 0 else 128 - code


def run(args, cmd):
    if (args.input or args.result) and not args.key:
        raise ValueError("--input and --result require --key")
    if not cmd:
        raise ValueError("Missing command after --")
    nested = alive(int(os.getenv(LEASE, "0")))
    if args.key and nested:
        raise ValueError("A keyed stage must own the outer queue invocation")
    if not args.key and (readonly(cmd) or nested):
        os.execvp(cmd[0], cmd)
    folder = nightly()
    directory = folder / ".queue" if folder else QUEUE
    state = {"pid": os.getpid(), "stage": args.key or (cmd[2] if len(cmd) > 2 and cmd[1] == "./scripts/research.mjs" else cmd[1] if cmd[0] == "tradejs" and len(cmd)>1 else Path(cmd[0]).name),
             "queued": time.time(), "phase": "waiting"}
    ticket = directory / "tickets" / f"{time.time_ns():020d}-{os.getpid()}.json"
    code = 1
    try:
        write(ticket, state)
        while True:
            reason = "queue"
            with lock(directory / "executor.lock", wait=False) as fd:
                if folder and fd is None:
                    raise ValueError("This nightly event already has an active executor")
                if folder and (folder / "completed.json").exists():
                    raise ValueError("This nightly event is already complete")
                if fd is not None and (folder or next(tickets())[0] == ticket):
                    reason = None if folder else legacy() or resources()
                    if not reason:
                        code = execute(args, cmd, directory, fd, ticket, state)
                        return code
            if reason != state.get("waitingFor"):
                print("Research waiting:", reason, file=sys.stderr)
            write(ticket, state | {"waitingFor": reason, "updated": time.time()})
            state["waitingFor"] = reason
            time.sleep(5 if reason != "queue" else 0.3)
    finally:
        end = time.time()
        write(ticket, state | {"finished": end, "exitCode": code,
                                "phase": "finished" if not code else "failed",
                                "waitSeconds": state.get("started", end) - state["queued"],
                                "computeSeconds": end - state.get("started", end)})
        archive = directory / "history" / ticket.name
        archive.parent.mkdir(parents=True, exist_ok=True)
        os.replace(ticket, archive)


def main():
    parser = argparse.ArgumentParser()
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("status")
    event = actions.add_parser("reserve")
    event.add_argument("--event", required=True)
    event.add_argument("--at", required=True)
    stage = actions.add_parser("run")
    stage.add_argument("--key")
    stage.add_argument("--input", action="append")
    stage.add_argument("--result", action="append")
    stage.add_argument("cmd", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.action == "reserve":
        print(reserve(args.event, args.at))
    elif args.action == "status":
        readers = [read(f) | {"run": str(f.parents[2])} for f in NIGHTS.glob("*/run-*/.queue/tickets/*.json")]
        print(json.dumps({"manual": [row for _, row in tickets()], "legacy": legacy(),
                          "nightly": [r for r in readers if alive(r["pid"]) or alive(r.get("worker"))]}, indent=2))
    else:
        return run(args, args.cmd[1:] if args.cmd[:1] == ["--"] else args.cmd)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        sys.exit(str(error))
