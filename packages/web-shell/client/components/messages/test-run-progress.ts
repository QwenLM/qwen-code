/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionShellTaskRuntime } from '@qwen-code/sdk/daemon';
import { stripCommandWrappers } from './workspace-build-progress';

type PlaywrightState = {
  total: number;
  failed: number;
  failedReported: boolean;
  seen: Set<number>;
  titles: Set<string>;
  line: boolean;
};

export function testRunProgress(command: string) {
  const core = stripCommandWrappers(command);
  if (/[;&|\r\n`$]/.test(core)) return;
  const runner =
    /^(?:(?:npx|(?:corepack[ \t]+)?(?:pnpm(?:[ \t]+exec)?|yarn))[ \t]+)?(vitest run|playwright test)(?:[ \t]|$)/.exec(
      core,
    )?.[1];
  if (!runner || /[ \t](?:--watch|--ui|--list|--debug)(?:[ =]|$)/.test(core))
    return;
  const playwright: PlaywrightState | undefined =
    runner === 'playwright test'
      ? {
          total: 0,
          failed: 0,
          failedReported: false,
          seen: new Set(),
          titles: new Set(),
          line: false,
        }
      : undefined;
  return ({
    outputTail,
    outputError,
    outputRedirectedTarget,
  }: DaemonSessionShellTaskRuntime) => {
    if (
      !outputTail ||
      outputError ||
      outputRedirectedTarget ||
      outputTail.includes('\uFFFD')
    )
      return;
    // The daemon removes ESC but leaves the color parameters in the tail.
    const lines = outputTail.replace(/\[[\d;]*m/g, '').split(/[\r\n]+/);
    if (!playwright) return vitestProgress(lines);
    return playwrightProgress(lines, playwright);
  };
}

function vitestProgress(lines: string[]) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (/^RUN\s+v\d/.test(line)) return;
    if (!/^Tests\s+\d/.test(line)) continue;
    const summary = /^Tests\s+(\d.*) \((\d+)\)$/.exec(line);
    if (!summary) return;
    const total = Number(summary[2]);
    if (!total || !Number.isSafeInteger(total)) return;
    const seen = new Set<string>();
    let done = 0;
    let failed = 0;
    for (const part of summary[1]!.split(' | ')) {
      const result = /^(\d+) (passed|failed|skipped|todo)$/.exec(part);
      if (!result || seen.has(result[2]!)) return;
      seen.add(result[2]!);
      done += Number(result[1]);
      if (result[2] === 'failed') failed = Number(result[1]);
    }
    if (done <= total) return { done, total, failed };
    return;
  }
}

function playwrightProgress(lines: string[], state: PlaywrightState) {
  let total = state.total;
  let failed = state.failed;
  let position = 0;
  let cursorStep = false;
  let sampleHeader = false;
  let sampleFailed: number | undefined;
  const sampleRows = new Set<number>();
  const sampleTitles = new Set<string>();
  for (const line of lines) {
    const header = /^Running (\d+) tests? using \d+ workers?$/.exec(line);
    if (header) {
      const count = Number(header[1]);
      if (
        sampleHeader ||
        !count ||
        !Number.isSafeInteger(count) ||
        (total && total !== count)
      ) {
        return;
      }
      sampleHeader = true;
      total = count;
      state.total = count;
      continue;
    }
    if (!total) continue;
    const failures = /^ {2}(\d+) failed$/.exec(line);
    if (failures) {
      const count = Number(failures[1]);
      if (sampleFailed !== undefined && sampleFailed !== count) return;
      sampleFailed = count;
      continue;
    }
    const step = /^(\[1A\[2K)?\[(\d+)\/(\d+)\] .+ › /.exec(line);
    if (step) {
      if (retrySuffix(line)) return;
      const current = Number(step[2]);
      if (
        !current ||
        current > total ||
        total !== Number(step[3]) ||
        state.seen.size ||
        sampleRows.size
      ) {
        return;
      }
      cursorStep = cursorStep || !!step[1];
      position = current;
      continue;
    }
    const result = /^\s*([✓✘-])\s+(\d+) .+ › .+/.exec(line);
    if (!result) continue;
    const index = Number(result[2]);
    if (
      state.line ||
      position ||
      !index ||
      index > total ||
      sampleRows.has(index)
    ) {
      return;
    }
    if (!completeRetrySuffix(line) && retrySuffix(line)) return;
    const retry = completeRetrySuffix(line);
    if (result[1] !== '-' && !/\([\d.]+(?:ms|s|m|h)\)$/.test(line)) return;
    const title = resultTitle(line);
    if (retry) {
      const base = title.replace(/ \(retry #\d+\)$/, '');
      if (state.titles.has(base) || sampleTitles.has(base)) return;
    }
    sampleRows.add(index);
    sampleTitles.add(title);
  }
  if (!total) return;
  if (position) {
    if (cursorStep) state.line = true;
    return { done: position, total, current: true };
  }
  const unionSize =
    state.seen.size +
    [...sampleRows].filter((index) => !state.seen.has(index)).length;
  if (sampleFailed !== undefined) {
    if (
      (state.failedReported && state.failed !== sampleFailed) ||
      sampleFailed > unionSize
    ) {
      return;
    }
  }
  if (!unionSize) return;
  for (const index of sampleRows) state.seen.add(index);
  for (const title of sampleTitles) state.titles.add(title);
  if (sampleFailed !== undefined) {
    failed = sampleFailed;
    state.failed = failed;
    state.failedReported = true;
  }
  return { done: state.seen.size, total, failed };
}

function completeRetrySuffix(line: string) {
  return / \(retry #\d+\)(?: \([\d.]+(?:ms|s|m|h)\))?$/.test(line);
}

function retrySuffix(line: string) {
  return completeRetrySuffix(line) || / \(retry(?: ?#?\d*)?$/.test(line);
}

function resultTitle(line: string) {
  return line
    .replace(/ \([\d.]+(?:ms|s|m|h)\)$/, '')
    .replace(/^\s*[✓✘-]\s+\d+ /, '');
}
