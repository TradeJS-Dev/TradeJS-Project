import { basePreset } from "@tradejs/base";
import { defineConfig } from "@tradejs/core/config";
import { runtime } from "./config/runtime";

const config = defineConfig(basePreset, {
  indicators: ["@tradejs/plugin-indicatorts"],
  dataProviders: ["@tradejs/plugin-cryptohftdata"],
  strategies: [
    "@tradejs/strategy-trading-patterns",
    "@tradejs/strategy-range-reclaim",
    "@tradejs/strategy-ridge-m15",
    "@tradejs/strategy-flow-rotation",
    "@tradejs/strategy-pooled-risk",
  ],
  runtime,
});

export default {
  ...config,
  launchReports: {
    Agent: { RidgeM15: "ridge-m15-f-20261225" },
    production: {
      PooledRisk: "pooled-risk-open-third-20261229",
      FlowRotation: "flow-rotation-long-v40-20261222",
      CupAndHandle: "cup-btc-spent-20261226",
      HeadAndShoulders: "shoulders-range-20261226",
      Dragon: "h5-confirmed-tail-20260831",
      LiquidityTails: "h2b-body-volume-20260829",
      RelativeRotation: "frozen-v6-di22-20260827",
      Flag: "h2-decisive-swing-breakout-20260910",
      VolumeDivergence: "price-pivots-own-gate-20260910",
      MarketFlushReversal: "protected-v1-h1range50-20260824",
      DoubleTap: "production-reference-20260908",
      StructureZones: "transition-breakout-20260825",
      TradingPatterns: "grouped-flag-short-20261225",
      RangeReclaim: "intersection-low-low-short-20261113",
      TrendShift: "short-q5-20260819",
      TrendFollow: "short-breadth-loss-guard-20260819",
    },
    CopyTrading: {
      RidgeM15: "ridge-m15-f-20261225",
      DoubleTap: "production-reference-20260908",
      HeadAndShoulders: "rebuilt-long-poc-slope-20260826",
      LiquidityTails: "h2b-body-volume-20260829",
      TradingPatterns: "e-late-entry-20261006",
    },
  },
};
