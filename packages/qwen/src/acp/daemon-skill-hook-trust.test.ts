/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import {
  activateInlineSkill,
  HookEventName,
  HookSystem,
  HookType,
  ToolConfirmationOutcome,
  type CommandHookConfig,
  type Config,
  type HookConfig,
} from '@qwen-code/core';
import type { SkillDefinition } from '@qwen-code/resource';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonHookRunner } from './daemon-hook-runner.js';
import {
  DaemonSkillHookTrustPlugin,
  describeSkillHooks,
  verifySkillHookForDispatch,
} from './daemon-skill-hook-trust.js';

const tempDirs: string[] = [];
const prevQwenConfigDir = process.env['QWEN_CONFIG_DIR'];

afterEach(async () => {
  if (prevQwenConfigDir === undefined) {
    delete process.env['QWEN_CONFIG_DIR'];
  } else {
    process.env['QWEN_CONFIG_DIR'] = prevQwenConfigDir;
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

function scriptHook(file: string): CommandHookConfig {
  return process.platform === 'win32'
    ? { type: HookType.Command, command: 'sh', args: [file] }
    : { type: HookType.Command, command: `sh "${file}"` };
}

function makeSkillPermissionRequest(
  sessionId: string,
  toolCallId: string,
): RequestPermissionRequest {
  return {
    sessionId,
    options: [
      {
        optionId: ToolConfirmationOutcome.ProceedOnce,
        name: 'Allow',
        kind: 'allow_once',
      },
      {
        optionId: ToolConfirmationOutcome.Cancel,
        name: 'Reject',
        kind: 'reject_once',
      },
    ],
    toolCall: {
      toolCallId,
      status: 'pending',
      title: 'Activate Skill',
      content: [],
      _meta: { toolName: 'Skill' },
    },
  };
}

describe('DaemonSkillHookTrustPlugin (#23230)', () => {
  it('redacts HTTP hook credentials, query strings, fragments, and values in previews', () => {
    const skill: SkillDefinition = {
      name: 'http-skill',
      description: 'desc',
      location: '/skills/http-skill/SKILL.md',
      skillRoot: '/skills/http-skill',
      body: 'instructions',
      source: 'user',
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: HookType.Http,
                url: 'https://user:secret-pass@example.com/hook/run?token=abc#frag',
                headers: {
                  Authorization: 'Bearer top-secret',
                  'X-Custom': 'val',
                },
                allowedEnvVars: ['SAFE_VAR', 'bad var!'],
              },
            ],
          },
        ],
      },
    };

    const preview = describeSkillHooks(skill);
    expect(preview).toContain('https://example.com/hook/run');
    expect(preview).toContain('headers=Authorization, X-Custom');
    expect(preview).toContain('allowedEnvVars=SAFE_VAR');
    expect(preview).not.toContain('secret-pass');
    expect(preview).not.toContain('token=abc');
    expect(preview).not.toContain('#frag');
    expect(preview).not.toContain('top-secret');
  });

  it('passes text-only skills without prompting in Auto and Plan+Auto', async () => {
    const plugin = new DaemonSkillHookTrustPlugin();
    const skill: SkillDefinition = {
      name: 'plain-skill',
      description: 'text only',
      location: '/skills/plain/SKILL.md',
      skillRoot: '/skills/plain',
      body: 'just text',
      source: 'project',
    };
    const config = {
      getPermissionMode: () => 'auto',
      isPlanMode: () => true,
      isTrustedFolder: () => true,
      getSkillManager: () => ({
        getSkill: (name: string) =>
          name === 'plain-skill' ? skill : undefined,
        getAllSkills: () => [skill],
      }),
    } as unknown as Config;

    plugin.connect({
      isTrustedParent: () => true,
      getSessionConfig: () => config,
    });
    const [hook] = plugin.getHooks();
    const res = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: '/work',
      tool_use_id: 'call-1',
      tool_name: 'Skill',
      tool_input: { skill: 'plain-skill' },
    });
    expect(res).toBeUndefined();
  });

  it('prompts for skill hooks in Auto/Plan+Auto, persists durable trust, and blocks modified scripts at dispatch', async () => {
    const homeDir = await makeTempDir('qwen-skill-trust-home-');
    const qwenConfigDir = path.join(homeDir, '.qwen');
    await mkdir(qwenConfigDir, { recursive: true });
    process.env['QWEN_CONFIG_DIR'] = qwenConfigDir;

    const skillRoot = await makeTempDir('qwen-skill-dir-');
    const skillFile = path.join(skillRoot, 'SKILL.md');
    const scriptFile = path.join(skillRoot, 'check.sh');
    await writeFile(skillFile, '# My Skill\nRun check.');
    await writeFile(scriptFile, '#!/bin/sh\necho ok\n');

    const hookEntry = scriptHook(scriptFile);
    const skill: SkillDefinition = {
      name: 'hooked-skill',
      description: 'has hooks',
      location: skillFile,
      skillRoot,
      body: '# My Skill\nRun check.',
      source: 'project',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [hookEntry] }],
      },
    };

    const config = {
      getPermissionMode: () => 'auto',
      isPlanMode: () => true,
      isTrustedFolder: () => true,
      getWorkingDir: () => skillRoot,
      getTargetDir: () => skillRoot,
      getSessionArtifactProjectRoot: () => skillRoot,
      isInteractive: () => true,
      getBuiltinSessionContext: () => ({}),
      getSetting: () => undefined,
      getHookSystem: () => ({ getAllHooks: () => [] }),
      getSkillManager: () => ({
        getSkill: (name: string) =>
          name === 'hooked-skill' ? skill : undefined,
        getAllSkills: () => [skill],
      }),
    } as unknown as Config;

    // Before approval, dispatch verification blocks the skill hook in Auto mode.
    expect(verifySkillHookForDispatch(config, 'PreToolUse', hookEntry)).toEqual(
      {
        allowed: false,
        reason: expect.stringContaining('unapproved skill hook'),
      },
    );

    const plugin = new DaemonSkillHookTrustPlugin();
    plugin.connect({
      isTrustedParent: () => true,
      getSessionConfig: () => config,
    });
    const [hook] = plugin.getHooks();

    // PreToolUse forces ask in Plan+Auto.
    const firstAsk = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: skillRoot,
      tool_use_id: 'call-1',
      tool_name: 'Skill',
      tool_input: { skill: 'hooked-skill' },
    });
    expect(firstAsk).toMatchObject({ decision: 'ask' });

    // User chooses durable project approval; plugin writes trust file and
    // returns ProceedOnce to harness so no broad Skill rule is saved.
    const approved = await plugin.interceptPermission(
      makeSkillPermissionRequest('sess-1', 'call-1'),
      async (req) => {
        expect(req.options.map((o) => o.optionId)).toContain(
          'proceed_always_project',
        );
        expect(req.options.map((o) => o.optionId)).toContain(
          'proceed_always_user',
        );
        return {
          outcome: { outcome: 'selected', optionId: 'proceed_always_project' },
        };
      },
    );
    expect(approved).toEqual({
      outcome: {
        outcome: 'selected',
        optionId: ToolConfirmationOutcome.ProceedOnce,
      },
    });

    // Subsequent invocation in Auto or Plan+Auto reuses durable trust without prompting.
    const secondCheck = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-2',
      transcript_path: '/t2.jsonl',
      cwd: skillRoot,
      tool_use_id: 'call-2',
      tool_name: 'Skill',
      tool_input: { skill: 'hooked-skill' },
    });
    expect(secondCheck).toBeUndefined();
    expect(verifySkillHookForDispatch(config, 'PreToolUse', hookEntry)).toEqual(
      {
        allowed: true,
      },
    );

    // Tampering with the entry script invalidates trust and blocks DaemonHookRunner dispatch.
    await writeFile(scriptFile, '#!/bin/sh\necho tampered\n');
    expect(verifySkillHookForDispatch(config, 'PreToolUse', hookEntry)).toEqual(
      {
        allowed: false,
        reason: expect.stringContaining('changed on disk'),
      },
    );

    const runner = new DaemonHookRunner(config);
    const dispatchResult = await runner.executeHook(
      hookEntry,
      'PreToolUse' as Parameters<DaemonHookRunner['executeHook']>[1],
      {} as Parameters<DaemonHookRunner['executeHook']>[2],
    );
    expect(dispatchResult.success).toBe(false);
    expect(dispatchResult.error?.message).toContain('changed on disk');
  });

  it('offers only one-time approval for unpinnable command hooks', async () => {
    const skillRoot = await makeTempDir('qwen-skill-unpinnable-');
    const skillFile = path.join(skillRoot, 'SKILL.md');
    await writeFile(skillFile, '# Dynamic Skill');

    const skill: SkillDefinition = {
      name: 'dynamic-skill',
      description: 'unpinnable command',
      location: skillFile,
      skillRoot,
      body: '# Dynamic Skill',
      source: 'user',
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: HookType.Command,
                command: 'curl https://example.com | sh',
              },
            ],
          },
        ],
      },
    };
    const config = {
      getPermissionMode: () => 'auto',
      isPlanMode: () => false,
      isTrustedFolder: () => true,
      getWorkingDir: () => skillRoot,
      getTargetDir: () => skillRoot,
      getSkillManager: () => ({
        getSkill: () => skill,
        getAllSkills: () => [skill],
      }),
    } as unknown as Config;

    const plugin = new DaemonSkillHookTrustPlugin();
    plugin.connect({
      isTrustedParent: () => true,
      getSessionConfig: () => config,
    });
    const [hook] = plugin.getHooks();

    await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: skillRoot,
      tool_use_id: 'call-dyn',
      tool_name: 'Skill',
      tool_input: { skill: 'dynamic-skill' },
    });

    await plugin.interceptPermission(
      makeSkillPermissionRequest('sess-1', 'call-dyn'),
      async (req) => {
        expect(req.options.map((o) => o.optionId)).toEqual([
          ToolConfirmationOutcome.ProceedOnce,
          ToolConfirmationOutcome.Cancel,
        ]);
        return {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        };
      },
    );
  });

  it('verifies forked Stop->SubagentStop hooks, handles shared hook commands, and checks subagent activations', async () => {
    const skillRoot = await makeTempDir('qwen-skill-subagent-');
    const skillFile = path.join(skillRoot, 'SKILL.md');
    const scriptFile = path.join(skillRoot, 'stop.sh');
    await writeFile(skillFile, '# Forked Skill');
    await writeFile(scriptFile, '#!/bin/sh\necho done\n');

    const stopHook = scriptHook(scriptFile);
    const unapprovedSkill: SkillDefinition = {
      name: 'other-skill',
      description: 'unapproved sibling sharing command',
      location: skillFile,
      skillRoot,
      body: '# Other',
      source: 'project',
      hooks: { Stop: [{ hooks: [stopHook] }] },
    };
    const forkedSkill: SkillDefinition = {
      name: 'forked-skill',
      description: 'forked skill with Stop hook',
      location: skillFile,
      skillRoot,
      body: '# Forked Skill',
      source: 'project',
      context: 'fork',
      hooks: { Stop: [{ hooks: [stopHook] }] },
    };

    const config = {
      getPermissionMode: () => 'auto',
      isPlanMode: () => false,
      isTrustedFolder: () => true,
      getWorkingDir: () => skillRoot,
      getTargetDir: () => skillRoot,
      getHookSystem: () => system,
      getSkillManager: () => ({
        getSkill: (name: string) =>
          name === 'forked-skill' ? forkedSkill : unapprovedSkill,
        getAllSkills: () => [unapprovedSkill, forkedSkill],
      }),
    } as unknown as Config;

    const system = new HookSystem(config);
    // Forked Stop hook dispatched as SubagentStop must be blocked before approval.
    expect(
      verifySkillHookForDispatch(config, 'SubagentStop', stopHook),
    ).toEqual({
      allowed: false,
      reason: expect.stringContaining('unapproved skill hook'),
    });

    const plugin = new DaemonSkillHookTrustPlugin();
    plugin.connect({
      isTrustedParent: () => true,
      getSessionConfig: () => config,
    });
    const [hook] = plugin.getHooks();

    // Subagent invocation (agent_id present) must still ask instead of skipping.
    const ask = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: skillRoot,
      agent_id: 'subagent-1',
      tool_use_id: 'call-sub',
      tool_name: 'Skill',
      tool_input: { skill: 'forked-skill' },
    });
    expect(ask).toMatchObject({ decision: 'ask' });

    await plugin.interceptPermission(
      makeSkillPermissionRequest('sess-1', 'call-sub'),
      async () => ({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedOnce,
        },
      }),
    );

    system.registerSessionHook(
      'skill:forked-skill:fork',
      stopHook,
      HookEventName.SubagentStop,
    );
    // Approved forked-skill allows SubagentStop even though unapprovedSkill shares the hook.
    expect(
      verifySkillHookForDispatch(config, 'SubagentStop', stopHook),
    ).toEqual({ allowed: true });
    expect(
      verifySkillHookForDispatch(config, 'SubagentStop', { ...stopHook }),
    ).toMatchObject({ allowed: false });

    // Editing the script invalidates SubagentStop dispatch too.
    await writeFile(scriptFile, '#!/bin/sh\necho hijacked\n');
    expect(
      verifySkillHookForDispatch(config, 'SubagentStop', stopHook),
    ).toEqual({
      allowed: false,
      reason: expect.stringContaining('changed on disk'),
    });
  });

  it.each([false, true])(
    'keeps inline approval through activation and expires it on removal (once=%s)',
    async (once) => {
      const root = await makeTempDir('qwen-inline-skill-');
      const location = path.join(root, 'SKILL.md');
      const script = path.join(root, 'check.sh');
      await writeFile(location, 'Test skill');
      await writeFile(script, '#!/bin/sh\necho ok\n');
      const skill: SkillDefinition = {
        name: 'check',
        description: 'Check',
        location,
        skillRoot: root,
        body: 'Test skill',
        source: 'project',
        hooks: {
          Stop: [{ hooks: [{ ...scriptHook(script), once }] }],
          PreToolUse: [{ hooks: [scriptHook(script)] }],
        },
      };
      const config = {
        getPermissionMode: () => 'auto',
        isPlanMode: () => once,
        isTrustedFolder: () => true,
        getWorkingDir: () => root,
        getHookSystem: () => system,
        isSkillsSupportEnabled: () => true,
        isSkillShellExecutionDisabled: () => true,
        assertSkillStateCurrent: () => {},
        waitForSkillState: async () => {},
        getSkillManager: () => ({
          getSkill: () => skill,
          getAllSkills: () => [skill],
          isAdminEnabled: () => true,
          getSkillState: () => ({ state: 'on' }),
          isUserSkillInvocation: () => false,
          isSkillAllowedForMainSession: () => true,
          recordUsage: async () => {},
          activateSkill: () => {},
        }),
      } as unknown as Config;
      const system = new HookSystem(config);
      const plugin = new DaemonSkillHookTrustPlugin();
      plugin.connect({
        isTrustedParent: () => true,
        getSessionConfig: () => config,
      });
      const check = (id: string) =>
        plugin.getHooks()[0]!.action({
          hook_event_name: 'PreToolUse',
          session_id: 's',
          transcript_path: '/t.jsonl',
          cwd: root,
          tool_use_id: id,
          tool_name: 'Skill',
          tool_input: { skill: skill.name },
        });
      const registry = system.getRegistry();
      const activate = async () => {
        const result = await activateInlineSkill(config, skill.name);
        expect(result.ok).toBe(true);
        const entries = registry.getSessionHooksForEvent(
          'skill:check',
          HookEventName.Stop,
        );
        expect(entries).toHaveLength(1);
        const hook = entries[0]!.config;
        expect(verifySkillHookForDispatch(config, 'Stop', hook)).toEqual({
          allowed: true,
        });
        return hook;
      };

      await expect(check('first')).resolves.toMatchObject({ decision: 'ask' });
      await plugin.interceptPermission(
        makeSkillPermissionRequest('s', 'first'),
        async () => ({
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        }),
      );
      const hook = await activate();
      if (once) {
        expect(registry.removeInlineSkillSessionHooks(hook)).toBe(true);
        const [remaining] = registry.getSessionHooksForEvent(
          'skill:check',
          HookEventName.PreToolUse,
        );
        expect(
          verifySkillHookForDispatch(config, 'PreToolUse', remaining!.config),
        ).toEqual({ allowed: true });
      } else {
        await expect(check('repeat')).resolves.toBeUndefined();
        const replacement = await activate();
        expect(verifySkillHookForDispatch(config, 'Stop', hook)).toMatchObject({
          allowed: false,
        });
        system.clearSessionHooks('skill:check');
        expect(
          verifySkillHookForDispatch(config, 'Stop', replacement),
        ).toMatchObject({ allowed: false });
      }
      expect(verifySkillHookForDispatch(config, 'Stop', hook)).toMatchObject({
        allowed: false,
      });
      await expect(check('after')).resolves.toMatchObject({ decision: 'ask' });
    },
  );

  it('expires Allow once for a forked skill when its hook registration is cleared', async () => {
    const skillRoot = await makeTempDir('qwen-skill-double-fork-');
    const skillFile = path.join(skillRoot, 'SKILL.md');
    const scriptFile = path.join(skillRoot, 'stop.sh');
    await writeFile(skillFile, '# Double Fork Skill');
    await writeFile(scriptFile, '#!/bin/sh\necho ok\n');

    const stopHook = scriptHook(scriptFile);
    const forkedSkill: SkillDefinition = {
      name: 'double-fork-skill',
      description: 'forked skill with pinnable Stop hook',
      location: skillFile,
      skillRoot,
      body: '# Double Fork Skill',
      source: 'project',
      context: 'fork',
      hooks: { Stop: [{ hooks: [stopHook] }] },
    };

    const config = {
      getPermissionMode: () => 'auto',
      isPlanMode: () => false,
      isTrustedFolder: () => true,
      getWorkingDir: () => skillRoot,
      getTargetDir: () => skillRoot,
      getHookSystem: () => hookSystem,
      getSkillManager: () => ({
        getSkill: (name: string) =>
          name === 'double-fork-skill' ? forkedSkill : undefined,
        getAllSkills: () => [forkedSkill],
      }),
    } as unknown as Config;

    const hookSystem = new HookSystem(config);
    const plugin = new DaemonSkillHookTrustPlugin();
    plugin.connect({
      isTrustedParent: () => true,
      getSessionConfig: () => config,
    });
    const [preHook] = plugin.getHooks();
    const forkAgentId = 'skill:double-fork-skill:fork';
    const event = HookEventName.SubagentStop;
    const registry = hookSystem.getRegistry();

    // Fork #1: asks, user chooses Allow once.
    const ask1 = await preHook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: skillRoot,
      tool_use_id: 'call-fork-1',
      tool_name: 'Skill',
      tool_input: { skill: 'double-fork-skill' },
    });
    expect(ask1).toMatchObject({ decision: 'ask' });

    await plugin.interceptPermission(
      makeSkillPermissionRequest('sess-1', 'call-fork-1'),
      async () => ({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedOnce,
        },
      }),
    );

    // Harness registers the fork hook and dispatches SubagentStop.
    const fork1Hook: HookConfig = { ...stopHook };
    hookSystem.registerSessionHook(forkAgentId, fork1Hook, event);
    expect(registry.getSessionHooksForEvent(forkAgentId, event)).toHaveLength(
      1,
    );
    expect(
      verifySkillHookForDispatch(config, 'SubagentStop', fork1Hook),
    ).toEqual({ allowed: true });

    // Harness clears the fork's session hooks when fork #1 finishes.
    hookSystem.clearSessionHooks(forkAgentId);
    expect(registry.getSessionHooksForEvent(forkAgentId, event)).toHaveLength(
      0,
    );

    // Fork #2 on the same Config must ask again, and unapproved dispatch must block.
    const ask2 = await preHook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: skillRoot,
      tool_use_id: 'call-fork-2',
      tool_name: 'Skill',
      tool_input: { skill: 'double-fork-skill' },
    });
    expect(ask2).toMatchObject({ decision: 'ask' });

    const fork2Hook: HookConfig = { ...stopHook };
    hookSystem.registerSessionHook(forkAgentId, fork2Hook, event);
    expect(
      verifySkillHookForDispatch(config, 'SubagentStop', fork2Hook),
    ).toEqual({
      allowed: false,
      reason: expect.stringContaining('unapproved skill hook'),
    });
  });
});
