/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { Config } from '../config/config.js';
import {
  ENV_DISABLE_EXPLORE_PLAN_AGENTS,
  ENV_ENABLE_AGENT_SESSIONS,
  ENV_FORK_SUBAGENT,
} from '../config/brand.js';
import {
  AGENT_TOOL_NAME,
  ASK_USER_ASYNC_TOOL_NAME,
  SKILL_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
} from '../tools/tool-names.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { getConfigHomeDir } from '../utils/paths.js';
import { createPromptRenderInputs } from './render-inputs.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { CORE_LEAN_SECTIONS } from './sections/core-lean.js';
import { SystemPromptAssembler } from './system-prompt-assembler.js';
import {
  promptSectionCacheKey,
  type PromptAssemblyContext,
  type PromptSurface,
} from './types.js';

const resourceRule = ` - Skills, plugins, and other resources may be stored in the user resource directory (\`${getConfigHomeDir()}\`) or the current project directory.`;

function renderAgentGuidance(
  availableAgentTypes: string[],
  surface: PromptSurface = 'headless',
  bundle: 'full' | 'lean' = 'full',
  agentToolEnabled = true,
  agentExplicitRequestGuidance = false,
): string {
  const cwd = process.cwd();
  const config = {
    getWorkingDir: () => cwd,
    getWorkspaceContext: () => ({ getDirectories: () => [cwd] }),
    getLanguage: () => undefined,
    getOutputStyle: () => undefined,
    getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
  } as unknown as Config;
  const toolRegistry = {
    getModelFunctionDeclarations: () =>
      agentToolEnabled ? [{ name: AGENT_TOOL_NAME }] : [],
    getTool: (name: string) =>
      agentToolEnabled && name === AGENT_TOOL_NAME
        ? {
            isAgentTypeAvailable: (agentType: string) =>
              availableAgentTypes.includes(agentType),
            getAvailableAgentListing: () =>
              availableAgentTypes.map((agentType) => ({
                name: agentType,
                description: `${agentType} agent`,
              })),
          }
        : undefined,
  } as unknown as ToolRegistry;
  const inputs = createPromptRenderInputs(
    { config, toolRegistry } as AgentLoopContext,
    'default',
    surface,
  );

  return inputs.sessionGuidance?.computeForBundle(
    bundle,
    false,
    agentExplicitRequestGuidance,
  ) as string;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('CodeMode session guidance', () => {
  const fullOnParallelRule =
    'You can call multiple tools in a single response. If you intend to call multiple tools and there are no dependencies between them, make all independent tool calls in parallel. However, if some tool calls depend on previous calls to inform dependent values, call them sequentially.';
  const leanParallelRule =
    'Independent tool calls can run in parallel in one response.';

  function inputs(mode: 'on' | 'only' | undefined) {
    const config = {
      getWorkingDir: () => process.cwd(),
      getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
      getLanguage: () => undefined,
      getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    } as unknown as Config;
    const toolRegistry = {
      getModelFunctionDeclarations: () => [
        { name: 'CodeMode' },
        { name: AGENT_TOOL_NAME },
      ],
      getCodeModeExposure: () => mode,
      getTool: () => ({
        isAgentTypeAvailable: (type: string) => type === 'Explore',
        getAvailableAgentListing: () => [],
      }),
    } as unknown as ToolRegistry;
    return createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default',
      'headless',
    );
  }

  it('replaces the parallel-call rule in Using your tools per exposure', async () => {
    const dedicatedBullet = (text?: string | null) =>
      text?.split('\n').find((line) => line.includes('Prefer dedicated tools'));
    const firstBullet = (text?: string | null) => text?.split('\n')[1];
    const lastBullet = (text?: string | null) => text?.split('\n').at(-1);
    const off = await inputs(undefined).usingTools.compute();
    expect(off).toContain('Maximize use of parallel tool calls');
    expect(off).not.toContain('CodeMode');
    expect(firstBullet(off)).toBe(dedicatedBullet(off));

    const on = await inputs('on').usingTools.compute();
    expect(firstBullet(on)).toBe(dedicatedBullet(off));
    expect(lastBullet(on)).toContain(fullOnParallelRule);
    expect(lastBullet(on)).toContain(
      "Use CodeMode when an earlier result supplies the next call's arguments",
    );
    expect(on).not.toContain('Maximize use of parallel tool calls');
    // How-to rules live only in the CodeMode tool description.
    expect(on).not.toContain('Promise.allSettled');
    expect(on).not.toContain('CodeModeWait');

    const only = await inputs('only').usingTools.compute();
    expect(firstBullet(only)).toBe(dedicatedBullet(off));
    expect(lastBullet(only)).toContain(
      'Use CodeMode to call tools in its catalog and to discover and call omitted tools.',
    );
    expect(lastBullet(only)).toContain(
      'Direct calls are available only for explicitly exposed tools and can run in parallel when independent.',
    );
    expect(only).not.toContain('Maximize use of parallel tool calls');
    for (const rule of [on, only]) {
      expect(lastBullet(rule)).toContain(
        "When using CodeMode, aim to complete the turn's investigation in one call to reduce round trips. Return the evidence you need when the next step requires your judgment.",
      );
      expect(rule).not.toContain('End the script');
    }
  });

  it('shortens only the on-mode parallel guidance in the lean harness', async () => {
    const harness = CORE_LEAN_SECTIONS.find(
      (section) => section.id === 'core.harness.lean',
    )!;
    const lean = (mode: 'on' | 'only' | undefined) => {
      const context = {
        renderInputs: inputs(mode),
      } as PromptAssemblyContext;
      return {
        text: harness.render(context) as string,
        cacheKey: promptSectionCacheKey(harness, context),
      };
    };
    const off = lean(undefined);
    expect(off.text).toContain(leanParallelRule);
    expect(off.text).not.toContain('CodeMode');
    expect(off.cacheKey).toBe('core.harness.lean@3');

    for (const mode of ['on', 'only'] as const) {
      const rendered = inputs(mode);
      const full = await rendered.usingTools.compute();
      const rule = full!.split('\n').at(-1)!;
      const { text, cacheKey } = lean(mode);
      const lines = text.split('\n');
      const dedicated = lines.findIndex((line) =>
        line.includes('Prefer the dedicated file/search tools'),
      );
      expect(dedicated).toBeGreaterThanOrEqual(0);
      const expectedRule =
        mode === 'on'
          ? rule.replace(fullOnParallelRule, leanParallelRule)
          : rule;
      expect(lines[dedicated + 1]).toBe(expectedRule);
      expect(cacheKey).toBe(`core.harness.lean@3:${mode}`);
      expect(
        await rendered.sessionGuidance?.computeForBundle('lean'),
      ).not.toContain('CodeMode');
    }
  });

  it('keeps Explore fallback searches identical regardless of CodeMode', async () => {
    const off =
      await inputs(undefined).sessionGuidance?.computeForBundle('full');
    expect(off).toContain('`Grep` directly.');
    for (const mode of ['on', 'only'] as const) {
      expect(await inputs(mode).sessionGuidance?.computeForBundle('full')).toBe(
        off,
      );
    }
  });

  it('keys the prompt cache by effective exposure', () => {
    const variants = (section: 'sessionGuidance' | 'usingTools') =>
      new Set(
        [undefined, 'on', 'only'].map(
          (mode) =>
            inputs(mode as 'on' | 'only' | undefined)[section]?.cacheVariant,
        ),
      ).size;
    expect(variants('usingTools')).toBe(3);
    expect(variants('sessionGuidance')).toBe(1);
  });
});

describe('Asynchronous user interaction guidance', () => {
  it.each(['full', 'lean'] as const)(
    'follows tool availability through the %s assembler cache without a remote gate',
    async (bundle) => {
      const config = {
        getWorkingDir: () => process.cwd(),
        getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
        getLanguage: () => undefined,
        getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
      } as unknown as Config;
      const assembler = new SystemPromptAssembler({
        sessionId: `async:${bundle}`,
      });
      for (const enabled of [false, true, false]) {
        const toolRegistry = {
          getModelFunctionDeclarations: () =>
            enabled ? [{ name: ASK_USER_ASYNC_TOOL_NAME }] : [],
        } as unknown as ToolRegistry;
        const renderInputs = createPromptRenderInputs(
          { config, toolRegistry } as AgentLoopContext,
          'default',
          'sdk',
          { owner: 'none' },
        );
        const prompt = (
          await assembler.build({
            source: 'default',
            bundle,
            surface: 'sdk',
            enabledSectionGates: [],
            renderInputs,
          })
        ).join('\n\n');
        expect(
          prompt.includes('For optional clarification, give the user reasonable opportunity'),
        ).toBe(enabled);
        expect(
          prompt.includes('If an answer or approval is required, keep the question pending'),
        ).toBe(enabled);
        expect(prompt.includes('treat it as steering the active task')).toBe(enabled);
        expect(prompt).not.toContain('Select the reply policy');
      }
    },
  );
});

describe('Workflow authoring system guidance', () => {
  function inputs(surface: PromptSurface) {
    const config = {
      getWorkingDir: () => process.cwd(),
      getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
      getLanguage: () => undefined,
      getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    } as unknown as Config;
    const toolRegistry = {
      getModelFunctionDeclarations: () => [{ name: WORKFLOW_TOOL_NAME }],
    } as unknown as ToolRegistry;
    return createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default',
      surface,
    );
  }

  it.each(['local_tui', 'headless', 'sdk', 'remote_worker'] as const)(
    'keeps Workflow instructions out of the system prompt on %s',
    async (surface) => {
      const rendered = inputs(surface);
      for (const bundle of ['full', 'lean'] as const) {
        const guidance = await rendered.sessionGuidance?.computeForBundle(bundle);
        expect(guidance).not.toContain('Workflow orchestration guidance:');
        expect(guidance).not.toContain('Use script for a new inline workflow');
      }
      expect(rendered).not.toHaveProperty('availableWorkflows');
    },
  );
});

describe('createPromptRenderInputs Explore guidance', () => {
  it('uses final visible tools for search guidance and its cache keys', async () => {
    const config = makeFakeConfig();
    const toolRegistry = {
      getModelFunctionDeclarations: () => [{ name: 'Grep' }, { name: 'Glob' }],
      getTool: () => ({
        isAgentTypeAvailable: (type: string) => type === 'Explore',
        getAvailableAgentListing: () => [],
      }),
    } as unknown as ToolRegistry;
    const render = (declared: string[]) => createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default', 'headless', { owner: 'none' }, 'model', declared,
    );
    const dedicated = render(['Agent', 'Bash', 'Read', 'Glob', 'Grep']);
    const bash = render(['Agent', 'Bash', 'Read']);
    const guidance = await bash.sessionGuidance?.computeForBundle('full');
    expect(guidance).toContain('`Bash` with `find` or `grep`');
    expect(guidance).not.toContain('`Glob`');
    expect(guidance).not.toContain('`Grep`');
    const tools = await bash.usingTools.compute();
    expect(tools).toContain('Bash with find or grep');
    expect(tools).not.toContain('Glob');
    expect(tools).not.toContain('Grep');
    expect(bash.usingTools.cacheVariant).not.toBe(dedicated.usingTools.cacheVariant);
    expect(bash.sessionGuidance?.cacheVariant).not.toBe(dedicated.sessionGuidance?.cacheVariant);
    expect(await dedicated.sessionGuidance?.computeForBundle('full')).toContain('`Grep` directly.');
  });

  const defaultAgentGuidance =
    "Use the Agent tool with specialized agents when the task at hand matches the agent's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but they should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing - if you delegate research to a subagent, do not also perform the same searches yourself.";
  const forkAgentGuidance =
    'Calling Agent with subagent_type: "fork" creates a fork — it inherits your full conversation context, runs in the background, and keeps its tool output out of your context';

  it('includes the default Agent guidance only in Full', () => {
    expect(renderAgentGuidance(['Explore'], 'headless', 'full')).toContain(
      defaultAgentGuidance,
    );
    expect(renderAgentGuidance(['Explore'], 'headless', 'lean')).toBe(
      ['# Session-specific guidance', resourceRule].join('\n'),
    );
  });

  it('omits the default Agent guidance when the Agent tool is unavailable', () => {
    expect(
      renderAgentGuidance(['Explore'], 'headless', 'full', false),
    ).not.toContain(defaultAgentGuidance);
  });

  it('replaces the default Agent guidance when fork subagents are enabled', () => {
    vi.stubEnv(ENV_FORK_SUBAGENT, '1');

    const guidance = renderAgentGuidance(
      ['Explore', 'fork'],
      'headless',
      'full',
    );
    expect(guidance).not.toContain(defaultAgentGuidance);
    expect(guidance).toContain(forkAgentGuidance);
    expect(
      renderAgentGuidance(['Explore', 'fork'], 'headless', 'lean'),
    ).not.toContain(forkAgentGuidance);
  });

  it('keeps the default guidance when the fork type is unavailable', () => {
    vi.stubEnv(ENV_FORK_SUBAGENT, '1');

    const guidance = renderAgentGuidance(['Explore'], 'headless', 'full');
    expect(guidance).toContain(defaultAgentGuidance);
    expect(guidance).not.toContain(forkAgentGuidance);
    expect(guidance).toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  it('keeps foreground-safe guidance when Agent sessions are disabled', () => {
    vi.stubEnv(ENV_FORK_SUBAGENT, '1');
    vi.stubEnv(ENV_ENABLE_AGENT_SESSIONS, '0');

    const guidance = renderAgentGuidance(
      ['Explore', 'fork'],
      'headless',
      'full',
    );
    expect(guidance).toContain(defaultAgentGuidance);
    expect(guidance).not.toContain(forkAgentGuidance);
    expect(guidance).toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  it('includes Explore routing only when the concrete Agent tool exposes it', () => {
    expect(renderAgentGuidance(['Explore'])).toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
    expect(renderAgentGuidance([])).not.toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  it('suppresses Explore routing when Explore and Plan agents are disabled', () => {
    vi.stubEnv(ENV_DISABLE_EXPLORE_PLAN_AGENTS, '1');

    const guidance = renderAgentGuidance(['Explore']);
    expect(guidance).not.toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  it('suppresses Explore routing when fork subagents are enabled', () => {
    vi.stubEnv(ENV_FORK_SUBAGENT, '1');

    expect(renderAgentGuidance(['Explore', 'fork'])).not.toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  it('keeps output-file handling out of session guidance', () => {
    expect(renderAgentGuidance(['Explore'])).not.toContain(
      "Do not Read or inspect a background agent's output_file path",
    );
  });

  it('injects explicit Agent request guidance in full and lean when enabled', () => {
    const rule =
      'Do not use the `Agent` tool unless the user explicitly asks for it.';
    const full = renderAgentGuidance(['Explore'], 'headless', 'full', true, true);
    expect(full).toContain(`- ${rule}`);
    expect(full).toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
    expect(
      renderAgentGuidance(['Explore'], 'headless', 'lean', true, true),
    ).toContain(`- ${rule}`);
    expect(
      renderAgentGuidance(['Explore'], 'headless', 'full', true, false),
    ).not.toContain(rule);
    expect(
      renderAgentGuidance(['Explore'], 'headless', 'full', false, true),
    ).not.toContain(rule);
  });

  it.each(['full', 'lean'] as const)(
    'isolates %s assembler cache when agentExplicitRequestGuidance toggles',
    async (bundle) => {
      const config = {
        getWorkingDir: () => process.cwd(),
        getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
        getLanguage: () => undefined,
        getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
      } as unknown as Config;
      const toolRegistry = {
        getModelFunctionDeclarations: () => [{ name: AGENT_TOOL_NAME }],
      } as unknown as ToolRegistry;
      const renderInputs = createPromptRenderInputs(
        { config, toolRegistry } as AgentLoopContext,
        'default',
        'sdk',
        { owner: 'none' },
      );
      const assembler = new SystemPromptAssembler({
        sessionId: `agent-explicit:${bundle}`,
      });
      for (const enabled of [false, true, false]) {
        const prompt = (
          await assembler.build({
            source: 'default',
            bundle,
            surface: 'sdk',
            enabledSectionGates: [],
            agentExplicitRequestGuidance: enabled,
            renderInputs,
          })
        ).join('\n\n');
        expect(
          prompt.includes(
            'Do not use the `Agent` tool unless the user explicitly asks for it.',
          ),
        ).toBe(enabled);
      }
      assembler.clearCache();
    },
  );
});

describe('createPromptRenderInputs interactive guidance', () => {
  it('keeps shell-command guidance without injecting feedback guidance', () => {
    const guidance = renderAgentGuidance(['Explore'], 'local_tui', 'full');

    expect(guidance).toContain('suggest they type `! <command>` in the prompt');
    expect(guidance).not.toContain('direct them to the `/feedback` command');
  });
});

describe('createPromptRenderInputs resource guidance', () => {
  it('identifies the configured resource directory before the Skill rule in Full and Lean', () => {
    const cwd = process.cwd();
    const config = {
      getWorkingDir: () => cwd,
      getWorkspaceContext: () => ({ getDirectories: () => [cwd] }),
      getLanguage: () => undefined,
      getOutputStyle: () => undefined,
      getSkillManager: () => ({
        isAdminEnabled: () => true,
        getModelVisibleSkills: () => [{ name: 'review' }],
      }),
    } as unknown as Config;
    const toolRegistry = {
      getModelFunctionDeclarations: () => [{ name: SKILL_TOOL_NAME }],
      getTool: () => undefined,
    } as unknown as ToolRegistry;

    const inputs = createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default',
      'local_tui',
    );
    const expected = [
      '# Session-specific guidance',
      ' - If you need the user to run a shell command themselves (e.g., an interactive login like `gh auth login`), suggest they type `! <command>` in the prompt — the `!` prefix runs the command in this session so its output lands directly in the conversation.',
      resourceRule,
      " - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.",
    ].join('\n');
    for (const bundle of ['full', 'lean'] as const) {
      expect(inputs.sessionGuidance?.computeForBundle(bundle)).toBe(expected);
    }
    expect(expected).not.toContain(cwd);
  });

  it.each(['headless', 'sdk', 'remote_worker'] as const)(
    'also adds resource guidance to the %s surface',
    (surface) => {
      for (const bundle of ['full', 'lean'] as const) {
        expect(renderAgentGuidance([], surface, bundle)).toContain(resourceRule);
      }
    },
  );
});

describe('createPromptRenderInputs SDK memory', () => {
  function createSdkInputs(
    state: Parameters<typeof createPromptRenderInputs>[3],
  ) {
    const config = {
      getWorkingDir: () => process.cwd(),
      getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
      getLanguage: () => undefined,
      getOutputStyle: () => undefined,
      getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    } as unknown as Config;
    const toolRegistry = {
      getModelFunctionDeclarations: () => [],
      getTool: () => undefined,
    } as unknown as ToolRegistry;
    return createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default',
      'sdk',
      state,
    );
  }

  it('selects a CLI-generated prompt by bundle', async () => {
    const inputs = createSdkInputs({
      owner: 'sdk',
      promptsByBundle: Object.freeze({ full: 'FULL', lean: 'LEAN' }),
      shapeKey: 1,
    });

    expect(await inputs.memory?.computeForBundle('full')).toBe('FULL');
    expect(await inputs.memory?.computeForBundle('lean')).toBe('LEAN');
  });

  it('keeps an SDK-provided prompt identical across bundles', async () => {
    const inputs = createSdkInputs({
      owner: 'sdk',
      prompt: 'SDK PROMPT',
      shapeKey: 1,
    });

    expect(await inputs.memory?.computeForBundle('full')).toBe('SDK PROMPT');
    expect(await inputs.memory?.computeForBundle('lean')).toBe('SDK PROMPT');
  });
});

describe('createPromptRenderInputs language', () => {
  it('omits the system prompt language input before and after a session language change', () => {
    const config = makeFakeConfig({ language: 'English' });
    const toolRegistry = {
      getModelFunctionDeclarations: () => [],
      getTool: () => undefined,
    } as unknown as ToolRegistry;
    const build = () =>
      createPromptRenderInputs(
        { config, toolRegistry } as AgentLoopContext,
        'default',
        'sdk',
      );

    expect(build()).not.toHaveProperty('language');
    config.setLanguage('简体中文');
    expect(build()).not.toHaveProperty('language');

    config.setLanguage(undefined);
    expect(build()).not.toHaveProperty('language');
  });
});
