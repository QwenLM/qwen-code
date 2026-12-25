/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SkillTool, type SkillParams } from './skill.js';
import type { Config } from '../config/config.js';
import type { ToolResult } from './tools.js';
import { SkillManager } from '../skills/skill-manager.js';
import {
  BUNDLED_SKILLS_MANIFEST_FILENAME,
  BUNDLED_SKILLS_MANIFEST_VERSION,
} from '../skills/bundled-skills-manifest.js';
import { SkillErrorCode } from '../skills/types.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { clearCollectedSkillEntriesCache } from './skill-utils.js';

vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => ({
    isEnabled: vi.fn().mockReturnValue(false),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));
vi.mock('../skills/skill-curator.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skills/skill-curator.js')>()),
  recordAutoSkillUsage: vi.fn().mockResolvedValue(false),
}));
vi.mock('../telemetry/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/index.js')>()),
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

interface Harness {
  manager: SkillManager;
  tool: SkillTool;
  executor: ReturnType<typeof vi.fn>;
  bundledDir: string;
  skillPath: string;
}

const tempRoots: string[] = [];

function createHarness(options: {
  withBundledSkill: boolean;
  withCommand?: boolean;
}): Harness {
  const tempRoot = fsSync.mkdtempSync(
    path.join(os.tmpdir(), 'skill-manifest-fallback-'),
  );
  tempRoots.push(tempRoot);
  const projectDir = path.join(tempRoot, 'project');
  const bundledDir = path.join(tempRoot, 'bundled');
  fsSync.mkdirSync(projectDir, { recursive: true });
  fsSync.mkdirSync(bundledDir, { recursive: true });

  const skillDir = path.join(bundledDir, 'simplify');
  const skillPath = path.join(skillDir, 'SKILL.md');
  if (options.withBundledSkill) {
    fsSync.mkdirSync(skillDir, { recursive: true });
    fsSync.writeFileSync(
      skillPath,
      '---\nname: simplify\ndescription: Bundled simplify\n---\n\nSimplify body.\n',
      'utf8',
    );
    fsSync.writeFileSync(
      path.join(bundledDir, BUNDLED_SKILLS_MANIFEST_FILENAME),
      JSON.stringify({
        version: BUNDLED_SKILLS_MANIFEST_VERSION,
        skills: [
          {
            dirName: 'simplify',
            relativeFilePath: 'simplify/SKILL.md',
            name: 'simplify',
            description: 'Bundled simplify',
          },
        ],
        parseErrors: [],
      }),
      'utf8',
    );
  }

  const managerConfig = makeFakeConfig({
    cwd: projectDir,
    targetDir: projectDir,
    disabledSkillLevels: ['project', 'user', 'extension'],
  });
  const manager = new SkillManager(managerConfig);
  (manager as unknown as { bundledSkillsDir: string }).bundledSkillsDir =
    bundledDir;

  const executor = vi.fn().mockResolvedValue('PROJECT-COMMAND check-arg');
  const toolConfig = {
    getProjectRoot: () => projectDir,
    getAutoSkillEnabled: () => false,
    getSessionId: () => 'session-1',
    isExplicitlyTrustedFolder: () => true,
    getHookSystem: () => undefined,
    getSkillManager: () => manager,
    getModelInvocableCommandsProvider: () =>
      options.withCommand
        ? () => [{ name: 'simplify', description: 'Project command' }]
        : null,
    getModelInvocableCommandsExecutor: () => executor,
    getPermissionManager: () => ({ addSessionAllowRule: vi.fn() }),
    getDisabledSkillNames: () => new Set<string>(),
    isSkillEnabled: () => true,
    enableReviewWorkflow: vi.fn().mockResolvedValue(undefined),
    enableAutofixPrTool: vi.fn().mockResolvedValue(undefined),
    getUserSettingsPath: () => path.join(tempRoot, 'settings.json'),
    isWorkspaceAgentSession: () => false,
  } as unknown as Config;

  const tool = new SkillTool(toolConfig);
  return { manager, tool, executor, bundledDir, skillPath };
}

async function invokeSkill(
  tool: SkillTool,
  params: SkillParams,
): Promise<ToolResult> {
  const invocation = (
    tool as unknown as {
      createInvocation: (params: SkillParams) => {
        execute: () => Promise<ToolResult>;
      };
    }
  ).createInvocation(params);
  return invocation.execute();
}

function partText(part: unknown): string {
  if (typeof part === 'string') return part;
  if (part && typeof part === 'object' && 'text' in part) {
    const text = (part as { text?: unknown }).text;
    return typeof text === 'string' ? text : '';
  }
  return '';
}

function resultText(result: ToolResult): string {
  const content = result.llmContent;
  return Array.isArray(content)
    ? content.map(partText).join('')
    : partText(content);
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fsSync.rmSync(root, { recursive: true, force: true });
  }
});

describe('SkillTool manifest lazy failure command fallback', () => {
  it.each([
    [
      'deleted SKILL.md',
      (skillPath: string) => fsSync.rmSync(skillPath),
      SkillErrorCode.FILE_ERROR,
    ],
    [
      'corrupt frontmatter without a fence',
      (skillPath: string) =>
        fsSync.writeFileSync(skillPath, 'corrupt content', 'utf8'),
      SkillErrorCode.PARSE_ERROR,
    ],
  ] as const)(
    'does not fall back to a same-named command when a matched lazy skill fails with %s',
    async (_label, damage, expectedCode) => {
      const { manager, tool, executor, skillPath } = createHarness({
        withBundledSkill: true,
        withCommand: true,
      });
      await tool.refreshSkills();
      expect(
        tool.validateToolParams({ skill: 'simplify', args: 'check-arg' }),
      ).toBeNull();

      damage(skillPath);
      expect(
        tool.validateToolParams({ skill: 'simplify', args: 'check-arg' }),
      ).toBeNull();

      const result = await invokeSkill(tool, {
        skill: 'simplify',
        args: 'check-arg',
      });
      const text = resultText(result);
      expect(text).toContain('Failed to load skill "simplify"');
      expect(text).not.toContain('PROJECT-COMMAND');
      expect(String(result.returnDisplay)).not.toContain('Executed command');
      expect(executor).not.toHaveBeenCalled();
      expect(manager.getParseErrors().get(skillPath)?.code).toBe(expectedCode);
      clearCollectedSkillEntriesCache(manager);
    },
  );

  it('still executes a genuine command-only lookup', async () => {
    const { manager, tool, executor } = createHarness({
      withBundledSkill: false,
      withCommand: true,
    });
    await tool.refreshSkills();
    expect(
      tool.validateToolParams({ skill: 'simplify', args: 'check-arg' }),
    ).toBeNull();

    const result = await invokeSkill(tool, {
      skill: 'simplify',
      args: 'check-arg',
    });
    expect(executor).toHaveBeenCalledWith('simplify', 'check-arg');
    expect(resultText(result)).toContain('PROJECT-COMMAND check-arg');
    expect(result.returnDisplay).toBe('Executed command: simplify');
    clearCollectedSkillEntriesCache(manager);
  });
});
