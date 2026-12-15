import assert from "node:assert/strict";
import test from "node:test";
import * as llama from "@tradejs/plugin-defillama";
import * as poly from "@tradejs/plugin-polymarket";
import {
  loadDataProviders,
  resolveDataInputs,
} from "@tradejs/node/dataProviders";
import {
  dailyPlan,
  day,
  eventBudget,
  meetings,
  minute,
  observeInputs,
} from "./plan.mjs";
import { collectDue } from "./collect.mjs";
import config from "./tradejs.config.cjs";

test("real provider registration enables observation only and no deployments", async () => {
  const catalog = await loadDataProviders(import.meta.dirname);
  assert.equal(config.runtime, undefined);
  const planned = dailyPlan(llama, Date.parse("2026-12-16T03:05Z"));
  assert.equal(planned.length, 13);
  assert.equal(
    new Set(planned.map((j) => j.dataset + "/" + j.subjects[0])).size,
    13,
  );
  for (const link of meetings) {
    const inputs = observeInputs(llama, poly, link);
    const items = resolveDataInputs(catalog, inputs);
    assert.equal(items.length, 4);
    assert(items.every((i) => i.input.mode === "observe"));
    assert.equal(
      items.filter((i) => i.input.dataset === "polymarket.outcomeQuotes")
        .length,
      1,
    );
    assert(!items.some((i) => i.input.dataset === "polymarket.outcomeHistory"));
  }
});
test("the current quote slot is reserved before HTTP, even on failure; no retry or backfill after restart", async () => {
  const link = meetings[0];
  let now = link.eventAt - day + 3000;
  const jobs = new Map(),
    seen = [];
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
      assert.fail("unexpected SQL");
    },
  };
  const host = {
    providerScope: () => "test",
    collectProvider: async (job) => {
      assert.equal(jobs.get(link.eventId).slot, job.slot);
      assert.equal(job.operation, "sync");
      assert.equal(job.params.tokenId, link.tokenId);
      seen.push(job);
      throw Error("transport unavailable");
    },
  };
  const tick = () =>
    collectDue({ host, db, poly, llama, daily: false, clock: () => now });
  await assert.rejects(tick, /transport unavailable/);
  await tick();
  assert.equal(seen.length, 1);
  now += 5 * minute;
  await assert.rejects(tick, /transport unavailable/);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].slot - seen[0].slot, 5);
  assert.equal(jobs.get(link.eventId).remaining, eventBudget - 8);
  now = link.eventAt;
  await tick();
  assert.equal(seen.length, 2);
});

test("changed rules retire the binding before another minute can run", async () => {
  const link = meetings[1];
  let now = link.eventAt - 5 * minute;
  const calls = [];
  let state;
  const db = {
    async query(sql, params) {
      if (sql.includes("pg_try_advisory_lock"))
        return { rows: [{ acquired: true }] };
      if (sql.includes("CREATE TABLE")) return {};
      if (sql.startsWith("SELECT *")) return { rows: [state] };
      if (sql.startsWith("INSERT")) {
        state = { slot: params[2], remaining: params[3], done: false };
        return {};
      }
      if (sql.startsWith("UPDATE")) {
        state.done = true;
        return {};
      }
      assert.fail("unexpected SQL");
    },
  };
  const host = {
    providerScope: () => "test",
    collectProvider: async (job) => {
      calls.push(job);
      return { updates: 1, snapshot: { sequence: 42 } };
    },
  };
  const readProviderArchive = async ({ snapshot }) => {
    assert.equal(snapshot.sequence, 42);
    return { rows: [{ value: { ...link, state: "changed" } }] };
  };
  const run = () =>
    collectDue({
      host,
      db,
      poly,
      llama,
      daily: false,
      clock: () => now,
      readProviderArchive,
      log: () => {},
    });
  await assert.rejects(run, /polling stopped/);
  assert.equal(state.done, true);
  now += minute;
  await run();
  assert.equal(calls.length, 1);
});
