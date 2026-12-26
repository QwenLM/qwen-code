# Moving `qwen serve` into its own package

[English](2026-12-08-serve-package.md) | [简体中文](2026-12-08-serve-package.zh-CN.md)

Status: in progress, tracked in #19476. Done: the boundary check
(`scripts/check-serve-boundary.mjs`) and its rules for moved modules (#19509);
the split of the argument parser out of `packages/cli/src/config/config.ts`
(#19477); the package with its first module (#19498); nine modules of
`runtime/` (#19537); the settings layer's references to the terminal UI cut
(#19774); block T, which moved the whole settings layer into its own package
(#19822), leaves first, with the layer's defaults and file bytes pinned by
tests (#19932); block L, the modules that do not depend on the settings
layer; block U, the modules built on it. In progress: block H. Block M, the
move, is announced in #19476.

## Problem

`qwen serve` lives inside the CLI package, at `packages/cli/src/serve`, and its
imports reach 197 other modules of that package. Only the CLI package can host
the daemon. `packages/qwen` declares `serve` and `channel` as placeholders that
exit with status 1; to provide them it would have to depend on all of
`packages/cli`.

Nothing stops the reach from growing. More than 100 files were added to the
serve directory in the two weeks to 2026-12-08, and any of them may import one
more CLI module.

## Current state

Measured on upstream `82d00d327e` (2026-12-08). Imports were read with the
TypeScript compiler.

|                                                 | Today                                                                                                                                                                                                                               |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The serve directory                             | 1,058 TypeScript and JavaScript files, tests included, plus JSON contract schemas and fixtures and sandbox profiles.                                                                                                                |
| Modules of the rest of the CLI that serve names | 110, counting static, type-only and dynamic imports, re-exports and `vi.mock` paths in source and test files. Files that are not tests name 100 of them: 92 through static or type-only imports and 8 only through dynamic imports. |
| What those imports reach                        | Following the static and type-only imports of the files that are not tests reaches 197 CLI modules; following dynamic imports too reaches 405.                                                                                      |
| Cycles                                          | One: `config/config.ts` imports `serve/ssh-workspace-store`.                                                                                                                                                                        |
| Command front-ends outside the directory        | 33 files besides tests: `commands/serve.ts`, `daemon.ts`, `daemon-link.ts`, `attach.ts`, `channel.ts`, `commands/channel/` and `agents/join.ts`.                                                                                    |
| The daemon starting the CLI again               | Eight files in serve and `acp-bridge` find the CLI entry through `QWEN_CLI_ENTRY` or `process.argv[1]`. Besides the ACP child, the entry points dispatch at least six worker roles by argv.                                         |

#19476 lists the rest of the inventory: test exposure, paths written in other
files, and the rate of change.

## Goals

- Serve becomes `packages/serve` (`@qwen-code/serve`, private, bundled into the
  product as today). It imports no CLI package, and `packages/cli` depends on
  it.
- Nothing that a user or a client of the daemon can observe changes.
- A host other than `packages/cli` can start the daemon by providing the host
  interface.

## Non-goals

- Any change in behavior, flags, routes, events or file formats.
- Renaming the worker roles: their argv strings are a contract with the Managed
  Agent server.
- Left to separate issues: starting a child process that is not the CLI running
  the daemon; removing the settings package's imports of core; a protocol
  package shared by `acp-bridge`, serve and the clients; regrouping files inside
  the serve package; registering `serve` and `channel` in `packages/qwen`.

## Design

### The boundary and its check

`scripts/check-serve-boundary.mjs` (`npm run check:serve-boundary`) collects the
modules of the CLI package that serve names: static, type-only and dynamic
imports, re-exports, `require()` and the `vi.mock` family, in source and test
files. Serve is `packages/serve` and, until block M moves the daemon out of the CLI,
`packages/cli/src/serve`; the check fails when `packages/serve` is missing.
A relative specifier counts when it resolves into `packages/cli` outside the
serve directory of the importing file (from `packages/serve`, any file of
`packages/cli`), and a bare specifier counts when it names the CLI package.

The collected set is compared with `scripts/serve-boundary-allowlist.json`. A
serve file may import any module on the list. The check fails when serve names
a module that is not on the list, and when a module on the list is no longer
named; its output names the importing lines or the entries to delete. A module
is added to the list only with a line under "Plan changes" in #19476.

A module moved from `packages/cli/src/<p>` lives at
`packages/serve/src/support/<p>`; serve's own code does not take a path there
that mirrors a CLI file. While the old path exists, the check fails when that
file holds anything but `export * from '@qwen-code/serve/support/<p>.js'` and
comments, and when a `vi.mock` or `vi.doMock` in the CLI, in serve or in the
integration tests names it by a relative path. A mock of the old path does not
reach code that imports the new one; a mock of the new path also reaches the
importers of the old one. A mock written as `vi.mock(import('…'))` is read as a
dynamic import and is not checked; the repository has one, in core. A module of
the settings layer moves to `packages/settings/src/<p>` instead and leaves
`export * from '@qwen-code/settings/<p>.js'`; the check pairs that directory
with `packages/cli/src` the same way.

The check runs in the `Lint & Static` job of `ci.yml`, next to the TUI
dependency-direction check, and reuses that check's scanner. Like it, it does
not see a specifier that is not a string literal (`import(variable)`); serve has
two such calls today, in the managed hook runtime and its test, which load a
hook module from a configured path.

Serve A/B also runs for pull requests that touch `packages/cli/src/config`,
`packages/serve` or `packages/settings`: the daemon builds its sessions with
modules under `config/`, and moving them must leave its responses unchanged.

### The package

`packages/serve` (`@qwen-code/serve`) is private and bundled into the CLI, as
`acp-bridge` is. It has no root entry: its `exports` map every path under
`dist/`, so a module is imported by its path, such as
`@qwen-code/serve/support/runtime/workspace-remember-errors.js`, the way
`packages/cli` imports core. A CLI module that serve needs moves to the same
path under `packages/serve/src/support`: `packages/cli/src/<path>` becomes
`packages/serve/src/support/<path>`.

The CLI reads the package from source wherever it reads core from source: the
path mappings of `packages/cli/tsconfig.json`, which esbuild also reads when it
bundles; the aliases of `packages/cli/vitest.config.ts`; and the loader that
`scripts/dev.js` writes, which `npm run dev:daemon` also goes through. Neither
the CLI tests nor a dev run need a build of the package. The scripts tests alias
it to its source as well: the CI lane for a Java-only change runs a scripts
suite that loads serve modules and builds no package. Its own `tsconfig.json`
copies the core, `acp-bridge` and SDK entries of `packages/cli/tsconfig.json`,
so a core, bridge or SDK module resolves to the same file from either package
and the bundle holds one copy of it; when those entries change, both files
change together. `scripts/tests/core-subpath-exports-resolution.test.js`
bundles the core subpaths from the package as it does from the CLI, and fails
when one resolves to core's build output. The package's own tests read core,
the bridge and the SDK from source. The ones that load the SDK's daemon
modules or the HTML templates also need the builds of the SDK's protocol
package and the web templates, as they did in the CLI; the others need no
build either.

`packages/settings` (`@qwen-code/settings`) holds the settings layer and is set
up the same way: private, bundled into the CLI, no root entry, and read from
source through the same three places. A module keeps its path without a
`support/` directory, `packages/cli/src/<path>` becoming
`packages/settings/src/<path>`, because everything in the package belongs to
the layer, and the relative imports between the layer's files stay valid while
it moves piece by piece. The modules moved first import nothing but Node's
built-ins. Since the migration scheduler, the first that imports core, the
package depends on core: its `tsconfig.json` copies the core entries as
serve's does, its tests read core from source, and the checks of core
subpaths cover it. Block U's modules import the layer, so serve depends on
settings from the first of them on: serve's `tsconfig.json` copies the CLI's
settings entry, its tests read the layer from source, and
`scripts/tests/core-subpath-exports-resolution.test.js` checks that the layer
bundles from its source, not its build output, from either package.

`acp-integration` keeps importing moved modules through the re-exports at their
old paths. Its lint rule from #8084 rejects every specifier with a `serve`
segment but lets static imports and re-exports from `@qwen-code/serve/support/`
through, so a module of `acp-integration` that serve needs moves like any other
and leaves its re-export in that directory.

### Order of the work

A module can leave the CLI only after every CLI module it imports has left,
otherwise the new package would import the CLI. After the argument parser
split, serve's reach is 193 modules: 106 do not depend on the settings layer, 41
are the settings layer and what it imports, and 46 are built on it. The work is
cut along that line:

| Block | Work                                                                                                                                                                                                                                                                                                                                               | Needs |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| B     | The boundary check and its allowlist; Serve A/B trigger paths; this document.                                                                                                                                                                                                                                                                      |       |
| C     | The argument parser leaves `config/config.ts`, so the module that exports `loadCliConfig` no longer imports yargs, the top-level option definitions or the command registry.                                                                                                                                                                       |       |
| L     | `packages/serve` is created; a trial move of `runtime/` counts the mocks that stop applying; the boundary check starts rejecting a `vi.mock` of a re-export left behind by a move; edges where serve uses one or two symbols of a large module are narrowed; the 106 modules that do not depend on the settings layer move, leaves first.          |       |
| T     | The settings layer becomes `@qwen-code/settings`, with its imports of core unchanged. Its references to i18n and to theme types are cut, or those modules move with it. The nine files that import each other move in one pull request. The schema defaults, and the bytes of an existing `settings.json` that is read and written, stay the same. |       |
| U     | The 46 modules built on the settings layer move, leaves first. `serve/ssh-workspace-store` moves below `loadCliConfig`. Of the three CLI modules that `loadCliConfig` imports dynamically, the two external agent executors move to the serve package and the terminal image renderer is injected; `loadCliConfig` moves last.                     | C, T  |
| H     | Role dispatch becomes one function exported by serve; version and brand and self-update come from the host; the 33 front-end files move to serve; a test host inside the serve package starts the daemon without importing `packages/cli`.                                                                                                         | U     |
| M     | A script performs the move (`git mv`, import and mock paths, paths written elsewhere); it is rehearsed on a branch and run on main on the announced day. Documentation paths follow in a separate pull request.                                                                                                                                    | H     |

Block M needs only the allowlist entries of block H; H's role dispatch,
front-end and test host items can follow the move.

### Rules while the work is open

- A moved module keeps a re-export at its old path, so the files that import it
  do not change. New code imports the new path. The old path holds nothing but
  the re-export: an open pull request's edit to the module conflicts there
  instead of following the move, and its author carries the edit to the new
  path.
- A module that only tests import outside serve, and that open pull requests
  edit, leaves no re-export: the move points those tests at the new path, and
  git carries the pull requests' edits along the rename. On 2026-12-17 eight
  open pull requests edited `i18n/mustTranslateKeys.ts`, which moved this way.
- A `vi.mock` names the module's real location. A mock of a re-export file does
  not reach code that imports the real module: that code runs the real
  implementation, and a test that mocked it only to keep side effects out still
  passes. The pull request that moves a module updates its mocks.
- Function bodies move unchanged; a fix found on the way goes in a pull request
  of its own first.
- A module that finds files from its own location moves unchanged only if the
  paths it finds stay the same from the package in every launch mode. In the
  bundle, `resolveBundleDir` gives `dist/` for code in `dist/` and
  `dist/chunks/` alike; from source and from a compiled workspace it gives the
  module's own directory, which the move changes. `config/mem0-settings.ts`
  moves unchanged: from there it finds the Mem0 runtime through a marker at the
  repository root, and its interpreter is `process.execPath` from both places.
  A module that reads the nearest `package.json`, as `utils/package.ts` does,
  would read the new package's manifest, so it does not move unchanged. The
  modules that move take what they read there from the host instead: the host
  interface supplies the version and the default container image, the CLI
  installs its host at its entry points, and the bundle defines both values at
  build time for serve's default host.
  The managed npm update module stays in the CLI, because it is built on the
  CLI's installation and npm runtime modules: the daemon takes the lease on its
  running version and prunes old versions through the host's self-update
  interface, and a host without self-update has no managed versions to hold or
  prune.
  The channel runtime loads extension channels through an extension manager
  that the CLI builds with its own consent prompts and settings, so the host
  supplies that too: it loads the CLI's extension support and returns the
  function that builds the manager. A host that supplies none makes loading
  extension channels fail instead of reporting that there are none.
  `i18n/index.ts` finds its built-in locales beside itself and moves unchanged
  with them: the package build copies them beside serve's compiled module, and
  the bundle and the npm package take them from the new path.
- No collecting entry point under `packages/serve/src/support`, so the static
  closure of the serve fast path does not grow.
- Moved code and its tests import core from the module that defines a symbol,
  not from the package root. The root-barrel lint rule (#10908) covers the
  package and its list of exceptions names CLI files only, and the package root
  needs builds of core's workspace dependencies, which the package's tests
  otherwise do without. A module that re-exports core's root, such as
  `utils/deferred-core-runtime.ts`, does not move: serve imports the module
  of core that defines the symbol instead.
- A third-party package that a moved module imports is declared in the
  package's manifest, at the version the CLI declares.
- The pull request that moves a module also moves the CI paths that covered it,
  such as the trigger paths of a workflow, so that no check goes quiet.

## Decisions and rationale

- **The allowlist is a set of modules, not of import sites.** A per-site list
  would fail every new serve file that imports a module serve already uses,
  which blocks ordinary work in the busiest directory of the repository without
  narrowing the boundary. A per-module list fails only when serve starts to
  depend on one more CLI module, and its length is the progress of the work.
- **A stale entry fails.** An entry for a module serve no longer imports would
  let a later change import it again unnoticed. Failing keeps the list equal to
  the boundary, at the cost of a one-line deletion in the pull request that
  removes the last import.
- **The check runs in `Lint & Static`.** It needs no build, and the TUI check
  set the precedent. Adding a step there changes the lint gate, so a pull
  request opened earlier fails the lint gate freshness check once, until it
  merges main.
- **Block C moves the parser, not the configuration loader.** The parser is 425
  lines that use nothing else in `config.ts` but the type of the parsed
  arguments; the loader side is 33 declarations and 2,539 lines. All 11 open
  pull requests that change the file change the loader side, which stays in
  place; 4 of them also change the parser.
- **Two of the CLI modules that `loadCliConfig` imports dynamically move, and
  the third is injected.** The two executors of external subagents import only
  core, the bridge and the ACP SDK, and every Config registers them, the
  daemon's hosted workflow turns included: injecting them would have every
  caller pass them, serve's among them. The terminal image renderer is
  terminal UI code that only the interactive TUI reads, so the TUI passes it
  in.
- **The settings package keeps its imports of core.** Removing them is a design
  change of its own and does not block the move.
- **A moved module leaves a re-export, and nothing else, at its old path.**
  Without the re-export, a move rewrites every importer outside serve: for
  `runtime/`, the acp-integration modules, which the #8084 rule keeps from
  importing any path with a `serve` segment; for the settings layer, hundreds
  of files (`config/settings.ts` alone is imported by 405). With it, an open
  pull request's edit to the module does not follow the move: in the trial move
  of `runtime/`, edits from the first import down conflicted at the old path,
  and a comment next to the license header merged into the re-export. Keeping
  the pull request's side of such a conflict leaves two diverging copies, and
  the boundary check and ESLint accepted that tree, so the check now fails on
  anything at the old path but the re-export and comments.

## Risks

- **Conflicts with open pull requests.** 83 open pull requests touched serve on
  2026-12-08. Re-exports keep importers unchanged until the move; the move is
  generated by a script on the day and announced one day ahead.
- **Mocks that silently stop applying.** 175 test files outside serve and 52
  inside it mock modules of serve's reach. The rule above and the trial move in
  block L measure and contain it.
- **Failures that do not turn CI red.** The unit-test shards run with
  `--passWithNoTests`, and four workflows filter on paths under
  `packages/cli/src/serve`; each pull request compares the test inventory, and
  block M updates the path filters.
- **Two pull requests racing on the allowlist.** `main` does not require a
  branch to be up to date before merging. If one pull request removes the last
  import of a module and its entry while another adds an import of the same
  module, both pass and `main` fails the check after both merge. The fix is to
  restore the entry with a line under "Plan changes", or to drop the new import.
- **A mock added on a branch cut before a move.** The check judges a pull
  request's branch alone, so a branch cut before a module moved can add a
  `vi.mock` of the old path, pass, merge without a conflict and leave `main`
  failing the check. In the two weeks to 2026-12-08, 8 of 528 commits added a
  mock of a module on the allowlist, none of them of the `runtime/` modules
  that move first; `utils/stdioHelpers.ts` (3) and `config/settings.ts` (2)
  belong to block T, whose plan has to allow for it. The fix is to mock the new
  path. Block T left `utils/stdioHelpers.ts` in the CLI, and block L moves it to
  the serve package with every mock of it in one pull request; a branch cut
  before that move that adds a mock of the old path fails the check once it
  merges `main`, and the fix is the same. The settings layer writes through its
  own copies of the two writers it took from it, and a test that reads those
  writes mocks the package's module.

## Validation and acceptance

Every pull request of this work:

- moves or extracts only, reviewed with `git diff --color-moved`;
- runs the same test files and the same number of test cases as before, apart
  from their paths;
- leaves the allowlist the same or shorter;
- passes `check:serve-fast-path-bundle`, with a bundle whose inputs differ only
  by the moved files and the re-export files left behind;
- shows no change in Serve A/B.

When the last block is done:

|                      | Standard                                                                                                                                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Structure            | The allowlist is empty. Neither the sources nor the manifest of `packages/serve` name a CLI package.                                                                                                                                                                                                                |
| Hosting              | The test host of block H passes.                                                                                                                                                                                                                                                                                    |
| Tests                | The unit test inventory equals the one before the move. The CLI, hosted and SDK integration suites pass, and so do the Java contract tests.                                                                                                                                                                         |
| The built bundle     | `qwen serve` starts and `/health` reports the same version and brand; Web Shell loads; a session runs a turn on the Legacy engine and on the Managed engine; `qwen daemon` starts, reports status and stops; `qwen attach` connects; a channel worker starts with the example plugin; each worker role starts once. |
| Development          | `npm run dev -- serve` and `npm run dev:daemon` pick up a source change without a build, and the CLI unit tests need no build of serve.                                                                                                                                                                             |
| Startup and artifact | Time to listen for `qwen serve` and startup of `qwen --version` are within noise. The file list of `npm pack` is unchanged, and `test:standalone:runtimes` passes.                                                                                                                                                  |

## Open questions

- Which process hosts the Managed engine's ACP child when a host other than
  `packages/cli` runs the daemon. Today it is the CLI running the daemon,
  started with `--acp-execution-engine managed`; this work keeps that.
