/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration test for the memory → attachment pipeline.
 *
 * Uses a real MemoryContextManager against a real filesystem to verify:
 *
 *   1. First turn: startup memory is injected via prependUserContext (not
 *      attachments). seedStaticMemoryPaths seeds loadedNestedMemoryPaths.
 *      getRelevantMemoriesAttachments does not re-emit any part of startup memory.
 *
 *   2. @import children inlined into parent tier content do NOT leak into
 *      getRelevantMemoriesAttachments.
 *
 *   3. JIT discovery of an AGENTS.md outside the @import chain emits a
 *      relevant_memories attachment exactly once.
 *
 *   4. Post-compact re-seed: seedStaticMemoryPaths re-runs, but
 *      getRelevantMemoriesAttachments stays silent for already-disclosed paths.
 *
 * These are the scenarios whose breakage (commit 37838384 regression and
 * @import leak) motivated the seed logic in seedStaticMemoryPaths.
 * Keep this test on the critical path.
 */

import { createToolFileStateCache } from '../../utils/fileStateCache.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// Mock only the global-memory lookup so the test does not touch the user's
// real ~/.qwen/AGENTS.md. Everything else (project discovery, @import,
// JIT traversal) runs for real against the temp filesystem.
vi.mock('../../utils/memoryDiscovery.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/memoryDiscovery.js')>();
  return {
    ...actual,
    getGlobalMemoryPaths: vi.fn().mockResolvedValue([]),
  };
});

import { MemoryContextManager } from '../../context/memoryContextManager.js';
import { applyPostCompact } from '../../compression-v2/apply-post-compact.js';
import {
  normalizeMessagesForAPI,
  normalizeMessagesWithInstructionBudget,
} from '../../protocol/provider/request-converter.js';
import { createUserMessage } from '../../protocol/transcript/conversions.js';
import { createAttachmentMessage } from '../factory.js';
import { PROJECT_INSTRUCTION_LIMITS } from '../../utils/projectInstructionBudget.js';
import {
  buildStartupMemoryPrefix,
  createStartupMemoryContext,
} from '../../prompts/context-injection.js';
import { getChangedFiles } from './file-generators.js';
import {
  seedStaticMemoryPaths,
  getRelevantMemoriesAttachments,
} from './memory-generators.js';
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js';
import { Config } from '../../config/config.js';
import { createEmptyLoadedSettings } from '../../test-utils/config.js';
import { CONFIG_DIR } from '../../utils/paths.js';
import type {
  AttachmentToolUseContext,
  AttachmentExternalContext,
} from '../types.js';

function makeCtx(): AttachmentToolUseContext {
  return {
    fileReadState: createToolFileStateCache(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    cwd: '/',
    loadedNestedMemoryPaths: new Set(),
    sentSkillFingerprints: new Map(),
    pendingHookOutputs: [],
    pendingHookAttachments: [],
    postCompactCandidates: null,
    announcedMcpInstructionServers: new Set(),
    announcedLazyMcpTools: new Set(),
    announcedAgentTypes: new Set(),
    seenSessionStartHookOutputs: new Set(),
    isFirstTurnSeedDone: false,
  };
}

function makeConfig(workingDir: string): Config {
  return {
    getSessionId: vi.fn().mockReturnValue('memory-pipeline-test'),
    getWorkingDir: vi.fn().mockReturnValue(workingDir),
    getTargetDir: vi.fn().mockReturnValue(workingDir),
    getWorktreeSettings: vi.fn().mockReturnValue(undefined),
    getImportFormat: vi.fn().mockReturnValue('tree'),
    getWorkspaceContext: vi.fn().mockReturnValue({
      getDirectories: vi.fn().mockReturnValue([workingDir]),
    }),
    getSessionMcpManager: vi.fn().mockReturnValue({
      getMcpInstructions: vi.fn().mockReturnValue(''),
    }),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getMemoryBoundaryMarkers: vi.fn().mockReturnValue(['.git']),
    getAllContextFileNames: vi.fn().mockReturnValue(['AGENTS.md']),
    getAllLocalContextFileNames: vi.fn().mockReturnValue(['AGENTS.local.md']),
    getAgentsMdExcludes: vi.fn().mockReturnValue([]),
    getAllowedAgentSources: vi.fn().mockReturnValue(undefined),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    storage: {
      getProjectMemoryDir: vi
        .fn()
        .mockReturnValue(path.join(workingDir, '.memory')),
    },
  } as unknown as Config;
}

describe('memory → attachment pipeline (integration)', () => {
  let tmpDir: string;
  let config: Config;
  let mgr: MemoryContextManager;
  let ext: AttachmentExternalContext;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mem-pipeline-'));
    // Mark as project root for getEnvironmentMemoryPaths traversal.
    await fs.mkdir(path.join(tmpDir, '.git'));

    // Root AGENTS.md imports children/AGENTS.md
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      'root instruction\n@children/AGENTS.md',
    );
    await fs.mkdir(path.join(tmpDir, 'children'));
    await fs.writeFile(
      path.join(tmpDir, 'children', 'AGENTS.md'),
      'children instruction',
    );

    config = makeConfig(tmpDir);
    mgr = new MemoryContextManager(config);
    await mgr.refresh();

    ext = {
      memoryContextManager: {
        getGlobalMemory: () => mgr.getGlobalMemory(),
        getPluginMemory: () => mgr.getPluginMemory(),
        getEnvironmentMemory: () => mgr.getEnvironmentMemory(),
        getLocalMemory: () => mgr.getLocalMemory(),
        getLoadedPaths: () => mgr.getLoadedPaths(),
        getCategorizedPaths: () => mgr.getCategorizedPaths(),
      },
    };
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('refresh discovers root AGENTS.md and its @import child', () => {
    // normalizePath lowercases on darwin, so basename is case-insensitive.
    const loadedBases = Array.from(mgr.getLoadedPaths()).map((p) =>
      path.basename(p).toLowerCase(),
    );
    // Both root and children should be in loadedPaths (children via resolvedImportPaths)
    expect(loadedBases.filter((n) => n === 'agents.md').length).toBe(2);
    expect(mgr.getEnvironmentMemory()).toContain('root instruction');
    expect(mgr.getEnvironmentMemory()).toContain('children instruction');
  });

  it('shares each startup budget with JIT and replayed attachments', async () => {
    const { agentsMd, rules } = PROJECT_INSTRUCTION_LIMITS;
    const startupDir = path.join(tmpDir, 'startup');
    const rulesDir = path.join(tmpDir, CONFIG_DIR, 'rules');
    await fs.mkdir(startupDir);
    await fs.mkdir(rulesDir, { recursive: true });
    const firstRule = 'first rule'.padEnd(rules.fileBytes, 'a');
    const secondRule = 'second rule'.padEnd(rules.fileBytes, 'b');
    await Promise.all([
      fs.writeFile(
        path.join(tmpDir, 'AGENTS.md'),
        'r'.repeat(agentsMd.fileBytes),
      ),
      fs.writeFile(
        path.join(startupDir, 'AGENTS.md'),
        's'.repeat(agentsMd.totalBytes - agentsMd.fileBytes - 3),
      ),
      fs.writeFile(path.join(rulesDir, 'first.md'), firstRule),
      fs.writeFile(path.join(rulesDir, 'second.md'), secondRule),
    ]);
    vi.mocked(config.getWorkingDir).mockReturnValue(startupDir);
    vi.mocked(config.getTargetDir).mockReturnValue(startupDir);
    vi.mocked(config.getWorkspaceContext().getDirectories).mockReturnValue([
      startupDir,
    ]);
    await mgr.refresh();
    Object.assign(config, { getMemoryContextManager: () => mgr });
    expect(mgr.getProjectInstructionBytes()).toEqual({
      agentsMd: agentsMd.totalBytes - 3,
      rules: rules.totalBytes,
    });

    const ctx = makeCtx();
    ctx.cwd = startupDir;
    seedStaticMemoryPaths(ctx, ext);
    const nestedDir = path.join(startupDir, 'late');
    await fs.mkdir(nestedDir);
    const nestedFile = path.join(nestedDir, 'AGENTS.md');
    await fs.writeFile(nestedFile, '猫hidden');
    await mgr.discoverContext(path.join(nestedDir, 'index.js'), [startupDir]);
    const [jit] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(jit.files[0]?.content).toBe('猫hidden');

    const prefix = buildStartupMemoryPrefix(createStartupMemoryContext(config));
    const nestedMessage = createAttachmentMessage(jit);
    const messages = [
      ...prefix,
      // JSON round-trip simulates a session resumed from a transcript.
      JSON.parse(JSON.stringify(nestedMessage)) as typeof nestedMessage,
      createUserMessage('Hello'),
    ];
    const projected = normalizeMessagesWithInstructionBudget(messages, {});
    const request = JSON.stringify(projected.messages);
    expect(request).toContain(firstRule);
    expect(request).toContain(secondRule);
    expect(request).toContain('猫');
    expect(request).not.toContain('hidden');
    expect(request).toContain('was truncated');
    expect(request).toContain('Use Read with offset and limit');
    expect(projected.remainingBytes).toEqual({ agentsMd: 0, rules: 0 });
    expect(projected.limitedPaths).toEqual(new Set([jit.files[0].filePath]));
    expect(jit.files[0].content).toBe('猫hidden');

    const mtime = (await fs.stat(nestedFile)).mtimeMs;
    await fs.writeFile(nestedFile, 'updated secret suffix');
    await fs.utimes(nestedFile, new Date(), new Date(mtime + 1000));
    const changes = (await getChangedFiles(ctx, mgr)).map((attachment) =>
      createAttachmentMessage(attachment),
    );
    expect(changes).toHaveLength(1);
    const next = JSON.stringify(
      normalizeMessagesForAPI([...messages, ...changes]),
    );
    expect(next).toContain(
      'Changes were omitted because the automatic instruction budget was reached.',
    );
    expect(next).toContain('Use Read with offset and limit');
    expect(next).not.toContain('updated secret suffix');
    expect(next).toContain('Hello');
  });

  async function createWorktreeMemoryFixture() {
    const originalCwd = path.join(tmpDir, 'apps', 'desktop');
    const worktreePath = path.join(tmpDir, 'checkout');
    const worktreeCwd = path.join(worktreePath, 'apps', 'desktop');
    const extraRoot = path.join(tmpDir, 'checkout-extra');
    for (const [directory, projectRoot, label] of [
      [originalCwd, tmpDir, 'original'],
      [worktreeCwd, worktreePath, 'worktree'],
      [extraRoot, extraRoot, 'additional'],
    ]) {
      const projectRules = path.join(projectRoot, CONFIG_DIR, 'rules');
      await fs.mkdir(directory, { recursive: true });
      await fs.mkdir(projectRules, { recursive: true });
      await fs.writeFile(
        path.join(directory, 'AGENTS.md'),
        `${label} instructions`,
      );
      await fs.writeFile(
        path.join(projectRules, 'always.md'),
        `${label} always rule`,
      );
      await fs.writeFile(
        path.join(projectRules, 'review.md'),
        `---\ntrigger: model_decision\ndescription: ${label} review rule\n---\nReview instructions`,
      );
    }
    const nestedRules = path.join(originalCwd, CONFIG_DIR, 'rules');
    await fs.mkdir(nestedRules, { recursive: true });
    await fs.writeFile(
      path.join(nestedRules, 'always.md'),
      'nested always rule',
    );
    await fs.writeFile(
      path.join(nestedRules, 'review.md'),
      '---\ntrigger: model_decision\ndescription: nested review rule\n---\nNested review instructions',
    );
    await fs.mkdir(path.join(worktreePath, '.git'));
    await fs.mkdir(path.join(extraRoot, '.git'));
    const config = makeConfig(originalCwd);
    vi.mocked(config.getAllowedAgentSources).mockReturnValue(['project']);
    vi.mocked(config.getWorkspaceContext().getDirectories).mockReturnValue([
      originalCwd,
      extraRoot,
    ]);
    const memory = new MemoryContextManager(config);
    return {
      memory,
      originalCwd,
      worktreeCwd,
      extraRoot,
      enterWorktree: () => {
        vi.mocked(config.getWorkingDir).mockReturnValue(worktreeCwd);
        vi.mocked(config.getWorktreeSettings).mockReturnValue({
          name: 'checkout',
          path: worktreePath,
          worktreeCwd,
          originalCwd,
          baseSha: '',
          lifecycle: 'attached',
        });
        vi.mocked(config.getWorkspaceContext().getDirectories).mockReturnValue([
          worktreeCwd,
          extraRoot,
        ]);
      },
    };
  }

  it('keeps refreshed project instructions and rule indexes in originalCwd while preserving additional workspaces', async () => {
    const { memory, extraRoot, enterWorktree } =
      await createWorktreeMemoryFixture();
    await memory.refresh();
    expect(memory.getEnvironmentMemory()).toContain('original instructions');
    expect(memory.getEnvironmentMemory()).toContain('original always rule');
    expect(memory.getEnvironmentMemory()).toContain('additional instructions');
    expect(memory.getEnvironmentMemory()).not.toContain(
      'additional always rule',
    );
    expect(memory.getEnvironmentMemory()).not.toContain('nested always rule');

    enterWorktree();
    await memory.refresh('compact');

    expect(memory.getEnvironmentMemory()).toContain('original instructions');
    expect(memory.getEnvironmentMemory()).toContain('additional instructions');
    expect(memory.getEnvironmentMemory()).not.toContain(
      'worktree instructions',
    );
    expect(memory.getEnvironmentMemory()).toContain('original always rule');
    expect(memory.getEnvironmentMemory()).not.toContain(
      'additional always rule',
    );
    expect(memory.getEnvironmentMemory()).not.toContain('nested always rule');
    expect(memory.getUserContext()['modelDecisionRules']).toContain(
      'original review rule',
    );
    expect(memory.getUserContext()['modelDecisionRules']).not.toContain(
      'additional review rule',
    );
    expect(memory.getUserContext()['modelDecisionRules']).not.toContain(
      'worktree review rule',
    );
    expect(memory.getUserContext()['modelDecisionRules']).not.toContain(
      'nested review rule',
    );

    const discovered = await memory.discoverContext(
      path.join(extraRoot, 'index.ts'),
      [extraRoot],
    );
    expect(discovered).toContain('additional always rule');
  });

  it('loads nested instructions from the original project for a worktree file access', async () => {
    const { memory, originalCwd, worktreeCwd, enterWorktree } =
      await createWorktreeMemoryFixture();
    for (const [directory, label] of [
      [originalCwd, 'original'],
      [worktreeCwd, 'worktree'],
    ]) {
      await fs.mkdir(path.join(directory, 'src'));
      await fs.writeFile(
        path.join(directory, 'src', 'AGENTS.md'),
        `${label} nested instructions`,
      );
    }
    enterWorktree();
    await memory.refresh();

    const context = await memory.discoverContext(
      path.join(worktreeCwd, 'src', 'new-file.ts'),
      [worktreeCwd],
    );
    expect(context).toContain('original nested instructions');
    expect(context).not.toContain('worktree nested instructions');
    expect(context).not.toContain('nested always rule');
  });

  it('first turn: seed populates paths, dynamic stays silent on @import child', async () => {
    const ctx = makeCtx();

    seedStaticMemoryPaths(ctx, ext);
    const dynamic = await getRelevantMemoriesAttachments(ctx, ext);

    // Startup memory is now injected via prependUserContext, not attachments.
    // seedStaticMemoryPaths only seeds the dedup set.
    expect(ctx.isFirstTurnSeedDone).toBe(true);
    // @import child already inlined → dynamic stays silent.
    expect(dynamic).toEqual([]);
    // All tier-loaded paths (root + @import child) must be marked as seen.
    for (const p of mgr.getLoadedPaths()) {
      expect(ctx.loadedNestedMemoryPaths.has(p)).toBe(true);
    }
  });

  it('JIT discovery of a path outside @import chain emits relevant_memories once', async () => {
    // Add an out-of-import AGENTS.md + trigger file in a sibling dir.
    const otherDir = path.join(tmpDir, 'other');
    await fs.mkdir(otherDir);
    await fs.writeFile(path.join(otherDir, 'AGENTS.md'), 'other instruction');
    const triggerFile = path.join(otherDir, 'code.ts');
    await fs.writeFile(triggerFile, '// trigger');

    const ctx = makeCtx();

    // First turn: seed suppresses everything.
    seedStaticMemoryPaths(ctx, ext);
    await getRelevantMemoriesAttachments(ctx, ext);

    // Simulate tool access → JIT traversal.
    await mgr.discoverContext(triggerFile, [tmpDir]);

    const dynamic = await getRelevantMemoriesAttachments(ctx, ext);
    expect(dynamic).toHaveLength(1);
    expect(dynamic[0].type).toBe('relevant_memories');
    const emitted = dynamic[0].files;
    expect(emitted).toHaveLength(1);
    expect(emitted[0].filePath.toLowerCase()).toBe(
      path.join(otherDir, 'AGENTS.md').toLowerCase(),
    );
    expect(emitted[0].content).toContain('other instruction');
    expect(emitted[0].memoryType).toBe('jit');

    // Same state again → no re-emit.
    const second = await getRelevantMemoriesAttachments(ctx, ext);
    expect(second).toEqual([]);
  });

  it('JIT discovery within @import chain does NOT emit (already inlined)', async () => {
    const ctx = makeCtx();
    seedStaticMemoryPaths(ctx, ext);
    await getRelevantMemoriesAttachments(ctx, ext);

    // Access a file under children/ — children/AGENTS.md is already part of
    // the root @import chain, so JIT should find it but identity-dedup inside
    // loadJitSubdirectoryMemory skips it.
    const triggerFile = path.join(tmpDir, 'children', 'test.js');
    await fs.writeFile(triggerFile, '// trigger');
    await mgr.discoverContext(triggerFile, [tmpDir]);

    const dynamic = await getRelevantMemoriesAttachments(ctx, ext);
    expect(dynamic).toEqual([]);
  });

  it('preserves the model prefix across MCP refresh and appends a memory index edit', async () => {
    const memoryDir = path.join(tmpDir, '.memory');
    const index = path.join(memoryDir, 'MEMORY.md');
    await fs.mkdir(memoryDir);
    await fs.writeFile(index, '- Previous memory entry');
    Object.assign(config, {
      isAutoMemoryConsumptionEnabled: () => true,
      isAutoMemoryProjectScopeEnabled: () => true,
      isAutoMemoryUserScopeEnabled: () => false,
      storage: { getProjectMemoryTempDir: () => memoryDir },
    });
    await mgr.refresh();

    const runtime = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'memory-pipeline-test',
      targetDir: tmpDir,
      cwd: tmpDir,
      debugMode: false,
      model: 'test-model',
    });
    Object.assign(runtime, { memoryContextManager: mgr });
    const ctx = makeCtx();
    ctx.cwd = tmpDir;
    seedStaticMemoryPaths(ctx, { ...ext, memoryContextManager: mgr });
    const prefix = () =>
      normalizeMessagesForAPI(
        buildStartupMemoryPrefix(createStartupMemoryContext(runtime)),
      );
    const before = prefix();
    expect(JSON.stringify(before)).toContain('Previous memory entry');

    const { mtimeMs } = await fs.stat(index);
    await fs.writeFile(index, '- Updated memory entry');
    await fs.utimes(index, new Date(), new Date(mtimeMs + 1000));
    await runtime.refreshMcpContext();

    expect(prefix()).toEqual(before);
    expect(await getChangedFiles(ctx)).toEqual([
      expect.objectContaining({
        type: 'edited_text_file',
        filename: index,
        snippet: expect.stringContaining('Updated memory entry'),
      }),
    ]);
  });

  it('post-compact: refreshes the prefix and reseeds changes without repeating imports', async () => {
    const ctx = makeCtx();
    ctx.cwd = tmpDir;
    Object.assign(config, { getMemoryContextManager: () => mgr });
    const prefix = () =>
      normalizeMessagesForAPI(
        buildStartupMemoryPrefix(createStartupMemoryContext(config)),
      );
    const before = prefix();
    seedStaticMemoryPaths(ctx, ext);
    await getRelevantMemoriesAttachments(ctx, ext);

    const agents = path.join(tmpDir, 'AGENTS.md');
    await fs.writeFile(agents, 'Updated instructions\n@children/AGENTS.md');
    await mgr.refresh('compact');
    await applyPostCompact(
      [],
      [createUserMessage('Summary', { isCompactSummary: true })],
      {
        config,
        attachmentCtx: ctx,
        replaceMessages: () => {},
        pushAttachments: () => {},
        transcriptParentUuid: () => null,
        setTranscriptParentUuid: () => {},
      },
    );

    expect(prefix()).not.toEqual(before);
    expect(JSON.stringify(prefix())).toContain('Updated instructions');
    seedStaticMemoryPaths(ctx, ext);
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
    expect(await getChangedFiles(ctx)).toEqual([]);
    await fs.writeFile(agents, 'Later edit');
    expect(JSON.stringify(await getChangedFiles(ctx))).toContain('Later edit');
  });

});
