import assert from "node:assert/strict";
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

test("CopyTrading runs RidgeM15 at 20 USDT on the Agent market scope", () => {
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
  assert.deepEqual(structuredClone(copy.strategies), {
    RidgeM15: { enabled: true, config: { MAX_LOSS_VALUE: 20 } },
  });
});

test("Production requests 20x, changes only the HS SHORT multiplier and preserves risk limits", () => {
  assert.equal(deployments.production.accountId, "bybit-default");
  assert.equal(Object.keys(deployments.production.strategies).length, 14);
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
            ? { HEADSHOULDERS_SHORT_RISK_MULTIPLIER: 0.5 }
            : {}),
        },
      }),
      name,
    );
  }
});
