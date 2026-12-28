// @req GW-3, GW-5, GW-6, GW-8, GW-11
import type { ModelAlias, ModelFormat, ModelRequest, ModelsFile, ServerTool } from "@harness/contracts";
import { CallRefused } from "../errors.ts";
import { anthropicShape } from "./anthropic.ts";
import { openaiShape } from "./openai.ts";
import { type Fields, type Shape, isFields } from "./shape.ts";

const MAXIMUM = { "anthropic-messages": "max_tokens", "openai-responses": "max_output_tokens" } as const satisfies Record<ModelFormat, string>;

/** A request that obeys the rules. The field `model` contains the alias, and the field for the maximum output is present. */
export interface CheckedRequest extends ModelRequest {
  readonly alias: ModelAlias;
  readonly body: Fields;
}

/** Tools that the provider executes, or that it defines with a text that the request does not show. */
const providerTool = (format: ModelFormat, permitted: readonly ServerTool[]): Shape => (v, at) => {
  const names = isFields(v) ? [v["type"], v["name"]] : [];
  if (!permitted.some((t) => t.format === format && names.includes(t.name)))
    throw new CallRefused("server-tool", `${at}: the policy does not permit this tool of the provider`);
  // GW-3 needs a maximum cost. A search has its own price, and its results are input that the request does not show.
  throw new CallRefused("server-tool", `${at}: the policy permits this tool of the provider, but the price list has no price and no limit for it`);
};

/** The strict check of one request. It gives a new object: a field that was not examined is not in it. */
export function checkRequest(models: ModelsFile, format: ModelFormat, body: unknown, permitted: readonly ServerTool[]): CheckedRequest {
  const name = isFields(body) ? body["model"] : undefined;
  const alias = typeof name === "string" && Object.hasOwn(models.aliases, name) ? models.aliases[name] : undefined;
  if (typeof name !== "string" || alias === undefined) throw new CallRefused("unknown-model", "the field model must name an alias of the gateway");
  if (alias.format !== format) throw new CallRefused("unknown-model", "the alias has a different format than this path");
  const shape = format === "anthropic-messages" ? anthropicShape : openaiShape;
  const checked = shape(alias, providerTool(format, permitted))(body, "request") as Fields;
  const max = (checked[MAXIMUM[format]] ?? alias.max_output_tokens) as number;
  if (max > alias.max_output_tokens) throw new CallRefused("out-of-range", `request.${MAXIMUM[format]}: the maximum of the alias is ${alias.max_output_tokens}`);
  return { model_alias: name, max_output_tokens: max, alias, body: { ...checked, [MAXIMUM[format]]: max } };
}

/** The fields of a request that a hook changed, in the body again. The caller must then examine the body again. */
export function bodyOf({ body, model_alias, max_output_tokens }: ModelRequest, format: ModelFormat): unknown {
  return isFields(body) ? { ...body, model: model_alias, [MAXIMUM[format]]: max_output_tokens } : body;
}

/**
 * The exact bytes for the provider. The gateway states the service level and the region: without them, the provider
 * uses a setting of the account, and this can have a different price or place.
 */
export function bytesOf({ alias, body }: CheckedRequest): Buffer {
  const fixed = alias.format === "anthropic-messages" ? { service_tier: "standard_only", inference_geo: alias.region } : { service_tier: "default" };
  return Buffer.from(JSON.stringify({ ...body, ...fixed, model: alias.snapshot }));
}
