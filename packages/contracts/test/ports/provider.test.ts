import { describe, expect, it } from "vitest";
import { MODEL_PATHS, type ModelFormat } from "../../src/index.ts";
import { type ModelReply, type ProviderStep, ScriptedProvider, streamEvents } from "../../testing/index.ts";

const REPLY: ModelReply = {
  model: "sample-model-1", use: { fresh: 10, "cache-write": 20, "cache-read": 30, output: 7 },
  parts: [{ type: "text", text: "Größe" }, { type: "tool", name: "read", input: { path: "src/a.ts" } }],
};
const FORMATS = Object.keys(MODEL_PATHS) as ModelFormat[];
const dataOf = (stream: string) => stream.split("\n\n").filter((e) => e !== "").map((e) => JSON.parse(e.split("\ndata: ")[1] ?? "") as Record<string, unknown>);

async function use(script: ProviderStep[], run: (post: (path: string, body: string) => Promise<Response>, p: ScriptedProvider) => Promise<void>): Promise<void> {
  const p = new ScriptedProvider(script);
  const { base_url } = await p.start();
  try {
    await run((path, body) => fetch(base_url + path, { method: "POST", body }), p);
  } finally {
    await p.stop();
  }
}

describe.each(FORMATS)("the scripted provider: %s", (format) => {
  const path = MODEL_PATHS[format];
  const full = streamEvents(format, REPLY).join("");

  it("gives the stream, also in packets of one byte, and keeps the exact bytes of the request", async () => {
    const steps = [undefined, 1].map((packet_bytes): ProviderStep => ({ format, answer: { type: "stream", reply: REPLY, ...(packet_bytes === undefined ? {} : { packet_bytes }) } }));
    await use(steps, async (post, p) => {
      const body = '{"model" :  "x"}';
      for (let n = 0; n < steps.length; n++) expect(await (await post(path, body)).text()).toBe(full);
      expect(p.requests.map((r) => new TextDecoder().decode(r.body))).toEqual([body, body]);
    });
  });

  it("gives the parts and the use of the reply", () => {
    const all = dataOf(full);
    expect(all.some((e) => String(e["type"]).includes("unknown"))).toBe(true);
    const text = JSON.stringify(all);
    if (format === "anthropic-messages") {
      const json = all.map((e) => (e["delta"] as { partial_json?: string } | undefined)?.partial_json ?? "").join("");
      expect(JSON.parse(json)).toEqual({ path: "src/a.ts" });
      expect(text).toContain('"input_tokens":10,"cache_creation_input_tokens":20,"cache_read_input_tokens":30');
      expect(all.at(-1)).toEqual({ type: "message_stop" });
    } else {
      expect(all.map((e) => e["sequence_number"])).toEqual(all.map((_, i) => i));
      expect(text).toContain('"input_tokens":60,"input_tokens_details":{"cached_tokens":30,"cache_write_tokens":20},"output_tokens":7');
      expect(all.at(-1)?.["type"]).toBe("response.completed");
    }
  });

  it("has a form for no use, a cut answer, and an error after the start", () => {
    const { use: _use, ...rest } = REPLY;
    expect(streamEvents(format, { ...rest, use: undefined }).join("")).not.toContain('"usage"');
    expect(streamEvents(format, { ...REPLY, cut: true }).join("")).toContain(format === "anthropic-messages" ? '"max_tokens"' : "response.incomplete");
    const failed = dataOf(streamEvents(format, { ...REPLY, error: "Overloaded" }).join(""));
    expect(failed.at(-1)?.["type"]).toBe("error");
    expect(failed.some((e) => ["message_stop", "response.completed"].includes(String(e["type"])))).toBe(false);
  });

  it("stops the stream at a selected byte", async () => {
    const at = Buffer.from(full).length - 1;
    await use([{ format, answer: { type: "stream", reply: REPLY, stop_at_byte: at } }, { format, answer: { type: "stream", reply: REPLY, stop_at_byte: 0 } }], async (post) => {
      for (const n of [at, 0]) {
        const got: Uint8Array[] = [];
        const response = await post(path, "{}");
        await expect((async () => { for await (const c of response.body as unknown as AsyncIterable<Uint8Array>) got.push(c); })()).rejects.toThrow();
        expect(Buffer.concat(got).length).toBe(n);
      }
    });
  });

  it("repeats an event, gives a status, and closes with no answer", async () => {
    await use([
      { format, answer: { type: "stream", reply: REPLY, repeat_event: 0 } }, { format, answer: { type: "status", status: 429 } }, { format, answer: { type: "disconnect" } },
    ], async (post) => {
      const [first, second] = dataOf(await (await post(path, "{}")).text());
      expect(first).toEqual(second);
      expect((await post(path, "{}")).status).toBe(429);
      await expect(post(path, "{}")).rejects.toThrow();
    });
  });
});

describe("the script of the provider", () => {
  const step: ProviderStep = { format: "anthropic-messages", answer: { type: "stream", reply: REPLY } };
  it("fails for a request that is not in the script, and for a different path", async () => {
    await expect(use([], async (post) => { await post("/v1/messages", "{}"); })).rejects.toThrow("unexpected request: POST /v1/messages");
    await expect(use([step], async (post) => { await post("/v1/responses", "{}"); })).rejects.toThrow("unexpected request: POST /v1/responses");
  });
  it("fails for a step that did not occur", async () => {
    await expect(use([step], () => Promise.resolve())).rejects.toThrow("1 steps of the script did not occur");
  });
});
