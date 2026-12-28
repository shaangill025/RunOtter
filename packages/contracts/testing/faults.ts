/** The process stopped. After this error, no call of the same process operates. */
export class ProcessStopped extends Error {
  override readonly name = "ProcessStopped";
}

export interface Fault {
  /** The name of the port and of its operation, for example `storage.append`. */
  readonly at: string;
  /** Which call of this operation, from 1. The default is the first one. */
  readonly call?: number;
  readonly effect:
    | { readonly type: "stop-before" }
    /** The effect of the call stays, but nobody gets its answer. */
    | { readonly type: "stop-after" }
    | { readonly type: "error"; readonly message: string }
    /** Gives this answer, for example a refusal, and does not call the port. */
    | { readonly type: "answer"; readonly value: unknown }
    /** Calls the port, and gives the answer only after this promise. */
    | { readonly type: "late"; readonly until: Promise<unknown> };
}

/**
 * One process with its ports. A test names the calls at which something occurs. All ports of `wrap` share the state,
 * so after a stop each of them refuses. For the next process, make a new `FaultyProcess` with the same ports.
 */
export class FaultyProcess {
  readonly #faults: readonly Fault[];
  readonly #counts = new Map<string, number>();
  /** Each call that the process made, in its order. A test can use it to stop at each point. */
  readonly calls: string[] = [];
  stopped = false;

  constructor(faults: readonly Fault[] = []) {
    this.#faults = faults;
  }

  wrap<T extends object>(name: string, port: T): T {
    return new Proxy(port, {
      get: (target, key) => {
        // The target is the receiver, so that a class with private fields operates.
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function" || typeof key === "symbol") return value;
        return (...args: unknown[]) => this.#call(`${name}.${key}`, () => Reflect.apply(value, target, args) as unknown);
      },
    });
  }

  async #call(at: string, next: () => unknown): Promise<unknown> {
    if (this.stopped) throw new ProcessStopped(`${at}: the process does not operate`);
    const n = (this.#counts.get(at) ?? 0) + 1;
    this.#counts.set(at, n);
    this.calls.push(at);
    const effect = this.#faults.find((f) => f.at === at && (f.call ?? 1) === n)?.effect;
    switch (effect?.type) {
      case undefined:
        return next();
      case "stop-before":
        return this.#stop(at);
      case "stop-after":
        await next();
        return this.#stop(at);
      case "error":
        throw new Error(effect.message);
      case "answer":
        return effect.value;
      case "late": {
        const answer = await next();
        await effect.until;
        return answer;
      }
    }
  }

  #stop(at: string): never {
    this.stopped = true;
    throw new ProcessStopped(`${at}: the process stopped here`);
  }
}
