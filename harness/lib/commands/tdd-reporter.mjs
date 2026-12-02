import { inspect } from "node:util";

/** Machine-readable Node test events. Test stdout and stderr cannot supply a fake result record. */
export default async function* (events) {
  const assertions = [];
  const otherFailures = [];
  const passed = [];
  const occurrences = new Map();
  for await (const { type, data } of events) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const identity = { file: data.file, name: data.name, line: data.line, column: data.column, nesting: data.nesting };
    const key = JSON.stringify(identity);
    const occurrence = (occurrences.get(key) || 0) + 1;
    occurrences.set(key, occurrence);
    const test = { ...identity, occurrence };
    if (type === "test:pass" && !data.skip && !data.todo && typeof data.file === "string") passed.push(test);
    if (type !== "test:fail") continue;
    const error = data.details?.error;
    if (error?.failureType === "subtestsFailed") continue; // a parent repeats failures reported by its children
    const cause = error?.cause;
    if (data.todo || data.skip || error?.failureType !== "testCodeFailure" || cause?.code !== "ERR_ASSERTION"
      || typeof cause.operator !== "string" || typeof data.file !== "string") {
      otherFailures.push({ test: data.name, failure: error?.failureType, code: cause?.code, message: cause?.message || error?.message });
      continue;
    }
    // Test name, duration and source line may change during cleanup. The failed assertion must stay the same.
    const display = (value) => inspect(value, { sorted: true, depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity, customInspect: false });
    assertions.push({
      test,
      operator: cause.operator,
      actual: display(cause.actual),
      expected: display(cause.expected),
      message: cause.generatedMessage ? null : cause.message,
    });
  }
  yield JSON.stringify({ assertions, otherFailures, passed }) + "\n";
}
