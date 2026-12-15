import { claim, dailyPlan, eventAt, eventBudget, minute } from "./plan.mjs";

// A separate connection owns the advisory lock. The provider archive commits its
// own transactions. A crash may lose a quote but cannot spend a reservation twice.
export async function collectDue({
  db,
  host,
  readProviderArchive,
  llama,
  poly,
  root,
  clock = Date.now,
  log = console.log,
  daily = true,
}) {
  const scope = await host.providerScope(root);
  const lock = await db.query(
    "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
    ["observations." + scope],
  );
  if (!lock.rows[0].acquired) return;
  await db.query(`CREATE TABLE IF NOT EXISTS tradejs_local_observation_jobs (
    scope text NOT NULL, job text NOT NULL, slot bigint NOT NULL, remaining integer NOT NULL,
    done boolean NOT NULL, PRIMARY KEY(scope,job))`);
  const failures = [];
  async function reserve(key, slot, cost, budget) {
    const row = (
      await db.query(
        "SELECT * FROM tradejs_local_observation_jobs WHERE scope=$1 AND job=$2",
        [scope, key],
      )
    ).rows[0];
    const next = claim(
      row && {
        lastSlot: Number(row.slot),
        remaining: row.remaining,
        done: row.done,
      },
      slot,
      cost,
      budget,
    );
    if (!next) return false;
    await db.query(
      `INSERT INTO tradejs_local_observation_jobs VALUES($1,$2,$3,$4,false)
      ON CONFLICT(scope,job) DO UPDATE SET slot=EXCLUDED.slot,remaining=EXCLUDED.remaining`,
      [scope, key, slot, next.remaining],
    );
    return true;
  }
  const finish = (key) =>
    db.query(
      "UPDATE tradejs_local_observation_jobs SET done=true WHERE scope=$1 AND job=$2",
      [scope, key],
    );
  async function dispatch(key, job, timeout) {
    try {
      const result = await host.collectProvider({
        ...job,
        projectRoot: root,
        signal: AbortSignal.timeout(timeout),
      });
      log({ key, updates: result.updates, sequence: result.snapshot.sequence });
      return result.snapshot;
    } catch (e) {
      failures.push(key + ": " + e.message);
    }
  }
  const now = clock(),
    link = eventAt(now);
  if (link) {
    const job = poly.planCollection(link, now, {
      lastSlot: null,
      remaining: eventBudget,
    });
    if (job && job.to - now > 3000) {
      const key = link.eventId;
      if (await reserve(key, job.slot, job.maxRequests, eventBudget)) {
        const left = job.to - clock();
        const snapshot = left > 0 ? await dispatch(key, job, left) : null;
        if (snapshot) {
          const { rows } = await readProviderArchive({
            scope,
            dataset: job.dataset,
            schemaVersion: 1,
            subject: "global",
            from: job.from,
            to: job.to,
            snapshot,
          });
          const row = rows.find(
            (r) =>
              r.value.eventId === key &&
              r.value.version === link.version &&
              r.value.tokenId === link.tokenId,
          );
          if (!row) failures.push(key + ": quote not recorded");
          else if (row.value.state !== "active") {
            await finish(key);
            failures.push(
              key + ": market " + row.value.state + "; polling stopped",
            );
          }
        }
      }
    }
  }
  if (daily) {
    for (const job of dailyPlan(llama, now)) {
      // Yield before the next quote to avoid spending the next slot on daily retries.
      if (link && Math.floor(clock() / minute) !== Math.floor(now / minute))
        break;
      const key = [job.to, job.dataset, job.subjects[0]].join("/");
      if (
        !(await reserve(
          key,
          Math.floor(now / (60 * minute)),
          job.maxRequests,
          24 * job.maxRequests,
        ))
      )
        continue;
      const snapshot = await dispatch(key, job, 35000);
      if (!snapshot) continue;
      const { subjects } = await host.providerCoverage({
        ...job,
        projectRoot: root,
        snapshot,
      });
      if (subjects[0].gaps.length) {
        failures.push(key + ": incomplete eight-day coverage");
        continue;
      }
      await finish(key);
    }
  }
  if (failures.length) throw Error(failures.join("\n"));
}
