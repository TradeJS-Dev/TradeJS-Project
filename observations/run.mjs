import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { resolve } from "node:path";
import {
  eventAt,
  meetings,
  observeInputs,
  symbols,
  utcStart,
  minute,
  day,
} from "./plan.mjs";

const root = import.meta.dirname;
const [cmd, argument] = process.argv.slice(2);
const now = Date.now();
if (!["sync", "status", "tick", "inputs", "coverage"].includes(cmd))
  throw Error("Expected sync, tick, status, coverage or inputs");
const due = now - utcStart(now) >= 180 * minute;
if (
  cmd === "tick" &&
  !eventAt(now) &&
  !(due && new Date(now).getUTCMinutes() === 5)
)
  process.exit(0);

// Never load trading credentials or connect the local collector to a remote database.
const local = parseEnv(readFileSync(resolve(root, "../.env"), "utf8"));
for (const name of Object.keys(process.env))
  if (!["PATH", "HOME", "TMPDIR", "LANG"].includes(name))
    delete process.env[name];
for (const name of [
  "PG_HOST",
  "PG_PORT",
  "PG_DATABASE",
  "PG_USER",
  "PG_PASSWORD",
]) {
  if (!local[name]) throw Error("Missing " + name);
  process.env[name] = local[name];
}
if (!["localhost", "127.0.0.1", "::1"].includes(local.PG_HOST))
  throw Error("Expected a local PostgreSQL host");
Object.assign(process.env, {
  PROJECT_CWD: root,
  PG_POOL_MAX: "1",
  TRADEJS_EXTERNAL_ORDER_PLACEMENT: "false",
});

const llama = await import("@tradejs/plugin-defillama"),
  poly = await import("@tradejs/plugin-polymarket");
const host = await import("@tradejs/node/dataProviders");
const { readProviderArchive } = await import("@tradejs/infra/dataProviders");
const { closeTimescalePool } = await import("@tradejs/infra/timescale/client");
let db;
try {
  if (cmd === "sync" || cmd === "tick") {
    const { Client } = await import("pg");
    const { collectDue } = await import("./collect.mjs");
    db = new Client({
      host: local.PG_HOST,
      port: Number(local.PG_PORT),
      database: local.PG_DATABASE,
      user: local.PG_USER,
      password: local.PG_PASSWORD,
      connectionTimeoutMillis: 5000,
      statement_timeout: 15000,
    });
    await db.connect();
    await collectDue({
      db,
      host,
      readProviderArchive,
      llama,
      poly,
      root,
      daily: cmd === "sync" || (due && new Date(now).getUTCMinutes() === 5),
    });
  } else {
    const snapshot = await host.prepareDataSnapshot(root);
    if (!snapshot?.sequence)
      throw Error("No archive. Run yarn observations:sync first.");
    const at = cmd === "status" && argument ? Date.parse(argument) : Date.now();
    if (!(Number.isSafeInteger(at) && at > 0 && at <= Date.now()))
      throw Error("Expected a past ISO timestamp");
    const link =
      cmd === "inputs" && argument
        ? meetings.find((m) => m.eventId === "us.fomc.decision:" + argument)
        : eventAt(at);
    if (cmd === "inputs" && argument && !link) throw Error("Unknown meeting");
    const inputs = observeInputs(llama, poly, link);
    if (cmd === "coverage") {
      const read = async (dataset, from, to) =>
        (
          await readProviderArchive({
            scope: snapshot.scope,
            snapshot,
            dataset,
            schemaVersion: 1,
            subject: "global",
            from,
            to,
          })
        ).rows.filter(
          (r) => r.provenance === "observed" && r.availableAt <= at,
        );
      const daily = await read("defillama.stableSupply", 0, at);
      const slots = (rows, width) =>
        new Set(rows.map((r) => Math.floor(r.availableAt / width))).size;
      const events = [];
      for (const m of meetings) {
        const start = m.eventAt - day;
        const quotes =
          at <= start
            ? []
            : (
                await read(
                  "polymarket.outcomeQuotes",
                  start,
                  Math.min(m.eventAt, at),
                )
              ).filter(
                (r) =>
                  r.value.eventId === m.eventId &&
                  r.value.version === m.version &&
                  r.value.tokenId === m.tokenId,
              );
        events.push({
          event: m.eventId,
          windowStart: new Date(start),
          cutoff: new Date(m.eventAt),
          minuteSlots: slots(quotes, minute),
          records: quotes.length,
          stopped: quotes.some((r) => r.value.state !== "active"),
        });
      }
      console.log(
        JSON.stringify(
          {
            snapshot,
            globalSupply: {
              observationDays: slots(daily, day),
              closedDays: new Set(daily.map((r) => r.end)).size,
              firstAvailable: daily.length
                ? new Date(Math.min(...daily.map((r) => r.availableAt)))
                : null,
            },
            events,
          },
          null,
          2,
        ),
      );
    } else if (cmd === "inputs") {
      console.log(
        JSON.stringify({ dataInputs: inputs, dataSnapshot: snapshot }),
      );
    } else {
      const data = {};
      for (const symbol of symbols) {
        const plan = await host.createDataPlan(root, symbol, undefined, {
          inputs,
          snapshot,
        });
        const frame = await host.resolveDataFrame(plan, at);
        if (frame.active || frame.blocked || frame.features.length)
          throw Error("Observer influenced entry");
        data[symbol] = Object.fromEntries(
          Object.entries(frame.decision.inputs).map(([id, s]) => [
            id,
            { status: s.status, values: s.values, periodEnd: s.periodEnd },
          ]),
        );
      }
      console.log(
        JSON.stringify(
          {
            snapshot,
            asOf: new Date(at),
            data,
            events: meetings.map((l) => [l.eventId, new Date(l.eventAt)]),
          },
          null,
          2,
        ),
      );
    }
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await db?.end();
  await closeTimescalePool();
}
