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

export interface WrapOptions<T> {
  readonly sync?: readonly (keyof T & string)[];
  readonly inside?: { readonly [K in keyof T]?: T[K] extends (...args: never[]) => infer R ? (answer: Awaited<R>) => Awaited<R> : never };
}
const isIterable = (v: unknown): v is AsyncIterable<unknown> => typeof v === "object" && v !== null && Symbol.asyncIterator in v;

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

  #tell: () => void = () => undefined;
  readonly #stopping = new Promise<void>((done) => { this.#tell = done; });

  constructor(faults: readonly Fault[] = []) {
    this.#faults = faults;
  }

  /**
   * `sync`: the methods with no promise, for example `start` of an engine. `inside`: wraps the object in an answer, for
   * example an open session, so that its operations also stop with the process. An iterable is examined at each step,
   * with the name of its property, for example `session.questions`.
   */
  wrap<T extends object>(name: string, port: T, { sync = [], inside = {} }: WrapOptions<T> = {}): T {
    return new Proxy(port, {
      get: (target, key) => {
        // The target is the receiver, so that a class with private fields operates.
        const value: unknown = Reflect.get(target, key, target);
        if (typeof key === "symbol") return value;
        const at = `${name}.${key}`;
        if (isIterable(value)) return this.#iterate(at, value);
        if (typeof value !== "function") return value;
        const map = (inside as Record<string, ((answer: unknown) => unknown) | undefined>)[key] ?? ((x: unknown) => x);
        const next = (args: unknown[]) => Reflect.apply(value, target, args) as unknown;
        if (!(sync as readonly string[]).includes(key)) return async (...args: unknown[]) => map(await this.#call(at, () => next(args)));
        return (...args: unknown[]) => {
          const effect = this.#begin(at);
          if (effect?.type === "late") throw new Error(`${at} has no promise, so it cannot be late`);
          if (effect !== undefined && effect.type !== "stop-after") return this.#instead(at, effect);
          const answer = map(next(args));
          return effect === undefined ? answer : this.#stop(at);
        };
      },
    });
  }

  async *#iterate(at: string, values: AsyncIterable<unknown>): AsyncGenerator {
    const iterator = values[Symbol.asyncIterator]();
    let ended = false;
    try {
      for (;;) {
        const r = (await this.#call(at, () => iterator.next())) as IteratorResult<unknown>;
        ended = r.done === true;
        if (ended) return;
        yield r.value;
      }
    } finally {
      // A process that stopped does not close anything.
      if (!ended && !this.stopped) await iterator.return?.();
    }
  }

  #begin(at: string): Fault["effect"] | undefined {
    if (this.stopped) throw new ProcessStopped(`${at}: the process does not operate`);
    const n = (this.#counts.get(at) ?? 0) + 1;
    this.#counts.set(at, n);
    this.calls.push(at);
    return this.#faults.find((f) => f.at === at && (f.call ?? 1) === n)?.effect;
  }

  /** The effects that do not call the port. */
  #instead(at: string, effect: Exclude<Fault["effect"], { type: "stop-after" | "late" }>): unknown {
    if (effect.type === "stop-before") return this.#stop(at);
    if (effect.type === "error") throw new Error(effect.message);
    return effect.value;
  }

  async #call(at: string, next: () => unknown): Promise<unknown> {
    const effect = this.#begin(at);
    if (effect !== undefined && effect.type !== "stop-after" && effect.type !== "late") return this.#instead(at, effect);
    const answer = (async () => {
      const value = await next();
      if (effect?.type === "stop-after") return this.#stop(at);
      await effect?.until;
      return value;
    })();
    // The process can stop at a different call while this one operates. Then nobody gets the answer, and nobody waits for it.
    return Promise.race([this.#stopping.then(() => { throw new ProcessStopped(`${at}: the process stopped before the answer`); }), answer]);
  }

  #stop(at: string): never {
    this.stopped = true;
    this.#tell();
    throw new ProcessStopped(`${at}: the process stopped here`);
  }
}
