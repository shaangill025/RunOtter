import { type GatewayConfig, type PriceList, emptyRedactionHook, microUsd } from "../src/index.ts";

/** Synthetic prices. They are not the prices of a real model. */
export const SAMPLE_PRICES: PriceList & { models: { default: PriceList["models"][string] } } = {
  version: "sample-1",
  models: {
    default: {
      input: { fresh: microUsd(3_000_000n), "cache-read": microUsd(300_000n), "cache-write": microUsd(3_750_000n) },
      output: { text: microUsd(15_000_000n) },
    },
  },
};

export const SAMPLE_GATEWAY: GatewayConfig = {
  prices: SAMPLE_PRICES,
  aliases: { default: { snapshot: "default", data_label: "internal" } },
  redact: emptyRedactionHook,
};
