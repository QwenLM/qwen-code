// @vitest-environment jsdom
/**
 * Persist-scope gating for the Settings model pickers. Split out of
 * AppVoiceAndSettings.test.tsx so that file stays under the test-file size ceiling.
 */
import {
  voiceWorkspaceStatus,
  mockConnection,
  mockWorkspace,
  testState,
  rootWorkspaceVoice,
  qualifiedWorkspaceVoice,
  renderApp,
  flush,
  clickSubmit,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act, type ReactElement } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';

function setting(
  key: string,
  values: { effective: unknown; user?: unknown; workspace?: unknown },
): DaemonSettingDescriptor {
  return {
    key,
    type: 'string',
    label: key,
    category: 'Model',
    requiresRestart: false,
    default: '',
    values,
  };
}

function twoWorkspaces() {
  mockWorkspace.workspaceCwd = '/work/primary';
  mockConnection.workspaceCwd = '/work/primary';
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
  mockWorkspace.capabilities = {
    workspaceCwd: '/work/primary',
    features: [
      'workspace_settings',
      'workspace_qualified_rest_core',
      'workspace_qualified_voice',
    ],
    workspaces: [
      { id: 'primary', cwd: '/work/primary', primary: true, trusted: true },
      {
        id: 'secondary',
        cwd: '/work/secondary',
        primary: false,
        trusted: true,
      },
    ],
  } as typeof mockWorkspace.capabilities;
  testState.providers = [
    {
      kind: 'model_provider',
      authType: 'openai',
      current: true,
      models: [
        {
          modelId: 'primary-only(openai)',
          baseModelId: 'primary-only',
          name: 'Primary Only',
        },
      ],
    } as unknown as (typeof testState.providers)[number],
  ];
  testState.providersByWorkspace['/work/secondary'] = [
    {
      kind: 'model_provider',
      authType: 'openai',
      current: true,
      models: [
        {
          modelId: 'secondary-only(openai)',
          baseModelId: 'secondary-only',
          name: 'Secondary Only',
        },
      ],
    } as unknown as (typeof testState.providers)[number],
  ];
  mockConnection.models = [
    {
      id: 'primary-only(openai)',
      baseModelId: 'primary-only',
      label: 'Primary Only',
      authType: 'openai',
    },
  ] as typeof mockConnection.models;
}

async function openSettingsOnSecondary(container: HTMLElement) {
  await flush();
  testState.prompt = '/settings';
  await clickSubmit(container);
  await flush();
  const workspaceSelect =
    testState.latestSettingsWorkspaceControl as ReactElement<{
      value: string;
      onValueChange: (cwd: string) => void;
    }>;
  act(() => workspaceSelect.props.onValueChange('/work/secondary'));
  await flush();
}

function offeredIds(container: HTMLElement, testId = 'model-select'): string[] {
  const el = container.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  );
  return (
    JSON.parse(el?.getAttribute('data-models') ?? '[]') as Array<{ id: string }>
  ).map((m) => m.id);
}

async function click(container: HTMLElement, testId: string) {
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)
      ?.click();
    await Promise.resolve();
  });
  await flush();
}

describe('Settings model pickers honour the persist scope', () => {
  it('keeps the session catalog for a User-tab fast pick even with a secondary workspace selected', async () => {
    twoWorkspaces();
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-fast-model-user');

    const ids = offeredIds(container);
    expect(ids).toContain('primary-only(openai)');
    expect(ids).not.toContain('secondary-only(openai)');
  });

  it('keeps the session catalog for User-tab Model Fallbacks', async () => {
    twoWorkspaces();
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-modelFallbacks-user');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    );
    const baseIds = (
      JSON.parse(el?.getAttribute('data-models') ?? '[]') as Array<{
        baseId: string;
      }>
    ).map((m) => m.baseId);
    expect(baseIds).toContain('primary-only');
    expect(baseIds).not.toContain('secondary-only');
  });

  it('does not inherit the workspace image model as the current user value', async () => {
    twoWorkspaces();
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('imageModel', {
        effective: 'openai:secondary-image',
        workspace: 'openai:secondary-image',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-imageModel-user');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(el?.getAttribute('data-current-model-id') ?? '').not.toBe(
      'openai:secondary-image',
    );
  });

  it('routes a User-tab voice pick through the shared legacy target, not the selected workspace', async () => {
    twoWorkspaces();
    rootWorkspaceVoice.mockResolvedValue(voiceWorkspaceStatus('/work/primary'));
    qualifiedWorkspaceVoice.mockResolvedValue(
      voiceWorkspaceStatus('/work/secondary'),
    );
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    rootWorkspaceVoice.mockClear();
    qualifiedWorkspaceVoice.mockClear();
    await click(container, 'open-voice-model-user');

    expect(rootWorkspaceVoice).toHaveBeenCalled();
    expect(qualifiedWorkspaceVoice).not.toHaveBeenCalled();
  });

  it('pins a stored vision model the scoped catalog no longer offers instead of highlighting row 0', async () => {
    twoWorkspaces();
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('visionModel', {
        effective: 'openai:old-vision',
        workspace: 'openai:old-vision',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-visionModel-workspace');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    const models = JSON.parse(
      el?.getAttribute('data-models') ?? '[]',
    ) as Array<{ id: string; disabled?: boolean }>;
    const stored = models.find((m) => m.id === 'old-vision(openai)');
    expect(stored).toBeDefined();
    expect(stored?.disabled).toBe(true);
    expect(el?.getAttribute('data-current-model-id')).toBe(
      'old-vision(openai)',
    );
  });
});
