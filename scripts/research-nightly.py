"""Validate and seal the personal 10 + 1 protocol. Computation stays in TradeJS."""
import argparse
import json
import math
import re
import sys
import unicodedata
from research_queue import NIGHTS, QUEUE, hashes, lock, nightly, read, write

DAY = 86400000
KINDS = {"signal", "core", "gate", "patterns", "model", "portfolio"}
VERDICTS = {"requires-confirmation", "rejected", "insufficient-data", "no-effect", "blocked"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def text(row, key):
    value = row.get(key)
    require(isinstance(value, str) and value.strip(), f"Missing {key}")
    return value.strip()


def number(row, key, low=None):
    value = row.get(key)
    require(type(value) in (float, int) and math.isfinite(value) and (low is None or value >= low),
            f"Invalid {key}")
    return value


def digest(path):
    return next(iter(hashes([path]).values()))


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
    for field in ("id", "family", "mechanism"):
        require(len({q[field] if field == "id" else normalize(q[field]) for q in questions}) == 10,
                "Repeated " + field)
    catalog = read(run / "catalog.json")
    require(catalog["schema"] == "tradejs-research-catalog/v1" and not catalog["issues"], "Check catalog issues")
    binding = {"protocol": 2, "plan": digest(run / "plan.json"), "catalog": digest(run / "catalog.json"),
               "event": digest(run / "event.json"), "inputs": material}
    frozen = run / "frozen.json"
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


def result(run, q, window, stage):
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
    if status == "requires-confirmation":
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


def check(run, action):
    p = freeze(run)
    if action == "freeze":
        return read(run / "frozen.json")
    rows = [result(run, q, period(p), "main") for q in p["studies"]]
    statuses = {t["verdict"] for t in rows}
    if "requires-confirmation" in statuses:
        choices = ["replication", "attribution", "stress"]
    elif statuses <= {"insufficient-data", "blocked"}:
        choices = ["coverage", "replication"]
    else:
        choices = ["failure-cause"]
    summary = {"options": choices, "verdicts": [r["verdict"] for r in rows],
               "decisions": [r["sha256"] for r in rows]}
    if action == "priority":
        return summary
    follow = read(run / "follow.json")
    require(follow["mode"] in choices, "Expected " + " or ".join(choices))
    require(follow["parent"] in {q["id"] for q in p["studies"]}, "Unknown parent")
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
    seal(run / "follow-frozen.json", {**summary, "followSha256": digest(run / "follow.json"),
                                      "inputs": sources(run, follow["inputs"])})
    if action == "follow":
        return summary
    rows.append(result(run, q, window, "follow"))
    require(not any(t["verdict"] == "blocked" for t in rows), "Blocked checks cannot close the cycle")
    seal(run / "trials.json", {"triggerId": p["triggerId"], "trials": rows})
    files = ("event.json", "frozen.json", "plan.json", "trials.json", "follow-frozen.json", "follow.json", "summary.md")
    receipt = {"status": "completed", "triggerId": p["triggerId"], "primary": 10,
               "priority": {"status": "completed", "verdict": rows[-1]["verdict"]},
               "sha256": {file: digest(run / file) for file in files}}
    seal(run / "completed.json", receipt)
    return receipt


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["freeze", "priority", "follow", "finish", "verify"])
    action = parser.parse_args().action
    run = nightly()
    require(run, "Set TRADEJS_NIGHTLY_RUN to a reserved event")
    # Only metadata publication needs serialization. Nightly workers never take the manual lock.
    with lock(QUEUE / "protocol.lock"):
        if action == "verify":
            receipt = read(run / "completed.json")
            require(receipt.get("status") == "completed" and receipt["primary"] == 10 and
                    receipt["priority"]["status"] == "completed", "Incomplete event")
            for name in ("event.json", "frozen.json", "plan.json", "trials.json", "follow-frozen.json", "follow.json", "summary.md"):
                require(digest(run / name) == receipt["sha256"][name], "Changed " + name)
            trials = read(run / "trials.json")["trials"]
            require(len(trials) == 11, "Incomplete ledger")
            for t in trials:
                require(t["sha256"] == digest(run / t["question"]["id"] / "decision.json"), "Changed decision")
            data = receipt
        else:
            data = check(run, action)
        print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(f"Research protocol: {error}")
