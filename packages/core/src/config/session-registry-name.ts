/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  resolveSessionName,
  sanitizeSessionName,
} from '../services/session-registry.js';
import type { TitleSource } from '../services/chatRecordingService.js';
import { manualSessionDisplayName } from '../services/session-title-sidecar.js';

/** The desired handle, including one whose last write to HOME failed. */
export class SessionRegistryName {
  private name?: string;
  private source?: TitleSource;
  private revision = 0;

  constructor(private readonly publish: (name: string) => void) {}

  get patch(): { name?: string } {
    return this.name ? { name: this.name } : {};
  }

  reset(title?: Promise<string | undefined>): void {
    this.name = undefined;
    this.source = undefined;
    this.observe(title);
  }

  rename(displayName: string, source: TitleSource = 'manual'): void {
    const name = sanitizeSessionName(displayName);
    if (!name) return;
    this.revision++;
    this.name = name;
    this.source = source;
    this.publish(name);
  }

  switchSession(
    cwd: string,
    sessionId: string,
    projectDir?: string,
  ): { name?: string } {
    this.observe(
      projectDir
        ? manualSessionDisplayName(path.join(projectDir, 'chats'), sessionId)
        : undefined,
    );
    // A rename belongs to one conversation. Leave a plain directory handle
    // stable when switching between otherwise unnamed sessions.
    if (!this.source) return {};
    this.source = undefined;
    this.name = resolveSessionName({ cwd, sessionId });
    return this.patch;
  }

  move(cwd: string, sessionId: string, projectDir: string): string {
    // The sidecar can lag behind a live rename after a failed write.
    this.observe(
      this.source === 'manual'
        ? undefined
        : manualSessionDisplayName(path.join(projectDir, 'chats'), sessionId),
    );
    // An explicit /rename --auto is live only. Restored handles must be manual.
    if (this.source === 'auto') this.source = undefined;
    this.name = resolveSessionName({
      cwd,
      sessionId,
      name: this.source === 'manual' ? this.name : undefined,
    });
    return this.name;
  }

  // Never put project I/O on the HOME write queue. A later rename, move,
  // session switch or teardown invalidates even a read of the same session.
  private observe(title?: Promise<string | undefined>): void {
    const revision = ++this.revision;
    if (!title) return;
    const timeout = new AbortController();
    void Promise.race([
      title,
      delay(5000, undefined, { signal: timeout.signal, ref: false }),
    ]).then(
      (name) => {
        timeout.abort();
        if (revision !== this.revision || !name) return;
        if (this.source === 'manual' && this.name === name) return;
        this.rename(name);
      },
      () => timeout.abort(),
    );
  }
}
