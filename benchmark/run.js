// Runs the benchmark suite against one copy of the runner.
// Do not run this file directly, use `node benchmark/index.js` instead.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { Suite } from "bench-node";
import { readConfig } from "jest-config";
import scenarios from "./scenarios.js";

const { values: options } = parseArgs({
  options: {
    // Directory containing the `src` directory of the runner to measure
    root: { type: "string" },
    // Only run scenarios whose name contains this string
    filter: { type: "string", default: "" },
    // Write the results to this file, instead of printing them
    json: { type: "string" },
  },
});

const HANG_EXIT_CODE = 3;
const TIMEOUT = 60_000;

const runners = {
  worker_threads: "src/index.js",
  main_thread: "src/index.js",
  child_process: "src/child-process.js",
};

const temporaryDirectory = fs.mkdtempSync(
  // `os.tmpdir()` is a symbolic link on macOS
  path.join(fs.realpathSync(os.tmpdir()), "jest-light-runner-benchmark-"),
);
process.on("exit", () => {
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

/**
 * Generates the project of a scenario, and returns a function that runs it.
 * @param {import("./scenarios.js").Scenario} scenario
 * @param {number} index
 */
async function prepare(scenario, index) {
  const rootDir = path.join(temporaryDirectory, String(index));
  fs.mkdirSync(path.join(rootDir, "__snapshots__"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({ type: "module", jest: scenario.jestConfig ?? {} }),
  );

  const paths = [];
  for (let i = 0; i < scenario.files; i++) {
    const file = path.join(rootDir, `file-${i}.test.js`);
    fs.writeFileSync(file, scenario.source(i));
    if (scenario.snapshot) {
      fs.writeFileSync(
        path.join(rootDir, "__snapshots__", `file-${i}.test.js.snap`),
        scenario.snapshot(i),
      );
    }
    paths.push(file);
  }

  // The same configuration objects that the `jest` cli gives to runners
  const { globalConfig: defaultGlobalConfig, projectConfig } = await readConfig(
    { _: [], $0: "jest", ci: true },
    rootDir,
  );
  const globalConfig = {
    ...defaultGlobalConfig,
    testNamePattern: scenario.testNamePattern ?? null,
    ...(scenario.runtime === "main_thread" ? { maxWorkers: 1 } : {}),
  };

  const { default: Runner } = await import(
    pathToFileURL(path.resolve(options.root, runners[scenario.runtime]))
  );
  const tests = paths.map(path => ({
    path,
    context: { config: projectConfig },
  }));
  const expected = { pending: 0, ...scenario.expected };

  return async () => {
    const actual = { passed: 0, pending: 0 };
    let failure;

    // Do not wait forever if the runner hangs (see the exit code in index.js)
    const watchdog = setTimeout(() => {
      console.error(`"${scenario.name}" did not finish in ${TIMEOUT / 1000}s`);
      process.exit(HANG_EXIT_CODE);
    }, TIMEOUT);

    await new Runner(globalConfig, {}).runTests(
      tests,
      undefined,
      async () => {},
      async (test, result) => {
        actual.passed += result.numPassingTests;
        actual.pending += result.numPendingTests;
        if (result.numFailingTests > 0) {
          failure ??= new Error(result.failureMessage);
        }
      },
      async (test, error) => {
        failure ??= error;
      },
    );

    clearTimeout(watchdog);

    if (failure) throw failure;
    if (
      actual.passed !== expected.passed ||
      actual.pending !== expected.pending
    ) {
      throw new Error(
        `"${scenario.name}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
    }
  };
}

const suite = new Suite({
  // We are interested in realistic numbers, do not disable V8 optimizations
  plugins: [],
  ...(options.json ? { reporter: false } : {}),
});

const selected = scenarios.filter(({ name }) => name.includes(options.filter));
for (const [index, scenario] of selected.entries()) {
  const run = await prepare(scenario, index);
  // Fail early, and with a readable error, if the scenario is broken
  await run();
  suite.add(scenario.name, { minSamples: 15 }, run);
}

const results = await suite.run();

if (options.json) {
  fs.writeFileSync(
    options.json,
    JSON.stringify(
      results.map(({ name, histogram }) => ({
        name,
        // Nanoseconds per `runTests()` call
        samples: histogram.sampleData,
      })),
    ),
  );
}
