/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useSettingsModelActions } from './use-settings-model-actions';

let container: HTMLDivElement;
let root: Root | null = null;

function setup(client: Partial<DaemonClient>) {
  const reloadWorkspaceSettings = vi.fn(async () => undefined);
  const reloadModelConfigurations = vi.fn(async () => undefined);
  const reloadProviders = vi.fn(async () => undefined);
  const reloadSecondaryModelConfigurations = vi.fn(async () => undefined);
  const reloadSecondaryProviders = vi.fn(async () => undefined);
  const bumpCatalogVersion = vi.fn();
  let handler:
    | ((key: string, patch: Record<string, unknown>) => Promise<unknown>)
    | undefined;

  function Harness() {
    const actions = useSettingsModelActions({
      client: client as DaemonClient,
      deletePrimaryModel: vi.fn(async () => undefined),
      modelManagementRef: { current: { allowDelete: true } },
      modelActionTokenRef: { current: 0 },
      secondarySettingsWorkspaceCwdRef: { current: undefined },
      secondarySettingsReloadRef: { current: undefined },
      setModelActionBusy: vi.fn(),
      bumpCatalogVersion,
      reloadModelConfigurations,
      reloadProviders,
      reloadWorkspaceSettings,
      reloadSecondaryModelConfigurations,
      reloadSecondaryProviders,
      sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
      dispatchStatus: vi.fn(),
      reportError: vi.fn(),
      t: ((k: string) => k) as never,
    });
    handler = actions.handleModelConfigurationUpdate as typeof handler;
    return null;
  }

  act(() => {
    if (!root) root = createRoot(container);
    root.render(<Harness />);
  });
  return {
    reloadWorkspaceSettings,
    invoke: (patch: Record<string, unknown>) =>
      act(async () => {
        await handler!('cfg-key', patch);
      }),
  };
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

describe('useSettingsModelConfigurationUpdate settings reload (F2)', () => {
  const updateModelConfiguration = vi.fn(async () => ({
    updated: true as const,
    requiresRestart: true,
  }));
  const client = {
    updateModelConfiguration,
  } as unknown as Partial<DaemonClient>;

  it('reloads workspace settings for a modelId-only rename', async () => {
    const { reloadWorkspaceSettings, invoke } = setup(client);
    await invoke({ modelId: 'gpt-4.1' });
    expect(updateModelConfiguration).toHaveBeenCalledWith('cfg-key', {
      modelId: 'gpt-4.1',
    });
    expect(reloadWorkspaceSettings).toHaveBeenCalledTimes(1);
  });

  it('reloads workspace settings for baseUrl, wireApi, and envKey edits', async () => {
    for (const patch of [
      { baseUrl: 'https://new.example/v1' },
      { wireApi: 'responses' },
      { envKey: 'NEW_KEY' },
    ]) {
      const { reloadWorkspaceSettings, invoke } = setup(client);
      await invoke(patch);
      expect(reloadWorkspaceSettings).toHaveBeenCalledTimes(1);
    }
  });

  it('does not reload workspace settings for a display-name-only edit', async () => {
    const { reloadWorkspaceSettings, invoke } = setup(client);
    await invoke({ name: 'New Display Name' });
    expect(reloadWorkspaceSettings).not.toHaveBeenCalled();
  });
});
