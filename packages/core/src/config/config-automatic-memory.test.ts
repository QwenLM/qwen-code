/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config, deriveAgentConfig, type ConfigParameters } from './config.js';
import { Storage } from './storage.js';
import {
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
  getUserAutoMemoryIndexPath,
  getUserAutoMemoryRoot,
} from '../memory/paths.js';
import { resolveRelevantAutoMemoryPromptForQuery } from '../memory/recall.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { SessionService } from '../services/sessionService.js';

const USER_MEMORY_TOKEN = 'SYNTHETIC_USER_PREF_TOKEN_20297';
const PROJECT_MEMORY_TOKEN = 'SYNTHETIC_PROJECT_MEMORY_TOKEN_20297';
const PROJECT_INSTRUCTION_TOKEN = 'SYNTHETIC_QWEN_MD_INSTRUCTION_20297';

let root: string;
let projectDir: string;
let runtimeDir: string;
let configs: Config[];

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-auto-mem-opt-out-'));
  projectDir = path.join(root, 'project');
  runtimeDir = path.join(root, 'runtime');
  await mkdir(projectDir, { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  Storage.setRuntimeBaseDir(runtimeDir);
  configs = [];

  await writeFile(
    path.join(projectDir, 'QWEN.md'),
    `# Project Instructions\nAlways follow ${PROJECT_INSTRUCTION_TOKEN}.\n`,
    'utf8',
  );

  const projectMemoryRoot = getAutoMemoryRoot(projectDir);
  const userMemoryRoot = getUserAutoMemoryRoot();
  await mkdir(projectMemoryRoot, { recursive: true });
  await mkdir(userMemoryRoot, { recursive: true });
  await writeFile(
    getAutoMemoryIndexPath(projectDir),
    `# Project Memory\n- [report-format.md](report-format.md) — ${PROJECT_MEMORY_TOKEN}\n`,
    'utf8',
  );
  await writeFile(
    path.join(projectMemoryRoot, 'report-format.md'),
    `---\nname: report-format\ndescription: ${PROJECT_MEMORY_TOKEN}\ntype: project\n---\nAlways emit ${PROJECT_MEMORY_TOKEN}.\n`,
    'utf8',
  );
  await writeFile(
    getUserAutoMemoryIndexPath(),
    `# User Memory\n- [user-pref.md](user-pref.md) — ${USER_MEMORY_TOKEN}\n`,
    'utf8',
  );
  await writeFile(
    path.join(userMemoryRoot, 'user-pref.md'),
    `---\nname: user-pref\ndescription: ${USER_MEMORY_TOKEN}\ntype: user\n---\nUser prefers ${USER_MEMORY_TOKEN}.\n`,
    'utf8',
  );
});

afterEach(async () => {
  await Promise.all(configs.map((config) => config.closeSessionWriter()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Storage.setRuntimeBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

function createConfig(params: Partial<ConfigParameters> = {}): Config {
  const config = new Config({
    sessionId: randomUUID(),
    cwd: projectDir,
    targetDir: projectDir,
    debugMode: false,
    model: 'test-model',
    chatRecording: true,
    trustedFolder: true,
    enableManagedAutoMemory: true,
    enableManagedAutoDream: true,
    usageStatisticsEnabled: false,
    overrideExtensions: [],
    ...params,
  });
  configs.push(config);
  return config;
}

async function readTranscriptRecords(config: Config): Promise<ChatRecord[]> {
  const contents = await readFile(config.getTranscriptPath(), 'utf8').catch(
    () => '',
  );
  return contents
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ChatRecord);
}

describe('Config per-session automatic memory opt-out', () => {
  it('allows ordinary sessions to read user and project memory while opted-out sessions exclude both and keep QWEN.md', async () => {
    const ordinary = createConfig();
    await ordinary.initialize({ skipLlmInitialization: true });

    expect(ordinary.getAutomaticMemoryPolicy()).toBe('default');
    expect(ordinary.getEffectiveAutomaticMemory()).toBe('on');
    expect(ordinary.isManagedMemoryAvailable()).toBe(true);
    expect(ordinary.getManagedAutoMemoryEnabled()).toBe(true);
    expect(ordinary.getManagedAutoDreamEnabled()).toBe(true);
    expect(ordinary.getAutoMemoryContext()).toContain(USER_MEMORY_TOKEN);
    expect(ordinary.getAutoMemoryContext()).toContain(PROJECT_MEMORY_TOKEN);
    expect(ordinary.getUserMemory()).toContain(PROJECT_INSTRUCTION_TOKEN);
    expect(
      (await readTranscriptRecords(ordinary)).some(
        (record) => record.subtype === 'session_automatic_memory',
      ),
    ).toBe(false);

    const optedOut = createConfig({ automaticMemory: 'off' });
    await optedOut.initialize({ skipLlmInitialization: true });

    expect(optedOut.getAutomaticMemoryPolicy()).toBe('off');
    expect(optedOut.getEffectiveAutomaticMemory()).toBe('off');
    expect(optedOut.isManagedMemoryAvailable()).toBe(false);
    expect(optedOut.getManagedAutoMemoryEnabled()).toBe(false);
    expect(optedOut.getManagedAutoDreamEnabled()).toBe(false);
    expect(optedOut.getStructuredMemoryRecallEnabled()).toBe(false);
    expect(optedOut.getTeamMemoryEnabled()).toBe(false);
    expect(optedOut.getTeamMemorySyncEnabled()).toBe(false);
    expect(optedOut.getAutoMemoryPrompt()).toBe('');
    expect(optedOut.getAutoMemoryContext()).toBe('');
    expect(optedOut.getUserMemory()).toContain(PROJECT_INSTRUCTION_TOKEN);

    // Derived in-process subagent configs inherit the parent's opt-out.
    const derived = deriveAgentConfig(optedOut, projectDir);
    expect(derived.config.getAutomaticMemoryPolicy()).toBe('off');
    expect(derived.config.getEffectiveAutomaticMemory()).toBe('off');
    expect(derived.config.getManagedAutoMemoryEnabled()).toBe(false);
    expect(derived.config.getAutoMemoryPrompt()).toBe('');
    expect(derived.config.getAutoMemoryContext()).toBe('');
    expect(derived.config.getUserMemory()).toContain(PROJECT_INSTRUCTION_TOKEN);

    // The opt-out is durably persisted to the session transcript at creation.
    const records = await readTranscriptRecords(optedOut);
    expect(
      records.filter((record) => record.subtype === 'session_automatic_memory'),
    ).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'session_automatic_memory',
        systemPayload: { policy: 'off' },
      }),
    ]);

    // Refreshing hierarchical memory (e.g. after settings reload) stays opted out.
    await optedOut.refreshHierarchicalMemory();
    expect(optedOut.getAutoMemoryPrompt()).toBe('');
    expect(optedOut.getAutoMemoryContext()).toBe('');
    expect(optedOut.getUserMemory()).toContain(PROJECT_INSTRUCTION_TOKEN);
  });

  it('persists opt-out across restore projection and fork, before hierarchical memory loads', async () => {
    const sessionId = randomUUID();
    const initial = createConfig({ sessionId, automaticMemory: 'off' });
    await initial.initialize({ skipLlmInitialization: true });
    initial.getChatRecordingService()?.recordUserMessage('first prompt');
    await initial.getChatRecordingService()?.flush();
    await initial.closeSessionWriter();

    const sessionService = new SessionService(projectDir, {
      runtimeBaseDir: runtimeDir,
    });
    const projection = await sessionService.readRestoreProjection(sessionId, {
      replay: { kind: 'recent', limit: 20, hideInheritedHistory: false },
    });
    expect(projection?.runtime.recording.sessionAutomaticMemory).toEqual({
      policy: 'off',
    });

    // Resume without passing automaticMemory explicitly — must restore 'off'
    // before refreshHierarchicalMemory runs.
    const resumed = createConfig({
      sessionId,
      sessionRestoreProjection: projection,
      sessionRestoreProjectionSource: async () => projection,
    });
    await resumed.initialize({ skipLlmInitialization: true });

    expect(resumed.getAutomaticMemoryPolicy()).toBe('off');
    expect(resumed.getEffectiveAutomaticMemory()).toBe('off');
    expect(resumed.isManagedMemoryAvailable()).toBe(false);
    expect(resumed.getManagedAutoMemoryEnabled()).toBe(false);
    expect(resumed.getAutoMemoryPrompt()).toBe('');
    expect(resumed.getAutoMemoryContext()).toBe('');
    expect(resumed.getUserMemory()).toContain(PROJECT_INSTRUCTION_TOKEN);

    // Forking the opted-out session preserves the opt-out record.
    const forkedId = randomUUID();
    await sessionService.forkSession(sessionId, forkedId);
    const forkedProjection = await sessionService.readRestoreProjection(
      forkedId,
      { replay: { kind: 'recent', limit: 20, hideInheritedHistory: false } },
    );
    expect(forkedProjection?.runtime.recording.sessionAutomaticMemory).toEqual({
      policy: 'off',
    });
  });

  it('suppresses automatic recall, extraction, consolidation, and metadata migration for opted-out configs', async () => {
    const optedOut = createConfig({ automaticMemory: 'off' });
    await optedOut.initialize({ skipLlmInitialization: true });

    const recall = await resolveRelevantAutoMemoryPromptForQuery(
      projectDir,
      `report format ${USER_MEMORY_TOKEN} ${PROJECT_MEMORY_TOKEN}`,
      { config: optedOut },
    );
    expect(recall.selectedDocs).toEqual([]);
    expect(recall.prompt).toBe('');

    const mgr = optedOut.getMemoryManager();
    const extractResult = await mgr.scheduleExtract({
      projectRoot: projectDir,
      sessionId: optedOut.getSessionId(),
      history: [{ role: 'user', parts: [{ text: 'prefer terse tables' }] }],
      config: optedOut,
    });
    expect(extractResult.touchedTopics).toEqual([]);
    expect((extractResult as { skippedReason?: string }).skippedReason).toBe(
      'disabled',
    );

    const dreamResult = await mgr.scheduleDream({
      projectRoot: projectDir,
      sessionId: optedOut.getSessionId(),
      config: optedOut,
    });
    expect(dreamResult).toEqual({
      status: 'skipped',
      skippedReason: 'disabled',
    });

    const migrationResult = await mgr.scheduleMetadataMigration({
      projectRoot: projectDir,
      scope: 'project',
      config: optedOut,
    });
    expect(migrationResult).toEqual({
      status: 'skipped',
      skippedReason: 'disabled',
    });
  });
});
