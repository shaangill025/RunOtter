import { type BudgetJournal, type GatewayConfig, type ModelPrice, type ModelsFile, emptyRedactionHook, modelPrice } from "../src/index.ts";
import { START } from "./samples.ts";

/** Synthetic prices. They are not the prices of a real model. */
export const SAMPLE_MODELS: ModelsFile = {
  schema_version: 1,
  price_list_version: "sample-1",
  aliases: {
    default: {
      format: "anthropic-messages", base_url: "http://127.0.0.1:1", region: "sample", snapshot: "sample-model-1", context_window: 200_000,
      input_addition: 0, max_output_tokens: 8000, cache_duration: "5m", data_label: "internal", credential: "sample-provider",
      prices: { fresh: "3000000", "cache-write": "3750000", "cache-read": "300000", output: "15000000" },
    },
    other: {
      format: "openai-responses", base_url: "http://127.0.0.1:1", region: "sample", snapshot: "sample-model-2", context_window: 200_000,
      input_addition: 0, max_output_tokens: 8000, cache_duration: "none", data_label: "internal", credential: "other-provider",
      prices: { fresh: "1000000", "cache-write": "1000000", "cache-read": "1000000", output: "2000000" },
    },
  },
};

export function samplePrice(alias = "default"): ModelPrice {
  const a = SAMPLE_MODELS.aliases[alias];
  if (a === undefined) throw new Error(`the sample has no alias ${alias}`);
  return modelPrice(a);
}

export const makeGatewayConfig = (journal: BudgetJournal, now: () => number = () => START): GatewayConfig => ({
  models: SAMPLE_MODELS, redact: emptyRedactionHook, journal, now, notify: () => undefined,
});
