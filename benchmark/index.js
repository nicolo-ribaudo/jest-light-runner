#!/usr/bin/env node

// Benchmark of the runner, built on `bench-node`.
//
//   node benchmark/index.js                  Measure the working tree
//   node benchmark/index.js --base <git-ref> Compare the working tree with a commit
//   node benchmark/index.js --filter <text>  Only run the scenarios matching <text>
//
// Each run happens in its own Node.js process, since the runner (and Jest's
// packages) keep global state, and `bench-node` needs a V8 flag.

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import scenarios from "./scenarios.js";

const { values: options } = parseArgs({
  options: {
    base: { type: "string" },
    filter: { type: "string", default: "" },
  },
});

const benchmarkDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.dirname(benchmarkDirectory);

// Exit code of run.js when the runner never reports the result of a test.
// Versions before the fix of the worker data race of the `child_process`
// runtime occasionally do it: in that case, measure them again.
const HANG_EXIT_CODE = 3;

function run(root, filter, json, attempts = 3) {
  const { status } = spawnSync(
    process.execPath,
    [
      "--allow-natives-syntax",
      path.join(benchmarkDirectory, "run.js"),
      ...["--root", root, "--filter", filter],
      ...(json ? ["--json", json] : []),
    ],
    { stdio: "inherit" },
  );
  if (status === HANG_EXIT_CODE && attempts > 1) {
    return run(root, filter, json, attempts - 1);
  }
  if (status !== 0) process.exit(status ?? 1);

  return json ? JSON.parse(fs.readFileSync(json, "utf8"))[0].samples : null;
}

function checkout(ref) {
  const git = (...args) =>
    execFileSync("git", args, { cwd: projectRoot, maxBuffer: 2 ** 28 });
  const commit = git("rev-parse", "--verify", `${ref}^{commit}`)
    .toString()
    .trim();
  // Keep it inside of the project, so that it uses the same dependencies
  const directory = path.join(benchmarkDirectory, ".base", commit);
  if (!fs.existsSync(directory)) {
    fs.mkdirSync(directory, { recursive: true });
    execFileSync("tar", ["-x", "-C", directory], {
      input: git("archive", commit, "src"),
    });
  }
  return directory;
}

const median = samples => {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};
const milliseconds = ns => `${(ns / 1e6).toFixed(2)} ms`;

if (!options.base) {
  run(projectRoot, options.filter);
} else {
  const base = checkout(options.base);
  const temporaryFile = path.join(benchmarkDirectory, ".base", "result.json");
  const rows = [];

  // Measure the two versions of each scenario one after the other, so that
  // they run under conditions as similar as possible.
  for (const { name } of scenarios) {
    if (!name.includes(options.filter)) continue;
    process.stdout.write(`${name} ...`);
    const before = median(run(base, name, temporaryFile));
    const after = median(run(projectRoot, name, temporaryFile));
    const speedup = before / after;
    process.stdout.write(` ${speedup.toFixed(2)}x\n`);
    rows.push({
      scenario: name,
      [options.base]: milliseconds(before),
      "working tree": milliseconds(after),
      speedup: `${speedup.toFixed(2)}x`,
    });
  }
  fs.rmSync(temporaryFile, { force: true });

  console.log("\nMedian time of one `runTests()` call:");
  console.table(rows);
}
