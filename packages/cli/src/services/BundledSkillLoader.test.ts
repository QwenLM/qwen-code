/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BundledSkillLoader } from './BundledSkillLoader.js';
import { skillArgsPath, writeSkillArgs } from './skill-args-file.js';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandKind, type CommandContext } from '../ui/commands/types.js';
import type { Config, SkillConfig } from '@qwen-code/qwen-code-core';
import { runWithTurnSkillSnapshot } from '@qwen-code/qwen-code-core/skills/turn-skill-snapshot.js';
import { buildSkillLlmContent } from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import {
  BUNDLED_SKILLS_MANIFEST_VERSION,
  materializeBundledSkillFromManifest,
  parseBundledSkillsManifest,
  type BundledSkillManifestEntry,
} from '@qwen-code/qwen-code-core/skills/bundled-skills-manifest.js';

function makeSkill(overrides: Partial<SkillConfig> = {}): SkillConfig {
  return {
    name: 'review',
    description: 'Review code changes',
    level: 'bundled',
    filePath: '/bundled/review/SKILL.md',
    body: 'You are an expert code reviewer.',
    ...overrides,
  };
}

function makeSkillPrompt(body: string): string {
  return buildSkillLlmContent('/bundled/review', body);
}

describe('BundledSkillLoader', () => {
  let mockConfig: Config;
  let mockSkillManager: {
    listSkills: ReturnType<typeof vi.fn>;
  };
  let mockAddSessionAllowRule: ReturnType<typeof vi.fn>;
  let mockAddSessionHook: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAddSessionHook = vi.fn();
    mockSkillManager = {
      listSkills: vi.fn().mockResolvedValue([]),
    };
    mockAddSessionAllowRule = vi.fn();
    mockConfig = {
      getSkillManager: vi.fn().mockReturnValue(mockSkillManager),
      enableReviewWorkflow: vi.fn().mockResolvedValue(undefined),
      enableAutofixPrTool: vi.fn().mockResolvedValue(undefined),
      isCronEnabled: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue(undefined),
      getCliVersion: vi.fn().mockReturnValue('0.21.2'),
      getPermissionManager: vi
        .fn()
        .mockReturnValue({ addSessionAllowRule: mockAddSessionAllowRule }),
      // BundledSkillLoader filters via this. Default empty so existing
      // assertions about bundled skills surfacing stay true; per-test
      // cases override.
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      // The command action re-checks this, since `skills.disabled` can change
      // after the registry was built.
      isSkillEnabled: vi.fn().mockReturnValue(true),
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getHookSystem: vi.fn().mockReturnValue({
        getSessionHooksManager: () => ({
          addSessionHook: mockAddSessionHook,
          getHooksForEvent: () => [],
        }),
      }),
    } as unknown as Config;
  });

  const signal = new AbortController().signal;

  it('rejects sandbox skill invocation before side effects or argument writes and removal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-bundled-skill-'));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      mockConfig.getShellExecutionSandbox = vi.fn().mockReturnValue({
        filesystem: 'read-only',
      });
      mockSkillManager.listSkills.mockResolvedValue([
        makeSkill({ allowedTools: ['Edit'] }),
      ]);
      const [command] = await new BundledSkillLoader(mockConfig).loadCommands(
        signal,
      );
      const invoke = (args: string) =>
        command.action!(
          { invocation: { raw: `/review ${args}`, args } } as never,
          args,
        );
      expect(await invoke('123')).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('not yet supported'),
      });
      expect(existsSync(join(dir, '.qwen'))).toBe(false);
      writeSkillArgs('review', 'prior authority');
      await invoke('');
      expect(readFileSync(skillArgsPath('review'), 'utf8')).toBe(
        'prior authority',
      );
      expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
      expect(mockAddSessionHook).not.toHaveBeenCalled();
      expect(mockConfig.enableReviewWorkflow).not.toHaveBeenCalled();
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should return empty array when config is null', async () => {
    const loader = new BundledSkillLoader(null);
    const commands = await loader.loadCommands(signal);
    expect(commands).toEqual([]);
  });

  it('omits skill body from SlashCommand.skillDetail metadata', async () => {
    mockSkillManager.listSkills.mockResolvedValue([makeSkill()]);
    const [command] = await new BundledSkillLoader(mockConfig).loadCommands(
      signal,
    );
    expect(command.skillDetail).toEqual({
      name: 'review',
      description: 'Review code changes',
      level: 'bundled',
    });
    expect(command.skillDetail).not.toHaveProperty('body');
  });

  it('should return empty array when SkillManager is not available', async () => {
    const config = {
      getSkillManager: vi.fn().mockReturnValue(null),
    } as unknown as Config;
    const loader = new BundledSkillLoader(config);
    const commands = await loader.loadCommands(signal);
    expect(commands).toEqual([]);
  });

  it('should return empty array in bare mode', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (
      mockConfig as Config & { getBareMode: ReturnType<typeof vi.fn> }
    ).getBareMode = vi.fn().mockReturnValue(true);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toEqual([]);
    expect(mockSkillManager.listSkills).not.toHaveBeenCalled();
  });

  it('carries the MCP dependency warning on the bundled-skill path (#17323 F3)', async () => {
    // The bundled user path must warn exactly like the Skill tool: a
    // dependency the canonical classifier names is unusable, and the user
    // is told the actionable fix rather than left to hit an opaque
    // tool-not-found.
    const skill = makeSkill({ mcpServers: ['jira'] });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (
      mockConfig as unknown as {
        getMcpServerUnavailableReason: ReturnType<typeof vi.fn>;
      }
    ).getMcpServerUnavailableReason = vi.fn().mockReturnValue('excluded');

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0]!.action!(
      { invocation: { raw: '/my-skill', args: '' } } as never,
      '',
    );

    const text =
      (result as { content: Array<{ text?: string }> }).content[0]?.text ?? '';
    expect(text).toContain('configured but currently unusable');
    expect(text).toContain('remove them from mcp.excluded');
  });

  it('warns about the dependencies of the skill the turn selected', async () => {
    // The command is registered once, with the skill as it was then; the
    // skill that runs is the one in the turn's snapshot. When the two
    // differ, the warning follows the one that runs (#17323).
    const registered = makeSkill({ mcpServers: ['jira'] });
    const selected = {
      ...makeSkill({ mcpServers: ['confluence'] }),
      sourceFilePath: '/bundled/review/SKILL.md',
    };
    mockSkillManager.listSkills.mockResolvedValue([registered]);
    (
      mockConfig as unknown as {
        getMcpServerUnavailableReason: ReturnType<typeof vi.fn>;
      }
    ).getMcpServerUnavailableReason = vi.fn().mockReturnValue('excluded');

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await runWithTurnSkillSnapshot(
      { version: 1, id: 'turn', digest: 'digest', skills: [selected] },
      () =>
        commands[0]!.action!(
          { invocation: { raw: '/my-skill', args: '' } } as never,
          '',
        ),
    );

    const text =
      (result as { content: Array<{ text?: string }> }).content[0]?.text ?? '';
    expect(text).toContain('configured but currently unusable: confluence');
    expect(text).not.toContain('jira');
  });

  it('warns about the MCP dependencies of a skill loaded from the installed manifest', async () => {
    // Installed bundled skills come from the generated manifest and never
    // pass through frontmatter parsing, so this warning depends on the
    // manifest carrying the dependency (#17323).
    const tempDir = mkdtempSync(join(tmpdir(), 'manifest-bundled-skill-'));
    try {
      mkdirSync(join(tempDir, 'jira-review'));
      writeFileSync(
        join(tempDir, 'jira-review', 'SKILL.md'),
        '---\nname: jira-review\ndescription: Review a Jira issue\n---\nYou review issues.\n',
      );
      const manifest = parseBundledSkillsManifest(
        JSON.stringify({
          version: BUNDLED_SKILLS_MANIFEST_VERSION,
          skills: [
            {
              dirName: 'jira-review',
              relativeFilePath: 'jira-review/SKILL.md',
              name: 'jira-review',
              description: 'Review a Jira issue',
              mcpServers: ['jira'],
            },
          ],
          parseErrors: [],
        }),
      );
      expect(manifest).not.toBeNull();
      mockSkillManager.listSkills.mockResolvedValue([
        materializeBundledSkillFromManifest(manifest!.skills[0]!, tempDir),
      ]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      const result = await commands[0]!.action!(
        { invocation: { raw: '/jira-review', args: '' } } as never,
        '',
      );

      const text =
        (result as { content: Array<{ text?: string }> }).content[0]?.text ??
        '';
      expect(text).toContain('You review issues.');
      expect(text).toContain('MCP dependencies that are not configured: jira');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should propagate argumentHint from bundled skills to slash commands', async () => {
    const skill = makeSkill({ argumentHint: '[topic]' });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.argumentHint).toBe('[topic]');
  });

  it('should default bundled skills to user-invocable slash commands', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.userInvocable).toBe(true);
  });

  it('should propagate userInvocable from bundled skills to slash commands', async () => {
    const skill = makeSkill({ userInvocable: false });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.userInvocable).toBe(false);
    expect(commands[0]?.modelInvocable).toBe(true);
  });

  it('should load bundled skills as slash commands', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(1);
    expect(commands[0].name).toBe('review');
    expect(commands[0].description).toBe('Review code changes');
    expect(commands[0].kind).toBe(CommandKind.SKILL);
    expect(mockSkillManager.listSkills).toHaveBeenCalledWith({
      level: 'bundled',
    });
  });

  it('does not propagate skill.priority to completionPriority', async () => {
    // Priority is intentionally scoped to the `/skills` listing (sorted in
    // SkillManager.listSkills) and must NOT leak into the slash-completion
    // menu / `/help` ordering — typing `/` should keep its prior behavior
    // regardless of any skill's priority value.
    const skill = makeSkill({ priority: 42 });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0].completionPriority).toBeUndefined();
  });

  it('should submit skill body as prompt without args', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('You are an expert code reviewer.') }],
    });
  });

  it('waits for review workflow registration before submitting the slash prompt', async () => {
    let release!: () => void;
    const registration = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(mockConfig.enableReviewWorkflow).mockReturnValue(registration);
    mockSkillManager.listSkills.mockResolvedValue([makeSkill()]);
    const commands = await new BundledSkillLoader(mockConfig).loadCommands(
      signal,
    );
    let submitted = false;
    const pending = Promise.resolve(
      commands[0].action!(
        { invocation: { raw: '/review', args: '' } } as never,
        '',
      ),
    ).then((result) => {
      submitted = true;
      return result;
    });
    await vi.waitFor(() =>
      expect(mockConfig.enableReviewWorkflow).toHaveBeenCalledOnce(),
    );
    expect(submitted).toBe(false);
    release();
    expect(await pending).toMatchObject({ type: 'submit_prompt' });
  });

  it('awaits autofix_pr tool activation before submitting /autofix-pr', async () => {
    let release!: () => void;
    vi.mocked(mockConfig.enableAutofixPrTool).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    mockSkillManager.listSkills.mockResolvedValue([
      makeSkill({
        name: 'autofix-pr',
        description: 'Autofix a PR.',
        filePath: '/bundled/autofix-pr/SKILL.md',
        body: 'Watch and fix the PR.',
      }),
    ]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    let submitted = false;
    const pending = Promise.resolve(commands[0].action!({} as never, '')).then(
      (result) => {
        submitted = true;
        return result;
      },
    );

    await vi.waitFor(() =>
      expect(mockConfig.enableAutofixPrTool).toHaveBeenCalledOnce(),
    );
    expect(submitted).toBe(false);
    release();
    expect(await pending).toMatchObject({ type: 'submit_prompt' });
  });

  describe('invocation arguments', () => {
    let dir: string;
    let cwd: string;

    beforeEach(() => {
      // The args file is written relative to the process's directory. Without a
      // temp cwd the suite would write into the real repository.
      dir = mkdtempSync(join(tmpdir(), 'bundled-skill-args-'));
      cwd = process.cwd();
      process.chdir(dir);
    });
    afterEach(() => {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    });

    async function invoke(raw: string, args?: string) {
      mockSkillManager.listSkills.mockResolvedValue([makeSkill()]);
      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      const result = (await commands[0].action!(
        { invocation: { raw, args } } as never,
        args ?? '',
      )) as { content: Array<{ text: string }> };
      return result.content[0].text;
    }

    it('appends the raw invocation when args are provided', async () => {
      const text = await invoke('/review 123', '123');
      expect(text).toContain(
        makeSkillPrompt('You are an expert code reviewer.'),
      );
      expect(text).toContain('/review 123');
    });

    it('writes the arguments to a file the skill can read', async () => {
      // The skill used to be asked to copy its own arguments into a file, and a
      // dogfood run of `/review 6771` copied `--effort high` — an example out of
      // the skill's own documentation. The parser then resolved a *local* review,
      // found the tree clean, and reported "no changes to review". The arguments
      // are a fact of the invocation; they are now written down before the model
      // has any say in them.
      const text = await invoke('/review 6771', '6771');

      const path = skillArgsPath('review');
      expect(existsSync(path)).toBe(true);
      // Verbatim: no newline, no quoting, no trimming.
      expect(readFileSync(path, 'utf8')).toBe('6771');
      // And the skill is told where to find it.
      expect(text).toContain(path);
      expect(text).toContain('<skill-args>6771</skill-args>');
    });

    it('preserves flags and spacing exactly', async () => {
      await invoke(
        '/review 6771 --comment --effort high',
        '6771 --comment --effort high',
      );
      expect(readFileSync(skillArgsPath('review'), 'utf8')).toBe(
        '6771 --comment --effort high',
      );
    });

    it('writes no args file for a bare invocation', async () => {
      const text = await invoke('/review');
      expect(existsSync(skillArgsPath('review'))).toBe(false);
      expect(text).not.toContain('<skill-args>');
    });
  });

  describe('allowedTools grant', () => {
    it('grants allowedTools as session allow rules when the command runs', async () => {
      const skill = makeSkill({ allowedTools: ['Bash(git *)', 'Edit'] });
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action!(
        { invocation: { raw: '/review', args: '' } } as never,
        '',
      );

      expect(mockAddSessionAllowRule).toHaveBeenCalledTimes(2);
      expect(mockAddSessionAllowRule).toHaveBeenNthCalledWith(
        1,
        'Bash(git *)',
        {
          trustGated: false,
        },
      );
      expect(mockAddSessionAllowRule).toHaveBeenNthCalledWith(2, 'Edit', {
        trustGated: false,
      });
    });

    it('does not grant when the bundled skill declares no allowedTools', async () => {
      const skill = makeSkill(); // no allowedTools
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action!(
        { invocation: { raw: '/review', args: '' } } as never,
        '',
      );

      expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
    });
  });

  it('should return empty array when listSkills throws', async () => {
    mockSkillManager.listSkills.mockRejectedValue(new Error('load failed'));

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toEqual([]);
  });

  it('should load multiple bundled skills', async () => {
    const skills = [
      makeSkill({ name: 'review', description: 'Review code' }),
      makeSkill({ name: 'deploy', description: 'Deploy app' }),
    ];
    mockSkillManager.listSkills.mockResolvedValue(skills);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(2);
    expect(commands.map((c) => c.name)).toEqual(['review', 'deploy']);
  });

  it('should load simplify bundled skill like other slash commands', async () => {
    const skills = [
      makeSkill({
        name: 'simplify',
        description: 'Simplify recent changes',
        filePath: '/bundled/simplify/SKILL.md',
        body: 'Simplify body',
      }),
    ];
    mockSkillManager.listSkills.mockResolvedValue(skills);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(1);
    expect(commands[0].name).toBe('simplify');
    expect(commands[0].description).toBe('Simplify recent changes');
    expect(commands[0].kind).toBe(CommandKind.SKILL);
  });

  it('should resolve {{model}} template variable in skill body', async () => {
    const skill = makeSkill({
      body: 'Review by {{model}} via Qwen Code',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (mockConfig.getModel as ReturnType<typeof vi.fn>).mockReturnValue(
      'qwen3-coder',
    );

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [
        {
          text: makeSkillPrompt(
            'YOUR_MODEL_ID="qwen3-coder"\n\nReview by qwen3-coder via Qwen Code',
          ),
        },
      ],
    });
  });

  it('should resolve the CLI version template variable in skill body', async () => {
    const skill = makeSkill({
      body: 'via Qwen Code /review (v{{cliVersion}})',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('via Qwen Code /review (v0.21.2)') }],
    });
  });

  it('preserves literal template markers in the loaded user settings path', async () => {
    const settingsPath = join(
      tmpdir(),
      '{{cliVersion}} {{model}} YOUR_MODEL_ID',
      'settings.json',
    );
    const skill = makeSkill({
      name: 'qc-helper',
      body: 'User settings {{userSettingsPath}}',
    });
    mockConfig.getUserSettingsPath = vi.fn().mockReturnValue(settingsPath);
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const [command] = await new BundledSkillLoader(mockConfig).loadCommands(
      signal,
    );
    const result = await command.action!({} as CommandContext, '');

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [
        {
          text: makeSkillPrompt(
            `User settings ${JSON.stringify(settingsPath)}`,
          ),
        },
      ],
    });
  });

  it('should use empty string for {{model}} when getModel returns undefined', async () => {
    const skill = makeSkill({
      body: 'Review by {{model}}',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    // getModel returns undefined (default mock behavior)

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('Review by ') }],
    });
  });

  it('should resolve {{model}} when args are provided', async () => {
    const skill = makeSkill({
      body: 'Review by {{model}}',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (mockConfig.getModel as ReturnType<typeof vi.fn>).mockReturnValue(
      'qwen3-coder',
    );

    // An argument-bearing invoke writes the args file; keep it in a throwaway
    // cwd so the suite does not leave `.qwen/tmp/qwen-skill-args-review.txt` in
    // the real repository.
    const argDir = mkdtempSync(join(tmpdir(), 'bundled-model-args-'));
    const argCwd = process.cwd();
    process.chdir(argDir);

    let result: { type: string; content: Array<{ text: string }> };
    try {
      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      result = (await commands[0].action!(
        { invocation: { raw: '/review 123', args: '123' } } as never,
        '123',
      )) as { type: string; content: Array<{ text: string }> };
    } finally {
      process.chdir(argCwd);
      rmSync(argDir, { recursive: true, force: true });
    }

    expect(result.type).toBe('submit_prompt');
    const text = result.content[0].text;
    expect(text).toContain('Review by qwen3-coder');
    expect(text).toContain('YOUR_MODEL_ID="qwen3-coder"');
    expect(text).toContain('/review 123');
  });

  it('should use empty string for {{model}} when getModel returns empty string', async () => {
    const skill = makeSkill({
      body: 'Review by {{model}}',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (mockConfig.getModel as ReturnType<typeof vi.fn>).mockReturnValue('');

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('Review by ') }],
    });
  });

  it('should not modify skill body without {{model}} template', async () => {
    const skill = makeSkill({ body: 'No template here' });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('No template here') }],
    });
  });

  it('should hide skills with cron allowedTools when cron is disabled', async () => {
    const skills = [
      makeSkill({ name: 'review', description: 'Review code' }),
      makeSkill({
        name: 'loop',
        description: 'Loop command',
        allowedTools: ['cron_create', 'cron_list', 'cron_delete'],
      }),
    ];
    mockSkillManager.listSkills.mockResolvedValue(skills);
    (mockConfig.isCronEnabled as ReturnType<typeof vi.fn>).mockReturnValue(
      false,
    );

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(1);
    expect(commands[0].name).toBe('review');
  });

  describe('skills.disabled filter', () => {
    it('omits disabled bundled skills (case-insensitive)', async () => {
      mockSkillManager.listSkills.mockResolvedValue([
        makeSkill({ name: 'review' }),
        makeSkill({ name: 'batch' }),
      ]);
      (
        mockConfig.getDisabledSkillNames as ReturnType<typeof vi.fn>
      ).mockReturnValue(new Set(['REVIEW'.toLowerCase()]));

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands.map((c) => c.name)).toEqual(['batch']);
    });

    it('reflects provider mutations on each load (live read)', async () => {
      mockSkillManager.listSkills.mockResolvedValue([
        makeSkill({ name: 'review' }),
      ]);
      let disabled = new Set<string>();
      (
        mockConfig.getDisabledSkillNames as ReturnType<typeof vi.fn>
      ).mockImplementation(() => disabled);

      const loader = new BundledSkillLoader(mockConfig);

      expect((await loader.loadCommands(signal)).map((c) => c.name)).toEqual([
        'review',
      ]);

      disabled = new Set(['review']);
      expect(await loader.loadCommands(signal)).toEqual([]);

      disabled = new Set<string>();
      expect((await loader.loadCommands(signal)).map((c) => c.name)).toEqual([
        'review',
      ]);
    });
  });
  describe('frontmatter hooks registration (#11067)', () => {
    it("registers a bundled skill's hooks when invoked via /<skill-name>", async () => {
      const skill = makeSkill({
        skillRoot: '/bundled/my-skill',
        hooks: {
          PreToolUse: [
            {
              matcher: 'Shell',
              hooks: [{ type: 'command', command: './gate.sh' }],
            },
          ],
        } as unknown as SkillConfig['hooks'],
      });
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action?.({} as CommandContext, '');

      expect(mockAddSessionHook).toHaveBeenCalledTimes(1);
      expect(mockAddSessionHook).toHaveBeenCalledWith(
        'session-1',
        'PreToolUse',
        'Shell',
        expect.objectContaining({ type: 'command', command: './gate.sh' }),
        expect.objectContaining({ trustGated: false }),
      );
    });

    it('installs nothing when the skill was disabled after the command loaded', async () => {
      const skill = makeSkill({
        skillRoot: '/bundled/my-skill',
        hooks: {
          PreToolUse: [
            {
              matcher: 'Shell',
              hooks: [{ type: 'command', command: './gate.sh' }],
            },
          ],
        } as unknown as SkillConfig['hooks'],
      });
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      // The load-time filter cannot help here: the command already exists and
      // the user disables the skill before invoking it.
      (mockConfig.isSkillEnabled as ReturnType<typeof vi.fn>).mockReturnValue(
        false,
      );
      const result = await commands[0].action?.({} as CommandContext, '');

      expect(mockAddSessionHook).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({
          type: 'message',
          messageType: 'error',
          content: `Skill "${skill.name}" is disabled.`,
        }),
      );
    });

    it('reports a damaged lazy bundled skill before applying any side effects', async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'damaged-bundled-skill-'));
      try {
        const skill = materializeBundledSkillFromManifest(
          {
            dirName: 'damaged-review',
            relativeFilePath: 'damaged-review/SKILL.md',
            name: 'damaged-review',
            description: 'Damaged review',
            allowedTools: ['Edit'],
            hooks: {
              PreToolUse: [
                {
                  matcher: 'Shell',
                  hooks: [{ type: 'command', command: './gate.sh' }],
                },
              ],
            } as unknown as BundledSkillManifestEntry['hooks'],
          },
          tempDir,
        );
        mockSkillManager.listSkills.mockResolvedValue([skill]);
        const loader = new BundledSkillLoader(mockConfig);
        const commands = await loader.loadCommands(signal);

        const result = await commands[0].action?.({} as CommandContext, '');

        expect(result).toEqual(
          expect.objectContaining({
            type: 'message',
            messageType: 'error',
            content: expect.stringContaining(
              'Skill "damaged-review" could not be loaded:',
            ),
          }),
        );
        expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
        expect(mockAddSessionHook).not.toHaveBeenCalled();
        expect(mockConfig.enableReviewWorkflow).not.toHaveBeenCalled();
        expect(mockConfig.enableAutofixPrTool).not.toHaveBeenCalled();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
