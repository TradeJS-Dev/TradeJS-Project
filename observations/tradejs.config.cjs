const { basePreset } = require("@tradejs/base");
const { defineConfig } = require("@tradejs/core/config");

// This local research profile has no runtime deployments or exchange accounts.
module.exports = defineConfig(basePreset, {
  dataProviderScope: "tradejs-local-observations-v1",
  dataProviders: ["@tradejs/plugin-defillama", "@tradejs/plugin-polymarket"],
  strategies: [
    "@tradejs/strategy-trading-patterns",
    "@tradejs/strategy-range-reclaim",
  ],
});
