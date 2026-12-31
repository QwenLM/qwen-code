/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionShellTaskRuntime } from '@qwen-code/sdk/daemon';
import { SHELL_LARGE_TAIL_BYTES } from '../tasks/task-runtime-format';

export const buildTailBytes = SHELL_LARGE_TAIL_BYTES;

export function isWorkspaceBuild(command: string) {
  return /^(?:npm run build|(?:corepack )?pnpm (?:-r |--recursive )?(?:run )?build)$/.test(
    command.trim(),
  );
}

function matchPrefix(confirmed: string, next: string) {
  const n = next.length;
  const pi = new Int32Array(n);
  for (let i = 1, k = 0; i < n; i++) {
    const ch = next.charCodeAt(i);
    while (k > 0 && next.charCodeAt(k) !== ch) k = pi[k - 1]!;
    if (next.charCodeAt(k) === ch) k++;
    pi[i] = k;
  }
  let k = 0;
  for (let i = 0; i < confirmed.length; i++) {
    const ch = confirmed.charCodeAt(i);
    while (k > 0 && next.charCodeAt(k) !== ch) k = pi[k - 1]!;
    if (next.charCodeAt(k) === ch) k++;
    if (k === n) {
      if (i === confirmed.length - 1) return { pi, length: n };
      k = pi[k - 1]!;
    }
  }
  return { pi, length: k };
}

function utf8Length(text: string) {
  return new TextEncoder().encode(text).length;
}

function utf8PrefixLengths(text: string): Uint32Array {
  const out = new Uint32Array(text.length + 1);
  let total = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    const units = code > 0xffff ? 2 : 1;
    total += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    out[i + units] = total;
    if (units === 2) out[i + 1] = total;
    i += units;
  }
  return out;
}

export function workspaceBuildProgress() {
  const started = new Set<string>();
  const done = new Set<string>();
  let total = 0;
  let projects = 0;
  let installedProjects = 0;
  let confirmed = '';
  let pending = '';
  let tail = '';
  let previousSize = 0;
  let lastReportedSize = 0;
  let endSlack = 0;
  let tailInvisible = 0;
  let invalid = false;

  const current = () => {
    if (
      !started.size ||
      pending.startsWith('Scope:') ||
      pending.endsWith(' build: Failed')
    )
      return;
    const last = /^([\w@./-]+) build: Done$/.exec(pending);
    return {
      done:
        done.size +
        (last && started.has(last[1]) && !done.has(last[1]) ? 1 : 0),
      total,
    };
  };

  return (runtime: DaemonSessionShellTaskRuntime) => {
    const {
      outputTail: next,
      outputBytes: size,
      outputTailTruncated,
      outputError,
      outputRedirectedTarget,
    } = runtime;
    if (invalid || !next || !size || outputError || outputRedirectedTarget)
      return;
    if (next.includes('\uFFFD')) return;
    if (
      size < lastReportedSize ||
      !!outputTailTruncated !== size > buildTailBytes ||
      (outputTailTruncated && utf8Length(next) > buildTailBytes) ||
      (tail && size === lastReportedSize && next !== tail)
    )
      return;

    let parseStart = 0;
    let rawSlide = 0;
    let droppedBytes = 0;
    if (!tail) {
      if (outputTailTruncated) {
        invalid = true;
        return;
      }
    } else {
      const previousStart = Math.max(0, previousSize - buildTailBytes);
      const start = Math.max(0, size - buildTailBytes);
      if (start >= previousSize + endSlack) {
        invalid = true;
        return;
      }
      if (next === tail) {
        previousSize = Math.max(previousSize, size);
        lastReportedSize = size;
        return current();
      }
      rawSlide = start - previousStart;
      if (confirmed) {
        // The runtime strips control characters and trims trailing whitespace,
        // so align windows by content. Try matching prefixes from longest to
        // shortest because repeated lines can invent a longer overlap.
        const { pi, length } = matchPrefix(confirmed, next);
        const minOverlapBytes = Math.min(128, utf8Length(confirmed));
        const prefixBytes = utf8PrefixLengths(next);
        let overlap = -1;
        for (let o = length; o > 0; o = pi[o - 1]!) {
          if (prefixBytes[o]! < minOverlapBytes) break;
          if (o < next.length && next.startsWith(pending, o)) {
            overlap = o;
            break;
          }
        }
        if (overlap < 0) {
          invalid = true;
          return;
        }
        droppedBytes = utf8Length(confirmed) - prefixBytes[overlap]!;
        parseStart = overlap;
      } else if (outputTailTruncated || !next.startsWith(pending)) {
        invalid = true;
        return;
      }
    }

    invalid = true;
    const suffix = next.slice(parseStart);
    const lines = suffix.split(/\r?\n/);
    lines.pop();
    for (const line of lines) {
      if (line.startsWith('Scope:')) {
        const scope = /^Scope: (\d+) of (\d+) workspace projects$/.exec(line);
        if (scope) {
          if (
            total ||
            !Number.isSafeInteger(+scope[2]) ||
            +scope[1] > +scope[2] ||
            !+scope[1] ||
            (installedProjects && installedProjects !== +scope[2])
          )
            return;
          total = +scope[1];
          projects = +scope[2];
          continue;
        }
        // A fresh workspace runs an implicit install before building, which
        // prints its own scope. Accept it only when its workspace count agrees
        // with the build scope.
        const installed = /^Scope: all (\d+) workspace projects$/.exec(line);
        if (installed) {
          if (
            !Number.isSafeInteger(+installed[1]) ||
            !+installed[1] ||
            (projects && projects !== +installed[1]) ||
            (installedProjects && installedProjects !== +installed[1])
          )
            return;
          installedProjects = +installed[1];
          continue;
        }
        return;
      }
      const event = /^([\w@./-]+) build(\$ .+|: Done|: Failed)$/.exec(line);
      if (!event) continue;
      const [, path, action] = event;
      // A rootless workspace that selects every project prints "Scope: all N"
      // for the build itself. Single-project selections use the plain "$ cmd"
      // reporter, so per-package events can only follow all-selected output.
      if (!total && installedProjects) {
        total = installedProjects;
        projects = installedProjects;
      }
      if (!total || action === ': Failed') return;
      if (action === ': Done') {
        if (!started.has(path)) return;
        done.add(path);
      } else {
        if (done.has(path) || (!started.has(path) && started.size === total))
          return;
        started.add(path);
      }
    }
    const end = suffix.lastIndexOf('\n') + 1;
    // The daemon snapshots outputBytes before reading the tail, so a noisy
    // build can leave the byte count slightly behind. Correct the window end
    // using the bytes that actually slid out of the text window. Stripped
    // characters can hide part of that lag, so carry a bounded end slack.
    const visibleBytes = utf8Length(next);
    const invisible = outputTailTruncated
      ? Math.max(0, buildTailBytes - visibleBytes)
      : Math.max(0, size - visibleBytes);
    const delta = droppedBytes - rawSlide;
    if (!tail) {
      previousSize = Math.max(size, visibleBytes);
      endSlack = invisible;
    } else if (outputTailTruncated) {
      previousSize = size + Math.max(0, delta);
      const bound = tailInvisible + endSlack;
      // A negative delta caps the unseen lag at bound + delta.
      endSlack = delta > 0 ? bound : Math.max(0, bound + delta);
    } else {
      previousSize = Math.max(size, visibleBytes);
      endSlack = invisible;
    }
    tailInvisible = invisible;
    lastReportedSize = size;
    tail = next;
    confirmed = next.slice(0, parseStart + end);
    pending = next.slice(parseStart + end);
    invalid = false;
    return current();
  };
}
