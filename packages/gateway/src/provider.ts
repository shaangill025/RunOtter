// @req GW-1, GW-9
import { type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** `sent: false` means that no byte of the request left this computer. Only then did the provider certainly do no work. */
export class SendError extends Error {
  override readonly name = "SendError";
  readonly sent: boolean;
  constructor(sent: boolean, cause: unknown) {
    super(sent ? "the connection to the provider was lost" : "there is no connection to the provider", { cause });
    this.sent = sent;
  }
}

export interface ProviderRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly signal: AbortSignal;
  /** The longest time with no byte in one of the two directions. */
  readonly idle_ms: number;
}

/**
 * The only place that opens a connection. It sends the request one time, on a new connection, and follows no redirection.
 * It does not limit the address: the budget owner gives it in `models.yaml`.
 */
export function send({ url, headers, body, signal, idle_ms }: ProviderRequest): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const { protocol } = new URL(url);
    let connected = false;
    const fail = (e: unknown) => { reject(new SendError(connected, e)); };
    const options = { method: "POST", headers: { ...headers, "content-length": body.length }, agent: false, signal } as const;
    const request = protocol === "https:" ? httpsRequest(url, { ...options, rejectUnauthorized: true }) : httpRequest(url, options);
    request.on("socket", (socket) => {
      // The event of TLS comes after the examination of the certificate, and before the first byte of the request.
      socket.once(protocol === "https:" ? "secureConnect" : "connect", () => { connected = true; });
    });
    request.setTimeout(idle_ms, () => request.destroy(new Error("the provider did not answer in time")));
    request.once("response", resolve);
    request.on("error", fail);
    request.end(body);
  });
}
