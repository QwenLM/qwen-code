/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  buildTailBytes,
  isWorkspaceBuild,
  workspaceBuildProgress,
} from './workspace-build-progress';

const scope = 'Scope: 42 of 44 workspace projects\n';
const start = 'packages/foo build$ tsc\n';
const done = 'packages/foo build: Done\n';
const log = scope + start + done;
function snapshot(text: string, nextLine = true) {
  const bytes = new TextEncoder().encode(
    text + (nextLine ? 'more output' : ''),
  );
  return {
    outputBytes: bytes.length,
    outputTail: new TextDecoder()
      .decode(bytes.slice(-buildTailBytes))
      .trimEnd(),
    outputTailTruncated: bytes.length > buildTailBytes,
  };
}

it('recognizes direct and wrapped builds but not chained commands', () => {
  for (const command of [
    'npm run build',
    'pnpm -r build',
    'corepack pnpm --recursive run build',
  ])
    expect(isWorkspaceBuild(command)).toBe(true);
  for (const command of [
    'npm test',
    'npm run build && npm test',
    'echo pnpm -r build',
  ])
    expect(isWorkspaceBuild(command)).toBe(false);
});

it('advances on complete lines only and deduplicates events and repeated snapshots', () => {
  const parse = workspaceBuildProgress();
  const prefix = '> demo\r\n编译\r\n' + scope + start + start;
  expect(parse(snapshot(prefix + done.slice(0, -2)))).toEqual({
    done: 0,
    total: 42,
  });
  const one = prefix + done + done;
  expect(parse(snapshot(one))).toEqual({ done: 1, total: 42 });
  expect(parse(snapshot(one))).toEqual({ done: 1, total: 42 });
  expect(
    parse(
      snapshot(one + 'packages/bar build$ tsc\npackages/bar build: Done\n'),
    ),
  ).toEqual({ done: 2, total: 42 });
});

it('handles every split including spaces removed by the runtime', () => {
  const parse = workspaceBuildProgress();
  for (let i = 1; i < log.length; i++) {
    expect(parse(snapshot(log.slice(0, i), false))?.done ?? 0).toBe(0);
  }
  expect(parse(snapshot(log))).toEqual({ done: 1, total: 42 });
});

it('never counts a trimmed Done prefix followed by more text', () => {
  const parse = workspaceBuildProgress();
  const partial = log.trimEnd() + ' ';
  expect(parse(snapshot(partial, false))?.done).toBe(0);
  expect(parse(snapshot(partial + 'testing\n'))?.done).toBe(0);
  expect(parse(snapshot(partial + 'testing\n' + done))?.done).toBe(1);
});

it('only accepts a rolling tail after a continuous prefix and verified overlap', () => {
  const parse = workspaceBuildProgress();
  const first = 'a'.repeat(40000) + '\n' + scope + start;
  const next = first + 'b'.repeat(40000) + '\n' + done;
  expect(workspaceBuildProgress()(snapshot(next))).toBeUndefined();
  expect(parse(snapshot(first))).toEqual({ done: 0, total: 42 });
  expect(parse(snapshot(next))).toEqual({ done: 1, total: 42 });
  expect(
    parse(snapshot(next + 'c'.repeat(buildTailBytes) + '\n' + log)),
  ).toBeUndefined();
});

it('rejects lost, replaced, misaligned and partial output', () => {
  for (const bad of [
    snapshot(scope),
    snapshot(log.replace('foo', 'bar')),
    { ...snapshot(log), outputBytes: 999 },
    { ...snapshot(log), outputTailTruncated: true },
    { ...snapshot(log), outputError: 'read failed' },
    { ...snapshot(log), outputRedirectedTarget: 'elsewhere' },
  ]) {
    const parse = workspaceBuildProgress();
    expect(parse(snapshot(log))).toEqual({ done: 1, total: 42 });
    expect(parse(bad)).toBeUndefined();
  }
});

it.each([
  start + done,
  scope + done,
  log + scope,
  log + start,
  log + 'packages/foo build: Failed\n',
  log.replace('42', '45'),
  log.replace('42', '0'),
  log.replace('42', '1') + 'packages/bar build$ tsc\n',
])('does not infer progress for ambiguous log %#', (text) => {
  expect(workspaceBuildProgress()(snapshot(text))).toBeUndefined();
});
