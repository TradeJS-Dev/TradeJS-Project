import assert from "node:assert/strict";
import { pooledRisk } from "@tradejs/strategy-pooled-risk";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const loadDeclaration = (relativePath) => {
  const filename = path.join(root, relativePath);
  const source = fs.readFileSync(filename, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require: (specifier) =>
      loadDeclaration(
        path.relative(
          root,
          path.resolve(path.dirname(filename), `${specifier}.ts`),
        ),
      ),
  });
  return exports;
};
const deployments = loadDeclaration("config/runtime/index.ts").runtime
  .deployments;

test("CopyTrading and Agent run RidgeM15 F at 20 and 1 USDT on the same market scope", () => {
  const { CopyTrading: copy, Agent: agent } = deployments;

  assert.equal(copy.accountId, "bybit-tradejs");
  assert.equal(copy.connectorName, "bybit");
  assert.equal(copy.provider, "bybit");
  assert.equal(copy.enabled, true);
  assert.deepEqual(structuredClone(copy.assetClasses), ["crypto"]);
  assert.ok(copy.tickers.length > 0);
  assert.deepEqual(
    structuredClone(copy.tickers),
    structuredClone(agent.tickers),
  );
  assert.equal(agent.accountId, "tradejs-agent");
  assert.deepEqual(structuredClone(agent.strategies), {
    RidgeM15: {
      enabled: true,
      config: { MAX_LOSS_VALUE: 1, RIDGE_VARIANT_F: true },
    },
  });
  assert.deepEqual(structuredClone(copy.strategies), {
    RidgeM15: {
      enabled: true,
      config: { MAX_LOSS_VALUE: 20, RIDGE_VARIANT_F: true },
    },
  });
});

test("Production requests 20x, enables G-base with half-risk HS SHORT and preserves risk limits", () => {
  assert.equal(deployments.production.accountId, "bybit-default");
  assert.equal(Object.keys(deployments.production.strategies).length, 16);
  for (const [name, strategy] of Object.entries(
    deployments.production.strategies,
  )) {
    const filename = name.replace(
      /[A-Z]/g,
      (letter, index) => `${index ? "-" : ""}${letter.toLowerCase()}`,
    );
    const exportName = `${name[0].toLowerCase()}${name.slice(1)}Runtime`;
    const original = loadDeclaration(
      `config/runtime/strategies/${filename}.ts`,
    )[exportName];
    assert.equal(strategy.config.LEVERAGE, 20, name);
    assert.deepEqual(
      structuredClone(strategy),
      structuredClone({
        ...original,
        config: {
          ...original.config,
          LEVERAGE: 20,
          ...(name === "TradingPatterns"
            ? {
                HEADSHOULDERS_SHORT_RISK_MULTIPLIER: 0.5,
                GROUPED_FLAG_SHORT: true,
              }
            : {}),
        },
      }),
      name,
    );
  }
});

test("FlowRotation is enabled only on production at the frozen forward risk", () => {
  const { production, CopyTrading, Agent } = deployments;
  const flow = production.strategies.FlowRotation;
  assert.equal(flow.enabled, true);
  assert.equal(flow.generation, "flow-rotation-long-v40-20261222");
  assert.equal(flow.selection, undefined);
  assert.equal(flow.config.MAX_LOSS_VALUE, 1);
  assert.equal(flow.config.INTERVAL, "15");
  assert.equal(flow.config.UNIVERSE, "crypto");
  assert.equal(flow.config.AI_MODE, "gate");
  assert.equal(flow.config.AI_ENABLED, true);
  assert.equal(flow.config.MIN_AI_QUALITY, 4);
  assert.equal(flow.config.CLOSE_OPPOSITE_POSITIONS, false);
  assert.equal(CopyTrading.strategies.FlowRotation, undefined);
  assert.equal(Agent.strategies.FlowRotation, undefined);
});

test("Production enables BTC and CupSpent, the range filter and the three shared OpenThird positions", () => {
  const { production, CopyTrading, Agent } = deployments;
  const { CupAndHandle, HeadAndShoulders, PooledRisk } = production.strategies;
  assert.equal(CupAndHandle.config.CUPHANDLE_FILTER_BTC_1H, true);
  assert.equal(CupAndHandle.config.CUPHANDLE_FILTER_SPENT, true);
  assert.equal(CupAndHandle.generation, "cup-btc-spent-20261226");
  assert.equal(
    HeadAndShoulders.module,
    "@tradejs/strategy-head-and-shoulders-forward",
  );
  assert.equal(HeadAndShoulders.config.HEADSHOULDERS_FILTER_RANGE_EDGE, true);
  for (const strategy of [CupAndHandle, HeadAndShoulders, PooledRisk]) {
    assert.equal(strategy.enabled, true);
    assert.equal(strategy.config.MAX_LOSS_VALUE, 1);
    assert.equal(strategy.config.INTERVAL, "15");
  }
  assert.equal(PooledRisk.generation, "pooled-risk-open-third-20261229");
  assert.equal(PooledRisk.config.UNIVERSE, "crypto");
  assert.equal(pooledRisk.liveScope, "children");
  assert.equal(pooledRisk.execution.maxPositions, 3);
  const children = pooledRisk.resolveChildren(PooledRisk.config);
  assert.equal(children.length, 2);
  for (const { config } of children) {
    assert.equal(config.MAX_LOSS_VALUE, 1);
    assert.equal(config.AI_MODE, "gate");
  }
  const { tickers } = PooledRisk.selection;
  assert.equal(tickers.length, 805);
  assert.equal(new Set(tickers).size, tickers.length);
  assert.ok(tickers.every((ticker) => /^[A-Z0-9]+USDT$/.test(ticker)));
  for (const d of [CopyTrading, Agent])
    assert.equal(d.strategies.PooledRisk, undefined);
});
