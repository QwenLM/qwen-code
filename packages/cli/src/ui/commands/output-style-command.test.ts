/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Config, OutputStyleDefinition } from '@qwen-code/qwen-code-core';
import {
  BUILT_IN_OUTPUT_STYLES,
  getBuiltInOutputStyle,
  loadOutputStyleCatalog,
} from '@qwen-code/qwen-code-core';
import { type CommandContext } from './types.js';
import { outputStyleCommand } from './output-style-command.js';
import { SettingScope } from '../../config/settings.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { t } from '@qwen-code/serve/support/i18n/index.js';

// t() returns the key verbatim so assertions can match on the key text.
vi.mock('@qwen-code/serve/support/i18n/index.js', () => ({
  t: vi.fn((key: string) => key),
}));
const mockedT = vi.mocked(t);

// The catalog is read from disk; substitute a fixed one so the test never
// depends on the developer's own ~/.qwen/output-styles.
vi.mock('@qwen-code/qwen-code-core', async () => {
  const { isSystemMdActive, resolveMainSessionOutputStyle } = await import(
    '@qwen-code/qwen-code-core/core/prompts.js'
  );
  return {
    ...(await import('@qwen-code/qwen-code-core/core/output-styles.js')),
    ...(await import('@qwen-code/qwen-code-core/utils/debugLogger.js')),
    ...(await import('@qwen-code/qwen-code-core/core/output-style-files.js')),
    isSystemMdActive,
    resolveMainSessionOutputStyle,
    loadOutputStyleCatalog: vi.fn(),
  };
});
const mockedLoadCatalog = vi.mocked(loadOutputStyleCatalog);

const CUSTOM_STYLE: OutputStyleDefinition = {
  name: 'Reviewer',
  source: 'user',
  description: 'Reviews without editing',
  keepCodingInstructions: false,
  prompt: 'Review only.',
};

describe('outputStyleCommand', () => {
  let setOutputStyle: ReturnType<typeof vi.fn>;
  let getOutputStyle: ReturnType<typeof vi.fn>;
  let refreshSystemInstruction: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let context: CommandContext;

  beforeEach(() => {
    mockedT.mockClear();
    mockedLoadCatalog.mockReset();
    mockedLoadCatalog.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      CUSTOM_STYLE,
    ]);
    // Stateful so the resolveMainSessionOutputStyle read-back after
    // setOutputStyle mirrors the real Config.
    let currentStyle: OutputStyleDefinition | undefined;
    setOutputStyle = vi.fn((style?: OutputStyleDefinition) => {
      currentStyle = style;
    });
    getOutputStyle = vi.fn(() => currentStyle);
    refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
    setValue = vi.fn();
    context = createMockCommandContext({
      services: {
        config: {
          getOutputStyle,
          setOutputStyle,
          getLlmClient: () => ({ refreshSystemInstruction }),
          getSystemPrompt: vi.fn().mockReturnValue(undefined),
          getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
          getInputFormat: vi.fn().mockReturnValue('text'),
          isInteractive: vi.fn().mockReturnValue(true),
          getBareMode: vi.fn().mockReturnValue(false),
          isSafeMode: vi.fn().mockReturnValue(false),
          isTrustedFolder: vi.fn().mockReturnValue(true),
          getProjectRoot: vi.fn().mockReturnValue('/repo'),
        } as unknown as Config,
        settings: {
          setValue,
          isTrusted: true,
          user: { settings: {} },
          workspace: { settings: {} },
        } as never,
      },
    });
  });

  it('opens the picker dialog when called with no args interactively', async () => {
    const res = await outputStyleCommand.action!(context, '');
    expect(res).toMatchObject({ type: 'dialog', dialog: 'output-style' });
    expect(setOutputStyle).not.toHaveBeenCalled();
    // The dialog loads the catalog itself when it opens.
    expect(mockedLoadCatalog).not.toHaveBeenCalled();
  });

  it('lists styles, custom ones included, when called with no args non-interactively', async () => {
    const nonInteractive = { ...context, executionMode: 'non_interactive' };
    const res = await outputStyleCommand.action!(
      nonInteractive as typeof context,
      '',
    );
    expect(res).toMatchObject({ type: 'message', messageType: 'info' });
    expect(getOutputStyle).toHaveBeenCalled();
    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(mockedLoadCatalog).toHaveBeenCalledWith({ projectRoot: '/repo' });
    expect((res as { content: string }).content).toContain(
      'Available: {{styles}}',
    );
    // The key text is the same whether the list is the catalog or the
    // built-ins, so the interpolated names are what pins the catalog.
    expect(mockedT).toHaveBeenCalledWith(
      expect.stringContaining('Available:'),
      {
        styles: 'Concise, Proactive, Explanatory, Learning, Reviewer',
      },
    );
  });

  it('reads project styles only from a trusted folder', async () => {
    (
      context.services.config as unknown as {
        isTrustedFolder: ReturnType<typeof vi.fn>;
      }
    ).isTrustedFolder = vi.fn().mockReturnValue(false);

    await outputStyleCommand.action!(context, 'Concise');

    expect(mockedLoadCatalog).toHaveBeenCalledWith({ projectRoot: undefined });
  });

  it('sets, refreshes, and persists a style, case-insensitively', async () => {
    const res = await outputStyleCommand.action!(context, 'concise');
    expect(setOutputStyle).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Concise' }),
    );
    expect(refreshSystemInstruction).toHaveBeenCalled();
    expect(setOutputStyle.mock.invocationCallOrder[0]!).toBeLessThan(
      refreshSystemInstruction.mock.invocationCallOrder[0]!,
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Concise',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(res).toMatchObject({ messageType: 'info' });
    expect((res as { content: string }).content).toContain(
      'Output style set to {{name}}.',
    );
  });

  it('applies a custom style from the catalog by name', async () => {
    const res = await outputStyleCommand.action!(context, 'reviewer');
    expect(setOutputStyle).toHaveBeenCalledWith(CUSTOM_STYLE);
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Reviewer',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(res).toMatchObject({ messageType: 'info' });
  });

  it('clears the style with "default" and persists the literal', async () => {
    setOutputStyle(getBuiltInOutputStyle('Concise'));
    setOutputStyle.mockClear();
    const res = await outputStyleCommand.action!(context, 'default');
    expect(setOutputStyle).toHaveBeenCalledWith(undefined);
    expect(refreshSystemInstruction).toHaveBeenCalled();
    expect(setOutputStyle.mock.invocationCallOrder[0]!).toBeLessThan(
      refreshSystemInstruction.mock.invocationCallOrder[0]!,
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'default',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect((res as { content: string }).content).toContain(
      'Output style cleared',
    );
  });

  it('rejects an unknown style without mutating config or settings', async () => {
    const res = await outputStyleCommand.action!(context, 'Verbose');
    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(res).toMatchObject({ messageType: 'error' });
  });

  it('notes that the style has no effect when the system prompt is replaced', async () => {
    (
      context.services.config as unknown as {
        getSystemPrompt: ReturnType<typeof vi.fn>;
      }
    ).getSystemPrompt = vi.fn().mockReturnValue('replaced');

    const res = await outputStyleCommand.action!(context, 'Concise');

    // Still applied and persisted for when the replacement goes away.
    expect(setOutputStyle).toHaveBeenCalled();
    expect(setValue).toHaveBeenCalled();
    expect((res as { content: string }).content).toContain('has no effect');
  });

  it('still persists and reports when the live refresh fails', async () => {
    refreshSystemInstruction.mockRejectedValue(new Error('no chat yet'));
    const res = await outputStyleCommand.action!(context, 'Proactive');
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Proactive',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(res).toMatchObject({ messageType: 'info' });
  });

  it('does not offer style autocompletion (styles are hinted via argumentHint)', () => {
    // No completion so bare `/output-style` opens the picker instead of
    // auto-picking the first style.
    expect(outputStyleCommand.completion).toBeUndefined();
    expect(outputStyleCommand.argumentHint).toBe(
      '[Concise|Proactive|Explanatory|Learning|<custom>|default]',
    );
  });

  it('describes custom styles as selectable, like the argumentHint does', () => {
    // A closed built-in-only enumeration would contradict the hint on the
    // same object, which offers `<custom>`.
    expect(outputStyleCommand.description).toContain('custom style');
  });

  it('persists back to a trusted workspace that owns the setting', async () => {
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;

    await outputStyleCommand.action!(context, 'Learning');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'general.outputStyle',
      'Learning',
      undefined,
      { throwOnWriteFailure: true },
    );
  });

  it('warns that a personal style written to the shared workspace file will not resolve for others', async () => {
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;

    const res = await outputStyleCommand.action!(context, 'Reviewer');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'general.outputStyle',
      'Reviewer',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect((res as { content: string }).content).toContain(
      'will not resolve for anyone else who reads the project settings file',
    );
  });

  it('warns that a project style written to user settings will not resolve elsewhere', async () => {
    mockedLoadCatalog.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      { ...CUSTOM_STYLE, source: 'project' },
    ]);

    const res = await outputStyleCommand.action!(context, 'Reviewer');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Reviewer',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect((res as { content: string }).content).toContain(
      'will not resolve in other projects that read your user settings',
    );
  });

  it('does not warn when the style resolves for every reader of the target file', async () => {
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;

    const builtIn = await outputStyleCommand.action!(context, 'Learning');
    expect((builtIn as { content: string }).content).not.toContain(
      'will not resolve',
    );

    // A user style in user settings is the matching pair, so it is silent too.
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
    } as never;
    const userStyle = await outputStyleCommand.action!(context, 'Reviewer');
    expect((userStyle as { content: string }).content).not.toContain(
      'will not resolve',
    );
  });

  it('persists to user settings when an untrusted workspace owns the key', async () => {
    context.services.settings = {
      setValue,
      isTrusted: false,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;

    await outputStyleCommand.action!(context, 'Learning');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Learning',
      undefined,
      { throwOnWriteFailure: true },
    );
  });

  it('honors a policy that forbids workspace settings writes', async () => {
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;
    context.executionPolicy = {
      allowSessionReset: false,
      allowWorkspaceSettingsWrite: false,
      persistModelSelection: false,
      blockedBuiltinCommandNames: [],
    };

    const res = await outputStyleCommand.action!(context, 'Learning');

    expect(res).toMatchObject({ type: 'message', messageType: 'error' });
    expect(setValue).not.toHaveBeenCalled();
    expect(setOutputStyle).not.toHaveBeenCalled();
  });

  it('reports why Learning is skipped in a headless run', async () => {
    (
      context.services.config as unknown as {
        isInteractive: ReturnType<typeof vi.fn>;
      }
    ).isInteractive = vi.fn().mockReturnValue(false);

    const res = await outputStyleCommand.action!(context, 'Learning');

    expect((res as { content: string }).content).toContain(
      'Learning is skipped in headless runs',
    );
    expect((res as { content: string }).content).not.toContain(
      'system prompt is replaced',
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Learning',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(setOutputStyle).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Learning' }),
    );
  });

  it('reports why a project style is inactive after trust is revoked', async () => {
    const projectStyle = { ...CUSTOM_STYLE, source: 'project' as const };
    mockedLoadCatalog.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      projectStyle,
    ]);
    const isTrustedFolder = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    (
      context.services.config as unknown as {
        isTrustedFolder: ReturnType<typeof vi.fn>;
      }
    ).isTrustedFolder = isTrustedFolder;

    const res = await outputStyleCommand.action!(context, 'Reviewer');

    expect((res as { content: string }).content).toContain(
      'does not apply while this workspace is untrusted',
    );
    expect((res as { content: string }).content).not.toContain(
      'Learning is skipped in headless runs',
    );
    expect(setOutputStyle).toHaveBeenCalledWith(projectStyle);
  });

  it('reports an effective style in a non-interactive run', async () => {
    setOutputStyle(getBuiltInOutputStyle('Concise'));

    const res = await outputStyleCommand.action!(
      { ...context, executionMode: 'non_interactive' },
      '',
    );

    expect((res as { content: string }).content).toContain(
      'Current output style: {{current}}',
    );
  });

  it('reports the effective default style in a headless Learning run', async () => {
    setOutputStyle(getBuiltInOutputStyle('Learning'));
    (
      context.services.config as unknown as {
        isInteractive: ReturnType<typeof vi.fn>;
      }
    ).isInteractive = vi.fn().mockReturnValue(false);

    const res = await outputStyleCommand.action!(
      { ...context, executionMode: 'non_interactive' },
      '',
    );

    expect((res as { content: string }).content).toContain(
      'Output style: default.',
    );
    expect((res as { content: string }).content).not.toContain(
      'Current output style: Learning',
    );
  });

  it('reports persistence failure without changing the running style', async () => {
    setValue.mockImplementation(() => {
      throw new Error('disk full');
    });

    const res = await outputStyleCommand.action!(context, 'Concise');

    expect(res).toMatchObject({ type: 'message', messageType: 'error' });
    expect((res as { content: string }).content).toContain('Failed to set');
    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(refreshSystemInstruction).not.toHaveBeenCalled();
  });

  it.each(['getBareMode', 'isSafeMode'] as const)(
    'rejects changes when %s is active',
    async (mode) => {
      (
        context.services.config as unknown as Record<
          typeof mode,
          ReturnType<typeof vi.fn>
        >
      )[mode] = vi.fn().mockReturnValue(true);

      const res = await outputStyleCommand.action!(context, 'Concise');

      expect(res).toMatchObject({ type: 'message', messageType: 'error' });
      expect(setOutputStyle).not.toHaveBeenCalled();
      expect(setValue).not.toHaveBeenCalled();
      expect(mockedLoadCatalog).not.toHaveBeenCalled();
    },
  );
});
