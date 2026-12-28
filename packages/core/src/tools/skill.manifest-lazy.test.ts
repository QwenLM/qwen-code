/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Content } from '@google/genai';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SkillTool } from './skill.js';
import type { Config } from '../config/config.js';
import { SkillManager } from '../skills/skill-manager.js';
import { materializeBundledSkillFromManifest } from '../skills/bundled-skills-manifest.js';
import type { SkillConfig } from '../skills/types.js';
import {
  buildSkillLlmContent,
  clearCollectedSkillEntriesCache,
} from './skill-utils.js';
import { ToolNames } from './tool-names.js';
import { content, fnCall, fnResponse } from '../test-utils/model-fixtures.js';

vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => ({
    isEnabled: vi.fn().mockReturnValue(true),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));
vi.mock('../skills/skill-manager.js');
vi.mock('../hooks/registerSkillHooks.js', () => ({
  registerSkillHooks: vi.fn().mockReturnValue(1),
}));
vi.mock('../skills/skill-curator.js', () => ({
  recordAutoSkillUsage: vi.fn().mockResolvedValue(false),
}));
vi.mock('../telemetry/index.js', () => ({
  logSkillLaunch: vi.fn(),
  recordSkillInvocation: vi.fn(),
  SkillLaunchEvent: class {
    constructor(
      public skill_name: string,
      public success: boolean,
      public prompt_id: string = '',
    ) {}
  },
}));

const MockedSkillManager = vi.mocked(SkillManager);

function hasUnloadedSkillBody(skill: SkillConfig): boolean {
  return (
    typeof Object.getOwnPropertyDescriptor(skill, 'body')?.get === 'function'
  );
}

describe('SkillTool manifest-backed lazy skills', () => {
  let config: Config;
  let skillTool: SkillTool;
  let mockSkillManager: SkillManager;
  const healthySkill: SkillConfig = {
    name: 'code-review',
    description: 'Specialized skill for reviewing code quality',
    level: 'project',
    filePath: '/project/.qwen/skills/code-review/SKILL.md',
    body: 'Review code for quality and best practices.',
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    clearCollectedSkillEntriesCache();
    config = {
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      enableReviewWorkflow: vi.fn().mockResolvedValue(undefined),
      enableAutofixPrTool: vi.fn().mockResolvedValue(undefined),
      getAutoSkillEnabled: vi.fn().mockReturnValue(true),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      isExplicitlyTrustedFolder: vi.fn().mockReturnValue(true),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getSkillManager: vi.fn(),
      getLlmClient: vi.fn().mockReturnValue(undefined),
      getModelInvocableCommandsProvider: vi.fn().mockReturnValue(null),
      getModelInvocableCommandsExecutor: vi.fn().mockReturnValue(null),
      getPermissionManager: vi
        .fn()
        .mockReturnValue({ addSessionAllowRule: vi.fn() }),
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      isSkillEnabled: vi.fn(() => true),
    } as unknown as Config;
    mockSkillManager = {
      listSkills: vi.fn().mockResolvedValue([healthySkill]),
      loadSkill: vi.fn(),
      loadSkillForRuntime: vi.fn(),
      addChangeListener: vi.fn(() => () => {}),
      getParseErrors: vi.fn().mockReturnValue(new Map()),
      hasDiscoveryErrors: vi.fn().mockReturnValue(false),
      hasDiscoveryReadErrors: vi.fn().mockReturnValue(false),
      getCachedSkills: vi.fn().mockReturnValue([healthySkill]),
      isSkillActive: vi.fn().mockReturnValue(true),
    } as unknown as SkillManager;
    MockedSkillManager.mockImplementation(() => mockSkillManager);
    vi.mocked(config.getSkillManager).mockReturnValue(mockSkillManager);
    skillTool = new SkillTool(config);
    await vi.runAllTimersAsync();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    clearCollectedSkillEntriesCache(mockSkillManager);
  });

  const setSkills = (skills: SkillConfig[]) => {
    vi.mocked(mockSkillManager.listSkills).mockResolvedValue(skills);
    vi.mocked(mockSkillManager.getCachedSkills).mockReturnValue(skills);
  };
  const skillPair = (id: string, skill: string, output: string): Content[] => [
    content('model', fnCall(ToolNames.SKILL, { skill }, id)),
    content('user', fnResponse(ToolNames.SKILL, { output }, id)),
  ];
  const restore = (history: Content[]) =>
    skillTool.restoreLoadedSkillsFromHistory(history);
  const expectLoadedNames = (...names: string[]) =>
    expect(skillTool.getLoadedSkillNames()).toEqual(new Set(names));
  const expectLoadedContents = (...contents: string[]) =>
    expect(skillTool.getLoadedSkillContents()).toEqual(new Set(contents));

  it('keeps healthy skills available when a loaded lazy bundled skill becomes unreadable on refresh', async () => {
    const tempDir = fsSync.mkdtempSync(
      path.join(os.tmpdir(), 'skill-refresh-lazy-'),
    );
    try {
      const damagedDir = path.join(tempDir, 'damaged-lazy');
      fsSync.mkdirSync(damagedDir, { recursive: true });
      const damagedPath = path.join(damagedDir, 'SKILL.md');
      fsSync.writeFileSync(
        damagedPath,
        '---\nname: damaged-lazy\ndescription: Damaged\n---\n\nDamaged body.\n',
        'utf8',
      );
      const entry = {
        dirName: 'damaged-lazy',
        relativeFilePath: 'damaged-lazy/SKILL.md',
        name: 'damaged-lazy',
        description: 'Damaged',
      };
      const initialLazy = materializeBundledSkillFromManifest(entry, tempDir);
      setSkills([initialLazy, healthySkill]);
      const expected = buildSkillLlmContent(
        path.dirname(initialLazy.filePath),
        'Damaged body.',
        initialLazy,
        config,
      );
      await restore(skillPair('lazy-call', 'damaged-lazy', expected));
      expectLoadedNames('damaged-lazy');
      expectLoadedContents(expected);

      fsSync.rmSync(damagedPath);
      const freshLazy = materializeBundledSkillFromManifest(entry, tempDir);
      setSkills([freshLazy, healthySkill]);
      await expect(skillTool.refreshSkills()).resolves.toBeUndefined();
      expect(skillTool.getAvailableSkillNames()).toContain(healthySkill.name);
      expectLoadedNames();
    } finally {
      fsSync.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not read or fail on lazy manifest-backed bundled skills while restoring history', async () => {
    const lazy = materializeBundledSkillFromManifest(
      {
        dirName: 'missing-on-resume',
        relativeFilePath: 'missing-on-resume/SKILL.md',
        name: 'missing-on-resume',
        description: 'Unavailable on resume',
      },
      '/nonexistent-bundled-root',
    );
    setSkills([lazy]);

    await expect(restore([])).resolves.toBeUndefined();
    expect(hasUnloadedSkillBody(lazy)).toBe(true);

    await expect(
      restore(skillPair('missing-call', 'missing-on-resume', 'saved body')),
    ).resolves.toBeUndefined();
    expect(hasUnloadedSkillBody(lazy)).toBe(true);
    expectLoadedNames();
    expectLoadedContents();
  });

  it('restores a healthy lazy bundled skill referenced by history without reading unreferenced ones', async () => {
    const tempDir = fsSync.mkdtempSync(
      path.join(os.tmpdir(), 'skill-lazy-restore-'),
    );
    try {
      const referencedDir = path.join(tempDir, 'referenced');
      const unreferencedDir = path.join(tempDir, 'unreferenced');
      fsSync.mkdirSync(referencedDir, { recursive: true });
      fsSync.mkdirSync(unreferencedDir, { recursive: true });
      fsSync.writeFileSync(
        path.join(referencedDir, 'SKILL.md'),
        '---\nname: referenced\ndescription: Referenced\n---\n\nReferenced lazy body.\n',
        'utf8',
      );
      fsSync.writeFileSync(
        path.join(unreferencedDir, 'SKILL.md'),
        '---\nname: unreferenced\ndescription: Unreferenced\n---\n\nUnreferenced lazy body.\n',
        'utf8',
      );
      const referenced = materializeBundledSkillFromManifest(
        {
          dirName: 'referenced',
          relativeFilePath: 'referenced/SKILL.md',
          name: 'referenced',
          description: 'Referenced',
        },
        tempDir,
      );
      const unreferenced = materializeBundledSkillFromManifest(
        {
          dirName: 'unreferenced',
          relativeFilePath: 'unreferenced/SKILL.md',
          name: 'unreferenced',
          description: 'Unreferenced',
        },
        tempDir,
      );
      setSkills([referenced, unreferenced]);

      await restore([]);
      expect(hasUnloadedSkillBody(referenced)).toBe(true);
      expect(hasUnloadedSkillBody(unreferenced)).toBe(true);

      const expectedOutput = buildSkillLlmContent(
        path.dirname(referenced.filePath),
        'Referenced lazy body.',
        referenced,
        config,
      );
      await restore(skillPair('lazy-call', 'referenced', expectedOutput));
      expectLoadedNames('referenced');
      expectLoadedContents(expectedOutput);
      expect(hasUnloadedSkillBody(referenced)).toBe(false);
      expect(hasUnloadedSkillBody(unreferenced)).toBe(true);
    } finally {
      fsSync.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
