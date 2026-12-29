/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FSWatcher } from 'chokidar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import {
  acquireSharedSkillWatcher,
  getSharedSkillWatcherCountForTesting,
} from '@qwen-code/qwen-code-core/skills/shared-skill-watcher.js';
import { SkillManager } from '@qwen-code/qwen-code-core/skills/skill-manager.js';
import { AcpWorkspaceSessionCache } from './workspace-session-cache.js';

function createFakeWatcher() {
  return Object.assign(new EventEmitter(), {
    close: vi.fn().mockResolvedValue(undefined),
  }) as unknown as FSWatcher &
    EventEmitter & { close: ReturnType<typeof vi.fn> };
}

describe('AcpWorkspaceSessionCache.acquireSkillWatcher ready propagation', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards inner.ready so armWatchersIfCached waits for ready and reconciles skills added before ready emits', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'acp-cache-watcher-ready-'),
    );
    tempDirs.push(root);
    Storage.setRuntimeBaseDir(path.join(root, '.qwen-home'));

    const skillsRoot = path.join(root, '.qwen', 'skills');
    const writeSkill = (name: string, description: string) => {
      const dir = path.join(skillsRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}\n`,
      );
    };
    writeSkill('initial-skill', 'Initial skill');

    const pendingWatchers: Array<ReturnType<typeof createFakeWatcher>> = [];
    const cache = new AcpWorkspaceSessionCache((wp, onChange) =>
      acquireSharedSkillWatcher(wp, onChange, () => {
        const w = createFakeWatcher();
        pendingWatchers.push(w);
        return w;
      }),
    );

    const cfg = new Config({
      sessionId: 'acp-cache-watcher-ready-s1',
      targetDir: root,
      cwd: root,
      debugMode: false,
      model: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      chatRecording: false,
      skipStartupContext: true,
      generationConfig: { apiKey: 'dummy', baseUrl: 'http://127.0.0.1:1/v1' },
    });
    const manager = new SkillManager(cfg, cache.acquireSkillWatcher);
    await manager.refreshCache();
    expect(cache.getActiveSkillWatcherLeaseCount()).toBe(0);

    let settled = false;
    const armPromise = manager.armWatchersIfCached().then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(pendingWatchers.length).toBeGreaterThan(0));
    expect(cache.getActiveSkillWatcherLeaseCount()).toBe(
      pendingWatchers.length,
    );

    // Wait briefly to prove armWatchersIfCached is still waiting on inner.ready.
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);

    writeSkill('mid-ready-skill', 'Added before watcher ready');
    for (const w of pendingWatchers) {
      w.emit('ready');
    }
    await armPromise;
    expect(settled).toBe(true);

    const skills = await manager.listSkills({ level: 'project' });
    expect(skills.map((s) => s.name)).toContain('mid-ready-skill');

    manager.stopWatching();
    expect(cache.getActiveSkillWatcherLeaseCount()).toBe(0);
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);
  });
});
