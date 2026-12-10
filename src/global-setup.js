/* eslint-disable import/extensions */

import { ModuleMocker } from "jest-mock";
import { jestExpect as expect } from "@jest/expect";
import { ModernFakeTimers } from "@jest/fake-timers";
import * as circus from "jest-circus";

const jestMock = new ModuleMocker(globalThis);
const jestTimer = new ModernFakeTimers({
  config: {
    fakeTimers: {
      enableGlobally: true,
    },
  },
  global: globalThis,
});

const jest = {
  fn: jestMock.fn.bind(jestMock),
  spyOn: jestMock.spyOn.bind(jestMock),
  clearAllMocks: jestMock.clearAllMocks.bind(jestMock),
  resetAllMocks: jestMock.resetAllMocks.bind(jestMock),
  restoreAllMocks: jestMock.restoreAllMocks.bind(jestMock),
  useFakeTimers() {
    jestTimer.useFakeTimers();
    return jest;
  },
  setSystemTime(time) {
    jestTimer.setSystemTime(time);
    return jest;
  },
  advanceTimersByTime(ms) {
    jestTimer.advanceTimersByTime(ms);
    return jest;
  },
  useRealTimers() {
    jestTimer.useRealTimers();
    return jest;
  },
};

// Whenever a test or a hook is defined, jest-circus captures a stack trace to
// use it in the errors of its own test runner (for example, for timeouts).
// We don't use those errors and capturing a stack trace is by far the slowest
// part of defining a test, so we avoid it.
const canSkipStackTraces =
  Object.getOwnPropertyDescriptor(Error, "stackTraceLimit")?.writable === true;
function withoutStackTrace(fn) {
  if (!canSkipStackTraces) return fn;

  const wrapper = function (...args) {
    const { stackTraceLimit } = Error;
    Error.stackTraceLimit = 0;
    try {
      return fn.apply(this, args);
    } catch (error) {
      // jest-circus throws when it's called with invalid arguments: make the
      // error tell where the invalid call is, as the skipped stack trace does.
      Error.stackTraceLimit = stackTraceLimit;
      if (error instanceof Error) Error.captureStackTrace(error, wrapper);
      throw error;
    } finally {
      Error.stackTraceLimit = stackTraceLimit;
    }
  };
  // `.each`, `.only`, `.skip`, ...
  return Object.assign(wrapper, fn);
}

globalThis.expect = expect;
globalThis.test = globalThis.it = withoutStackTrace(circus.test);
globalThis.xit = globalThis.xtest = circus.test.skip;
globalThis.fit = circus.test.only;
globalThis.describe = circus.describe;
globalThis.xdescribe = circus.describe.skip;
globalThis.fdescribe = circus.describe.only;
globalThis.beforeAll = withoutStackTrace(circus.beforeAll);
globalThis.afterAll = withoutStackTrace(circus.afterAll);
globalThis.beforeEach = withoutStackTrace(circus.beforeEach);
globalThis.afterEach = withoutStackTrace(circus.afterEach);
globalThis.jest = jest;
