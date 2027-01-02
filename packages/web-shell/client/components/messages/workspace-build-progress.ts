/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionShellTaskRuntime } from '@qwen-code/sdk/daemon';
import { SHELL_LARGE_TAIL_BYTES } from '../tasks/task-runtime-format';

export const buildTailBytes = SHELL_LARGE_TAIL_BYTES;

type BuildEvent = { path: string; action: 'start' | 'done' | 'failed' };

function parseBuildEvent(line: string): BuildEvent | undefined {
  if (line.includes('\r') || line.includes('\u2028') || line.includes('\u2029'))
    return;
  const firstColon = line.indexOf(':');
  for (
    let at = line.indexOf(' build');
    at >= 0;
    at = line.indexOf(' build', at + 1)
  ) {
    if (!at) continue;
    if (firstColon >= 0 && firstColon < at) return;
    const actionAt = at + 6;
    if (line.length === actionAt + 6 && line.startsWith(': Done', actionAt))
      return { path: line.slice(0, at), action: 'done' };
    if (line.length === actionAt + 8 && line.startsWith(': Failed', actionAt))
      return { path: line.slice(0, at), action: 'failed' };
    if (line.length > actionAt + 2 && line.startsWith('$ ', actionAt))
      return { path: line.slice(0, at), action: 'start' };
  }
}

export function stripCommandWrappers(command: string) {
  let core = command.trim().replace(/^cd[ \t]+[\w./-]+[ \t]*&&[ \t]*/, '');
  for (;;) {
    const next = core.replace(
      /^(?:[A-Za-z_]\w*=[\w./:-]+[ \t]+|timeout[ \t]+\d+[smhd]?[ \t]+)/,
      '',
    );
    if (next === core) break;
    core = next;
  }
  return core;
}

export function isWorkspaceBuild(command: string) {
  const core = stripCommandWrappers(command);
  return (
    !/[;&|\r\n]/.test(core) &&
    /^(?:npm run build|(?:corepack )?pnpm (?:-r |--recursive )?(?:--filter(?:=| )[^\s;&|]+ )?(?:run )?build)(?: [^\s;&|]+)*$/.test(
      core,
    )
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
  let invalid = false;

  const validEvent = ({ path, action }: BuildEvent) => {
    if (action === 'done') return started.has(path);
    return (
      action === 'start' &&
      !done.has(path) &&
      (started.has(path) || started.size < (total || installedProjects))
    );
  };

  const current = () => {
    if (pending.startsWith('Scope:')) return;
    const last = parseBuildEvent(pending);
    if (last && !validEvent(last)) return;
    // The runtime trims the final newline. Project the last event without
    // committing it until another line confirms the boundary.
    let count = started.size;
    let built = done.size;
    if (last?.action === 'start' && !started.has(last.path)) count++;
    if (last?.action === 'done' && !done.has(last.path)) built++;
    if (count) return { done: built, total: count };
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
    let droppedBytes = 0;
    if (!tail) {
      if (outputTailTruncated) {
        invalid = true;
        return;
      }
    } else {
      const start = Math.max(0, size - buildTailBytes);
      const confirmedBytes = utf8Length(confirmed);
      const minOverlapBytes = Math.min(128, confirmedBytes);
      if (start >= previousSize || previousSize - start < minOverlapBytes) {
        invalid = true;
        return;
      }
      if (next === tail) {
        previousSize = Math.max(previousSize, size);
        lastReportedSize = size;
        return current();
      }
      if (confirmed) {
        // The runtime strips control characters and trims trailing whitespace,
        // so align windows by content. Try matching prefixes from longest to
        // shortest because repeated lines can invent a longer overlap.
        const { pi, length } = matchPrefix(confirmed, next);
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
        droppedBytes = confirmedBytes - prefixBytes[overlap]!;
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
      const event = parseBuildEvent(line);
      if (!event) continue;
      const { path, action } = event;
      // A rootless workspace that selects every project prints "Scope: all N"
      // for the build itself. Single-project selections use the plain "$ cmd"
      // reporter, so per-package events can only follow all-selected output.
      if (!total && installedProjects) {
        total = installedProjects;
        projects = installedProjects;
      }
      if (!validEvent(event)) return;
      if (action === 'done') {
        done.add(path);
      } else {
        started.add(path);
      }
    }
    const end = suffix.lastIndexOf('\n') + 1;
    if (outputTailTruncated) {
      // The byte count can lag the tail read. Both ends of the window give
      // lower bounds on growth. Leading whitespace may have been trimmed
      // from the last sample, so it cannot prove that new bytes arrived.
      const appended = next.slice(parseStart + pending.length).trimStart();
      previousSize = Math.max(
        size,
        previousSize + utf8Length(appended),
        Math.max(buildTailBytes, previousSize) + droppedBytes,
      );
    } else {
      previousSize = Math.max(size, utf8Length(next));
    }
    lastReportedSize = size;
    tail = next;
    confirmed = next.slice(0, parseStart + end);
    pending = next.slice(parseStart + end);
    invalid = false;
    return current();
  };
}
