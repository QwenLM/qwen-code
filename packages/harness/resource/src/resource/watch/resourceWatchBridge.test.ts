/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  matchWatchTarget,
  ResourceWatchBridge,
  type KindRefreshPolicy,
  type WatchTarget,
} from './resourceWatchBridge.js';
import type {
  FileChangeEvent,
  FileChangeListener,
  FileWatcher,
} from '../../file-watcher/fileWatcher.js';

class StubFileWatcher implements FileWatcher {
  readonly isNoop = false;
  private readonly listeners = new Map<string, FileChangeListener>();

  watch(
    request: { path: string; recursive?: boolean },
    listener: FileChangeListener,
  ): () => void {
    this.listeners.set(request.path, listener);
    return () => this.listeners.delete(request.path);
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async emit(
    path: string,
    operation: FileChangeEvent['operation'],
  ): Promise<void> {
    for (const [watchedPath, listener] of this.listeners) {
      if (path === watchedPath || path.startsWith(watchedPath + '/')) {
        await listener({ path, operation });
      }
    }
  }
}

describe('matchWatchTarget', () => {
  const targets: WatchTarget[] = [
    { kind: 'agent', source: 'user', path: '/home/.qwen/agents/review.md' },
    { kind: 'skill', source: 'project', path: '/repo/.qwen/skills' },
  ];

  it('matches exact file targets', () => {
    expect(matchWatchTarget('/home/.qwen/agents/review.md', targets)).toEqual(
      targets[0],
    );
  });

  it('matches files under directory targets', () => {
    expect(
      matchWatchTarget('/repo/.qwen/skills/review/SKILL.md', targets),
    ).toEqual(targets[1]);
  });
});

describe('refresh policies', () => {
  function makeBridge(policies: KindRefreshPolicy[]) {
    const fileWatcher = new StubFileWatcher();
    const bridge = new ResourceWatchBridge({
      targets: [
        { kind: 'skill', source: 'project', path: '/repo/.qwen/skills' },
      ],
      fileWatcher,
      refreshPolicies: policies,
    });
    return { bridge, fileWatcher };
  }

  it('ignores kinds without a refresh policy', async () => {
    const { bridge, fileWatcher } = makeBridge([]);
    await bridge.start();

    await fileWatcher.emit('/repo/.qwen/skills/a/SKILL.md', 'change');

    await bridge.stop();
  });
});
