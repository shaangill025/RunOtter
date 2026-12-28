/**
 * The contract test runner. A suite is data and functions, so it needs no test framework:
 * a later package gives its implementation to `runSuite` and examines the results.
 */
export interface ContractCase<T> {
  readonly name: string;
  readonly run: (subject: T) => Promise<void>;
}

export interface ContractSuite<T> {
  readonly port: string;
  readonly cases: readonly ContractCase<T>[];
}

export interface CaseResult {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
}

export function contractCase<T>(name: string, run: (subject: T) => Promise<void>): ContractCase<T> {
  return { name, run };
}

/** Each case gets a new subject, so the order of the cases has no effect. */
export async function runSuite<T>(suite: ContractSuite<T>, makeSubject: () => T | Promise<T>): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const { name, run } of suite.cases) {
    try {
      await run(await makeSubject());
      results.push({ name, passed: true });
    } catch (e) {
      results.push({ name, passed: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return results;
}
