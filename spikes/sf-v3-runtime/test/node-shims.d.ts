/*
 * Minimal node:test / node:assert shims so the spike typechecks without
 * @types/node (the spike shares the worker's workers-types install, which
 * provides no node globals). Covers only what spike.test.ts uses.
 */

declare module 'node:test' {
  export function test(name: string, fn: () => void | Promise<void>): Promise<void>;
}

declare module 'node:assert/strict' {
  interface Assert {
    (value: unknown, message?: string): void;
    equal(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): void;
    throws(fn: () => unknown, match?: RegExp | ((e: unknown) => boolean), message?: string): void;
    rejects(promise: Promise<unknown> | (() => Promise<unknown>), match?: RegExp | ((e: unknown) => boolean), message?: string): Promise<void>;
    match(value: string, regExp: RegExp, message?: string): void;
    instanceOf(value: unknown, ctor: new (...args: never[]) => unknown, message?: string): void;
  }
  const assert: Assert;
  export default assert;
}
