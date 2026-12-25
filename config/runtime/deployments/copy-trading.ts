import type { RuntimeDeploymentDeclaration } from "@tradejs/types";
import { ridgeM15Tickers } from "../ticker-sets/ridge-m15";

export const copyTradingDeployment = {
  label: "CopyTrading",
  connectorName: "bybit",
  provider: "bybit",
  accountId: "bybit-tradejs",
  enabled: true,
  assetClasses: ["crypto"],
  tickers: [...ridgeM15Tickers],
  strategies: {
    RidgeM15: {
      enabled: true,
      config: { MAX_LOSS_VALUE: 20, RIDGE_VARIANT_F: true },
    },
  },
} satisfies RuntimeDeploymentDeclaration;
