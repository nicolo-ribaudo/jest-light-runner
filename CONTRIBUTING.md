# Contributing

You need to install Node.js and Yarn, then run `yarn install` to install the project dependencies. The source files are in the `src` folder, and they are authored as native ESM.

Any kind of contributing is welcome (typos, docs, bug fixes, new features, etc). However, please first open an issue for code-related contributions!

## Benchmark

`yarn benchmark` measures how long it takes to run a few generated test suites (see `benchmark/scenarios.js`) with each of the runtimes.

To check the effect of a change on performance, compare the working tree with a commit:

```sh
yarn benchmark --base main
```

Use `--filter` to only run the scenarios whose name contains the given text, for example `yarn benchmark --base main --filter worker_threads`.
