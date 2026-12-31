"""Validate and seal the personal 10 + 1 protocol. Computation stays in TradeJS."""
import argparse
import json
import math
import re
import sys
import unicodedata
from collections import Counter
from research_queue import NIGHTS, QUEUE, lock, nightly, read, write
from research_levels import DAY, assess, digest, economic_edge, require

PROTOCOL = 3
TRACKS = {"improvement": 4, "discovery": 3, "portfolio": 2, "exploration": 1}
KINDS = {"signal", "core", "gate", "patterns", "model", "portfolio"}
VERDICTS = {"requires-confirmation", "rejected", "insufficient-data", "no-effect", "blocked"}


def text(row, key):
    value = row.get(key)
    require(isinstance(value, str) and value.strip(), f"Missing {key}")
    return value.strip()


def number(row, key, low=None):
    value = row.get(key)
    require(type(value) in (float, int) and math.isfinite(value) and (low is None or value >= low),
            f"Invalid {key}")
    return value


def seal(path, value):
    if path.exists():
        require(read(path) == value, f"Frozen evidence changed: {path.name}")
    else:
        write(path, value)


def normalize(value):
    return " ".join(re.findall(r"[^\W\d_]+", unicodedata.normalize("NFKC", value).casefold()))


def signature(q):
    return (normalize(text(q, "mechanism")), text(q, "primaryCohort").upper(), text(q, "horizon").lower())


def sources(run, data):
    require(isinstance(data, dict) and data, "Expected named input files")
    result = {}
    for key, name in data.items():
        path = run / name
        require(not path.name.startswith(".env"), "Use a secret-free resolved configuration")
        result[key] = digest(path)
    return result


def period(plan):
    start, end = plan["start"], plan["end"]
    require(type(start) is int and type(end) is int and start > 0 and
            start % DAY == 0 and end - start == 365 * DAY, "Expected 365 complete UTC days")
    return start, end


def overlap_days(history, start, end):
    # Union of already studied instants, without counting overlapping exports twice.
    spans = sorted((max(start, item["start"]), min(end, item["end"])) for item in history
                   if type(item.get("start")) is int and type(item.get("end")) is int)
    total, last = 0, start
    for left, right in spans:
        if right > max(last, left):
            total += right - max(last, left)
            last = right
    return total / DAY


def validate_question(q):
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", text(q, "id")), "Unsafe id")
    for field in ("strategy", "family", "control", "why", "metric", "rejectIf"):
        text(q, field)
    require(q["kind"] in KINDS, "Unknown research kind")
    require(signature(q)[0] and normalize(q["family"]), "Empty mechanism or family")
    number(q, "minEvents", 1)
    number(q, "minEffect", 0)
    number(q, "maxDrawdown", 0)
    if "maxProfitLoss" in q:
        number(q, "maxProfitLoss", 0)


def validate_plan(run, plan):
    require(plan["followRule"] == "after-results", "Select the follow-up only after ten results")
    if not (run / "priority.json").exists():
        require(not (run / "follow.json").exists(), "Premature follow-up")
    questions = plan["studies"]
    require(Counter(q.get("track") for q in questions) == TRACKS, "Expected 4/3/2/1 research tracks")
    for q in questions:
        require(text(q, "source") in plan["inputs"], "Observation source missing from inputs")
        for field in ("observation", "decision", "costCheck"):
            text(q, field)
        if q["track"] == "improvement":
            require(q["kind"] in {"core", "gate", "patterns", "model"}, "Expected a strategy comparison")
            require(q.get("baseline") in {"deployed", "research"}, "Identify the strategy baseline")
        if q["track"] == "portfolio":
            require(q["kind"] in {"portfolio", "model"}, "Expected a portfolio replay")


def freeze(run):
    p = read(run / "plan.json")
    start, end = period(p)
    text(p, "snapshot")
    text(p, "followRule")
    text(p, "multipleTesting")
    require(p.get("triggerId") == read(run / "event.json")["event"], "Event mismatch")
    require(p.get("risk") == 10 and number(p, "capital", 1), "Historical risk must be 10")
    require({"universe", "market", "execution", "code", "config"} <= p["inputs"].keys(), "Incomplete manifest")
    material = sources(run, p["inputs"])
    questions = p["studies"]
    require(len(questions) == 10, "Expected ten hypotheses")
    for q in questions:
        validate_question(q)
    frozen = run / "frozen.json"
    # Resume existing events under the rules they were sealed with.
    protocol = read(frozen)["binding"]["protocol"] if frozen.exists() else PROTOCOL
    require(protocol in (2, PROTOCOL), "Unknown nightly protocol")
    if protocol == 3:
        require(frozen.exists() or not (run / "priority.json").exists(), "Premature priority")
        validate_plan(run, p)
    for field in ("id", "family", "mechanism"):
        require(len({q[field] if field == "id" else normalize(q[field]) for q in questions}) == 10,
                "Repeated " + field)
    catalog = read(run / "catalog.json")
    require(catalog["schema"] == "tradejs-research-catalog/v1" and not catalog["issues"], "Check catalog issues")
    binding = {"protocol": protocol, "plan": digest(run / "plan.json"), "catalog": digest(run / "catalog.json"),
               "event": digest(run / "event.json"), "inputs": material}
    if not frozen.exists() or "levelsVersion" in read(frozen)["binding"]:
        binding["levelsVersion"] = 1
    if frozen.exists():
        require(read(frozen)["binding"] == binding, "Frozen inputs changed")
        return p
    history = catalog["studies"] + catalog["exposures"]
    families = {normalize(f) for f in catalog["families"]}
    mechanisms = set()
    for item in history + catalog.get("reservations", []) + catalog.get("inventory", []):
        if item.get("file", "").startswith(str(run.relative_to(NIGHTS.parent.parent.parent)) + "/"):
            continue
        hypothesis = item.get("hypothesis") or item
        if hypothesis.get("family"):
            families.add(normalize(hypothesis["family"]))
        mechanism = hypothesis.get("mechanism")
        if isinstance(mechanism, str) and normalize(mechanism):
            mechanisms.add(normalize(mechanism))
    # Two parallel events may have read the same catalog before either froze.
    for marker in NIGHTS.glob("*/run-*/frozen.json"):
        if marker.parent == run:
            continue
        for item in read(marker).get("questions", []):
            families.add(normalize(item["family"]))
            mechanisms.add(normalize(item["mechanism"]))
    for q in questions:
        if normalize(q["family"]) in families or signature(q)[0] in mechanisms:
            require(q.get("parent") and q.get("newEvidence"), "Repeat without parent and new evidence: " + q["id"])
    if any(q["kind"] == "gate" for q in questions):
        require(start < number(p, "testSince") < end, "Expected common gate boundary")
    seal(frozen, {"binding": binding, "questions": questions, "coveredDays": overlap_days(history, start, end),
                  "strategyOverlapDays": {q["id"]: overlap_days(
                      [x for x in history if x.get("strategy") == q["strategy"]], start, end) for q in questions}})
    return p


def result(run, q, window, stage, protocol):
    file = run / q["id"] / "decision.json"
    row = read(file)
    require(row["id"] == q["id"] and row["verdict"] in VERDICTS, "Wrong decision")
    reason = text(row, "reason")
    status = row["verdict"]
    base = {"stage": stage, "question": q, "verdict": status, "reason": reason,
            "start": window[0], "end": window[1], "sha256": digest(file)}
    if status == "blocked":
        return base
    require(row["binding"] == digest(run / "frozen.json"), "Wrong study manifest")
    if stage == "follow":
        require(row["followSha256"] == digest(run / "follow.json"), "Wrong follow-up")
    expected = (read(run / "follow-frozen.json")["inputs"] if stage == "follow"
                else read(run / "frozen.json")["binding"]["inputs"])
    require(row["controlInputs"] == row["candidateInputs"] == expected,
            "Mismatched data, execution or risk settings")
    require((row["start"], row["end"]) == window, "Window mismatch")
    base["evidence"] = sources(run, row["evidence"])
    events = number(row, "events", 0)
    changed = number(row, "changed", 0)
    require(type(events) is int and type(changed) is int, "Use event counts")
    economics = row.get("economics")
    require(economics in ("diagnostic", "full"), "Unknown economics")
    if economics == "full":
        require(all(row.get(k) is True for k in ("fees", "slippage", "funding", "replayed")),
                "Incomplete costs or replay")
        for field in ("requestedRisk", "plannedLoss", "availableRisk"):
            number(row, field, 0)
        if protocol == 3:
            for field in ("netPnl", "controlPnl"):
                base[field] = number(row, field)
            for field in ("drawdown", "controlDrawdown"):
                base[field] = number(row, field, 0)
    if status == "requires-confirmation":
        if protocol == 3 and q.get("track") == "improvement":
            require(q.get("baseline") == "deployed", "Research baseline cannot establish a deployed improvement")
        require(events >= q["minEvents"] and changed and number(row, "effect") >= q["minEffect"]
                and number(row, "drawdown", 0) <= q["maxDrawdown"], "Outside frozen criteria")
        if q["kind"] == "gate":
            scope = read(run / ("follow.json" if stage == "follow" else "plan.json"))
            known = read(run / "catalog.json")
            touched = overlap_days([v for v in known["studies"] + known["exposures"]
                                    if v.get("strategy") == q["strategy"]], scope["testSince"], window[1])
            require(touched == 0, "Test overlaps previously viewed strategy history")
            require(number(row, "trainEvents") >= 25 and number(row, "testEvents") >= 25
                    and number(row, "blocks") >= 2 and row.get("untouched") is True
                    and row["testSince"] == scope["testSince"], "Insufficient gate support")
        if q["kind"] in ("model", "portfolio"):
            require(number(row, "collisions") > 0 and row.get("sharedCapital") is True,
                    "No portfolio competition")
        if q["kind"] != "signal":
            require(economics == "full", "Diagnostic economics only")
    base["economics"] = economics
    base["events"] = events
    base["changed"] = changed
    return base


def score(rows):
    full = [r for r in rows if r["economics"] == "full"]
    deployed = [r for r in full if r["question"]["track"] == "improvement"
                and r["question"]["baseline"] == "deployed"]
    improved = [r for r in deployed if r["verdict"] == "requires-confirmation" and r["netPnl"] > 0
                and (r["netPnl"] > r["controlPnl"] or r["drawdown"] < r["controlDrawdown"])]
    return {"full": len(full), "diagnostic": len(rows) - len(full),
            "profitable": sum(r["netPnl"] > 0 for r in full),
            "beatControl": sum(r["netPnl"] > r["controlPnl"] for r in full),
            "deployedComparisons": len(deployed), "improvements": len(improved),
            "improvedStrategies": sorted({r["question"]["strategy"] for r in improved})}


def validate_priority(run, follow, summary, parent, q):
    text(follow, "selectionReason")
    require(follow["inputs"].get("priority") == "priority.json" and read(run / "priority.json") == summary,
            "Expected current priority.json for all ten decisions")
    status = parent["verdict"]
    if "requires-confirmation" in summary["verdicts"]:
        require(status == "requires-confirmation", "Expected a promising parent")
    if follow["mode"] == "failure-cause":
        require(status in ("rejected", "no-effect"), "Expected a failed parent")
    if follow["mode"] == "replication":
        original = parent["question"]
        for field in ("strategy", "kind", "family", "mechanism", "primaryCohort", "horizon", "control",
                      "metric", "minEffect", "minEvents", "maxDrawdown", "rejectIf", "track", "baseline"):
            require(q.get(field) == original.get(field), "Replication changed " + field)
        binding = read(run / "frozen.json")["binding"]
        if "levelsVersion" in binding:
            if "replicationParents" in summary:
                require(follow["parent"] in summary["replicationParents"], "No annual edge for replication")
            # Permit new identifiers, labels and dates, never new trading parameters.
            ignored = {"id", "chartTitle", "chartSubtitle", "testSince", "legend"}
            def rule(item):
                return {k: v for k, v in item.items() if k not in ignored}
            require(rule(q) == rule(original), "Replication changed trading rule")
        inputs = binding["inputs"]
        for key in ("code", "execution", "config", "universe"):
            require(digest(run / follow["inputs"][key]) == inputs[key], "Replication changed " + key)


def replication_status(parent, follow, result):
    if follow["mode"] != "replication":
        return "not-tested"
    pair = (parent, result)
    if any(r["economics"] != "full" or r["verdict"] == "insufficient-data" for r in pair):
        return "insufficient-data"
    if all(r["verdict"] == "requires-confirmation" and r["netPnl"] > 0 for r in pair):
        return "repeated"
    return "not-repeated"


def priority_receipt(rows, follow):
    parents = {t["question"]["id"]: t for t in rows[:-1]}
    require(follow["parent"] in parents, "Unknown parent")
    return {"status": "completed", "verdict": rows[-1]["verdict"], "parent": follow["parent"],
            "mode": follow["mode"], "replication": replication_status(parents[follow["parent"]], follow, rows[-1])}


def check(run, action):
    p = freeze(run)
    frozen = read(run / "frozen.json")
    if action == "freeze":
        return frozen
    protocol = frozen["binding"]["protocol"]
    rows = [result(run, q, period(p), "main", protocol) for q in p["studies"]]
    statuses = {t["verdict"] for t in rows}
    if "requires-confirmation" in statuses:
        choices = ["replication", "attribution", "stress"]
    elif statuses <= {"insufficient-data", "blocked"}:
        choices = ["coverage", "replication"]
    else:
        choices = ["failure-cause"]
    summary = {"options": choices, "verdicts": [r["verdict"] for r in rows],
               "decisions": [r["sha256"] for r in rows]}
    if protocol == 3:
        require("blocked" not in statuses, "Blocked checks cannot select a follow-up")
        summary["score"] = score(rows)
        if "levelsVersion" in frozen["binding"] and choices == ["failure-cause"]:
            eligible = [r["question"]["id"] for r in rows if economic_edge(r["question"], r)]
            if eligible:
                summary["replicationParents"] = eligible
                summary["options"] = choices = [*choices, "replication"]
    if action == "priority":
        if protocol == 3:
            seal(run / "priority.json", summary)
        return summary
    follow = read(run / "follow.json")
    require(follow["mode"] in choices, "Expected " + " or ".join(choices))
    parents = {r["question"]["id"]: r for r in rows}
    require(follow["parent"] in parents, "Unknown parent")
    parent = parents[follow["parent"]]
    require(len(follow["studies"]) == 1, "Exactly one follow-up")
    q = follow["studies"][0]
    validate_question(q)
    require(q["id"] not in {r["question"]["id"] for r in rows}, "Follow-up needs a unique id")
    window = period(follow)
    if q["kind"] == "gate":
        require(window[0] < number(follow, "testSince") < window[1], "Expected follow-up gate boundary")
    if follow["mode"] == "replication":
        require(window[1] <= p["start"] or window[0] >= p["end"], "Overlapping replication")
    else:
        require(window == period(p), "Use the same window for attribution")
    require({"universe", "market", "execution", "code", "config"} <= follow["inputs"].keys(), "Incomplete follow-up inputs")
    if protocol == 3:
        validate_priority(run, follow, summary, parent, q)
        if action == "finish":
            require((run / "follow-frozen.json").exists(), "Freeze the follow-up before running it")
    seal(run / "follow-frozen.json", {**summary, "followSha256": digest(run / "follow.json"),
                                      "inputs": sources(run, follow["inputs"])})
    if action == "follow":
        return summary
    rows.append(result(run, q, window, "follow", protocol))
    require(not any(t["verdict"] == "blocked" for t in rows), "Blocked checks cannot close the cycle")
    if action == "levels":
        require(protocol == 3, "Levels require protocol 3")
        return assess(run, rows)
    levels = assess(run, rows, final=True) if "levelsVersion" in frozen["binding"] else None
    seal(run / "trials.json", {"triggerId": p["triggerId"], "trials": rows})
    files = ("event.json", "frozen.json", "plan.json", "trials.json", "follow-frozen.json", "follow.json", "summary.md")
    if protocol == 3:
        files += ("priority.json",)
    if levels:
        seal(run / "levels.json", levels)
        files += ("levels.json",)
    receipt = {"status": "completed", "triggerId": p["triggerId"], "primary": 10,
               "priority": {"status": "completed", "verdict": rows[-1]["verdict"]},
               "sha256": {file: digest(run / file) for file in files}}
    if protocol == 3:
        receipt["score"] = summary["score"]
        receipt["priority"] = priority_receipt(rows, follow)
    if levels:
        receipt["levels"] = levels
    seal(run / "completed.json", receipt)
    return receipt


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["freeze", "priority", "follow", "levels", "finish", "verify"])
    action = parser.parse_args().action
    run = nightly()
    require(run, "Set TRADEJS_NIGHTLY_RUN to a reserved event")
    # Only metadata publication needs serialization. Nightly workers never take the manual lock.
    with lock(QUEUE / "protocol.lock"):
        if action == "verify" or (action == "levels" and (run / "completed.json").exists()):
            receipt = read(run / "completed.json")
            require(receipt.get("status") == "completed" and receipt["primary"] == 10 and
                    receipt["priority"]["status"] == "completed", "Incomplete event")
            for name in ("event.json", "frozen.json", "plan.json", "trials.json", "follow-frozen.json", "follow.json", "summary.md"):
                require(digest(run / name) == receipt["sha256"][name], "Changed " + name)
            trials = read(run / "trials.json")["trials"]
            require(len(trials) == 11, "Incomplete ledger")
            if read(run / "frozen.json")["binding"]["protocol"] == 3:
                require(digest(run / "priority.json") == receipt["sha256"]["priority.json"], "Changed priority.json")
                require(receipt["score"] == score(trials[:10]), "Changed score")
                require(receipt["priority"] == priority_receipt(trials, read(run / "follow.json")),
                        "Changed follow-up result")
            for t in trials:
                require(t["sha256"] == digest(run / t["question"]["id"] / "decision.json"), "Changed decision")
            binding = read(run / "frozen.json")["binding"]
            if "levelsVersion" in binding:
                require(digest(run / "catalog.json") == binding["catalog"], "Changed research catalog")
                require(binding["levelsVersion"] == 1 and
                        digest(run / "levels.json") == receipt["sha256"]["levels.json"] and
                        read(run / "levels.json") == receipt["levels"] == assess(run, trials, final=True),
                        "Changed research levels")
            if action == "levels":
                require(binding["protocol"] == 3, "Levels require protocol 3")
                data = receipt["levels"] if "levelsVersion" in binding else assess(run, trials)
            else:
                data = receipt
        else:
            data = check(run, action)
        print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(f"Research protocol: {error}")
