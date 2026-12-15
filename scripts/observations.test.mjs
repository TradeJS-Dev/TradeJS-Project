import assert from "node:assert/strict";
import test from "node:test";
import {
  claim,
  dailyPlan,
  day,
  eventAt,
  eventBudget,
  meetings,
  minute,
  observeInputs,
  symbols,
  utcStart,
} from "../observations/plan.mjs";
import { collectDue } from "../observations/collect.mjs";

test("FOMC polling covers only a verified day ending at the announced US Eastern decision time", () => {
  const ends = [
    "2027-01-27T19:00:00Z",
    "2027-03-17T18:00:00Z",
    "2027-04-28T18:00:00Z",
    "2027-06-09T18:00:00Z",
  ];
  assert.equal(meetings.length, ends.length);
  for (const [i, t] of ends.entries()) {
    const at = Date.parse(t),
      link = meetings[i];
    assert.equal(link.eventId, "us.fomc.decision:" + t.slice(0, 10));
    assert.equal(link.side, "Yes");
    assert.match(link.rulesHash, /^[a-f0-9]{64}$/);
    assert.match(link.conditionId, /^0x[a-f0-9]{64}$/);
    assert.match(link.tokenId, /^\d+$/);
    assert(link.confirmedAt <= at - day);
    assert.equal(eventAt(at - day - 1), undefined);
    assert.equal(eventAt(at - day), link);
    assert.equal(eventAt(at - 1), link);
    assert.equal(eventAt(at), undefined);
  }
});
test("daily collection uses eight closed UTC days and fails on a missing mapping", () => {
  const now = Date.parse("2026-12-15T20:45:00Z");
  const [job] = dailyPlan(
    {
      planCollection: (s, t, g) => {
        assert.deepEqual(s, symbols);
        assert.equal(t, now);
        assert(g);
        return { jobs: [{ dataset: "example" }], unmapped: [] };
      },
    },
    now,
  );
  assert.equal(job.from, utcStart(now) - 8 * day);
  assert.equal(job.to, utcStart(now));
  assert.equal(job.operation, "sync");
  assert.throws(
    () =>
      dailyPlan({ planCollection: () => ({ unmapped: ["AEROUSDT"] }) }, now),
    /Missing network/,
  );
  assert.throws(
    () => observeInputs({ observeInputs: [{ mode: "optional" }] }),
    /observation only/,
  );
});
test("restarts cannot reuse slots, exhaust the 24-hour budget or resubmit a successful day", () => {
  let state;
  for (let i = 0; i < day / minute; i++) {
    state = claim(state, i, 4, eventBudget);
    assert(state);
    assert.equal(claim(state, i, 4, eventBudget), null);
  }
  assert.equal(state.remaining, 0);
  assert.equal(claim(state, 1440, 4, eventBudget), null);
  assert.equal(
    claim({ lastSlot: 1, remaining: 2, done: true }, 2, 2, 24),
    null,
  );
});
test("a competing collector cannot spend a reservation", async () => {
  const db = { query: async () => ({ rows: [{ acquired: false }] }) };
  await collectDue({ db, host: { providerScope: () => "test" } });
});

test("one missing day retries only the incomplete network on the next hourly check", async () => {
  let now = Date.parse("2026-12-16T03:05Z");
  const jobs = new Map(),
    calls = [];
  const db = {
    async query(sql, params) {
      if (sql.includes("pg_try_advisory_lock"))
        return { rows: [{ acquired: true }] };
      if (sql.includes("CREATE TABLE")) return {};
      if (sql.startsWith("SELECT *")) return { rows: [jobs.get(params[1])] };
      if (sql.startsWith("INSERT")) {
        jobs.set(params[1], {
          slot: params[2],
          remaining: params[3],
          done: false,
        });
        return {};
      }
      if (sql.startsWith("UPDATE")) {
        jobs.get(params[1]).done = true;
        return {};
      }
      assert.fail("unexpected SQL");
    },
  };
  const llama = {
    planCollection: () => ({
      jobs: ["solana", "ethereum"].map((subject) => ({
        dataset: "defillama.stableSupply",
        subjects: [subject],
      })),
      unmapped: [],
    }),
  };
  const host = {
    providerScope: () => "local",
    collectProvider: async (job) => {
      calls.push(job.subjects[0]);
      return { snapshot: { sequence: calls.length }, updates: 8 };
    },
    providerCoverage: async ({ snapshot }) => ({
      subjects: [{ gaps: snapshot.sequence === 1 ? [{ from: 0, to: 1 }] : [] }],
    }),
  };
  const tick = () =>
    collectDue({ host, llama, db, clock: () => now, log: () => {} });
  await assert.rejects(tick, /incomplete eight-day coverage/);
  await tick();
  now += 60 * minute;
  await tick();
  now += 60 * minute;
  await tick();
  assert.deepEqual(calls, ["solana", "ethereum", "solana"]);
});
