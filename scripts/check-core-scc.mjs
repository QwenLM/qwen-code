#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Ratcheted runtime circular-dependency guard for `packages/core`.
 *
 * Scans the value-only module import graph of `packages/core/src` (and
 * `packages/core/index.ts`, excluding tests) using the same parser and
 * Tarjan SCC implementation as `scripts/ci/select-affected-tests.mjs`.
 * Keep the existing Config cycle on a separate budget. The test selector
 * still runs full suites when a change reaches that cycle.
 *
 * Usage:
 *   node scripts/check-core-scc.mjs [--root <dir>] [--max-size <N>] [--report]
 */

import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildImportGraph,
  computeLargeSccs,
} from './ci/select-affected-tests.mjs';

export const MAX_ALLOWED_CORE_SCC_SIZE = 11;
const MAX_CONFIG_SCC_SIZE = 37;

function componentLimit(component, maxSize) {
  if (maxSize != null) return maxSize;
  return component.includes('packages/core/src/config/config.ts')
    ? MAX_CONFIG_SCC_SIZE
    : MAX_ALLOWED_CORE_SCC_SIZE;
}

export function checkCoreSccs(
  root = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  options = {},
) {
  const maxAllowedSize = options.maxSize ?? MAX_ALLOWED_CORE_SCC_SIZE;
  const graph = buildImportGraph(root, { workspaces: [] });

  const coreProdNodes = new Set();
  for (const f of graph.codeFiles) {
    if (f.startsWith('packages/core/src/') || f === 'packages/core/index.ts') {
      coreProdNodes.add(f);
    }
  }
  if (coreProdNodes.size === 0) {
    throw new Error(`No packages/core production files found under ${root}`);
  }

  const components = computeLargeSccs(coreProdNodes, graph.forwardEdges, 2)
    .map((comp) => [...comp].sort())
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));

  const offending = components.filter(
    (comp) => comp.length > componentLimit(comp, options.maxSize),
  );
  const largestSize = components.length > 0 ? components[0].length : 0;

  return {
    ok: offending.length === 0,
    maxAllowedSize,
    largestSize,
    components,
    offending,
  };
}

function parseArgs(argv) {
  const args = { root: null, maxSize: null, report: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report') {
      args.report = true;
    } else if (arg === '--root' && i + 1 < argv.length) {
      args.root = argv[++i];
    } else if (arg === '--max-size' && i + 1 < argv.length) {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error(`Invalid --max-size value: ${argv[i]}`);
      }
      args.maxSize = value;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return args;
}

function formatComponents(components) {
  return components
    .map(
      (comp) =>
        `  SCC (${comp.length} files):\n${comp.map((f) => `    - ${f}`).join('\n')}`,
    )
    .join('\n');
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const args = parseArgs(process.argv.slice(2));
  const root = args.root
    ? resolve(args.root)
    : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const result = checkCoreSccs(root, { maxSize: args.maxSize });

  if (args.report) {
    process.stdout.write(
      `packages/core runtime SCCs: largest=${result.largestSize} ceiling=${result.maxAllowedSize} configCeiling=${args.maxSize ?? MAX_CONFIG_SCC_SIZE} count=${result.components.length}\n`,
    );
    if (result.components.length > 0) {
      process.stdout.write(`${formatComponents(result.components)}\n`);
    }
  }

  if (!result.ok) {
    const [first] = result.offending;
    process.stderr.write(
      `ERROR: packages/core runtime circular dependency SCC exceeded ceiling (${first.length} > ${componentLimit(first, args.maxSize)}).\n` +
        `Break the cycle (e.g., use \`import type\` or extract shared types/helpers into a leaf module) so scoped test selection stays fast.\n` +
        `${formatComponents(result.offending)}\n`,
    );
    process.exit(1);
  }
}
