// @req GW-6, GW-8, GW-11, DAT-7
import { z } from "zod";
import { zMicroUsd } from "../formats/money.ts";
import { VersionedSchema } from "../formats/version.ts";
import { zCount, zId, zPositive, zText, zVersion1 } from "./common.ts";

/** The native formats of GW-4. */
export const zModelFormat = z.enum(["anthropic-messages", "openai-responses"]);
export type ModelFormat = z.infer<typeof zModelFormat>;

/** The name of a file in `~/.harness/credentials/`. It cannot leave this folder. */
export const zCredentialName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

/** Micro-dollars for one million tokens. The three kinds of input do not overlap. */
export const zPrices = z.strictObject({ fresh: zMicroUsd, "cache-write": zMicroUsd, "cache-read": zMicroUsd, output: zMicroUsd });

/** `https`, or a local server of a test. An address with a user name or a query could contain a secret. */
const zBaseUrl = z.string().refine((s) => {
  const u = URL.parse(s);
  if (u === null || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return false;
  return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname));
}, "the address must use https and contain no user name, query, or fragment");

export const zModelAlias = z
  .strictObject({
    format: zModelFormat,
    base_url: zBaseUrl,
    region: zText,
    /** Exactly one model version (GW-8). */
    snapshot: zText,
    context_window: zPositive,
    /** Tokens that the provider adds and that the request does not show. They are part of the upper limit of the input. */
    input_addition: zCount,
    max_output_tokens: zPositive,
    /** The only cache time that a request can use. Thus one price for `cache-write` is sufficient. */
    cache_duration: z.enum(["none", "5m", "1h", "24h"]),
    data_label: zText,
    prices: zPrices,
    /** The prices of the full call, if its input has this number of tokens or more. */
    long_input: z.strictObject({ from_tokens: zPositive, prices: zPrices }).optional(),
    credential: zCredentialName,
  })
  .refine((a) => a.max_output_tokens <= a.context_window, "max_output_tokens is above context_window");
export type ModelAlias = z.infer<typeof zModelAlias>;

/** `~/.harness/models.yaml`. The budget owner changes it. */
export const zModelsFile = z.strictObject({ schema_version: zVersion1, price_list_version: zText, aliases: z.record(zId, zModelAlias) });
export type ModelsFile = z.infer<typeof zModelsFile>;
export const modelsFormat = new VersionedSchema<ModelsFile>("models", { version: 1, schema: zModelsFile });
