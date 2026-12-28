import type { Parameters } from "fast-check";

/** Generated inputs are the same in each run. A failure can be repeated with no other data. */
export const seeded = <T>(numRuns = 500): Parameters<T> => ({ seed: 20261227, numRuns });
