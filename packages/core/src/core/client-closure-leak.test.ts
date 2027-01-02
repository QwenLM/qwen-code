/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { LlmClient } from './client.js';
import { AuthType } from './contentGenerator.js';

vi.mock('../utils/git-status-cache.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/git-status-cache.js')>();
  class StubClientGitStatusState extends actual.ClientGitStatusState {
    override async getAsync(): Promise<string | null> {
      return null;
    }
  }
  return {
    ...actual,
    ClientGitStatusState: StubClientGitStatusState,
  };
});

function getGc(): () => void {
  v8.setFlagsFromString('--expose_gc');
  return vm.runInNewContext('gc') as () => void;
}

function addAndTrackEntry(
  chat: ReturnType<LlmClient['getChat']>,
): WeakRef<Content> {
  const payload: Content = {
    role: 'user',
    parts: [{ text: 'payload-' + 'z'.repeat(64 * 1024) }],
  };
  chat.addHistory(payload);
  return new WeakRef(payload);
}

describe('LlmClient.startChat closure leak regression', () => {
  const tempDirs: string[] = [];
  const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows the initial history array and appended entries to be garbage-collected after setHistory([])', async () => {
    const gc = getGc();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'client-closure-leak-'));
    tempDirs.push(root);
    Storage.setRuntimeBaseDir(path.join(root, '.qwen'));

    const config = new Config({
      sessionId: 'closure-leak-test-session',
      targetDir: root,
      cwd: root,
      debugMode: false,
      model: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      bareMode: true,
      chatRecording: false,
      skipStartupContext: true,
      generationConfig: {
        apiKey: 'dummy',
        baseUrl: 'http://127.0.0.1:1/v1',
      },
    });
    await config.initialize({
      skipLlmInitialization: true,
      skipFileWatching: true,
      skipMcpDiscovery: true,
      disableBundledGeneratedUi: true,
    });

    const client = new LlmClient(config);
    await client.initialize();

    const payloadRef = addAndTrackEntry(client.getChat());

    // Replace chat history; if startChat's V8 Context were pinned by
    // systemInstructionResolver, the original mutable array would stay alive.
    client.getChat().setHistory([]);

    // Yield to clear ECMAScript WeakRef KeptObjects before forcing GC, and
    // do not call deref() between GC passes (deref re-adds to KeptObjects).
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      gc();
    }

    expect(payloadRef.deref()).toBeUndefined();
    await config.shutdown({ shutdownTelemetry: false }).catch(() => {});
  });
});
