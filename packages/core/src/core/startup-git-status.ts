/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import {
  awaitStartupGitStatusProbe,
  type ClientGitStatusState,
  type GitStatusConfigLike,
  type StartupGitStatusProbe,
} from '../utils/git-status-cache.js';
import { insertStartupGitStatusIntoHistory } from './environmentContext.js';

export interface StartupGitStatusChatLike {
  updateStartupPrelude: (updater: (history: Content[]) => Content[]) => void;
}

interface PendingStartupGitStatus {
  readonly chat: StartupGitStatusChatLike;
  readonly probe: StartupGitStatusProbe;
  readonly hasStartupPrelude: boolean;
}

/**
 * Coordinates non-blocking startup git-status probing for `LlmClient`.
 *
 * `startChat()` kicks off the git probe immediately so it overlaps with
 * registry warmup, hook execution, and replay building, without blocking
 * session open/load when the subprocess is still running. Before the first
 * model turn (or a prelude refresh), the resolved snapshot is spliced into the
 * canonical startup-prelude slot so KV-cache prefix order is unchanged.
 */
export class StartupGitStatusCoordinator {
  private pending: PendingStartupGitStatus | undefined;
  private deferredProbes = new WeakSet<StartupGitStatusProbe>();

  constructor(private readonly gitStatusState: ClientGitStatusState) {}

  begin(config: GitStatusConfigLike): StartupGitStatusProbe {
    this.pending = undefined;
    return this.gitStatusState.startProbe(config);
  }

  takeImmediate(probe: StartupGitStatusProbe): string | null {
    if (probe.settled) {
      return probe.value;
    }
    this.deferredProbes.add(probe);
    return null;
  }

  invalidate(): void {
    this.gitStatusState.invalidate();
    this.pending = undefined;
  }

  bindChat(
    chat: StartupGitStatusChatLike,
    probe: StartupGitStatusProbe,
    hasStartupPrelude: boolean,
  ): void {
    if (
      !this.deferredProbes.has(probe) ||
      probe.generation !== this.gitStatusState.getGeneration()
    ) {
      return;
    }
    this.deferredProbes.delete(probe);
    const pending: PendingStartupGitStatus = { chat, probe, hasStartupPrelude };
    this.pending = pending;
    if (probe.settled) {
      this.commitSettled(pending, probe.value);
    }
  }

  applyIfSettled(chat: StartupGitStatusChatLike | undefined): void {
    const pending = this.pending;
    if (!pending) return;
    if (
      pending.chat !== chat ||
      pending.probe.generation !== this.gitStatusState.getGeneration()
    ) {
      this.pending = undefined;
      return;
    }
    if (pending.probe.settled) {
      this.commitSettled(pending, pending.probe.value);
    }
  }

  async ensureApplied(
    chat: StartupGitStatusChatLike | undefined,
    signal?: AbortSignal,
    options?: { maxWaitMs?: number },
  ): Promise<void> {
    const pending = this.pending;
    if (!pending) return;
    if (
      pending.chat !== chat ||
      pending.probe.generation !== this.gitStatusState.getGeneration()
    ) {
      this.pending = undefined;
      return;
    }
    const ms = options?.maxWaitMs;
    if (ms === undefined) {
      const r = await awaitStartupGitStatusProbe(pending.probe, signal);
      if (r.status !== 'aborted') this.commitSettled(pending, r.value);
      return;
    }
    if (ms <= 0) return this.applyIfSettled(chat);
    if (pending.probe.settled)
      return this.commitSettled(pending, pending.probe.value);
    if (signal?.aborted) return;
    const ac = new AbortController();
    const stop = () => ac.abort();
    signal?.addEventListener('abort', stop, { once: true });
    const t = setTimeout(stop, ms);
    t.unref?.();
    await awaitStartupGitStatusProbe(pending.probe, ac.signal)
      .then(
        (r) => r.status === 'settled' && this.commitSettled(pending, r.value),
      )
      .finally(
        () => (clearTimeout(t), signal?.removeEventListener('abort', stop)),
      );
  }

  async resolveForRefresh(
    chat: StartupGitStatusChatLike | undefined,
    fallbackSync: () => string | null,
  ): Promise<string | null> {
    const pending = this.pending;
    if (
      pending &&
      pending.chat === chat &&
      pending.probe.generation === this.gitStatusState.getGeneration()
    ) {
      const value = await pending.probe.promise;
      if (this.pending === pending) {
        this.pending = undefined;
      }
      if (pending.probe.generation === this.gitStatusState.getGeneration()) {
        return value;
      }
    }
    return fallbackSync();
  }

  private commitSettled(
    pending: PendingStartupGitStatus,
    gitStatus: string | null,
  ): void {
    if (
      this.pending !== pending ||
      pending.probe.generation !== this.gitStatusState.getGeneration()
    ) {
      return;
    }
    this.pending = undefined;
    if (!gitStatus) {
      return;
    }
    pending.chat.updateStartupPrelude((currentHistory) =>
      insertStartupGitStatusIntoHistory(currentHistory, gitStatus, {
        hasStartupPrelude: pending.hasStartupPrelude,
      }),
    );
  }
}
