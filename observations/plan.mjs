import events from "./fomc.json" with { type: "json" };

export const day = 86_400_000;
export const minute = 60_000;
// Upper bound includes transport retries. Reserve before dispatch, even if a request fails.
export const eventBudget = (day / minute) * 4;
export const symbols = [
  "SOLUSDT",
  "ETHUSDT",
  "BNBUSDT",
  "ARBUSDT",
  "AEROUSDT",
  "AVAXUSDT",
];
export const meetings = events;
export const utcStart = (now) => Math.floor(now / day) * day;
export const eventAt = (now) =>
  meetings.find(
    (link) =>
      !link.historical &&
      now >=
        Math.max(link.confirmedAt, link.validFrom, link.observeUntil - day) &&
      now <
        Math.min(
          link.observeUntil,
          link.eventAt,
          link.validTo,
          link.closedAt ?? Infinity,
        ),
  );

// Resume missed days at the next opportunity. Never poll for an earlier slot.
export function dailyPlan(llama, now) {
  const { jobs, unmapped } = llama.planCollection(symbols, now, true);
  if (unmapped.length)
    throw Error("Missing network bindings: " + unmapped.join(", "));
  const to = utcStart(now);
  return jobs.map((job) => ({
    ...job,
    from: to - 8 * day,
    to,
    operation: "sync",
    maxRequests: 2,
  }));
}

export function observeInputs(llama, poly, link) {
  const inputs = [
    ...llama.observeInputs,
    ...(link ? poly.createObserveInputs(link) : []),
  ];
  if (inputs.some((i) => i.mode !== "observe"))
    throw Error("This profile is observation only");
  return inputs;
}

export function claim(previous, slot, cost, budget) {
  if (previous && (previous.lastSlot >= slot || previous.done)) return null;
  const left = previous?.remaining ?? budget;
  if (left < cost) return null;
  return { lastSlot: slot, remaining: left - cost, done: false };
}
