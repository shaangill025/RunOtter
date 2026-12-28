// @req GW-3
import type { GatewayRefusal } from "@harness/contracts";

export type RefusalCode = GatewayRefusal | "run-key" | "invalid-request" | "server-tool" | "no-credential" | "stopped";

const STATUS: Readonly<Record<RefusalCode, number>> = {
  "run-limit": 429, "daily-limit": 429,
  "run-key": 401, "unknown-run": 401,
  "invalid-request": 400, "out-of-range": 400, "unknown-model": 400,
  "server-tool": 403, "model-not-permitted": 403, "model-blocked": 403,
  "unknown-reservation": 409, "log-refused": 409, "recovery-necessary": 409,
  "no-credential": 503, stopped: 503,
};

/** The gateway did not send the call. The message contains no value of the request and no key. */
export class CallRefused extends Error {
  override readonly name = "CallRefused";
  readonly code: RefusalCode;
  readonly status: number;
  constructor(code: RefusalCode, message: string) {
    super(message);
    this.code = code;
    this.status = STATUS[code];
  }
}

/** A file or a folder of the person is not safe or not correct. */
export class GatewayFileError extends Error {
  override readonly name = "GatewayFileError";
}
