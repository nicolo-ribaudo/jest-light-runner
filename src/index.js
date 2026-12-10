import Tinypool from "tinypool";
import supportsColor from "supports-color";
import pLimit from "p-limit";

/** @typedef {import("@jest/test-result").Test} Test */
/** @typedef {"main_thread" | "worker_threads" | "child_process"} Runtime */

const createRunner = runnerOptions =>
  class LightRunner {
    #globalConfig;
    #testRunners = new Map();
    #runtime;

    constructor(globalConfig, context, runnerConfiguration) {
      // Jest's logic to decide when to spawn workers and when to run in the
      // main thread is quite complex:
      //  https://github.com/facebook/jest/blob/5183c1/packages/jest-core/src/testSchedulerHelper.ts#L13
      // We will only run in the main thread when `maxWorkers` is 1.
      // It's always 1 when using the `--runInBand` option.
      // This is so that the tests shares the same global context as Jest only
      // when explicitly required, to prevent them from accidentally interfering
      // with the test runner. Jest's default runner does not have this problem
      // because it isolates every test in a vm.Context.
      const runInBand = globalConfig.maxWorkers === 1;
      const runtime = runInBand
        ? "main_thread"
        : (runnerOptions?.runtime ??
          runnerConfiguration?.runtime ??
          "worker_threads");

      this.#globalConfig = globalConfig;
      this.#runtime = runtime;
    }

    /**
     * @param {Array<Test>} tests
     * @param {*} watcher
     * @param {*} onStart
     * @param {*} onResult
     * @param {*} onFailure
     */
    async runTests(tests, watcher, onStart, onResult, onFailure) {
      const globalConfig = this.#globalConfig;
      const mutex = pLimit(globalConfig.maxWorkers);

      // How many tests each project has, to avoid starting more workers
      // than what the project can use.
      const testCounts = new Map();
      for (const { context } of tests) {
        testCounts.set(
          context.config,
          (testCounts.get(context.config) ?? 0) + 1,
        );
      }

      await Promise.all(
        tests.map(test =>
          mutex(() =>
            onStart(test)
              .then(() =>
                this.#runTest(test, testCounts.get(test.context.config)),
              )
              .then(result => onResult(test, result))
              .catch(error => onFailure(test, error)),
          ),
        ),
      );

      const runners = this.#testRunners;

      // Use `Array.from()` instead of `Iterator#map()` to make it work on Node.js v18 for Prettier
      await Promise.all(
        Array.from(runners.values(), runner => runner.destroy()),
      );

      runners.clear();
    }

    #runTest(test, testCount) {
      const runners = this.#testRunners;
      const projectConfig = test.context.config;
      if (!runners.has(projectConfig)) {
        const runtime = this.#runtime;
        const globalConfig = this.#globalConfig;
        // Starting a worker is expensive (it has to load Jest's packages):
        // when running a single test file, a single worker is enough.
        const threads = Math.min(globalConfig.maxWorkers, testCount);
        const env =
          runtime === "worker_threads"
            ? {
                // Workers don't have a tty; we want them to inherit
                // the color support level from the main thread.
                FORCE_COLOR: supportsColor.stdout.level,
                ...process.env,
              }
            : process.env;
        const workerData = { globalConfig, projectConfig, runtime };
        const pool = new (
          runtime === "main_thread" ? MainThreadTinypool : Tinypool
        )({
          filename: new URL("./worker-runner.js", import.meta.url),
          runtime,
          minThreads: threads,
          maxThreads: threads,
          env,
          trackUnmanagedFds: false,
          workerData,
        });

        let destroy;
        let getPoolRunOption;
        if (runtime === "child_process") {
          // Child processes don't have access to `workerData`: they ask for it
          // with a message, when they receive their first test.
          // Tinypool forwards that message to the channel of the test that
          // the process is running, so by giving every test its own channel
          // the answer is only sent to the process that asked for it, when it
          // is already listening for it. Sharing a channel between all of them
          // would send the answer to every process, even to those that are
          // not listening yet: they would then wait for it forever.
          getPoolRunOption = () => {
            let send;
            const channel = {
              onMessage(listener) {
                send = listener;
              },
              postMessage(message) {
                if (message === "jest-light-runner-get-worker-data") {
                  send?.({ type: "jest-light-runner-worker-data", workerData });
                }
              },
            };
            return { channel };
          };

          destroy = () => {
            for (const { process } of pool.threads) {
              // Use `process.disconnect()` instead of `process.kill()`, so we can collect coverage
              // See https://github.com/nicolo-ribaudo/jest-light-runner/issues/90#issuecomment-2812473389
              // Only override the first call https://github.com/tinylibs/tinypool/blob/dbf6d74282dd6031df8fc5c7706caef66b54070b/src/runtime/process-worker.ts#L61
              const originalKill = process.kill;
              process.kill = signal => {
                if (!signal) {
                  process.disconnect();
                  process.kill = originalKill;
                  return;
                }
                return originalKill.call(process, signal);
              };
            }

            return pool.destroy();
          };
        } else {
          destroy = () => pool.destroy();
        }

        runners.set(projectConfig, {
          run: test => pool.run(test.path, getPoolRunOption?.()),
          destroy,
        });
      }

      return runners.get(projectConfig).run(test);
    }
  };

// Exposes an API similar to Tinypool, but it uses dynamic import()
// rather than worker_threads.
class MainThreadTinypool {
  #moduleP;
  #worker;
  #workerData;

  constructor({ filename, workerData }) {
    this.#moduleP = import(filename);
    this.#workerData = workerData;
  }

  async run(data) {
    if (!this.#worker) {
      const module = await this.#moduleP;

      module.setWorkerData(this.#workerData);

      this.#worker = module;
    }

    return this.#worker.default(data);
  }

  destroy() {
    this.#worker?.cleanup();
  }
}

export default createRunner();
export { createRunner };
