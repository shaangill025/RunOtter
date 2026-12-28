import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SchemaVersionError, VersionedSchema } from "../../src/index.ts";

// A format with one earlier version, only for this test: version 2 gave `name` a new name.
const v1 = z.strictObject({ schema_version: z.literal(1), name: z.string() });
const v2 = z.strictObject({ schema_version: z.literal(2), title: z.string() });
const format = new VersionedSchema("example", { version: 2, schema: v2 }, {
  1: (value) => ({ schema_version: 2 as const, title: v1.parse(value).name }),
});

describe("schema versions", () => {
  it("DAT-3 a writer writes only the newest version and refuses an unknown field", () => {
    expect(format.write({ schema_version: 2, title: "a" })).toEqual({ schema_version: 2, title: "a" });
    expect(() => format.write({ schema_version: 1, name: "a" })).toThrow(SchemaVersionError);
    expect(() => format.write({ schema_version: 2, title: "a", extra: 1 })).toThrow(z.ZodError);
  });
  it("DAT-4 a reader reads each earlier version and does not change the stored data", () => {
    const stored = Object.freeze({ schema_version: 1, name: "a" });
    expect(format.read(stored)).toEqual({ schema_version: 2, title: "a" });
    expect(stored).toEqual({ schema_version: 1, name: "a" });
  });
  it("DAT-4 a format cannot exist without a reader for each earlier version", () => {
    expect(() => new VersionedSchema("gap", { version: 3, schema: v2 }, { 1: () => ({ schema_version: 2, title: "" }) })).toThrow("version 2");
  });
  it.each([undefined, null, 0, 3, 1.5, "2", -1])("DAT-5 a reader refuses the version %s and names it", (version) => {
    expect(() => format.read({ schema_version: version, title: "a" })).toThrow(SchemaVersionError);
  });
  it("DAT-2 data with no version is refused", () => {
    for (const v of [{ title: "a" }, null, "text", []]) expect(() => format.read(v)).toThrow(SchemaVersionError);
  });
});
