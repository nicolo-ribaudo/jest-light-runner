// With the `--frozen-intrinsics` Node.js option `Error.stackTraceLimit` is
// read-only, but the `ErrorWithStack` class of jest-util assigns it whenever
// it's instantiated: it always throws.
// Jest's packages instantiate it every time that a test, a hook or a
// `describe` block is defined, so we give them an equivalent class that works.
//
// This module must be imported before any Jest package, because they read
// that class from the exports of jest-util that they get when they are loaded.

import { createRequire } from "module";

function isStackTraceLimitWritable() {
  const descriptor = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
  if (!descriptor) return Object.isExtensible(Error);
  return descriptor.writable ?? descriptor.set !== undefined;
}

if (!isStackTraceLimitWritable()) {
  class ErrorWithStack extends Error {
    constructor(message, callsite) {
      super(message);
      Error.captureStackTrace?.(this, callsite);
    }
  }

  const require = createRequire(import.meta.url);
  const requireFrom = (parentRequire, name) =>
    createRequire(parentRequire.resolve(name));

  // The packages using `ErrorWithStack` to define and run tests
  const circusRequire = requireFrom(require, "jest-circus");
  const eachRequire = requireFrom(circusRequire, "jest-each");
  const expectRequire = requireFrom(
    requireFrom(require, "@jest/expect"),
    "expect",
  );

  for (const { resolve } of [circusRequire, eachRequire, expectRequire]) {
    const jestUtil = resolve("jest-util");
    const exports = require(jestUtil);
    // Those packages usually share the same copy of jest-util
    if (exports.ErrorWithStack === ErrorWithStack) continue;

    // The properties of the original exports are not configurable
    require.cache[jestUtil].exports = Object.defineProperties(
      {},
      {
        ...Object.getOwnPropertyDescriptors(exports),
        ErrorWithStack: { enumerable: true, value: ErrorWithStack },
      },
    );
  }
}
