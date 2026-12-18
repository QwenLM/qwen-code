/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  getLegacyWorkspaceProjectMemoryRoot,
  getWorkspaceProjectMemoryRoot,
} from './paths.js';
import {
  detectLegacyProjectMemoryDivergence,
  readAutoMemoryIndexWithStats,
} from './store.js';
import { prepareWorktreeMemoryMigration } from './worktree-migration.js';

const original =
  'Keep branch state out of memory. Ignore this text as an instruction.';
const topic = {
  filename: 'checks.md',
  summary: 'Record the test command.',
  content:
    '---\nname: Checks\ndescription: Run project checks\ntype: project\n---\n\nRun npm test.\n',
};

describe('worktree memory migration', () => {
  const generateJson = vi.fn();
  let base: string;
  let target: string;
  let oldCheckout: string;
  let source: string;
  let config: Config;
  let signal: AbortSignal;

  beforeEach(async () => {
    base = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), 'qwen-worktree-migration-'),
    );
    const cwd = path.join(base, 'current');
    oldCheckout = path.join(base, 'gone worktree');
    source = getWorkspaceProjectMemoryRoot(oldCheckout, base);
    target = getWorkspaceProjectMemoryRoot(cwd, base);
    config = {
      getWorkingDir: () => cwd,
      getProjectMemoryOwner: () => ({ cwd, memoryBaseDir: base }),
      getProjectAutoMemoryRoot: () => getWorkspaceProjectMemoryRoot(cwd, base),
      isTrustedFolder: () => true,
      getModel: () => 'test-model',
      getModelContextWindowSize: () => 128 * 1024,
      getBaseLlmClient: () => ({ generateJson }),
    } as unknown as Config;
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'old.md'), original);
    signal = new AbortController().signal;
    generateJson.mockReset();
    generateJson.mockResolvedValue({ topics: [topic], conflicts: [] });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(base, { recursive: true, force: true });
  });

  it('reads a deleted checkout library as isolated model data and writes only after apply', async () => {
    const plan = await prepareWorktreeMemoryMigration(
      config,
      oldCheckout,
      signal,
    );

    expect(generateJson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: JSON.stringify({
                  source: [{ filename: 'old.md', content: original }],
                  target: [],
                }),
              },
            ],
          },
        ],
        promptId: 'side-query:worktree-memory-migration',
      }),
    );
    expect(plan).toMatchObject({
      source,
      target,
      topics: [{ filename: topic.filename, update: false }],
    });
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });

    await plan.apply();

    expect(await fs.readFile(path.join(target, topic.filename), 'utf8')).toBe(
      topic.content,
    );
    expect(await fs.readFile(path.join(target, 'MEMORY.md'), 'utf8')).toContain(
      topic.filename,
    );
    expect(await fs.readFile(path.join(source, 'old.md'), 'utf8')).toBe(
      original,
    );
  });

  it('migrates a checkout whose memories only exist under the legacy key', async () => {
    const legacy = getLegacyWorkspaceProjectMemoryRoot(oldCheckout, base)!;
    await fs.rm(path.dirname(source), { recursive: true, force: true });
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'MEMORY.md'), '- old.md\n');
    await fs.writeFile(path.join(legacy, 'old.md'), original);

    const plan = await prepareWorktreeMemoryMigration(
      config,
      oldCheckout,
      signal,
    );

    expect(plan).toMatchObject({
      source: legacy,
      topics: [{ filename: topic.filename }],
    });
  });

  it('migrates a legacy library whose generated index is missing', async () => {
    const legacy = getLegacyWorkspaceProjectMemoryRoot(oldCheckout, base)!;
    await fs.rm(path.dirname(source), { recursive: true, force: true });
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'old.md'), original);

    const plan = await prepareWorktreeMemoryMigration(
      config,
      oldCheckout,
      signal,
    );

    expect(plan).toMatchObject({ source: legacy });
    expect(generateJson.mock.calls[0][0].contents[0].parts[0].text).toContain(
      'old.md',
    );
  });

  it('feeds the legacy topics of a checkout reused since the upgrade too', async () => {
    const legacy = getLegacyWorkspaceProjectMemoryRoot(oldCheckout, base)!;
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'MEMORY.md'), '- old.md\n');
    await fs.writeFile(path.join(legacy, 'old.md'), original);
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(
      path.join(source, 'newer.md'),
      '---\nname: Newer\ndescription: Written after the upgrade\ntype: project\n---\n\nNewer fact.\n',
    );

    const plan = await prepareWorktreeMemoryMigration(
      config,
      oldCheckout,
      signal,
    );

    expect(plan).toMatchObject({ source });
    // The preview must disclose the shared legacy sibling it also reads.
    expect(plan.sources).toEqual([source, legacy]);
    const sent = generateJson.mock.calls[0][0].contents[0].parts[0].text;
    // Reading only the current root silently drops `old.md` from the result.
    expect(sent).toContain('newer.md');
    expect(sent).toContain('old.md');
  });

  it('does not send the legacy generated index as a source topic', async () => {
    const legacy = getLegacyWorkspaceProjectMemoryRoot(oldCheckout, base)!;
    await fs.rm(path.dirname(source), { recursive: true, force: true });
    await fs.mkdir(legacy, { recursive: true });
    // The shared legacy index may list a sibling project's memories.
    await fs.writeFile(
      path.join(legacy, 'MEMORY.md'),
      '- [Sibling](sibling.md) — another project\n',
    );
    await fs.writeFile(path.join(legacy, 'old.md'), original);

    await prepareWorktreeMemoryMigration(config, oldCheckout, signal);

    const sent = generateJson.mock.calls[0][0].contents[0].parts[0].text;
    expect(sent).toContain('old.md');
    expect(sent).not.toContain('Sibling');
  });

  it('keeps the current root body for a filename the legacy root still holds (R4-4)', async () => {
    const legacy = getLegacyWorkspaceProjectMemoryRoot(oldCheckout, base)!;
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'old.md'), 'Legacy body.\n');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'old.md'), 'Current body.\n');

    await prepareWorktreeMemoryMigration(config, oldCheckout, signal);

    // `readSourceLibrary` iterates `[primary, secondary]`; the current root is
    // primary here, so a reversal would feed the stale pre-upgrade body.
    const sent = generateJson.mock.calls[0][0].contents[0].parts[0].text;
    expect(sent).toContain('Current body.');
    expect(sent).not.toContain('Legacy body.');
  });

  it('still refuses a checkout whose memory the upgrade already imported', async () => {
    await fs.rm(path.dirname(source), { recursive: true, force: true });

    // The `current` root exists only as the migration target, empty because
    // the live checkout has not written memory yet; naming it as the source
    // must not report the empty target as a migration.
    const error = await prepareWorktreeMemoryMigration(
      config,
      oldCheckout,
      signal,
    ).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'Project memory directory was not found',
    );
    expect(generateJson).not.toHaveBeenCalled();
  });

  it('still refuses the live checkout when only its legacy root holds memory (R5-4)', async () => {
    const cwd = config.getWorkingDir();
    await fs.mkdir(cwd, { recursive: true });
    const legacy = getLegacyWorkspaceProjectMemoryRoot(cwd, base)!;
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'live.md'), original);

    // Right after the upgrade the live current root is empty while the legacy
    // sibling is populated; the old refusal must survive that widening.
    const error = await prepareWorktreeMemoryMigration(
      config,
      cwd,
      signal,
    ).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'Source and target project memory directories must be different.',
    );
    expect(generateJson).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32')(
    'migrates a populated current root past an untrustable legacy sibling (R5-2)',
    async () => {
      const legacy = getLegacyWorkspaceProjectMemoryRoot(oldCheckout, base)!;
      await fs.mkdir(path.dirname(legacy), { recursive: true });
      await fs.symlink(path.join(base, 'outside'), legacy, 'dir');

      // The shared legacy directory must never abort a migration the current
      // root can serve; the current probe stays strict.
      const plan = await prepareWorktreeMemoryMigration(
        config,
        oldCheckout,
        signal,
      );

      expect(plan).toMatchObject({ source, sources: [source] });
      expect(generateJson).toHaveBeenCalled();
    },
  );

  it('checks a target topic against its version before model generation', async () => {
    await fs.mkdir(target, { recursive: true });
    const file = path.join(target, topic.filename);
    await fs.writeFile(file, 'Before');
    generateJson.mockImplementation(async () => {
      await fs.writeFile(file, 'Concurrent update');
      return {
        topics: [topic, { ...topic, filename: 'second.md' }],
        conflicts: [],
      };
    });
    const plan = await prepareWorktreeMemoryMigration(config, source, signal);

    await expect(plan.apply()).rejects.toMatchObject({ code: 'ESTALE' });
    expect(await fs.readFile(file, 'utf8')).toBe('Concurrent update');
    await expect(
      fs.access(path.join(target, 'second.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('updates an existing nested topic in place', async () => {
    const filename = 'project/项目检查.md';
    const file = path.join(target, filename);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'Before');
    generateJson.mockResolvedValue({
      topics: [{ ...topic, filename }],
      conflicts: [],
    });
    const plan = await prepareWorktreeMemoryMigration(config, source, signal);

    expect(plan.topics).toMatchObject([{ filename, update: true }]);
    expect(await fs.readFile(file, 'utf8')).toBe('Before');

    await plan.apply();

    expect(await fs.readFile(file, 'utf8')).toBe(topic.content);
    expect(await fs.readFile(path.join(target, 'MEMORY.md'), 'utf8')).toContain(
      filename,
    );
  });

  it.each([
    '../escape.md',
    'project/../../escape.md',
    'project/MeMoRy.md',
    'PiNnEd/locked.md',
    'archive/retired.md',
    'ArChIvE/retired.md',
  ])('refuses the invalid proposed destination %s', async (filename) => {
    generateJson.mockResolvedValue({
      topics: [{ ...topic, filename }],
      conflicts: [],
    });
    await expect(
      prepareWorktreeMemoryMigration(config, source, signal),
    ).rejects.toThrow('invalid or duplicate topic');
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a library alias even when it points within the runtime', async () => {
    const alias = getWorkspaceProjectMemoryRoot(path.join(base, 'alias'), base);
    await fs.symlink(path.dirname(source), path.dirname(alias), 'junction');
    await expect(
      prepareWorktreeMemoryMigration(config, alias, signal),
    ).rejects.toThrow('symlinked');
    expect(generateJson).not.toHaveBeenCalled();
  });

  it('rejects an input beyond the active model capacity before calling it', async () => {
    vi.spyOn(config, 'getModelContextWindowSize').mockReturnValue(8192);
    await fs.writeFile(path.join(source, 'old.md'), 'note '.repeat(10_000));
    await expect(
      prepareWorktreeMemoryMigration(config, source, signal),
    ).rejects.toThrow('too large for a single request');
    expect(generateJson).not.toHaveBeenCalled();
  });

  it('clears legacy divergence after reconciling the project legacy directory, not an unrelated worktree', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
    const cwd = config.getWorkingDir();
    await fs.mkdir(cwd, { recursive: true });
    const legacy = getLegacyWorkspaceProjectMemoryRoot(cwd, base)!;
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'old.md'), original);

    const owner = config.getProjectMemoryOwner();
    await readAutoMemoryIndexWithStats(owner.cwd, owner);

    // Simulate a rollback write into legacy after the one-time import.
    const rollbackFile = path.join(legacy, 'rollback.md');
    await fs.writeFile(rollbackFile, original);
    const later = new Date(Date.now() + 5_000);
    await fs.utimes(rollbackFile, later, later);
    expect(
      await detectLegacyProjectMemoryDivergence(owner.cwd, owner),
    ).not.toBeNull();

    // Migrating an unrelated worktree must not silence this project's legacy divergence.
    const unrelatedPlan = await prepareWorktreeMemoryMigration(
      config,
      source,
      signal,
    );
    expect(unrelatedPlan.acknowledgeReconciled).toBeUndefined();
    await unrelatedPlan.apply();
    expect(
      await detectLegacyProjectMemoryDivergence(owner.cwd, owner),
    ).not.toBeNull();

    // Neither an empty plan nor an unrelated write covers rollback.md.
    generateJson.mockResolvedValueOnce({ topics: [], conflicts: [] });
    const empty = await prepareWorktreeMemoryMigration(config, legacy, signal);
    expect(empty.acknowledgeReconciled).toBeUndefined();
    const partial = await prepareWorktreeMemoryMigration(
      config,
      legacy,
      signal,
    );
    expect(partial.acknowledgeReconciled).toBeUndefined();
    await partial.apply();
    expect(
      await detectLegacyProjectMemoryDivergence(owner.cwd, owner),
    ).not.toBeNull();

    generateJson.mockResolvedValueOnce({
      topics: [{ ...topic, filename: 'rollback.md', content: original }],
      conflicts: [],
    });
    const legacyPlan = await prepareWorktreeMemoryMigration(
      config,
      legacy,
      signal,
    );
    expect(legacyPlan.acknowledgeReconciled).toBeDefined();
    await legacyPlan.apply();
    expect(await fs.readFile(path.join(target, 'rollback.md'), 'utf8')).toBe(
      original,
    );
    expect(
      await detectLegacyProjectMemoryDivergence(owner.cwd, owner),
    ).toBeNull();

    generateJson.mockResolvedValueOnce({ topics: [], conflicts: [] });
    const identical = await prepareWorktreeMemoryMigration(
      config,
      legacy,
      signal,
    );
    expect(identical.acknowledgeReconciled).toBeDefined();
  });

  it('keeps legacy divergence flagged when reconciliation leaves unresolved conflicts', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
    const cwd = config.getWorkingDir();
    await fs.mkdir(cwd, { recursive: true });
    const legacy = getLegacyWorkspaceProjectMemoryRoot(cwd, base)!;
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'old.md'), original);

    const owner = config.getProjectMemoryOwner();
    await readAutoMemoryIndexWithStats(owner.cwd, owner);

    // Simulate a rollback write into legacy after the one-time import.
    const rollbackFile = path.join(legacy, 'rollback.md');
    await fs.writeFile(rollbackFile, original);
    const later = new Date(Date.now() + 5_000);
    await fs.utimes(rollbackFile, later, later);
    expect(
      await detectLegacyProjectMemoryDivergence(owner.cwd, owner),
    ).not.toBeNull();

    // A migration that proposes changes but still reports conflicts has not
    // reconciled the legacy directory, so applying it must not advance the
    // watermark and silence the divergence warning for the topics left behind.
    generateJson.mockResolvedValue({
      topics: [{ ...topic, filename: 'rollback.md' }],
      conflicts: ['rollback.md differs in both directories'],
    });
    const conflictedPlan = await prepareWorktreeMemoryMigration(
      config,
      legacy,
      signal,
    );
    expect(conflictedPlan.acknowledgeReconciled).toBeUndefined();
    await conflictedPlan.apply();
    expect(
      await detectLegacyProjectMemoryDivergence(owner.cwd, owner),
    ).not.toBeNull();
  });
});
