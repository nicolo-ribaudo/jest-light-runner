import "./frozen-intrinsics.js";
import path from "path";
import { createRequire } from "module";
import { pathToFileURL } from "url";
import { performance } from "perf_hooks";
import * as snapshot from "jest-snapshot";
import { jestExpect as expect } from "@jest/expect";
import * as circus from "jest-circus";
import Tinypool, { workerId } from "tinypool";

/** @typedef {{ failures: number, passes: number, pending: number, start: number, end: number }} Stats */
/** @typedef {{ ancestors: string[], title: string, duration: number, errors: Error[], skipped: boolean }} InternalTestResult */

const require = createRequire(import.meta.url);

let workerData = Tinypool.workerData;
let projectState;

async function initialSetup() {
  if (!workerData && process.__tinypool_state__?.isChildProcess) {
    workerData = await new Promise(resolve => {
      const listener = message => {
        if (message?.type === "jest-light-runner-worker-data") {
          process.off("message", listener);
          resolve(message.workerData);
        }
      };
      process.on("message", listener);
      process.send("jest-light-runner-get-worker-data");
    });
  }

  const { globalConfig, projectConfig, runtime } = workerData;

  const originalDirectory = process.cwd();

  let state = {
    globalConfig,
    projectConfig,
    runtime,
    JEST_WORKER_ID: process.env.JEST_WORKER_ID,
    originalDirectory: originalDirectory,
    originalCwd: process.cwd,
    originalChdir: process.chdir,
  };

  // Setup `JEST_WORKER_ID` environment variable
  // https://jestjs.io/docs/environment-variables
  process.env.JEST_WORKER_ID = workerId || 1;

  // Node.js workers (worker_threads) don't support
  // process.chdir, that we use multiple times in our tests.
  // We can "polyfill" it for process.cwd() usage, but it
  // won't affect path.* and fs.* functions.
  if (runtime === "worker_threads") {
    let current = originalDirectory;
    process.cwd = () => current;
    process.chdir = directory => {
      current = path.resolve(current, directory);
    };
  }

  for (const setupFile of projectConfig.setupFiles) {
    const { default: setup } = await import(pathToFileURL(setupFile));
    // https://github.com/facebook/jest/issues/11038
    if (typeof setup === "function") await setup();
  }

  await import("./global-setup.js");

  for (const snapshotSerializer of projectConfig.snapshotSerializers
    .slice()
    .reverse()) {
    const { default: serializer } = await import(
      pathToFileURL(snapshotSerializer)
    );
    snapshot.addSerializer(serializer);
  }

  for (const setupFile of projectConfig.setupFilesAfterEnv) {
    const { default: setup } = await import(pathToFileURL(setupFile));
    if (typeof setup === "function") await setup();
  }

  state.projectSnapshotSerializers = snapshot.getSerializers().slice();
  state.snapshotResolver = await snapshot.buildSnapshotResolver(
    projectConfig,
    // By default `jest-snapshot` prepares a `require` function that compiles
    // the snapshot resolver using the transformers from the Jest config, which
    // means loading them (`babel-jest` and thus `@babel/core`, by default) in
    // every worker. It's only used to load the custom resolver, if any.
    typeof projectConfig.snapshotResolver === "string"
      ? undefined
      : unusedTranspilingRequire,
  );
  state.testNamePatternRE =
    globalConfig.testNamePattern !== null
      ? new RegExp(globalConfig.testNamePattern, "i")
      : null;

  return state;
}

function unusedTranspilingRequire() {
  throw new Error("jest-light-runner: unexpected snapshot resolver");
}

export default async function run(testFilePath) {
  if (!projectState) {
    projectState = await initialSetup();
  }

  const {
    globalConfig,
    projectConfig,
    projectSnapshotSerializers,
    snapshotResolver,
    testNamePatternRE,
  } = projectState;

  /** @type {Stats} */
  const stats = { passes: 0, failures: 0, pending: 0, start: 0, end: 0 };
  /** @type {Array<InternalTestResult>} */
  const results = [];

  // https://github.com/jestjs/jest/blob/0c44e271f2e4308c20c81c67e12bacbbb0b2d68f/packages/jest-jasmine2/src/setup_jest_globals.ts#L106C1-L116C6
  const snapshotState = new snapshot.SnapshotState(
    snapshotResolver.resolveSnapshotPath(testFilePath),
    {
      prettierPath: projectConfig.prettierPath,
      snapshotFormat: projectConfig.snapshotFormat,
      updateSnapshot: globalConfig.updateSnapshot,
    },
  );
  expect.setState({
    snapshotState,
    testPath: testFilePath,
    expand: globalConfig.expand,
  });

  const { tests, hasFocusedTests } = await loadTests(testFilePath);

  stats.start = performance.now();
  await runTestBlock(tests, hasFocusedTests, testNamePatternRE, results, stats);
  stats.end = performance.now();

  const result = addSnapshotData(
    toTestResult(stats, results, testFilePath, projectConfig),
    snapshotState,
  );

  // Restore the project-level serializers, so that serializers
  // installed by one test file don't leak to other files.
  arrayReplace(snapshot.getSerializers(), projectSnapshotSerializers);

  return result;
}

async function loadTests(testFile) {
  circus.resetState();
  // When running in the main thread a test file can be run multiple times (in
  // watch mode), and it must be evaluated every time. ES modules are cached by
  // URL, so the query is enough for them. CommonJS modules are cached by path.
  delete require.cache[testFile];
  await import(pathToFileURL(testFile) + "?" + Date.now());
  const { rootDescribeBlock, hasFocusedTests } = circus.getState();
  return { tests: rootDescribeBlock, hasFocusedTests };
}

async function runTestBlock(
  block,
  hasFocusedTests,
  testNamePatternRE,
  results,
  stats,
  ancestors = [],
  // The full name of a test is `[...ancestors, name].join(" ")`
  fullNamePrefix = "",
) {
  await runHooks("beforeAll", block, results, stats, ancestors);

  for (const child of block.children) {
    const { type, mode, fn, name } = child;
    const fullName = fullNamePrefix + name;

    if (
      mode === "skip" ||
      (type === "test" &&
        ((hasFocusedTests && mode !== "only") ||
          (testNamePatternRE !== null && !testNamePatternRE.test(fullName))))
    ) {
      stats.pending++;
      results.push({ ancestors, title: name, errors: [], skipped: true });
    } else if (type === "describeBlock") {
      await runTestBlock(
        child,
        hasFocusedTests,
        testNamePatternRE,
        results,
        stats,
        ancestors.concat(name),
        fullName + " ",
      );
    } else if (type === "test") {
      const nextAncestors = ancestors.concat(name);
      await runHooks("beforeEach", block, results, stats, nextAncestors, true);
      await runTest(fn, stats, results, ancestors, name, fullName);
      await runHooks("afterEach", block, results, stats, nextAncestors, true);
    }
  }

  await runHooks("afterAll", block, results, stats, ancestors);

  return results;
}

/**
 * @param {Function} fn
 * @param {Stats} stats
 * @param {Array<InternalTestResult>} results
 * @param {string[]} ancestors
 * @param {string} name
 * @param {string} fullName
 */
async function runTest(fn, stats, results, ancestors, name, fullName) {
  expect.setState({
    suppressedErrors: [],
    currentTestName: fullName,
  });

  const errors = [];
  const start = performance.now();
  await callAsync(fn).catch(error => {
    errors.push(error);
  });
  const end = performance.now();

  // Get suppressed errors from ``jest-matchers`` that weren't thrown during
  // test execution and add them to the test result, potentially failing
  // a passing test.
  const { suppressedErrors } = expect.getState();
  expect.setState({ suppressedErrors: [] });
  if (suppressedErrors.length > 0) {
    errors.unshift(...suppressedErrors);
  }

  if (errors.length > 0) {
    stats.failures++;
  } else {
    stats.passes++;
  }
  results.push({
    ancestors,
    title: name,
    duration: end - start,
    errors,
    skipped: false,
  });
}

async function runHooks(hook, block, results, stats, ancestors, runInParents) {
  if (hook.startsWith("before") && block.parent && runInParents) {
    await runHooks(hook, block.parent, results, stats, ancestors, true);
  }

  for (const { type, fn } of block.hooks) {
    if (type === hook) {
      await callAsync(fn).catch(error => {
        stats.failures++;
        results.push({
          ancestors,
          title: `(${hook})`,
          errors: [error],
          skipped: false,
        });
      });
    }
  }

  if (hook.startsWith("after") && block.parent && runInParents) {
    await runHooks(hook, block.parent, results, stats, ancestors, true);
  }
}

function callAsync(fn) {
  if (fn.length >= 1) {
    return new Promise((resolve, reject) => {
      fn.call(unsupportedTestContext, (err, result) => {
        if (err) {
          reject(err);
        } else {
          resolve(result);
        }
      });
    });
  } else {
    return Promise.resolve().then(() => fn.call(unsupportedTestContext));
  }
}

/**
 * Test and hook functions have a `this: TestContext` signature, i.e. are called using a `TestContext` as receiver.
 * jest-light-runner does not support interacting with this object, so a proxy object is provided that throws when
 * accessed.
 *
 * Additionally, calling test/hook functions with receiver affects how V8 formats their stack frame. Without receiver,
 * the test's stack frame may be formatted as `<anonymous> (file)`, whereas the presence of a receiver causes it to
 * become `Object.<anonymous> (file)` instead. This difference is important for Jest's inline snapshot to work, as it
 * considers fully anonymous frames as "internal" and excludes those when finding the inline snapshot insertion
 * location.
 *
 * @see https://github.com/jestjs/jest/blob/f49721c78e195558b40913977c9230f5b7f559d8/packages/jest-message-util/src/index.ts#L235-L246
 */
const unsupportedTestContext = (() => {
  const unsupported = () => {
    throw new Error("TestContext is not available with jest-light-runner");
  };
  return new Proxy(
    {},
    {
      get: unsupported,
      set: unsupported,
    },
  );
})();

/**
 *
 * @param {Stats} stats
 * @param {Array<InternalTestResult>} tests
 * @param {string} testFilePath
 * @param {import("@jest/test-result").Test["context"]["config"]} projectConfig
 * @returns {import("@jest/test-result").TestResult}
 */
function toTestResult(stats, tests, testFilePath, projectConfig) {
  const { start, end } = stats;
  const runtime = end - start;

  const failureMessages = [];
  const testResults = tests.map(test => {
    const failed = test.errors.length > 0;
    const failureMessage = failed ? failureToString(test) : null;
    if (failed) failureMessages.push(failureMessage);

    return {
      ancestorTitles: test.ancestors,
      duration: test.duration,
      failureMessages: failed ? [failureMessage] : [],
      // Jest uses it to tell which snapshots belong to this test, and to
      // run again only the failed tests in watch mode.
      fullName: test.ancestors.concat(test.title).join(" "),
      numPassingAsserts: failed ? 1 : 0,
      status: test.skipped ? "pending" : failed ? "failed" : "passed",
      title: test.title,
    };
  });

  return {
    coverage: globalThis.__coverage__,
    console: null,
    failureMessage: failureMessages.join("\n"),
    numFailingTests: stats.failures,
    numPassingTests: stats.passes,
    numPendingTests: stats.pending,
    perfStats: {
      start,
      end,
      runtime: Math.round(runtime), // ms precision
      slow: runtime / 1000 > projectConfig.slowTestThreshold,
    },
    skipped: false,
    snapshot: {
      added: 0,
      fileDeleted: false,
      matched: 0,
      unchecked: 0,
      unmatched: 0,
      updated: 0,
    },
    sourceMaps: {},
    testExecError: null,
    testFilePath,
    testResults,
  };
}

// https://github.com/facebook/jest/blob/7d8d01c4854aa83e82cc11cefdd084a7d9b8bdfc/packages/jest-jasmine2/src/index.ts#L206
function addSnapshotData(results, snapshotState) {
  // if test is skipped or failed, we don't want to mark
  // its snapshots as obsolete.
  markSnapshotsAsChecked(
    snapshotState,
    results.testResults
      .filter(({ status }) => status === "pending" || status === "failed")
      .map(({ fullName }) => fullName),
  );

  const uncheckedCount = snapshotState.getUncheckedCount();
  const uncheckedKeys = snapshotState.getUncheckedKeys();

  if (uncheckedCount) {
    snapshotState.removeUncheckedKeys();
  }

  const status = snapshotState.save();
  results.snapshot.fileDeleted = status.deleted;
  results.snapshot.added = snapshotState.added;
  results.snapshot.matched = snapshotState.matched;
  results.snapshot.unmatched = snapshotState.unmatched;
  results.snapshot.updated = snapshotState.updated;
  results.snapshot.unchecked = !status.deleted ? uncheckedCount : 0;
  // Copy the array to prevent memory leaks
  results.snapshot.uncheckedKeys = Array.from(uncheckedKeys);

  return results;
}

/**
 * Same as calling `snapshotState.markSnapshotsAsCheckedForTest()` for each
 * test name. That method scans every unchecked snapshot on every call: when
 * running with `--testNamePattern` most of the tests are skipped, and it
 * takes a time proportional to the number of tests multiplied by the number
 * of snapshots. This function only scans the snapshots once.
 *
 * @param {import("jest-snapshot").SnapshotState} snapshotState
 * @param {string[]} testNames
 */
function markSnapshotsAsChecked(snapshotState, testNames) {
  if (testNames.length === 0) return;

  const uncheckedKeys = snapshotState._uncheckedKeys;
  const useSnapshotState = () => {
    for (const testName of testNames) {
      snapshotState.markSnapshotsAsCheckedForTest(testName);
    }
  };
  // `_uncheckedKeys` is not a public property
  if (!(uncheckedKeys instanceof Set)) return useSnapshotState();

  const names = new Set(testNames);
  for (const key of uncheckedKeys) {
    // The key of a snapshot is `${testName} ${count}`
    const end = key.search(/ \d+$/);
    // Let `jest-snapshot` report the invalid snapshot file
    if (end === -1) return useSnapshotState();

    if (isSnapshotOfTests(key.slice(0, end), names)) {
      uncheckedKeys.delete(key);
    }
  }
}

/**
 * @param {string} name The name of the test that took a snapshot, which
 *   is followed by `: ${hint}` when the snapshot has a hint
 * @param {Set<string>} testNames
 */
function isSnapshotOfTests(name, testNames) {
  if (testNames.has(name)) return true;

  for (
    let index = name.indexOf(": ");
    index !== -1;
    index = name.indexOf(": ", index + 1)
  ) {
    if (testNames.has(name.slice(0, index))) return true;
  }

  return false;
}

function failureToString(test) {
  return (
    test.ancestors.concat(test.title).join(" > ") +
    "\n" +
    test.errors
      .map(error =>
        error.stack
          .replace(/\n.*jest-light-runner.*/g, "")
          .replace(/^/gm, "    "),
      )
      .join("\n") +
    "\n"
  );
}

function arrayReplace(array, replacement) {
  array.splice(0, array.length, ...replacement);
}

// For MainThreadTinypool to set worker data
export function setWorkerData(data) {
  workerData = data;
}

// For MainThreadTinypool to cleanup
export async function cleanup() {
  const { JEST_WORKER_ID, originalDirectory, originalCwd, originalChdir } =
    projectState;

  // Restore `process.env.JEST_WORKER_ID`
  if (JEST_WORKER_ID === undefined) {
    delete process.env.JEST_WORKER_ID;
  } else {
    process.env.JEST_WORKER_ID = JEST_WORKER_ID;
  }

  const currentDirectory = process.cwd();

  if (originalDirectory !== currentDirectory) {
    process.chdir(originalDirectory);
  }

  // Restore `process.cwd`
  if (process.cwd !== originalCwd) {
    process.cwd = originalCwd;
  }

  // Restore `process.chdir`
  if (process.chdir !== originalChdir) {
    process.chdir = originalChdir;
  }

  workerData = undefined;
  projectState = undefined;
}
