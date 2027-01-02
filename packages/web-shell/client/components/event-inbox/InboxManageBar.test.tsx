// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxAgentSettingsView,
  DaemonInboxManageOperation,
  DaemonInboxReplayReport,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { InboxManageBar } from './InboxManageBar';

const baseSettings = {
  mode: 'assist' as const,
  modelServiceId: 'model1',
  workspaceIds: ['alpha'],
  instructions: '',
  session: {
    strategy: 'prefer_existing' as const,
    allowCreate: false,
    useWorktree: true,
    archive: 'never' as const,
    archiveDelayMinutes: 30,
  },
  limits: {
    maxConcurrentTasks: 3,
    maxTasksPerWorkspace: 2,
    maxConcurrentDecisions: 2,
    maxModelCallsPerHour: 60,
    maxNewSessionsPerDay: 10,
    maxAttemptsPerCase: 2,
  },
  policies: [],
  knowledge: [],
};
const baseView = {
  revision: 5,
  workspaceIds: ['alpha'],
  modelServiceIds: ['model1'],
  settings: baseSettings,
} as unknown as DaemonInboxAgentSettingsView;

afterEach(cleanup);

function renderBar(
  view: DaemonInboxAgentSettingsView,
  operation: DaemonInboxManageOperation,
  replayReport?: DaemonInboxReplayReport,
  settingsDirty = false,
) {
  const apply = vi.fn().mockResolvedValue({ applied: true });
  const client = {
    inboxLearning: {
      askInboxAgentManager: vi.fn().mockResolvedValue({
        kind: 'proposal',
        proposal: {
          id: 'proposal-1',
          settingsRevision: view.revision,
          operation,
          summary: 'Change',
          diffPreview: '',
          ...(replayReport ? { replayReport } : {}),
          expiresAt: Date.now() + 60_000,
        },
      }),
      applyInboxAgentProposal: apply,
    },
  } as unknown as DaemonClient;
  render(
    <I18nProvider language="en">
      <InboxManageBar
        client={client}
        view={view}
        settingsDirty={settingsDirty}
        onSettingsUpdated={vi.fn()}
        onApplied={vi.fn()}
        onConflictRefresh={vi.fn().mockResolvedValue(undefined)}
        onUnavailable={vi.fn()}
      />
    </I18nProvider>,
  );
  return { apply };
}

async function ask() {
  fireEvent.change(screen.getByLabelText('Manage policies and learning'), {
    target: { value: 'Change' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByTestId('inbox-manage-proposal');
}

describe('InboxManageBar write gating', () => {
  const suspendedView = {
    ...baseView,
    settings: {
      ...baseSettings,
      mode: 'off',
      modelServiceId: undefined,
    },
    unavailableModels: { mode: 'assist', modelServiceId: 'model1' },
  } as unknown as DaemonInboxAgentSettingsView;

  it.each(['upsert_policy', 'disable_policy', 'rollback_policy'] as const)(
    'blocks %s while a saved model is unavailable',
    async (operation) => {
      renderBar(suspendedView, operation);
      await ask();
      const confirm = screen.getByTestId(
        'inbox-manage-confirm',
      ) as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      expect(confirm.getAttribute('aria-describedby')).toBe(
        'inbox-manage-policy-write-blocked',
      );
      expect(screen.getByTestId('inbox-manage-blocked').textContent).toContain(
        'Restore unavailable models in Settings',
      );
    },
  );

  it.each(['patch_mode', 'update_experience', 'apply_proposal'] as const)(
    'keeps %s available while a saved model is unavailable',
    async (operation) => {
      renderBar(suspendedView, operation);
      await ask();
      expect(
        (screen.getByTestId('inbox-manage-confirm') as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      expect(screen.queryByTestId('inbox-manage-blocked')).toBeNull();
    },
  );

  it('blocks policy apply_proposal when replay metadata identifies policy writes', async () => {
    renderBar(suspendedView, 'apply_proposal', {
      id: 'rep-1',
      corpusDigest: 'a'.repeat(64),
      workspaceIds: ['alpha'],
      sampleCount: 1,
      matchedCount: 1,
      eligibleCount: 1,
      agreementRate: 1,
      exactActionMatchCount: 1,
      falsePositiveCount: 0,
      conflictCount: 0,
      estimatedHumanDelta: 0,
      estimatedCallsSaved: 0,
      modeShiftCounts: {
        toOff: 0,
        toObserve: 0,
        toAssist: 0,
        toAutomatic: 0,
        unchanged: 1,
      },
      samples: [],
      computedAt: Date.now(),
    } as DaemonInboxReplayReport);
    await ask();
    const confirm = screen.getByTestId(
      'inbox-manage-confirm',
    ) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.getAttribute('aria-describedby')).toBe(
      'inbox-manage-policy-write-blocked',
    );
    expect(screen.getByTestId('inbox-manage-blocked').textContent).toContain(
      'Restore unavailable models in Settings',
    );
  });

  it('blocks policy writes when only a saved pool member is unavailable', async () => {
    const view = {
      ...baseView,
      settings: {
        ...baseSettings,
        modelPools: [
          {
            id: 'pool-a',
            name: 'Pool A',
            purpose: 'maintenance',
            costTier: 'flash',
            members: [
              {
                modelServiceId: 'removed',
                reasoningEffort: 'low',
                enabled: true,
              },
            ],
          },
        ],
      },
    } as unknown as DaemonInboxAgentSettingsView;
    renderBar(view, 'disable_policy');
    await ask();
    expect(
      (screen.getByTestId('inbox-manage-confirm') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByTestId('inbox-manage-blocked').textContent).toContain(
      'Restore unavailable models in Settings',
    );
  });

  it('blocks applying a proposal while the settings draft is dirty', async () => {
    renderBar(baseView, 'patch_mode', undefined, true);
    await ask();
    const confirm = screen.getByTestId(
      'inbox-manage-confirm',
    ) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.getAttribute('aria-describedby')).toBe(
      'inbox-manage-settings-dirty',
    );
    expect(
      screen.getByTestId('inbox-manage-dirty-blocked').textContent,
    ).toContain('Save or discard the settings draft');
  });

  it('allows policy writes in paused off mode with stale saved models', async () => {
    const view = {
      ...baseView,
      settings: { ...baseSettings, mode: 'off' },
      unavailableModels: {
        mode: 'off',
        executionModelServiceId: 'removed',
      },
    } as unknown as DaemonInboxAgentSettingsView;
    renderBar(view, 'upsert_policy');
    await ask();
    expect(
      (screen.getByTestId('inbox-manage-confirm') as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(screen.queryByTestId('inbox-manage-blocked')).toBeNull();
  });
});
