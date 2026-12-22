import type { RuntimeStrategyDeclaration } from "@tradejs/types";

export const flowRotationRuntime = {
  generation: "flow-rotation-long-v40-20261222",
  enabled: true,
  config: {
    INTERVAL: "15",
    UNIVERSE: "crypto",
    CLOSE_OPPOSITE_POSITIONS: false,
    MAX_LOSS_VALUE: 1,
    RISK_FEE_RATE: 0.001,
    RISK_SLIPPAGE_BPS: 0,
    RISK_MARKET_IMPACT_BPS: 0,
    AI_ENABLED: true,
    AI_MODE: "gate",
    MIN_AI_QUALITY: 4,
    ML_ENABLED: false,
    BACKTEST_PRICE_MODE: "open",
    BACKTEST_ENTRY_DELAY_BARS: 1,
  },
} satisfies RuntimeStrategyDeclaration;
