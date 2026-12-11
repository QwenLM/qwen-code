# Integration Tests

This document provides information about the integration testing framework used in this project.

## Overview

The integration tests are designed to validate the end-to-end functionality of Qwen Code. They execute the built binary in a controlled environment and verify that it behaves as expected when interacting with the file system.

These tests are located in the `integration-tests` directory and are run using a custom test runner.

## Running the tests

The integration tests are not run as part of the default `npm run test` command. They must be run explicitly using the `npm run test:integration:all` script.

The integration tests can also be run using the following shortcut:

```bash
npm run test:e2e
```

## Running a specific set of tests

To run a subset of test files, you can use `npm run <integration test command> <file_name1> ....` where &lt;integration test command&gt; is either `test:e2e` or `test:integration*` and `<file_name>` is any of the `.test.ts` files in the `integration-tests/` directory. For example, the following command runs `list_directory.test.ts` and `write_file.test.ts`:

```bash
npm run test:e2e list_directory write_file
```

### Running a single test by name

To run a single test by its name, use the `--test-name-pattern` flag:

```bash
npm run test:e2e -- --test-name-pattern "reads a file"
```

### Running all tests

To run the entire suite of integration tests, use the following command:

```bash
npm run test:integration:all
```

### Sandbox matrix

The `all` command will run tests for `no sandboxing`, `docker` and `podman`.
Each individual type can be run using the following commands:

```bash
npm run test:integration:sandbox:none
```

```bash
npm run test:integration:sandbox:docker
```

```bash
npm run test:integration:sandbox:podman
```

## Diagnostics

The integration test runner provides several options for diagnostics to help track down test failures.

### Keeping test output

You can preserve the temporary files created during a test run for inspection. This is useful for debugging issues with file system operations.

To keep the test output set the `KEEP_OUTPUT` environment variable to `true`.

```bash
KEEP_OUTPUT=true npm run test:integration:sandbox:none
```

When output is kept, the test runner will print the path to the unique directory for the test run.

### Verbose output

For more detailed debugging, set the `VERBOSE` environment variable to `true`.

```bash
VERBOSE=true npm run test:integration:sandbox:none
```

When using `VERBOSE=true` and `KEEP_OUTPUT=true` in the same command, the output is streamed to the console and also saved to a log file within the test's temporary directory.

The verbose output is formatted to clearly identify the source of the logs:

```
--- TEST: <log dir>:<test-name> ---
... output from the qwen command ...
--- END TEST: <log dir>:<test-name> ---
```

## Linting and formatting

To ensure code quality and consistency, the integration test files are linted as part of the main build process. You can also manually run the linter and auto-fixer.

### Running the linter

To check for linting errors, run the following command:

```bash
npm run lint
```

You can include the `:fix` flag in the command to automatically fix any fixable linting errors:

```bash
npm run lint:fix
```

## Directory structure

The integration tests create a unique directory for each test run inside the `.integration-tests` directory. Within this directory, a subdirectory is created for each test file, and within that, a subdirectory is created for each individual test case.

This structure makes it easy to locate the artifacts for a specific test run, file, or case.

```
.integration-tests/
└── <run-id>/
    └── <test-file-name>.test.ts/
        └── <test-case-name>/
            ├── output.log
            └── ...other test artifacts...
```

## Continuous integration

The dedicated [E2E Tests workflow](https://github.com/QwenLM/qwen-code/blob/main/.github/workflows/e2e.yml) (`.github/workflows/e2e.yml`) runs on pushes to `main` and `feat/e2e/**` (excluding documentation-only and unrelated package paths), on a nightly schedule (`04:00 UTC`), and via manual dispatch (`workflow_dispatch`). It does not run on pull requests or merge-queue entries.

Its Linux E2E matrix (`e2e-test-linux`) covers two sandboxing modes:

- `sandbox:none`: Runs the tests without sandboxing.
- `sandbox:docker`: Runs the tests in a Docker container.

Podman (`sandbox:podman`) is not part of the CI matrix; for local Podman runs, see the [Sandbox matrix](#sandbox-matrix) section above. In addition to the Linux sandbox matrix, `.github/workflows/e2e.yml` runs macOS E2E (`e2e-test-macos`) and OpenTUI interactive E2E (`e2e-interactive-opentui`), plus additional nightly and manual-dispatch legs (`isolated-nightly`, `web-shell-browser-regression`, and experimental `agent-loop` variants on `sandbox:none` and OpenTUI).

For pull requests and merge-queue entries, integration checks live in the [main CI workflow](https://github.com/QwenLM/qwen-code/blob/main/.github/workflows/ci.yml) (`.github/workflows/ci.yml`):

- **Integration Tests (no-AK, No Sandbox)**: Required check that runs the credential-free integration suite on non-draft pull requests and merge-queue entries when CI is not skipped.
- **Integration Tests (CLI, No Sandbox)**: Runs the CLI integration suite on `merge_group` entries only.
