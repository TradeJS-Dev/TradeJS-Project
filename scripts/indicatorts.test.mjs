import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
process.env.PROJECT_CWD = root;
delete process.env.TRADEJS_FRAMEWORK_REPOSITORY_ROOT;
delete process.env.TRADEJS_SOURCE_REPOSITORY_ROOT;
const require = createRequire(import.meta.url);
const {
  ensureIndicatorPluginsLoaded,
  getAvailableStrategyNames,
} = require("@tradejs/node/registry");
const {
  getRegisteredIndicatorEntries,
  resetIndicatorRegistryCache,
  registerIndicatorEntries,
  createIndicators,
} = require("@tradejs/core/indicators");
const { buildAiPayload, runAiPromptLocal } = require("@tradejs/node/ai");
const {
  extractSignalFromAiDatasetRow,
} = require("@tradejs/cli/dist/lib/aiTrainDataset.js");
const {
  collectAiPocketFeatures,
} = require("@tradejs/cli/dist/lib/aiPocketSearch.js");
const lib = require("@tradejs/plugin-indicatorts");

test("framework and plugin are exact installed packages inside this Project", () => {
  const { dependencies } = require("../package.json");
  const modules = path.join(root, "node_modules");
  for (const name of Object.keys(dependencies)) {
    if (!name.startsWith("@tradejs/")) continue;
    const dir = path.join(modules, name);
    assert.equal(realpathSync(dir), dir, name);
  }
  for (const [name, entry] of [
    ["@tradejs/core", "@tradejs/core/strategies"],
    ["@tradejs/node", "@tradejs/node/ai"],
    ["@tradejs/cli", "@tradejs/cli/dist/lib/aiTrainDataset.js"],
    ["@tradejs/plugin-indicatorts", "@tradejs/plugin-indicatorts"],
  ]) {
    const dir = path.join(modules, name);
    for (const resolved of [
      require.resolve(entry),
      fileURLToPath(import.meta.resolve(entry)),
    ]) {
      assert.ok(realpathSync(resolved).startsWith(dir + path.sep), entry);
    }
    assert.equal(
      require(path.join(dir, "package.json")).version,
      dependencies[name],
      name,
    );
  }
});

const bars = Array.from({ length: 640 }, (_, i) => {
  const close = 100 + i / 30 + Math.sin(i / 9) + Math.cos(i / 4);
  return {
    timestamp: 1700000100000 + i * 900000,
    open: close - 0.15,
    close,
    high: close + 2 + (i % 4),
    low: close - 1 - (i % 3),
    volume: 2 + (i % 6),
    turnover: close * (2 + (i % 6)),
  };
});
const vi = lib.vortex(bars),
  exit = lib.chandelierExit(bars);
const expected = {
  indicatorTsWilliamsR14: lib.williamsR(bars),
  indicatorTsChop14: lib.choppinessIndex(bars),
  indicatorTsCmf20: lib.chaikinMoneyFlow(bars),
  indicatorTsUlcerIndex14: lib.ulcerIndex(bars),
  indicatorTsKama10: lib.kama(bars),
  indicatorTsConnorsRsi: lib.connorsRsi(bars),
  indicatorTsVortexPlus14: vi.plus,
  indicatorTsVortexMinus14: vi.minus,
  indicatorTsStc: lib.schaffTrendCycle(bars),
  indicatorTsChandelierLong22: exit.long,
  indicatorTsChandelierShort22: exit.short,
};
const priceKeys = new Set([
  "indicatorTsKama10",
  "indicatorTsChandelierLong22",
  "indicatorTsChandelierShort22",
]);
function near(actual, want, key) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - want) < 1e-9,
    key + " expected " + want + " got " + actual,
  );
}
const scope = { pluginRegistryScope: root };
const signalParams = {
  signalId: "indicatorts",
  symbol: "SOLUSDT",
  interval: "15",
  direction: "LONG",
  timestamp: bars.at(-1).timestamp,
  prices: {
    currentPrice: bars.at(-1).close,
    takeProfitPrice: 140,
    stopLossPrice: 100,
    riskRatio: 2,
  },
};
await ensureIndicatorPluginsLoaded(root);
const strategies = await getAvailableStrategyNames(root);

test("Project loads all Indicator TS entries, independent of the chart switches", () => {
  const entries = getRegisteredIndicatorEntries(root).filter((x) =>
    x.indicator.id.startsWith("indicatorTs"),
  );
  assert.deepEqual(
    entries.map((e) => e.historyKey).sort(),
    Object.keys(expected).sort(),
  );
  assert.ok(entries.every((e) => !e.indicator.enabled && e.aiEnabled));
  assert.equal(getRegisteredIndicatorEntries(root + "-other").length, 0);
  assert.ok(strategies.length > 0);
});
for (const format of ["cjs", "esm"]) {
  test(
    format +
      " strategy snapshots, all " +
      strategies.length +
      " local gate adapters, export, replay and feature search",
    async () => {
      const { createStrategyIndicatorsState, buildStrategySignal } =
        format === "cjs"
          ? require("@tradejs/core/strategies")
          : await import("@tradejs/core/strategies");
      const ai =
        format === "cjs"
          ? require("@tradejs/node/ai")
          : await import("@tradejs/node/ai");
      const state = createStrategyIndicatorsState({
        env: "CRON",
        data: bars,
        btcData: bars,
        periods: {},
        ...scope,
      });
      const snapshot = state.snapshot({ compact: true, limit: 3 });
      const latest = state.latestSnapshot().baseContext.pluginIndicators;
      for (const [key, value] of Object.entries(expected)) {
        near(latest[key], value, key);
        near(snapshot.baseContext.pluginIndicators[key], value, key);
        assert.equal(snapshot[key].length, 3);
        near(snapshot[key].at(-1), value, key);
      }
      for (const strategy of strategies) {
        const signal = buildStrategySignal({
          ...signalParams,
          strategy,
          indicators: snapshot,
        });
        const payload = ai.buildAiPayload(signal);
        const row = JSON.parse(
          JSON.stringify({
            signalId: signal.signalId,
            strategyName: strategy,
            symbol: signal.symbol,
            timestamp: signal.timestamp,
            direction: signal.direction,
            profit: 0,
            payload,
          }),
        );
        const restored = extractSignalFromAiDatasetRow(row);
        const replay = ai.buildAiPayload(restored);
        assert.deepEqual(
          replay.featureSnapshot,
          payload.featureSnapshot,
          strategy,
        );
        assert.deepEqual(
          await ai.runAiPromptLocal(restored, { payload: replay }),
          await ai.runAiPromptLocal(signal, { payload }),
          strategy,
        );
        const features = collectAiPocketFeatures({
          payload: replay,
          featureProfile: "compact",
          featurePolicy: "causal-stationary",
        });
        for (const [key, value] of Object.entries(expected)) {
          const id = priceKeys.has(key) ? key + "ToClose" : key;
          const target = priceKeys.has(key) ? value / bars.at(-1).close : value;
          near(
            signal.additionalIndicators.baseContext.pluginIndicators[key],
            value,
            key,
          );
          near(payload.featureSnapshot.values[id], target, strategy + " " + id);
          near(features["registered." + id], target, strategy + " " + id);
        }
        assert.equal(
          Object.keys(features).some((key) =>
            key.includes(".pluginIndicators."),
          ),
          false,
        );
      }
    },
  );
}
test("the same cached bars give identical existing gate decisions with and without the plugin", async () => {
  const {
    createStrategyIndicatorsState,
    buildStrategySignal,
  } = require("@tradejs/core/strategies");
  const entries = getRegisteredIndicatorEntries(root);
  async function replay(env) {
    const data = bars.slice(0, 320);
    const state = createStrategyIndicatorsState({
      env,
      data,
      btcData: data,
      periods: {},
      ...scope,
    });
    const decisions = [];
    for (const bar of bars.slice(320)) {
      data.push(bar);
      state.setCurrentBar(bar, bar);
      state.onBar();
      if (data.length % 80 !== 0) continue;
      const snapshot = state.snapshot({ compact: true, limit: 5 });
      const strategy = strategies[data.length % strategies.length];
      for (const name of data.length === bars.length
        ? strategies
        : [strategy]) {
        const signal = buildStrategySignal({
          ...signalParams,
          strategy: name,
          timestamp: bar.timestamp,
          prices: { ...signalParams.prices, currentPrice: bar.close },
          indicators: snapshot,
        });
        const payload = buildAiPayload(signal);
        decisions.push({
          gate: await runAiPromptLocal(signal, { payload }),
          correlation: snapshot.correlation,
          atr: snapshot.atr,
        });
      }
    }
    return decisions;
  }
  resetIndicatorRegistryCache(root);
  let control;
  try {
    control = await replay("BACKTEST");
  } finally {
    registerIndicatorEntries(entries, "project", root);
  }
  for (const env of ["BACKTEST", "PARITY", "CRON"])
    assert.deepEqual(await replay(env), control, env);
});

test("a bounded restart reproduces the continuous stream and never edits a prior snapshot", () => {
  const first = createIndicators(bars.slice(0, 395), [], scope);
  const previous = first.snapshot();
  const frozen = structuredClone(previous.baseContext.pluginIndicators);
  const checkpoint = JSON.parse(JSON.stringify(first.checkpointRuntimeState()));
  const resumed = createIndicators(bars.slice(395), [], {
    ...scope,
    initialRuntimeState: checkpoint,
  });
  for (const bar of bars.slice(395)) first.advance(bar);
  const end = first.latestSnapshot().baseContext.pluginIndicators;
  assert.deepEqual(resumed.snapshot().baseContext.pluginIndicators, end);
  assert.deepEqual(previous.baseContext.pluginIndicators, frozen);
  for (const [key, value] of Object.entries(expected))
    near(end[key], value, key);
});
test("no carry-forward to the gate on missing volume", () => {
  const controller = createIndicators(bars, [], scope);
  const next = {
    ...bars.at(-1),
    timestamp: bars.at(-1).timestamp + 900000,
    volume: -1,
  };
  controller.advance(next);
  const { buildStrategySignal } = require("@tradejs/core/strategies");
  const signal = buildStrategySignal({
    ...signalParams,
    strategy: strategies[0],
    timestamp: next.timestamp,
    indicators: controller.snapshot(),
  });
  const payload = buildAiPayload(signal);
  assert.equal(
    signal.additionalIndicators.baseContext.pluginIndicators.indicatorTsCmf20,
    null,
  );
  assert.equal(payload.featureSnapshot.values.indicatorTsCmf20, null);
  assert.ok(Number.isFinite(payload.featureSnapshot.values.indicatorTsStc));
});
