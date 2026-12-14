/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Deterministic step-down for the TypeScript production file-size ratchet.
 *
 * The ratchet in ts-file-size-ratchet.mjs locks exact line counts, so every
 * business PR that shrinks a file has to hand-edit the same manifest line and
 * parallel branches collide on it. This script moves the ceilings onto a
 * coarse grid (default 50 lines) and lowers them only by whole steps, so a
 * shrink of a few lines no longer produces a manifest edit at all.
 *
 * It never raises a ceiling to absorb growth: a file that outgrew its pin is
 * reported as drift (non-blocking, exit 0) and keeps its old ceiling as the
 * split debt it already was. Weekly mode also never raises `globalMaxLines`:
 * an unpinned file whose grid ceiling would exceed it is left unpinned and
 * reported (`overGlobal`), because the gate already fails on it (rule 3) and
 * absorbing it would silently green and loosen main's debt. Only the one-time
 * `--initialize` baseline may move ceilings up, and only onto the grid of the
 * measured size. See
 * docs/design/2026-12-14-ts-file-size-ratchet-step-down.md.
 */

import { realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  loadDefaultManifest,
  measureProductionFiles,
} from './ts-file-size-ratchet.mjs';

export const DEFAULT_STEP = 50;

// Strictly above `lines`, so headroom is always 1..step and never 0.
export function stepCeiling(lines, step = DEFAULT_STEP) {
  return Math.ceil((lines + 1) / step) * step;
}

export function computeRatchetUpdate(
  manifest,
  sizes,
  { step = DEFAULT_STEP, initialize = false } = {},
) {
  const { largeFileThreshold, pins } = manifest;
  const steppedDown = [];
  const roundedUp = [];
  const removedStale = [];
  const newlyLarge = [];
  const overGlobal = [];
  const drifted = [];
  const nextPins = {};

  for (const [file, ceiling] of Object.entries(pins)) {
    if (!sizes.has(file)) {
      removedStale.push({ file, ceiling });
      continue;
    }
    const actual = sizes.get(file);
    if (!initialize && actual > ceiling) {
      drifted.push({ file, actual, ceiling, excess: actual - ceiling });
      nextPins[file] = ceiling;
      continue;
    }
    const candidate = stepCeiling(actual, step);
    const next = initialize || candidate < ceiling ? candidate : ceiling;
    nextPins[file] = next;
    if (next < ceiling) {
      steppedDown.push({ file, actual, previous: ceiling, next });
    } else if (next > ceiling) {
      roundedUp.push({ file, actual, previous: ceiling, next });
    }
  }

  for (const [file, actual] of sizes.entries()) {
    if (Object.hasOwn(nextPins, file) || actual < largeFileThreshold) continue;
    const candidate = stepCeiling(actual, step);
    if (!initialize && candidate > manifest.globalMaxLines) {
      overGlobal.push({ file, actual, next: candidate });
      continue;
    }
    nextPins[file] = candidate;
    newlyLarge.push({ file, actual, next: candidate });
  }

  const sortedPins = Object.fromEntries(
    Object.entries(nextPins).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

  return {
    manifest: {
      largeFileThreshold,
      globalMaxLines: Math.max(
        largeFileThreshold,
        ...Object.values(sortedPins),
      ),
      pins: sortedPins,
    },
    steppedDown,
    roundedUp,
    removedStale,
    newlyLarge,
    overGlobal,
    drifted,
  };
}

export function formatMarkdownReport(update, previousManifest, step) {
  const {
    manifest,
    steppedDown,
    roundedUp,
    removedStale,
    newlyLarge,
    overGlobal,
    drifted,
  } = update;
  const lines = [
    `## TS file-size ratchet step-down (step=${step})`,
    '',
    `\`globalMaxLines\` ${previousManifest.globalMaxLines} → ${manifest.globalMaxLines} · pins ${Object.keys(previousManifest.pins).length} → ${Object.keys(manifest.pins).length}`,
    '',
  ];

  const table = (heading, rows, header, render) => {
    lines.push(`### ${heading} (${rows.length})`, '');
    if (rows.length === 0) {
      lines.push('_None._', '');
      return;
    }
    lines.push(`| ${header.join(' | ')} |`);
    lines.push(`| ${header.map(() => '---').join(' | ')} |`);
    for (const row of rows) lines.push(`| ${render(row).join(' | ')} |`);
    lines.push('');
  };

  table(
    'Step-downs',
    steppedDown,
    ['File', 'Actual', 'Previous', 'Next'],
    (r) => [`\`${r.file}\``, r.actual, r.previous, r.next],
  );
  if (roundedUp.length > 0) {
    table(
      'Rounded up to the step grid (one-time initialize)',
      roundedUp,
      ['File', 'Actual', 'Previous', 'Next'],
      (r) => [`\`${r.file}\``, r.actual, r.previous, r.next],
    );
  }
  table(
    'Removed stale pins',
    removedStale,
    ['File', 'Previous ceiling'],
    (r) => [`\`${r.file}\``, r.ceiling],
  );
  table(
    'Newly large files',
    newlyLarge,
    ['File', 'Actual', 'New ceiling'],
    (r) => [`\`${r.file}\``, r.actual, r.next],
  );
  if (overGlobal.length > 0) {
    table(
      'Over-global unpinned files — left unpinned, gate stays red (non-blocking)',
      overGlobal,
      ['File', 'Actual', 'Would-be ceiling'],
      (r) => [`\`${r.file}\``, r.actual, r.next],
    );
  }
  table(
    'Drifted files — over ceiling, split required (non-blocking)',
    drifted,
    ['File', 'Actual', 'Ceiling', 'Excess'],
    (r) => [`\`${r.file}\``, r.actual, r.ceiling, r.excess],
  );

  return lines.join('\n');
}

function parseArgs(argv) {
  const options = {
    step: DEFAULT_STEP,
    write: false,
    initialize: false,
    json: false,
    markdown: false,
    summaryFile: undefined,
    repoRoot: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--step') {
      const raw = argv[++i];
      // Decimal literals only: Number() would also accept 1e3, 0x32 and +50.
      if (!/^[1-9][0-9]*$/.test(raw ?? '')) {
        throw new Error(`--step requires a positive integer (got ${raw})`);
      }
      const value = Number(raw);
      // A 400-digit literal passes the regex but coerces to Infinity, which
      // would write NaN ceilings into the manifest.
      if (!Number.isSafeInteger(value)) {
        throw new Error(`--step requires a positive integer (got ${raw})`);
      }
      options.step = value;
    } else if (arg === '--summary-file') {
      const value = argv[++i];
      if (!value) throw new Error('--summary-file requires a path');
      options.summaryFile = value;
    } else if (arg === '--repo-root') {
      // The patrol runs a pre-agent staged copy of this script, so the tree
      // to measure and rewrite must be passed explicitly.
      const value = argv[++i];
      if (!value) throw new Error('--repo-root requires a path');
      options.repoRoot = value;
    } else if (arg === '--write') options.write = true;
    else if (arg === '--initialize') options.initialize = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--markdown') options.markdown = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  let invokedPath;
  try {
    invokedPath = realpathSync(process.argv[1]);
  } catch {
    invokedPath = resolve(process.argv[1]);
  }
  return pathToFileURL(invokedPath).href === import.meta.url;
}

if (isMainModule()) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const repoRoot = resolve(
    options.repoRoot ?? fileURLToPath(new URL('..', import.meta.url)),
  );

  const manifestPath = join(repoRoot, 'scripts/ts-file-size-ratchet.json');
  const manifest = loadDefaultManifest(repoRoot);
  const sizes = measureProductionFiles(repoRoot);
  const update = computeRatchetUpdate(manifest, sizes, {
    step: options.step,
    initialize: options.initialize,
  });

  const changed = JSON.stringify(manifest) !== JSON.stringify(update.manifest);
  if (options.write && changed) {
    writeFileSync(
      manifestPath,
      `${JSON.stringify(update.manifest, null, 2)}\n`,
    );
  }

  const markdown = formatMarkdownReport(update, manifest, options.step);
  if (options.summaryFile) writeFileSync(options.summaryFile, markdown);
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          step: options.step,
          initialize: options.initialize,
          changed,
          wrote: options.write && changed,
          previous: manifest,
          ...update,
        },
        null,
        2,
      ),
    );
  } else if (options.markdown) {
    console.log(markdown);
  } else {
    console.log(
      `Ratchet step-down: ${update.steppedDown.length} stepped down, ${update.removedStale.length} stale removed, ${update.newlyLarge.length} newly large, ${update.overGlobal.length} over-global, ${update.drifted.length} drifted (step=${options.step}).${options.write && changed ? ' Wrote scripts/ts-file-size-ratchet.json.' : ''}`,
    );
  }
}
