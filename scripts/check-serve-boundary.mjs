#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Boundary check for moving `qwen serve` out of the CLI package
 * (QwenLM/qwen-code#19476, docs/design/2026-12-08-serve-package.md).
 *
 * Collects the modules of the CLI package that serve imports — static,
 * type-only and dynamic imports, re-exports, `require()` and the `vi.mock`
 * family, in source and test files alike — and compares them with
 * scripts/serve-boundary-allowlist.json. A serve file may import any module on
 * the list. The check fails when serve imports a CLI module that is not on the
 * list, and when a module on the list is no longer imported, so the list
 * shrinks as modules leave the CLI.
 *
 * Serve is `packages/cli/src/serve`, and `packages/serve` once it exists; from
 * there, an import of any file of `packages/cli` counts. Imports are read with
 * the scanner of check-tui-dep-direction.mjs: a specifier that is not a string
 * literal (`import(variable)`) is not seen.
 *
 * Usage:  node scripts/check-serve-boundary.mjs
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stdout } from 'node:process';

import {
  findImports,
  listSourceFiles,
  symlinkedPathComponents,
} from './check-tui-dep-direction.mjs';

const ALLOWLIST = 'scripts/serve-boundary-allowlist.json';
const CLI_PACKAGE = 'packages/cli';
// Serve today, and the package it moves to. The package directory also holds
// its install and build output, which is not scanned.
const SERVE_ROOTS = [
  { path: 'packages/cli/src/serve', required: true, output: [] },
  { path: 'packages/serve', required: false, output: ['node_modules', 'dist'] },
];

const toPosix = (path) => path.split(sep).join('/');

/**
 * Resolve a relative specifier the way the TypeScript sources write it: a
 * `.js` specifier names the `.ts`/`.tsx` file next to it. A specifier that
 * resolves to no file is kept as written, so it still counts.
 */
function resolveSpecifier(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  const stem = base.endsWith('.js') ? base.slice(0, -'.js'.length) : undefined;
  const candidates = stem
    ? [base, `${stem}.ts`, `${stem}.tsx`]
    : [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')];
  return (
    candidates.find((path) => existsSync(path) && statSync(path).isFile()) ??
    base
  );
}

/**
 * The CLI modules imported from the serve roots under `root`. Returns a map
 * from each module (a path relative to `root`, or the CLI package's own name
 * when a file imports it by name) to the places that import it.
 */
function collectCrossings(root) {
  const cliDir = join(root, CLI_PACKAGE);
  const cliPackageName = JSON.parse(
    readFileSync(join(cliDir, 'package.json'), 'utf8'),
  ).name;
  const crossings = new Map();
  const errors = [];
  let scanned = 0;
  for (const { path, required, output } of SERVE_ROOTS) {
    const dir = join(root, path);
    if (!existsSync(dir)) {
      if (required) errors.push(`${path} not found`);
      continue;
    }
    for (const link of symlinkedPathComponents(dir, root)) {
      errors.push(`symlink in the path of ${path}: ${link}`);
    }
    const { files, unreadableDirs, symlinks, skippedDirs } =
      listSourceFiles(dir);
    const isOutput = (entry) =>
      output.some((name) => entry === join(dir, name));
    for (const unreadable of unreadableDirs) {
      errors.push(`could not list directory: ${unreadable}`);
    }
    for (const link of symlinks.filter((entry) => !isOutput(entry))) {
      errors.push(`symlink in the scanned tree (not followed): ${link}`);
    }
    for (const skipped of skippedDirs.filter((entry) => !isOutput(entry))) {
      errors.push(`skippable directory inside the scanned tree: ${skipped}`);
    }
    for (const file of files) {
      scanned++;
      const from = toPosix(relative(root, file));
      for (const { kind, spec, line } of findImports(
        readFileSync(file, 'utf8'),
        file,
      )) {
        let module;
        if (spec === cliPackageName || spec.startsWith(`${cliPackageName}/`)) {
          module = spec;
        } else if (spec.startsWith('.')) {
          const target = resolveSpecifier(file, spec);
          if (
            target.startsWith(cliDir + sep) &&
            !target.startsWith(dir + sep)
          ) {
            module = toPosix(relative(root, target));
          }
        }
        if (module === undefined) continue;
        if (!crossings.has(module)) crossings.set(module, []);
        crossings.get(module).push({ from, line, kind });
      }
    }
  }
  return { crossings, scanned, errors };
}

/** Compare the collected modules with the allowlist's `modules` array. */
function compareWithAllowlist(crossings, modules) {
  const errors = [];
  if (
    !Array.isArray(modules) ||
    modules.some((module) => typeof module !== 'string')
  ) {
    errors.push('`modules` must be an array of strings');
    return { added: [], stale: [], errors };
  }
  for (let i = 1; i < modules.length; i++) {
    if (modules[i - 1] >= modules[i]) {
      errors.push(
        `\`modules\` must be sorted and without duplicates: ` +
          `'${modules[i - 1]}' comes before '${modules[i]}'`,
      );
    }
  }
  const listed = new Set(modules);
  const added = [...crossings.keys()]
    .filter((module) => !listed.has(module))
    .sort()
    .map((module) => ({ module, sites: crossings.get(module) }));
  const stale = modules.filter((module) => !crossings.has(module));
  return { added, stale, errors };
}

/** Runs the check against the tree at `root`; returns the exit code. */
function runCheck(root, write = (text) => stdout.write(text)) {
  const allowlistPath = join(root, ALLOWLIST);
  const { crossings, scanned, errors } = collectCrossings(root);
  let modules;
  let compared = { added: [], stale: [], errors: [] };
  try {
    ({ modules } = JSON.parse(readFileSync(allowlistPath, 'utf8')));
    compared = compareWithAllowlist(crossings, modules);
  } catch (error) {
    errors.push(`could not read ${ALLOWLIST}: ${error.message}`);
  }
  errors.push(...compared.errors);

  write('Serve boundary check (#19476)\n');
  write(
    `  scanned ${scanned} files; serve imports ${crossings.size} modules ` +
      `of the CLI package; the allowlist has ` +
      `${Array.isArray(modules) ? modules.length : 0}\n`,
  );
  for (const error of errors) write(`error: ${error}\n`);
  if (compared.added.length > 0) {
    write(
      '\nServe imports CLI modules that are not on the allowlist. Import the ' +
        'code from where #19476 moved it or write it on the serve side; a ' +
        `module is added to ${ALLOWLIST} only with a line under ` +
        '"Plan changes" in #19476.\n',
    );
    for (const { module, sites } of compared.added) {
      write(`  ${module}\n`);
      for (const { from, line, kind } of sites) {
        write(`    ${from}:${line}  ${kind}\n`);
      }
    }
  }
  if (compared.stale.length > 0) {
    write(
      `\nServe no longer imports these modules; delete them from ${ALLOWLIST}:\n`,
    );
    for (const module of compared.stale) write(`  ${module}\n`);
  }
  if (
    errors.length > 0 ||
    compared.added.length > 0 ||
    compared.stale.length > 0
  ) {
    write('\nFAIL\n');
    return 1;
  }
  write('PASS\n');
  return 0;
}

export { collectCrossings, compareWithAllowlist, runCheck };

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  // Set the exit code and let the process end: process.exit() can drop
  // output still buffered on a pipe.
  process.exitCode = runCheck(
    resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  );
}
