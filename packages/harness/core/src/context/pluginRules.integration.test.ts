/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import type { LoadedPlugin } from '../plugins/types.js';
import {
  loadPluginFromDirectory,
  looksLikePluginRoot,
} from '../plugins/pluginLoader.js';
import { validatePlugin } from '../plugins/validation/validatePlugin.js';
import { MemoryContextManager } from './memoryContextManager.js';
import {
  getRelevantMemoriesAttachments,
  seedStaticMemoryPaths,
} from '../attachments/generators/memory-generators.js';
import {
  generateFileAttachment,
  getChangedFiles,
} from '../attachments/generators/file-generators.js';
import {
  createToolFileStateCache,
  createFileStateCacheWithSizeLimit,
} from '../utils/fileStateCache.js';
import {
  type AttachmentToolUseContext,
  FileAttachment,
  RelevantMemoriesAttachment,
} from '../attachments/types.js';
import { BRAND_PLUGIN_META_DIR } from '../config/brand.js';
import {
  getConfigHomeDirOverride,
  setConfigHomeDirOverride,
  normalizePath,
  CONFIG_DIR,
} from '../utils/paths.js';
import { PROJECT_INSTRUCTION_LIMITS } from '../utils/projectInstructionBudget.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import { restoreAttachment } from '../attachments/transcript-conversion.js';
import { limitProjectInstructionHistory } from '../protocol/provider/project-instruction-history.js';
import { finalizePostCompact } from '../compression-v2/post-compact-finalize.js';
import { restoreAttachmentTranscriptState } from '../attachments/transcript-state.js';
import { snapshotAttachmentDeltaState } from '../attachments/transcript-state.js';
import { getAttachments } from '../attachments/get-attachments.js';

describe('plugin rules → memory → model attachments', () => {
  let tmp: string;
  let project: string;
  let pluginDir: string;
  let plugins: LoadedPlugin[];
  let allowed: Array<'user' | 'project' | 'plugin'> | undefined;
  let config: Config;
  let mgr: MemoryContextManager;
  let previousConfigHome: string | undefined;

  async function write(relative: string, content: string): Promise<string> {
    const file = path.join(pluginDir, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    return normalizePath(file);
  }

  async function load(manifest?: object): Promise<LoadedPlugin> {
    if (manifest)
      await write(
        `${BRAND_PLUGIN_META_DIR}/plugin.json`,
        JSON.stringify({ name: 'rules-test', ...manifest }),
      );
    const result = await loadPluginFromDirectory(pluginDir, 'flag', 'flag');
    if (!result.ok) throw new Error('Fixture plugin failed to load');
    plugins = [result.plugin];
    return result.plugin;
  }

  async function rewrite(file: string, content: string): Promise<void> {
    const { mtimeMs } = await fs.stat(file);
    await fs.writeFile(file, content);
    await fs.utimes(file, new Date(), new Date(mtimeMs + 1000));
  }

  function context(): AttachmentToolUseContext {
    return {
      fileReadState: createToolFileStateCache(),
      readFileState: createFileStateCacheWithSizeLimit(30),
      cwd: project,
      permissionPaths: {
        rules: { allow: {}, deny: {}, ask: {} },
        additionalDirectories: [],
      },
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

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-rules-'));
    project = path.join(tmp, 'project');
    pluginDir = path.join(tmp, 'plugin-cache', 'rules-test', '1.0.0');
    await fs.mkdir(path.join(project, '.git'), { recursive: true });
    await fs.mkdir(pluginDir, { recursive: true });
    previousConfigHome = getConfigHomeDirOverride();
    setConfigHomeDirOverride(path.join(tmp, 'user'));
    plugins = [];
    allowed = undefined;
    config = {
      getSessionId: () => 'plugin-rules-test',
      getWorkingDir: () => project,
      getTargetDir: () => project,
      getWorktreeSettings: () => undefined,
      getWorkspaceContext: () => ({ getDirectories: () => [project] }),
      getImportFormat: () => 'tree',
      getMemoryBoundaryMarkers: () => ['.git'],
      getAllContextFileNames: () => ['AGENTS.md'],
      getAllLocalContextFileNames: () => ['AGENTS.local.md'],
      getAgentsMdExcludes: () => [],
      getAllowedAgentSources: () => allowed,
      getEnabledPlugins: () => plugins.filter((p) => p.enabled !== false),
      getHookSystem: () => undefined,
      getMemoryContextManager: () => mgr,
      isTrustedFolder: () => true,
      storage: { getProjectMemoryDir: () => path.join(tmp, 'memory') },
    } as unknown as Config;
    mgr = new MemoryContextManager(config);
  });

  afterEach(async () => {
    setConfigHomeDirOverride(previousConfigHome);
    vi.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('installs a rules-only convention plugin and injects always-on bodies once', async () => {
    allowed = ['project'];
    const plain = await write('rules/plain.md', 'plain rule');
    const always = await write(
      'rules/nested/always.mdc',
      '---\ntrigger: always_on\n---\nalways rule',
    );
    await load();
    expect(await looksLikePluginRoot(pluginDir)).toBe(true);
    const report = await validatePlugin(pluginDir);
    expect(report.valid).toBe(true);
    expect(report.summary.componentCount).toBeGreaterThan(0);
    await mgr.refresh();
    expect(mgr.getPluginMemory()).toContain('plain rule');
    expect(mgr.getPluginMemory()).toContain('always rule');
    expect(mgr.getPluginMemory()).not.toContain('trigger:');
    expect(
      mgr
        .getRuleFileStates()
        .map((r) => r.rulePath)
        .sort(),
    ).toEqual([plain, always].sort());
    const ctx = context();
    seedStaticMemoryPaths(ctx, { memoryContextManager: mgr });
    expect(
      await getRelevantMemoriesAttachments(ctx, { memoryContextManager: mgr }),
    ).toEqual([]);
  });

  it('revokes a previous glob activation when its matching scope changes', async () => {
    const file = await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\noriginal body',
    );
    await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    const history = (await getRelevantMemoriesAttachments(ctx, ext)).map(
      createAttachmentMessage,
    );
    await rewrite(file, '---\ntrigger: glob\nglob: docs/**\n---\ndocs body');
    await mgr.refresh('compact');
    await finalizePostCompact({
      workingHistory: history,
      newHistory: [],
      targetDir: project,
      ctx,
      externalContext: ext,
      config,
    });
    seedStaticMemoryPaths(ctx, ext);
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
    // Old persisted activations must not restore the previous scope either.
    mgr.restoreJitPathsFromMessages(history);
    expect(mgr.getLoadedPaths().has(file)).toBe(false);
    await mgr.discoverContext(path.join(project, 'src/b.ts'), [project]);
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
    await mgr.discoverContext(path.join(project, 'docs/a.md'), [project]);
    const [attachment] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(attachment.files[0].content).toBe('docs body');
  });

  it('delivers both independently matched roots in a cyclic import', async () => {
    await write(
      'rules/a.md',
      '---\ntrigger: glob\nglob: src/**\n---\nA_BODY\n@./b.md',
    );
    await write(
      'rules/b.md',
      '---\ntrigger: glob\nglob: src/**\n---\nB_BODY\n@./a.md',
    );
    await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    const [attachment] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(attachment.files).toHaveLength(2);
    expect(JSON.stringify(attachment.toUserMessages())).toContain('A_BODY');
    expect(JSON.stringify(attachment.toUserMessages())).toContain('B_BODY');
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
  });

  it('delivers a newly matched scope immediately after reload without an intervening collection', async () => {
    const file = await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\noriginal body',
    );
    await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    await getRelevantMemoriesAttachments(ctx, ext);
    await rewrite(file, '---\ntrigger: glob\nglob: docs/**\n---\ndocs body');
    await mgr.refresh();
    await mgr.discoverContext(path.join(project, 'docs/a.md'), [project]);
    const [attachment] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(attachment.files[0].content).toBe('docs body');
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
  });

  it('preserves an explicit first-turn mention through actual startup seeding', async () => {
    const file = await write(
      'rules/always.md',
      '---\ntrigger: always_on\n---\noriginal body',
    );
    const plugin = await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    const attachments = await getAttachments(
      `@${file}`,
      ctx,
      [],
      null,
      { skipSkillDiscovery: true, isMainThread: false, isInitialTurn: true },
      ext,
    );
    expect(
      attachments.some((a) => a.type === 'file' && a.filename === file),
    ).toBe(true);
    expect(ctx.readFileState.get(file)?.autoInjectedPluginRule).toBeUndefined();
    plugin.enabled = false;
    await mgr.refresh();
    await rewrite(file, 'explicitly mentioned file changed');
    expect(JSON.stringify(await getChangedFiles(ctx, mgr))).toContain(
      'explicitly mentioned file changed',
    );
  });

  it.each(['live', 'resume with pending edit', 'retained compact'])(
    'updates the expanded owning rule after an imported file edit (%s)',
    async (phase) => {
      const child = await write('docs/companion.md', 'original imported body');
      const root = await write(
        'rules/glob.md',
        '---\ntrigger: glob\nglob: src/**\n---\nroot body\n@../docs/companion.md',
      );
      const plugin = await load();
      await mgr.refresh();
      let ctx = context();
      seedStaticMemoryPaths(ctx, { memoryContextManager: mgr });
      await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
      const history = JSON.parse(
        JSON.stringify(
          (
            await getRelevantMemoriesAttachments(ctx, {
              memoryContextManager: mgr,
            })
          ).map(createAttachmentMessage),
        ),
      );
      if (phase === 'resume with pending edit')
        await rewrite(child, 'changed imported body');
      if (phase === 'resume with pending edit') {
        mgr = new MemoryContextManager(config);
        await mgr.refresh();
        mgr.restoreJitPathsFromMessages(history);
        ctx = context();
        restoreAttachmentTranscriptState(ctx, history);
      } else if (phase === 'retained compact') {
        await mgr.refresh('compact');
        await finalizePostCompact({
          workingHistory: history,
          newHistory: history,
          targetDir: project,
          ctx,
          externalContext: { memoryContextManager: mgr },
          config,
        });
      }
      const ext = { memoryContextManager: mgr };
      seedStaticMemoryPaths(ctx, ext);
      if (phase === 'retained compact') {
        // Check the restored root baseline after the real first-turn seed.
        await rewrite(
          root,
          '---\ntrigger: glob\nglob: src/**\n---\nretained root edit\n@../docs/companion.md',
        );
        expect(JSON.stringify(await getChangedFiles(ctx, mgr))).toContain(
          'retained root edit',
        );
      }
      if (phase !== 'resume with pending edit') {
        expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
        await rewrite(child, 'changed imported body');
      }
      const [update] = await getRelevantMemoriesAttachments(ctx, ext);
      expect(update.files).toHaveLength(1);
      expect(update.files[0]).toMatchObject({ filePath: root, rule: true });
      expect(update.files[0].content).toContain('changed imported body');
      expect(update.files[0].content).not.toContain('original imported body');
      expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
      expect(ctx.fileReadState.has(child)).toBe(false);
      plugin.enabled = false;
      await mgr.refresh();
      await rewrite(child, 'disabled imported body');
      expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
      expect(ctx.pluginRuleReadStates?.has(root)).toBe(false);
      if (phase === 'live') {
        plugin.enabled = true;
        await mgr.refresh();
        seedStaticMemoryPaths(ctx, ext);
        await mgr.discoverContext(path.join(project, 'src/b.ts'), [project]);
        const [enabled] = await getRelevantMemoriesAttachments(ctx, ext);
        expect(enabled.files[0].content).toContain('disabled imported body');
        await rewrite(child, 're-enabled imported body');
        const [changed] = await getRelevantMemoriesAttachments(ctx, ext);
        expect(changed.files[0].content).toContain('re-enabled imported body');
      }
    },
  );

  it('updates shared nested imports without duplicate standalone files and retries discarded updates', async () => {
    const child = await write('docs/child.md', 'original child');
    await write('docs/parent.md', 'parent\n@./child.md');
    for (const name of ['a', 'b'])
      await write(
        `rules/${name}.md`,
        '---\ntrigger: glob\nglob: src/**\n---\nroot\n@../docs/parent.md',
      );
    await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    expect(
      (await getRelevantMemoriesAttachments(ctx, ext))[0].files,
    ).toHaveLength(2);
    await rewrite(child, 'changed child');
    const rollback = snapshotAttachmentDeltaState(ctx);
    expect(
      (await getRelevantMemoriesAttachments(ctx, ext))[0].files,
    ).toHaveLength(2);
    rollback();
    const [retry] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(retry.files).toHaveLength(2);
    for (const file of retry.files)
      expect(file.content).toContain('changed child');
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
    await rewrite(child, 'accepted child');
    const accept = snapshotAttachmentDeltaState(ctx);
    const [accepted] = await getRelevantMemoriesAttachments(ctx, ext);
    accept([createAttachmentMessage(accepted)]);
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
  });

  it('keeps an import update pending until its Read deny is removed', async () => {
    const child = await write('docs/companion.md', 'original imported body');
    await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\nroot\n@../docs/companion.md',
    );
    await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    await getRelevantMemoriesAttachments(ctx, ext);
    await rewrite(child, 'UPDATED_DEPENDENCY');
    ctx.permissionPaths!.rules.deny = { session: [`Read(/${child})`] };
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
    ctx.permissionPaths!.rules.deny = {};
    const [update] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(update.files[0].content).toContain('UPDATED_DEPENDENCY');
  });

  it('uses manifest files/directories instead of the convention directory and deduplicates overlaps', async () => {
    await write('rules/ignored.md', 'convention must not load');
    const selected = await write(
      'instructions/selected.md',
      '---\nalwaysApply: true\n---\nselected body',
    );
    const plugin = await load({
      rules: ['./instructions', './instructions/selected.md'],
    });
    expect(plugin.rulesPath).toBeUndefined();
    expect(plugin.rulesPaths).toHaveLength(2);
    expect((await validatePlugin(pluginDir)).valid).toBe(true);
    await mgr.refresh();
    expect(mgr.getPluginMemory()).not.toContain('convention must not load');
    expect(mgr.getPluginMemory().match(/selected body/g)).toHaveLength(1);
    expect(mgr.getRuleFileStates().map((r) => r.rulePath)).toEqual([selected]);
  });

  it('loads CLI triggers under restricted sources and matches globs relative to the project', async () => {
    allowed = ['project'];
    const globRule = await write(
      'rules/typescript.md',
      '---\npaths: src/**/*.ts\n---\ntypescript rule',
    );
    await write('rules/manual.md', '---\nalwaysApply: false\n---\nmanual body');
    await write(
      'rules/model.md',
      '---\ntrigger: model_decision\ndescription: Review database migrations\n---\nmodel body',
    );
    await load();
    await mgr.refresh();
    expect(mgr.getPluginMemory()).toBe('');
    expect(mgr.getUserContext()['modelDecisionRules']).toContain(
      'Review database migrations',
    );
    expect(JSON.stringify(mgr.getUserContext())).not.toContain('model body');
    const ctx = context();
    seedStaticMemoryPaths(ctx, { memoryContextManager: mgr });
    expect(
      await mgr.discoverContext(path.join(project, 'docs/a.md'), [project]),
    ).toBe('');
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    const attachments = await getRelevantMemoriesAttachments(ctx, {
      memoryContextManager: mgr,
    });
    expect(attachments[0]?.files).toEqual([
      expect.objectContaining({
        filePath: globRule,
        content: 'typescript rule',
        rule: true,
      }),
    ]);
    const message = createAttachmentMessage(attachments[0]);
    const limited = limitProjectInstructionHistory(
      [message],
      { rules: 0, agentsMd: 1024 },
      project,
    );
    expect(
      JSON.stringify(
        limited.boundedMessages.map((m) =>
          m.type === 'attachment'
            ? restoreAttachment(m.attachment)?.toUserMessages()
            : m,
        ),
      ),
    ).not.toContain('typescript rule');
    expect(ctx.readFileState.get(globRule)?.isPartialView).toBe(true);
    expect(
      await mgr.discoverContext(path.join(project, 'src/b.ts'), [project]),
    ).toBe('');
    expect(
      await getRelevantMemoriesAttachments(ctx, { memoryContextManager: mgr }),
    ).toEqual([]);
    expect(mgr.getCategorizedPathsWithJit()?.plugin).toContain(globRule);
  });

  it('continues honoring explicit Read deny rules for plugin cache files', async () => {
    const file = await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\ndenied body',
    );
    await load();
    await mgr.refresh();
    const ctx = context();
    seedStaticMemoryPaths(ctx, { memoryContextManager: mgr });
    ctx.permissionPaths = {
      rules: { allow: {}, deny: { session: [`Read(/${file})`] }, ask: {} },
      additionalDirectories: [],
    };
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    expect(
      await getRelevantMemoriesAttachments(ctx, { memoryContextManager: mgr }),
    ).toEqual([]);
  });

  it('removes startup, model-selection and discovered plugin rules after disable and refresh', async () => {
    const always = await write('rules/always.md', 'always body');
    const glob = await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\nglob body',
    );
    await write(
      'rules/model.md',
      '---\ntrigger: model_decision\ndescription: Model selection\n---\nmodel body',
    );
    const plugin = await load();
    await mgr.refresh();
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    plugin.enabled = false;
    await mgr.refresh();
    expect(mgr.getPluginMemory()).toBe('');
    expect(mgr.getUserContext()['modelDecisionRules']).toBeUndefined();
    expect(mgr.getLoadedPaths().has(always)).toBe(false);
    expect(mgr.getLoadedPaths().has(glob)).toBe(false);
    expect(
      await mgr.discoverContext(path.join(project, 'src/b.ts'), [project]),
    ).toBe('');
    plugin.enabled = true;
    await mgr.refresh();
    expect(mgr.getPluginMemory()).toContain('always body');
  });

  it.each(['first turn', 'after compaction'])(
    'emits already-discovered plugin glob rules when seeding %s',
    async (phase) => {
      await write('rules/always.md', 'always body');
      const glob = await write(
        'rules/glob.md',
        '---\ntrigger: glob\nglob: src/**\n---\nglob body',
      );
      await load();
      await mgr.refresh();
      const ctx = context();
      const ext = { memoryContextManager: mgr };
      if (phase === 'after compaction') seedStaticMemoryPaths(ctx, ext);
      await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);

      if (phase === 'after compaction') {
        const history = (await getRelevantMemoriesAttachments(ctx, ext)).map(
          createAttachmentMessage,
        );
        expect(history).toHaveLength(1);
        await rewrite(
          glob,
          '---\ntrigger: glob\nglob: src/**\n---\nrefreshed glob body',
        );
        await mgr.refresh('compact');
        await finalizePostCompact({
          workingHistory: history,
          newHistory: [],
          targetDir: project,
          ctx,
          externalContext: ext,
          config,
        });
      }

      seedStaticMemoryPaths(ctx, ext);
      const attachments = await getRelevantMemoriesAttachments(ctx, ext);
      expect(attachments).toHaveLength(1);
      expect(attachments[0].files).toEqual([
        expect.objectContaining({
          filePath: glob,
          content:
            phase === 'after compaction' ? 'refreshed glob body' : 'glob body',
          rule: true,
        }),
      ]);
      expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
    },
  );

  it('rolls back plugin sources, metadata and expanded bodies together after a failed refresh', async () => {
    const file = await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\noriginal body',
    );
    await load();
    await mgr.refresh();
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    await rewrite(file, '---\ntrigger: manual\n---\nnew body');
    plugins = [];
    vi.spyOn(config, 'getImportFormat').mockImplementationOnce(() => {
      throw new Error('refresh failure');
    });
    await expect(mgr.refresh()).rejects.toThrow('refresh failure');
    expect(mgr.isPluginRulePath(file)).toBe(true);
    expect(mgr.getPluginRuleMetadata(file)?.trigger).toBe('glob');
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    const [attachment] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(attachment.files[0].content).toBe('original body');
  });

  it('applies plugin trigger and source changes only after memory refresh', async () => {
    const file = await write(
      'rules/manual.md',
      '---\ntrigger: manual\n---\nmanual body',
    );
    await load();
    await mgr.refresh();
    await rewrite(file, '---\ntrigger: glob\nglob: src/**\n---\nglob body');
    expect(
      await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]),
    ).toBe('');
    await mgr.refresh();
    expect(
      await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]),
    ).toContain('glob body');

    plugins = [];
    await mgr.refresh();
    await load();
    expect(
      await mgr.discoverContext(path.join(project, 'src/b.ts'), [project]),
    ).toBe('');
    await mgr.refresh();
    expect(
      await mgr.discoverContext(path.join(project, 'src/b.ts'), [project]),
    ).toContain('glob body');
  });

  it.each(['current attachment', 'legacy attachment'])(
    'detects edits made before resuming a rule (%s)',
    async (phase) => {
      const file = await write(
        'rules/glob.md',
        '---\ntrigger: glob\nglob: src/**\n---\noriginal body',
      );
      await load();
      await mgr.refresh();
      const ctx = context();
      const ext = { memoryContextManager: mgr };
      seedStaticMemoryPaths(ctx, ext);
      await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
      const saved = JSON.parse(
        JSON.stringify(
          (await getRelevantMemoriesAttachments(ctx, ext)).map(
            createAttachmentMessage,
          ),
        ),
      );
      if (phase === 'legacy attachment') {
        for (const message of saved) {
          for (const file of message.attachment.files) delete file.readState;
        }
      }
      await rewrite(
        file,
        '---\ntrigger: glob\nglob: src/**\n---\nchanged body',
      );
      const resumed = new MemoryContextManager(config);
      await resumed.refresh();
      resumed.restoreJitPathsFromMessages(saved);
      const restored = context();
      restoreAttachmentTranscriptState(restored, saved);
      expect(restored.fileReadState.has(file)).toBe(false);
      seedStaticMemoryPaths(restored, { memoryContextManager: resumed });
      const changes = await getChangedFiles(restored, resumed);
      expect(changes).toHaveLength(1);
      expect(JSON.stringify(changes)).toContain('changed body');
      expect(changes[0]).toMatchObject({
        autoInjectedPluginRule: true,
        rule: true,
      });
      expect(await getChangedFiles(restored, resumed)).toEqual([]);
      expect(
        await getRelevantMemoriesAttachments(restored, {
          memoryContextManager: resumed,
        }),
      ).toEqual([]);
    },
  );

  it('delivers expanded plugin imports once and keeps the discovered raw baseline', async () => {
    const companion = await write('docs/companion.md', 'IMPORTED_COMPANION');
    const file = await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\noriginal body\n@../docs/companion.md',
    );
    await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    const discovered = await mgr.discoverContext(
      path.join(project, 'src/a.ts'),
      [project],
    );
    expect(discovered).toContain('IMPORTED_COMPANION');
    // Attachment delivery must use the discovered version, not reread a newer file.
    await rewrite(file, '---\ntrigger: manual\n---\nlater edit');
    const [attachment] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(attachment.files).toHaveLength(1);
    expect(attachment.files[0]).toMatchObject({
      filePath: file,
      ruleGlobs: ['src'],
    });
    expect(attachment.files[0].content).toContain('IMPORTED_COMPANION');
    expect(attachment.files[0].content).not.toContain('later edit');
    expect(ctx.loadedNestedMemoryPaths.has(companion)).toBe(true);
    expect(JSON.stringify(await getChangedFiles(ctx, mgr))).toContain(
      'later edit',
    );
  });

  it('does not disclose a denied import through an expanded plugin rule', async () => {
    const companion = await write('docs/companion.md', 'DENIED_IMPORT');
    await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\nroot body\n@../docs/companion.md',
    );
    await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    ctx.permissionPaths!.rules.deny = { session: [`Read(/${companion})`] };
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
    ctx.permissionPaths!.rules.deny = {};
    const attachments = await getRelevantMemoriesAttachments(ctx, ext);
    expect(JSON.stringify(attachments[0].toUserMessages())).toContain(
      'DENIED_IMPORT',
    );
  });

  it('does not emit a workspace import twice alongside its owning plugin rule', async () => {
    const companion = normalizePath(path.join(project, 'companion.md'));
    await fs.writeFile(companion, 'WORKSPACE_IMPORT');
    await write(
      'rules/glob.md',
      `---\ntrigger: glob\nglob: src/**\n---\nroot body\n@${companion}`,
    );
    await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    const [attachment] = await getRelevantMemoriesAttachments(ctx, ext);
    expect(attachment.files).toHaveLength(1);
    expect(attachment.files[0].content.match(/WORKSPACE_IMPORT/g)).toHaveLength(
      1,
    );
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
  });

  it('does not restore disabled plugin rules from retained attachments', async () => {
    const file = await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\nglob body',
    );
    const plugin = await load();
    await mgr.refresh();
    const ctx = context();
    seedStaticMemoryPaths(ctx, { memoryContextManager: mgr });
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    const [attachment] = await getRelevantMemoriesAttachments(ctx, {
      memoryContextManager: mgr,
    });
    const message = createAttachmentMessage(attachment);
    plugin.enabled = false;
    await mgr.refresh();
    mgr.restoreJitPathsFromMessages([message]);
    expect(mgr.getLoadedPaths().has(file)).toBe(false);
  });

  it.each(['always_on', 'glob'])(
    'stops automatic %s edit tracking after disable, including restored deltas',
    async (trigger) => {
      const header = `---\ntrigger: ${trigger}\nglob: src/**\n---\n`;
      const file = await write('rules/tracked.md', header + 'original body');
      const plugin = await load();
      await mgr.refresh();
      const ctx = context();
      const ext = { memoryContextManager: mgr };
      seedStaticMemoryPaths(ctx, ext);
      if (trigger === 'glob') {
        await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
        await getRelevantMemoriesAttachments(ctx, ext);
      }
      await rewrite(file, header + 'enabled edit');
      const changes = await getChangedFiles(ctx, mgr);
      expect(changes).toHaveLength(1);
      expect(JSON.stringify(changes)).toContain('enabled edit');
      const restored = context();
      const saved = JSON.parse(
        JSON.stringify(createAttachmentMessage(changes[0])),
      );
      restoreAttachment(saved.attachment)!.restoreAttachmentContext(restored);

      plugin.enabled = false;
      await mgr.refresh();
      await rewrite(file, header + 'disabled edit');
      for (const state of [ctx, restored]) {
        expect(await getChangedFiles(state, mgr)).toEqual([]);
        expect(state.readFileState.has(file)).toBe(false);
        expect(state.fileReadState.has(file)).toBe(false);
      }

      plugin.enabled = true;
      await mgr.refresh();
      seedStaticMemoryPaths(ctx, ext);
      if (trigger === 'glob') {
        await mgr.discoverContext(path.join(project, 'src/b.ts'), [project]);
        expect(await getRelevantMemoriesAttachments(ctx, ext)).toHaveLength(1);
      }
      await rewrite(file, header + 're-enabled edit');
      expect(JSON.stringify(await getChangedFiles(ctx, mgr))).toContain(
        're-enabled edit',
      );
    },
  );

  it('keeps explicit file reads independent of plugin enablement', async () => {
    const file = await write(
      'rules/explicit.md',
      '---\ntrigger: always_on\n---\noriginal body',
    );
    const plugin = await load();
    await mgr.refresh();
    const ctx = context();
    seedStaticMemoryPaths(ctx, { memoryContextManager: mgr });
    expect((await generateFileAttachment(file, 'at-mention', ctx))?.type).toBe(
      'file',
    );
    plugin.enabled = false;
    await mgr.refresh();
    await rewrite(file, 'explicitly read file changed');
    expect(JSON.stringify(await getChangedFiles(ctx, mgr))).toContain(
      'explicitly read file changed',
    );
  });

  it('keeps an earlier explicit read independent when restoring a later rule attachment', async () => {
    const file = await write(
      'rules/glob.md',
      '---\ntrigger: glob\nglob: src/**\n---\noriginal body',
    );
    const plugin = await load();
    await mgr.refresh();
    const ctx = context();
    const ext = { memoryContextManager: mgr };
    seedStaticMemoryPaths(ctx, ext);
    const explicit = await generateFileAttachment(file, 'at-mention', ctx);
    expect(explicit?.type).toBe('file');
    await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
    const memories = await getRelevantMemoriesAttachments(ctx, ext);
    const saved = JSON.parse(
      JSON.stringify([explicit!, ...memories].map(createAttachmentMessage)),
    );
    const restored = context();
    restoreAttachmentTranscriptState(restored, saved);
    expect(
      restored.readFileState.get(file)?.autoInjectedPluginRule,
    ).toBeUndefined();
    plugin.enabled = false;
    await mgr.refresh();
    await rewrite(file, 'explicit read still tracked');
    expect(JSON.stringify(await getChangedFiles(restored, mgr))).toContain(
      'explicit read still tracked',
    );
  });

  it.each(['manual', 'model_decision', 'always_on', 'deleted'])(
    'revalidates discovered glob rules on reload (%s)',
    async (trigger) => {
      const file = await write(
        'rules/transition.md',
        '---\ntrigger: glob\nglob: src/**\n---\noriginal body',
      );
      await load();
      await mgr.refresh();
      const ctx = context();
      const ext = { memoryContextManager: mgr };
      seedStaticMemoryPaths(ctx, ext);
      await mgr.discoverContext(path.join(project, 'src/a.ts'), [project]);
      const retained = createAttachmentMessage(
        new RelevantMemoriesAttachment({
          type: 'relevant_memories',
          files: [
            {
              filePath: file,
              content: 'original body',
              memoryType: 'jit',
              rule: true,
            },
          ],
        }),
      );
      if (trigger === 'deleted') {
        await fs.unlink(file);
      } else {
        await rewrite(
          file,
          `---\ntrigger: ${trigger}\ndescription: Choose this rule\n---\nupdated body`,
        );
      }
      await mgr.refresh();
      mgr.restoreJitPathsFromMessages([retained]);
      expect(mgr.getJitDiscoveredPaths().plugin ?? []).not.toContain(file);
      expect(mgr.getLoadedPaths().has(file)).toBe(trigger === 'always_on');
      seedStaticMemoryPaths(ctx, ext);
      expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
      expect(mgr.getPluginMemory().includes('updated body')).toBe(
        trigger === 'always_on',
      );
      if (trigger === 'model_decision') {
        expect(mgr.getUserContext()['modelDecisionRules']).toContain(
          'Choose this rule',
        );
      }
    },
  );

  it('bounds plugin rules by the existing automatic rule limit', async () => {
    const file = await write(
      'rules/large.md',
      'x'.repeat(PROJECT_INSTRUCTION_LIMITS.rules.fileBytes + 100),
    );
    await load();
    await mgr.refresh();
    expect(mgr.getProjectInstructionBytes().rules).toBeLessThanOrEqual(
      PROJECT_INSTRUCTION_LIMITS.rules.fileBytes,
    );
    expect(mgr.getPluginMemory()).toContain('Use Read');
    expect(
      mgr.getRuleFileStates().find((r) => r.rulePath === file)?.isPartialView,
    ).toBe(true);
  });

  it.each(['restored-variant', 'edited'])(
    'ranks %s plugin rule history against its triggering trusted root',
    async (phase) => {
      const root = path.join(project, 'packages', 'service');
      await fs.mkdir(path.join(root, '.git'), { recursive: true });
      await write(
        'rules/unrelated.md',
        '---\ntrigger: glob\nglob: docs/**\n---\n' + 'OTHER_BODY'.repeat(100),
      );
      const header = '---\ntrigger: glob\nglob: src/api/**\n---\n';
      const related = await write(
        `rules/${CONFIG_DIR}/rules/related.md`,
        header + 'TARGET_BODY',
      );
      await load();
      await mgr.refresh();
      const ctx = context();
      seedStaticMemoryPaths(ctx, { memoryContextManager: mgr });
      const history = [];
      for (const target of ['docs/a.md', 'src/api/a.ts']) {
        await mgr.discoverContext(path.join(root, target), [project, root]);
        const [attachment] = await getRelevantMemoriesAttachments(ctx, {
          memoryContextManager: mgr,
        });
        history.push(createAttachmentMessage(attachment));
      }
      const saved = JSON.parse(JSON.stringify(history));
      if (phase === 'restored-variant') {
        for (const message of saved) {
          for (const file of message.attachment.files) {
            file.filePath = `${path.dirname(file.filePath)}/./${path.basename(file.filePath)}`;
            if (process.platform === 'darwin' || process.platform === 'win32') {
              file.filePath = file.filePath.toUpperCase();
            }
            if (process.platform === 'win32') {
              file.filePath = file.filePath.replaceAll('/', '\\');
            }
          }
        }
        mgr = new MemoryContextManager(config);
        await mgr.refresh();
        mgr.restoreJitPathsFromMessages(saved);
      }
      let targetBody = 'TARGET_BODY';
      let budget = Buffer.byteLength(targetBody);
      if (phase === 'edited') {
        targetBody = 'TARGET_EDIT';
        await rewrite(related, header + targetBody);
        const [change] = await getChangedFiles(ctx, mgr);
        expect(change.type).toBe('edited_text_file');
        if (change.type !== 'edited_text_file') {
          throw new Error('Expected a text delta');
        }
        saved[1] = JSON.parse(JSON.stringify(createAttachmentMessage(change)));
        budget = Buffer.byteLength(change.snippet);
      }
      const focus = createAttachmentMessage(
        new FileAttachment({
          type: 'file',
          filename: path.join(root, 'src/api/a.ts'),
          displayPath: 'src/api/a.ts',
          content: 'work file',
        }),
      );
      const messages = [...saved, focus];
      const { boundedMessages } = limitProjectInstructionHistory(
        messages,
        { rules: budget, agentsMd: 0 },
        project,
      );
      const modelMessages = boundedMessages.map((m) =>
        m.type === 'attachment'
          ? restoreAttachment(m.attachment)?.toUserMessages()
          : m,
      );
      expect(JSON.stringify(modelMessages)).toContain(targetBody);
      expect(JSON.stringify(modelMessages)).not.toContain('OTHER_BODY');
      expect(boundedMessages.map((message) => message.uuid)).toEqual(
        messages.map((message) => message.uuid),
      );
      expect(saved[0].attachment.files[0].ruleGlobBaseDir).toBe(
        normalizePath(root),
      );
      expect(mgr.getPluginRuleGlobBaseDir(related)).toBe(normalizePath(root));
    },
  );
});
