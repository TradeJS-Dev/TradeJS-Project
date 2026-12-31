"""Research readiness, separate from the frozen annual verdict and trading permissions."""
import math
from collections import Counter

from research_queue import hashes, read

DAY = 86400000
LEVELS = ("promising", "forward-candidate", "confirmed")
YEARS = ("I", "II", "III", "IV", "V")


def digest(path):
    return next(iter(hashes([path]).values()))


def require(ok, message):
    if not ok:
        raise ValueError(message)


def economic_edge(q, row):
    """Sparse evidence can justify more research, never an automatic launch."""
    if row["economics"] != "full" or not row["changed"] or row["verdict"] == "no-effect":
        return False
    for key in ("netPnl", "controlPnl", "drawdown", "controlDrawdown"):
        require(type(row[key]) in (int, float) and math.isfinite(row[key]), "Invalid " + key)
    require(min(row["drawdown"], row["controlDrawdown"]) >= 0, "Negative drawdown")
    gain = row["netPnl"] - row["controlPnl"]
    allowed = q.get("maxProfitLoss")
    return row["netPnl"] > 0 and (gain > 0 or (
        allowed is not None and gain >= -allowed and row["drawdown"] < row["controlDrawdown"]
    ))


def check_binding(run, folder, q, years):
    plan = read(folder / "plan.json")
    frozen = read(folder / "frozen.json")["binding"]
    original = read(run / "frozen.json")["binding"]
    year = read(run / "plan.json")
    require(frozen["plan"] == digest(folder / "plan.json") and
            plan["originalSha256"] == original["plan"] and
            plan["followSha256"] == digest(run / "follow.json"), "Changed extension plan")
    require(plan["end"] == year["end"] and plan["start"] == year["end"] - years * 365 * DAY
            and plan["risk"] == 10 and plan["capital"] == year["capital"], "Wrong extension window or risk")
    require([v for v in plan["studies"] if v["id"] == q["id"]] == [q], "Changed extension rule")
    for key in ("universe", "config", "execution", "code"):
        source = folder / plan["inputs"][key]
        current = digest(source)
        require(current == frozen["inputs"][key], "Changed extension " + key)
        # A longer replay may wrap the original source with a different period driver.
        if key == "code" and current != original["inputs"][key]:
            current = read(source).get("original")
        require(current == original["inputs"][key], "Changed annual " + key)
    return plan, frozen["inputs"]


def extension(run, q, years):
    folder = run / f"{years}y"
    path = folder / q["id"]
    decision = path / "decision.json"
    gap = path / "incomplete.json"
    if not decision.exists() and not gap.exists():
        return {"status": "pending"}
    require(not (decision.exists() and gap.exists()), "Ambiguous extension result")
    plan, inputs = check_binding(run, folder, q, years)
    binding = digest(folder / "frozen.json")
    if gap.exists():
        record = read(gap)
        gaps = record["gaps"]
        require(record["binding"] == binding and record["id"] == q["id"] and
                isinstance(record["reason"], str) and record["reason"].strip() and
                isinstance(record["available"], list) and isinstance(gaps, list) and gaps and
                all(plan["start"] <= start < end <= plan["end"] for start, end in gaps),
                "Document missing coverage")
        return {"status": "incomplete", "sha256": digest(gap), "reason": record["reason"]}

    row = read(decision)
    require(row["binding"] == binding and row["id"] == q["id"] and
            row["start"] == plan["start"] and row["end"] == plan["end"] and
            row["controlInputs"] == row["candidateInputs"] == inputs, "Mismatched extension evidence")
    require(row["verdict"] in ("requires-confirmation", "rejected", "insufficient-data", "no-effect")
            and row["economics"] == "full" and all(row[k] is True for k in ("fees", "slippage", "funding", "replayed")),
            "Incomplete extension replay")
    for key in ("requestedRisk", "plannedLoss", "availableRisk"):
        require(type(row[key]) in (int, float) and math.isfinite(row[key]) and row[key] >= 0,
                "Invalid extension " + key)
    require(row["requestedRisk"] <= plan["risk"], "Risk exceeds the frozen per-entry limit")
    metrics = path / "statistics.json"
    require(row["metrics"] == digest(metrics), "Changed extension metrics")
    stats = read(metrics)
    windows = stats["windows"]
    candidate, control = (windows[k] for k in ("candidate", "control"))
    results = [v["full"]["ALL"]["pnl"] for v in (candidate, control)]
    require(results == [row["netPnl"], row["controlPnl"]], "Mismatched extension PnL")
    for arm, total in zip((candidate, control), results):
        require(abs(sum(arm[k]["ALL"]["pnl"] for k in YEARS[:years]) - total) < 1e-5,
                "Annual totals do not reconcile")
    wins = sum(candidate[k]["ALL"]["pnl"] > control[k]["ALL"]["pnl"] for k in YEARS[:years])
    added, baseline = (sum(v[k]["ALL"]["pnl"] for k in YEARS[:2]) for v in (candidate, control))
    gates = stats["thresholds"]
    required = {"delta", "risk", "stress", "trade", "week", "instrument", "adjusted"}
    if q.get("track") == "portfolio":
        required.update(("capital", "competition"))
    if q["kind"] == "signal":
        required.add("matched")
    if q["kind"] == "gate":
        required.add("support25")
    require(required <= gates.keys() and all(type(v) is bool for v in gates.values()),
            "Missing extension thresholds")
    # Freshness belongs to independent confirmation, not retrospective replication.
    failed = {k for k, passed in gates.items() if not passed and k != "newPeriod"}
    checks = {
        "support": row["changed"] > 0 and row["events"] >= q["minEvents"],
        "effect": row["effect"] >= q["minEffect"],
        "drawdown": 0 <= row["drawdown"] <= q["maxDrawdown"],
        "net": results[0] > max(0, results[1]),
        "added730": added > max(0, baseline),
        "years": wins > years // 2,
        "decision": row["verdict"] == "requires-confirmation",
    }
    if q.get("track") == "portfolio":
        checks["competition"] = row["sharedCapital"] is True and row["collisions"] > 0
    if q["kind"] == "gate":
        checks["support25"] = min(row["trainEvents"], row["testEvents"]) >= 25
    failed.update(k for k, passed in checks.items() if not passed)
    return {"status": "failed" if failed else "passed", "failed": sorted(failed),
            "economicEdge": economic_edge(q, row), "wins": wins, "added730": added,
            "control730": baseline, "sha256": digest(decision)}


def confirmation(run, parent, replica, follow):
    """A second backtest on the same research history is not independent evidence."""
    if follow["mode"] != "replication" or follow["parent"] != parent["question"]["id"]:
        return "not-tested"
    if replica["verdict"] != "requires-confirmation" or not economic_edge(replica["question"], replica):
        return "not-repeated"
    report = read(run / replica["question"]["id"] / "decision.json")
    if report.get("untouched") is not True:
        return "freshness-unverified"
    start, end = replica["start"], replica["end"]
    if start < parent["end"] and end > parent["end"] - 1825 * DAY:
        return "overlap-5y"
    catalog = read(run / "catalog.json")
    for item in catalog["studies"] + catalog["exposures"]:
        if type(item.get("start")) is int and type(item.get("end")) is int:
            if item["start"] < end and item["end"] > start:
                return "overlap-history"
    return "confirmed"


def counts(items):
    levels = Counter(v["level"] for v in items)
    return {"total": len(items), "annualEdge": sum(v["annualEdge"] for v in items),
            **{key: levels[key] for key in LEVELS}, "unrated": levels[None]}


def assess(run, trials, *, final=False):
    """Read only retained evidence. Never re-run studies or rewrite the annual score."""
    follow = read(run / "follow.json")
    items, pending = [], {3: [], 5: []}
    for row in trials:
        question = row["question"]
        name = question["id"]
        replica = row["stage"] == "follow" and follow["mode"] == "replication"
        eligible = economic_edge(question, row)
        item = {"id": name, "strategy": question["strategy"], "verdict": row["verdict"],
                "annualEdge": eligible, "level": None}
        items.append(item)
        if replica:
            item["replicationOf"] = follow["parent"]
            continue
        if not eligible:
            continue
        item["level"] = "promising"
        for years in (3, 5):
            detail = extension(run, question, years)
            item[f"{years}y"] = detail
            if detail["status"] == "pending":
                pending[years].append(f"{years}y/{name}")
            if detail.get("economicEdge") is False:
                item["level"] = None
            if detail["status"] != "passed":
                break
        if item["3y"]["status"] != "passed" or item["5y"]["status"] not in ("passed", "incomplete"):
            continue
        if question.get("track") == "improvement" and question.get("baseline") != "deployed":
            continue
        item["level"] = "forward-candidate"
        item["confirmation"] = (confirmation(run, row, trials[-1], follow)
                                if item["5y"]["status"] == "passed" else "incomplete-5y")
        if item["confirmation"] == "confirmed":
            item["level"] = "confirmed"
    pending = pending[3] + pending[5]
    require(not final or not pending, "Missing extended research: " + ", ".join(pending))
    main = items[:-1]
    deployed = [i for i, t in zip(main, trials) if t["economics"] == "full" and
                t["question"].get("track") == "improvement" and t["question"].get("baseline") == "deployed"]
    return {"version": 1, "main": counts(main), "deployed": counts(deployed),
            "studies": main, "follow": items[-1], "pending": pending}
