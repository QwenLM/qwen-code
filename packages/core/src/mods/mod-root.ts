/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModBudget, ModFrame, ModInvocation } from './dispatch.js';
import type { ModSessionFacts } from './types.js';

interface Waiting<T = unknown> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

/** One dispatch the host asked for, with everything that ends with it. */
export class ModRoot {
  ended = false;
  // Whether `$.command.register` is open: during `session.start` of the load.
  starting = false;
  native: number | undefined;
  reportedNative: number | undefined;
  reportedPhase: number;
  activityRevision = 0;
  checks = 0;
  lastCheck = 0;
  logChars = 0;
  operations = 0;
  readonly notifications = new Set<Promise<unknown>>();
  readonly guestNotifications = new Set<Promise<unknown>>();
  readonly hostOperations = new Map<
    number,
    Waiting & { parent?: ModInvocation; frames: ModFrame[] }
  >();
  // $.turn.abort calls waiting for the host, which owns the running turn.
  readonly turnAborts = new Map<number, Waiting<void>>();
  // $.prompt.submit calls waiting for the host to queue what they submitted.
  readonly promptQueues = new Map<number, Waiting<string | undefined>>();
  // $.env.get and $.settings.read calls waiting for the host's answer.
  readonly hostReads = new Map<number, Waiting>();
  // $.model.complete calls the host is running, by host operation id.
  readonly modelOperations = new Map<
    number,
    Waiting & { parent?: ModInvocation; cancellation: Int32Array }
  >();
  // The AbortController behind each running call's `options.signal`, by the
  // caller's invocation and the token its guest gave the call.
  readonly modelSignals = new Map<string, AbortController>();
  // $.store calls the host is answering, by id.
  readonly storeCalls = new Map<number, Waiting & { parent?: ModInvocation }>();

  constructor(
    readonly id: number,
    public phase: number,
    readonly budget: ModBudget,
    readonly facts: ModSessionFacts | undefined,
    readonly debugLogEnabled: boolean,
    // For a tool call: whether this is one, and the built-in tool it names.
    readonly isTool: boolean,
    readonly builtinTool: string | undefined,
  ) {
    this.reportedPhase = phase;
  }

  /** Fails whatever still waits on the host. */
  end(): void {
    const tables = [
      this.hostOperations,
      this.modelOperations,
      this.turnAborts,
      this.promptQueues,
      this.storeCalls,
      this.hostReads,
    ];
    for (const table of tables) {
      for (const { reject } of table.values())
        reject(new Error('Mod root dispatch has ended.'));
      table.clear();
    }
    this.modelSignals.clear();
    this.ended = true;
  }
}
