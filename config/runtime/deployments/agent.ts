import type { RuntimeDeploymentDeclaration } from "@tradejs/types";
import { ridgeM15Tickers } from "../ticker-sets/ridge-m15";

export const agentDeployment = {
  label: "Agent",
  connectorName: "bybit",
  provider: "bybit",
  accountId: "tradejs-agent",
  enabled: true,
  assetClasses: ["crypto"],
  tickers: [...ridgeM15Tickers],
  strategies: {
    RidgeM15: {
      enabled: true,
      config: { MAX_LOSS_VALUE: 1, RIDGE_VARIANT_F: true },
    },
  },
} satisfies RuntimeDeploymentDeclaration;
