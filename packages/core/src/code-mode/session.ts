/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Socket } from 'node:net';
import { raceWithAbort } from '../utils/race-with-abort.js';

type Host = ChildProcessWithoutNullStreams;

export class CodeModeSession {
  // Set on first chat initialization, then cleared when the resume notice is sent.
  resumeNoticePending?: boolean;
  bindingNames = '';
  private compacted = false;
  private child?: Host;
  private queue = Promise.resolve();
  private disposed = false;

  run<T>(
    signal: AbortSignal,
    spawn: () => Host,
    execute: (child: Host) => Promise<T>,
  ): Promise<T> {
    return this.enqueue(signal, async () => {
      if (
        this.child &&
        (this.child.exitCode !== null || this.child.signalCode !== null)
      ) {
        this.child = undefined;
        throw new Error(
          'The Code Mode host exited. Session bindings were lost; retry in a fresh runtime.',
        );
      }
      if (!this.child) {
        this.bindingNames = '';
        this.compacted = false;
      }
      const child = (this.child ??= spawn());
      child.ref();
      for (const pipe of child.stdio) if (pipe instanceof Socket) pipe.ref();
      try {
        return await execute(child);
      } finally {
        if (
          child.killed ||
          child.exitCode !== null ||
          child.signalCode !== null
        ) {
          this.child = undefined;
        } else {
          // An idle kernel must not keep a headless CLI process alive.
          child.unref();
          for (const pipe of child.stdio)
            if (pipe instanceof Socket) pipe.unref();
        }
      }
    });
  }

  markCompacted(): void {
    this.compacted = !!this.child;
  }

  getCompactedBindingNames(pendingCompaction = false): string {
    const host = this.child;
    return host &&
      (this.compacted || pendingCompaction) &&
      !host.killed &&
      host.exitCode === null &&
      host.signalCode === null
      ? this.bindingNames
      : '';
  }

  reset(signal: AbortSignal): Promise<void> {
    return this.enqueue(signal, () => this.stopHost());
  }

  private enqueue<T>(
    signal: AbortSignal,
    work: () => T | Promise<T>,
  ): Promise<T> {
    const result = this.queue.then(() => {
      signal.throwIfAborted();
      if (this.disposed) throw new Error('The Code Mode session has ended.');
      return work();
    });
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return raceWithAbort(signal, () => result);
  }

  dispose(): void {
    this.disposed = true;
    this.stopHost();
  }

  private stopHost(): void {
    this.compacted = false;
    this.bindingNames = '';
    this.child?.kill('SIGKILL');
    this.child = undefined;
  }
}
