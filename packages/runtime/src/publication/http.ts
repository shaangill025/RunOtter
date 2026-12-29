// @req GIT-1, GIT-3, RUN-13
import type { IncomingHttpHeaders } from "node:http";
import { Agent, request } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { rootCertificates } from "node:tls";
import { hideSecrets } from "@harness/verification";

const TIME_LIMIT_MS = 30_000, MAX_BYTES = 20 * 1024 * 1024;
const MINUTE = 60_000, LONGEST_WAIT = 60 * MINUTE;
const MAX_CACHED = 300, MAX_CACHED_BYTES = 1024 * 1024;

/** `aborted`: the caller stopped it. `unavailable`: there is no answer, or the answer is not one that the harness can use. */
export class GitHostError extends Error {
  override readonly name = "GitHostError";
  readonly kind: "unavailable" | "aborted";
  constructor(kind: "unavailable" | "aborted", message: string) {
    super(message);
    this.kind = kind;
  }
}

/** The token, and the form in which git sends it. A server can repeat both. */
export const formsOf = (token: string): string[] => [token, Buffer.from(`x-access-token:${token}`).toString("base64")];

export interface Clock {
  now(): number;
  sleep(ms: number, signal: AbortSignal | undefined): Promise<void>;
}
export const CLOCK: Clock = { now: () => Date.now(), sleep: async (ms, signal) => { await sleep(ms, undefined, signal === undefined ? {} : { signal }); } };

export interface Answer {
  readonly status: number;
  readonly data: unknown;
  readonly hasNext: boolean;
}
interface Raw extends Answer {
  readonly headers: IncomingHttpHeaders;
  readonly size: number;
}
export interface RequestOptions {
  readonly token: string;
  readonly signal?: AbortSignal | undefined;
  /** A rate limit that is longer gives an error immediately. */
  readonly longest_wait_ms: number;
  /** Asks the host if the earlier answer changed. */
  readonly conditional?: boolean;
}

/**
 * JSON requests to one HTTPS address. It follows no redirect, so the token goes to no different host. It uses no proxy, no
 * certificate, and no other setting from a variable, and the examination of the certificate is always on.
 *
 * It remembers a rate limit, and sends nothing before its end. Only a request that changes nothing is repeated.
 */
export class ApiClient {
  readonly #base: URL;
  readonly #agent: Agent;
  readonly #clock: Clock;
  readonly #cache = new Map<string, { etag: string; answer: Answer }>();
  #limitedUntil = 0;
  #limits = 0;

  constructor(base: string, ca: string | undefined, clock: Clock) {
    this.#base = new URL(base);
    if (this.#base.protocol !== "https:" || this.#base.username !== "" || this.#base.password !== "" || this.#base.search !== "" || this.#base.hash !== "")
      throw new Error("the address of the Git host must start with https:// and contain no name, password, query, or fragment");
    // Both values are explicit: without them, NODE_TLS_REJECT_UNAUTHORIZED and NODE_EXTRA_CA_CERTS have an effect.
    this.#agent = new Agent({ keepAlive: false, rejectUnauthorized: true, ca: ca ?? [...rootCertificates], minVersion: "TLSv1.2" });
    this.#clock = clock;
  }

  /** Each part of `path` that is not constant must be encoded. */
  get(path: string, options: RequestOptions): Promise<Answer> {
    return this.#send("GET", path, undefined, options);
  }

  /** Never repeated here: after a lost answer, the caller must read the state first. */
  post(path: string, body: object, options: RequestOptions): Promise<Answer> {
    return this.#send("POST", path, JSON.stringify(body), options);
  }

  /** Waits a short time before the caller reads a state again. */
  pause(ms: number, options: RequestOptions): Promise<void> {
    return this.#wait(ms, { ...options, longest_wait_ms: ms });
  }

  async #send(method: "GET" | "POST", path: string, body: string | undefined, options: RequestOptions): Promise<Answer> {
    if (!/^[\x21-\x7e]{8,}$/.test(options.token)) throw new GitHostError("unavailable", "the credential of the Git host has a form that is not correct");
    const cached = method === "GET" && options.conditional === true ? this.#cache.get(path) : undefined;
    for (let attempt = 1; ; attempt++) {
      await this.#wait(this.#limitedUntil - this.#clock.now(), options);
      let raw: Raw;
      try {
        raw = await this.#once(method, path, body, cached?.etag, options);
      } catch (e) {
        if (method === "POST" || attempt === 3 || (e instanceof GitHostError && e.kind === "aborted")) throw e;
        await this.#wait(attempt * 1000, options);
        continue;
      }
      const { status, data, hasNext, headers, size } = raw;
      // A refused request had no effect, so it is safe to send a POST again.
      if (this.#isLimit(raw)) {
        if (attempt === 3) throw new GitHostError("unavailable", "the Git host has a rate limit");
        continue;
      }
      if (status >= 500 && method === "GET" && attempt < 3) {
        await this.#wait(attempt * 1000, options);
        continue;
      }
      if (status === 304 && cached !== undefined) return cached.answer;
      if (status >= 300 && status < 400) throw new GitHostError("unavailable", "the Git host sent a redirect, and the harness follows none");
      if (status >= 500 || status < 200 || status === 401) throw new GitHostError("unavailable", `the Git host gave the status ${status}`);
      const answer = { status, data, hasNext };
      if (options.conditional === true && status === 200) this.#remember(path, headers.etag, size, answer);
      return answer;
    }
  }

  #remember(path: string, etag: string | undefined, size: number, answer: Answer): void {
    this.#cache.delete(path);
    if (etag === undefined || size > MAX_CACHED_BYTES) return;
    this.#cache.set(path, { etag, answer });
    for (const oldest of this.#cache.keys()) {
      if (this.#cache.size <= MAX_CACHED) break;
      this.#cache.delete(oldest);
    }
  }

  async #wait(ms: number, { longest_wait_ms, signal }: RequestOptions): Promise<void> {
    if (signal?.aborted === true) throw new GitHostError("aborted", "the request was stopped");
    if (ms <= 0) return;
    if (ms > Math.max(longest_wait_ms, 2000)) throw new GitHostError("unavailable", "the Git host has a rate limit that did not end");
    try {
      await this.#clock.sleep(ms, signal);
    } catch {
      throw new GitHostError("aborted", "the request was stopped");
    }
  }

  /** Records the end of the limit. Each limit that comes immediately after a different one doubles the shortest wait. */
  #isLimit({ status, headers, data }: Raw): boolean {
    const remaining = headers["x-ratelimit-remaining"], after = headers["retry-after"], reset = headers["x-ratelimit-reset"];
    const isLimit = status === 429 || (status === 403 && (remaining === "0" || after !== undefined || /rate limit|abuse/i.test(messageOf(data))));
    if (!isLimit) {
      this.#limits = 0;
      return false;
    }
    const now = this.#clock.now(), seconds = (text: unknown) => (typeof text === "string" && /^\d{1,12}$/.test(text) ? Number(text) * 1000 : undefined);
    const given = seconds(after) ?? (remaining === "0" && seconds(reset) !== undefined ? (seconds(reset) ?? 0) - now + 1000 : undefined);
    const shortest = this.#limits === 0 ? (given === undefined ? MINUTE : 1000) : MINUTE * 2 ** Math.min(this.#limits, 10);
    this.#limits++;
    this.#limitedUntil = now + Math.min(LONGEST_WAIT, Math.max(given ?? 0, shortest));
    return true;
  }

  #once(method: string, path: string, body: string | undefined, etag: string | undefined, { token, signal }: RequestOptions): Promise<Raw> {
    const limit = AbortSignal.timeout(TIME_LIMIT_MS);
    return new Promise<Raw>((done, fail) => {
      const headers = {
        authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "harness",
        ...(etag === undefined ? {} : { "if-none-match": etag }),
        ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
      };
      const r = request(new URL(this.#base.pathname.replace(/\/$/, "") + path, this.#base), {
        method, headers, agent: this.#agent, signal: signal === undefined ? limit : AbortSignal.any([signal, limit]),
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) response.destroy(new Error("the answer is too large"));
          else chunks.push(c);
        });
        response.on("error", fail);
        response.on("end", () => {
          if (!response.complete) {
            fail(new Error("the answer is not complete"));
            return;
          }
          const status = response.statusCode ?? 0;
          let data: unknown;
          try {
            data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            if (status >= 200 && status < 300) {
              fail(new Error("the answer is not JSON"));
              return;
            }
          }
          done({ status, data, headers: response.headers, size, hasNext: /;\s*rel="next"/.test(String(response.headers["link"] ?? "")) });
        });
      });
      r.on("error", fail);
      r.end(body);
    }).catch((e: unknown) => {
      if (signal?.aborted === true) throw new GitHostError("aborted", "the request was stopped");
      const message = hideSecrets(Buffer.from(e instanceof Error ? e.message : "unknown"), formsOf(token)).toString("utf8").slice(0, 300);
      throw new GitHostError("unavailable", `the Git host gave no answer: ${message}`);
    });
  }
}

/** Text of the server: only data. It can repeat the token and is not cut: a caller must hide secrets first and cut then. */
export function messageOf(data: unknown): string {
  if (typeof data !== "object" || data === null) return "";
  const { message, errors } = data as { message?: unknown; errors?: unknown };
  const more = (Array.isArray(errors) ? errors : []).map((e: unknown) => (typeof e === "string" ? e : typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : ""));
  return [typeof message === "string" ? message : "", ...more].filter((m) => m !== "").join(": ");
}
