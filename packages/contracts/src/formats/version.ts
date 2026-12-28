// @req DAT-2, DAT-3, DAT-4, DAT-5
import { z } from "zod";

export class SchemaVersionError extends Error {
  override readonly name = "SchemaVersionError";
  readonly version: unknown;
  constructor(what: string, version: unknown, known: readonly number[]) {
    super(`${what}: schema_version ${version === undefined ? "(missing)" : JSON.stringify(version)} is not supported; supported: ${known.join(", ")}`);
    this.version = version;
  }
}

/** Reads `schema_version` without a judgement of the other fields. */
export function schemaVersionOf(value: unknown): unknown {
  return typeof value === "object" && value !== null && "schema_version" in value ? value.schema_version : undefined;
}

/**
 * All released versions of one format, and the function that changes each earlier version to the newest form.
 * A released schema must not change. The stored data also does not change: `read` gives a new object.
 */
export class VersionedSchema<Newest> {
  readonly #what: string;
  readonly #newest: { version: number; schema: z.ZodType<Newest> };
  readonly #earlier: ReadonlyMap<number, (value: unknown) => Newest>;
  readonly #versionOf: (value: unknown) => unknown;

  constructor(
    what: string,
    newest: { version: number; schema: z.ZodType<Newest> },
    earlier: Readonly<Record<number, (value: unknown) => Newest>> = {},
    versionOf: (value: unknown) => unknown = schemaVersionOf,
  ) {
    this.#what = what;
    this.#newest = newest;
    this.#earlier = new Map(Object.entries(earlier).map(([v, f]) => [Number(v), f]));
    this.#versionOf = versionOf;
    for (let v = 1; v < newest.version; v++)
      if (!this.#earlier.has(v)) throw new Error(`${what}: there is no reader for version ${v}`);
  }

  get newestVersion(): number {
    return this.#newest.version;
  }

  #refuse(version: unknown): never {
    throw new SchemaVersionError(this.#what, version, [...this.#earlier.keys(), this.#newest.version]);
  }

  /** For a writer: only the newest version, and no unknown field. */
  write(value: unknown): Newest {
    const v = this.#versionOf(value);
    if (v !== this.#newest.version) this.#refuse(v);
    return this.#newest.schema.parse(value);
  }

  /** For a reader: each released version. A version that is missing, not valid, or newer is refused. */
  read(value: unknown): Newest {
    const v = this.#versionOf(value);
    if (v === this.#newest.version) return this.#newest.schema.parse(value);
    const earlier = typeof v === "number" ? this.#earlier.get(v) : undefined;
    return earlier === undefined ? this.#refuse(v) : earlier(value);
  }
}

/** The problems of data that a schema refused, for a person. Undefined for a different error. */
export function describeInvalid(error: unknown): string | undefined {
  return error instanceof z.ZodError ? z.prettifyError(error) : undefined;
}
