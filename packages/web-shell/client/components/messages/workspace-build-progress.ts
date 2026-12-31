/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionShellTaskRuntime } from '@qwen-code/sdk/daemon';

export const buildTailBytes = 64 * 1024;

export function isWorkspaceBuild(command: string) {
  return /^(?:npm run build|(?:corepack )?pnpm (?:-r |--recursive )?(?:run )?build)$/.test(
    command.trim(),
  );
}

export function workspaceBuildProgress() {
  const started = new Set<string>();
  const done = new Set<string>();
  let total = 0;
  let offset = 0;
  let anchor = new Uint8Array();
  let previousSize = 0;
  let invalid = false;

  return (runtime: DaemonSessionShellTaskRuntime) => {
    const {
      outputTail: tail,
      outputBytes: size,
      outputTailTruncated,
    } = runtime;
    if (
      invalid ||
      !tail ||
      !size ||
      runtime.outputError ||
      runtime.outputRedirectedTarget
    )
      return;
    const start = Math.max(0, size - buildTailBytes);
    if (tail.includes('\uFFFD')) return;
    const bytes = new TextEncoder().encode(tail);
    const trimmed = size - start - bytes.length;
    if (trimmed < 0 || trimmed > 2) return;
    invalid = true;
    if (!!start !== !!outputTailTruncated || start > offset) return;
    // The daemon trims trailing spaces as well as newlines. Re-read the
    // last line until a newline confirms it; never commit a partial event.
    const from = offset - start;
    if (
      size < previousSize ||
      from < anchor.length ||
      anchor.some((byte, i) => bytes[from - anchor.length + i] !== byte)
    )
      return;
    const suffix = new TextDecoder().decode(bytes.subarray(from));
    const lines = suffix.split(/\r?\n/);
    const pending = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith('Scope:')) {
        const scope = /^Scope: (\d+) of (\d+) workspace projects$/.exec(line);
        if (
          !scope ||
          total ||
          !Number.isSafeInteger(+scope[2]) ||
          +scope[1] > +scope[2] ||
          !+scope[1]
        )
          return;
        total = +scope[1];
        continue;
      }
      const event = /^([\w@./-]+) build(\$ .+|: Done|: Failed)$/.exec(line);
      if (!event) continue;
      const [, path, action] = event;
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
    const end = bytes.lastIndexOf(10) + 1;
    previousSize = size;
    offset = start + end;
    anchor = bytes.slice(Math.max(0, end - 128), end);
    invalid = false;
    if (
      !started.size ||
      pending.startsWith('Scope:') ||
      pending.endsWith(' build: Failed')
    )
      return;
    return { done: done.size, total };
  };
}
