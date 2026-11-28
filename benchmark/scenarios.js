// Workloads used by the benchmark. Every scenario is a tiny Jest project
// generated in a temporary directory, which is then run through the runner
// exactly like Jest does (`new Runner(globalConfig).runTests(...)`).

const repeat = (count, fn) => Array.from({ length: count }, (_, i) => fn(i));

const flatTests = count =>
  repeat(count, i => `test("test ${i}", () => {});`).join("\n");

const nestedTests = (describes, tests) =>
  repeat(
    describes,
    d => `describe("describe ${d}", () => {
  beforeEach(() => {});
  afterEach(() => {});
${repeat(tests, i => `  test("test ${i}", () => {});`).join("\n")}
});`,
  ).join("\n");

const snapshotTests = count =>
  repeat(
    count,
    i => `test("test ${i}", () => { expect(${i}).toMatchSnapshot(); });`,
  ).join("\n");

const snapshotFile = count =>
  "// Jest Snapshot v1, https://jestjs.io/docs/snapshot-testing\n\n" +
  repeat(count, i => `exports[\`test ${i} 1\`] = \`${i}\`;\n`).join("\n");

/**
 * @typedef {object} Scenario
 * @property {string} name
 * @property {"worker_threads" | "child_process" | "main_thread"} runtime
 * @property {number} files Number of test files
 * @property {(index: number) => string} source Content of a test file
 * @property {(index: number) => string} [snapshot] Content of its `.snap` file
 * @property {object} [jestConfig] Jest configuration of the project
 * @property {string} [testNamePattern] Same as `jest -t <pattern>`
 * @property {{ passed: number, pending?: number }} expected Sanity check, so
 *   that we never measure a run that silently did the wrong thing
 */

/** @type {Scenario[]} */
export default [
  // --- Startup cost: what `jest path/to/one.test.js` pays ------------------
  {
    name: "worker_threads: 1 file x 1 test",
    runtime: "worker_threads",
    files: 1,
    source: () => flatTests(1),
    expected: { passed: 1 },
  },
  {
    name: "worker_threads: 1 file x 1 test (transform: {})",
    runtime: "worker_threads",
    files: 1,
    source: () => flatTests(1),
    jestConfig: { transform: {} },
    expected: { passed: 1 },
  },
  {
    name: "child_process: 1 file x 1 test",
    runtime: "child_process",
    files: 1,
    source: () => flatTests(1),
    expected: { passed: 1 },
  },

  // --- Per-file cost -------------------------------------------------------
  {
    name: "worker_threads: 200 files x 5 tests",
    runtime: "worker_threads",
    files: 200,
    source: () => flatTests(5),
    expected: { passed: 1000 },
  },
  {
    name: "child_process: 200 files x 5 tests",
    runtime: "child_process",
    files: 200,
    source: () => flatTests(5),
    expected: { passed: 1000 },
  },
  {
    name: "main_thread: 200 files x 5 tests",
    runtime: "main_thread",
    files: 200,
    source: () => flatTests(5),
    expected: { passed: 1000 },
  },

  // --- Per-test cost -------------------------------------------------------
  {
    name: "main_thread: 1 file x 5000 tests",
    runtime: "main_thread",
    files: 1,
    source: () => flatTests(5000),
    expected: { passed: 5000 },
  },
  {
    name: "main_thread: 1 file x 50 describes x 100 tests + hooks",
    runtime: "main_thread",
    files: 1,
    source: () => nestedTests(50, 100),
    expected: { passed: 5000 },
  },
  {
    name: "worker_threads: 1 file x 5000 tests",
    runtime: "worker_threads",
    files: 1,
    source: () => flatTests(5000),
    expected: { passed: 5000 },
  },

  // --- Snapshots -----------------------------------------------------------
  {
    name: "main_thread: 1 file x 2000 snapshot tests",
    runtime: "main_thread",
    files: 1,
    source: () => snapshotTests(2000),
    snapshot: () => snapshotFile(2000),
    expected: { passed: 2000 },
  },
  {
    name: "main_thread: 1 file x 2000 snapshot tests, -t matches 1",
    runtime: "main_thread",
    files: 1,
    source: () => snapshotTests(2000),
    snapshot: () => snapshotFile(2000),
    testNamePattern: "^test 0$",
    expected: { passed: 1, pending: 1999 },
  },
];
