import type { RuntimeStrategyDeclaration } from "@tradejs/types";
import { pooledRiskTickers } from "../ticker-sets/pooled-risk";

export const pooledRiskRuntime = {
  generation: "pooled-risk-open-third-20261229",
  enabled: true,
  selection: { tickers: [...pooledRiskTickers] },
  config: {
    INTERVAL: "15",
    UNIVERSE: "crypto",
    MAX_LOSS_VALUE: 1,
    LEVERAGE: 20,
  },
} satisfies RuntimeStrategyDeclaration;
