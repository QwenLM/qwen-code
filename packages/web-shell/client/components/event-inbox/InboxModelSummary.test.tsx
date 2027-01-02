// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxAgentSettingsView } from '@qwen-code/sdk/daemon';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxModelSummary } from './InboxModelSummary';

afterEach(cleanup);

const view: DaemonInboxAgentSettingsView = {
  revision: 1,
  workspaceIds: ['alpha'],
  modelServiceIds: ['inbox-http:a', 'worker'],
  settings: {
    mode: 'off',
    workspaceIds: ['alpha'],
    instructions: '',
    session: {
      strategy: 'prefer_existing',
      allowCreate: true,
      useWorktree: true,
      archive: 'never',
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
  },
};

describe('InboxModelSummary', () => {
  it.each([
    ['en', 'Saved mode', 'Off'],
    ['zh-CN', '已保存模式', '关闭'],
    ['zh-TW', '已儲存模式', '關閉'],
    ['ru', 'Сохранённый режим', 'Выключено'],
    ['ar', 'الوضع المحفوظ', 'متوقف'],
    ['ja', '保存済みのモード', 'オフ'],
  ] as const)('renders the saved mode in %s', (language, title, off) => {
    render(
      <I18nProvider language={language}>
        <InboxModelSummary view={view} />
      </I18nProvider>,
    );
    expect(screen.getByText(title).nextElementSibling?.textContent).toBe(off);
  });

  it('isolates the full model identifier in an RTL summary', () => {
    const id = 'provider/' + 'long-model-name-'.repeat(12);
    render(
      <I18nProvider language="ar">
        <InboxModelSummary
          view={{ ...view, settings: { ...view.settings, modelServiceId: id } }}
        />
      </I18nProvider>,
    );
    expect(screen.getByText(id, { selector: 'bdi' })).toBeTruthy();
  });

  it('does not infer a default from the available models', () => {
    render(
      <I18nProvider language="en">
        <InboxModelSummary
          view={view}
          models={[
            { id: 'inbox-http:a', label: 'HTTP A' },
            { id: 'worker', label: 'Worker' },
          ]}
        />
      </I18nProvider>,
    );
    expect(
      screen.getAllByRole('definition').map((el) => el.textContent),
    ).toEqual(['Off', 'Not selected']);
    expect(screen.queryByText('New session model')).toBeNull();
    expect(screen.queryByText('Model pools')).toBeNull();
  });

  it.each([
    { allowCreate: false, strategy: 'prefer_existing' },
    { allowCreate: true, strategy: 'existing_only' },
  ] as const)('marks the saved session model inactive for %o', (session) => {
    render(
      <I18nProvider language="en">
        <InboxModelSummary
          view={{
            ...view,
            settings: {
              ...view.settings,
              mode: 'automatic',
              modelServiceId: 'inbox-http:a',
              executionModelServiceId: 'worker',
              session: { ...view.settings.session, ...session },
              modelPools: [
                {
                  id: 'dev',
                  name: 'Development',
                  purpose: 'development',
                  costTier: 'high',
                  members: [{ modelServiceId: 'worker', enabled: true }],
                },
              ],
            },
          }}
          models={[
            { id: 'inbox-http:b', label: 'Other' },
            { id: 'inbox-http:a', label: 'North (HTTP)' },
          ]}
        />
      </I18nProvider>,
    );
    expect(
      screen.getAllByRole('definition').map((el) => el.textContent),
    ).toEqual([
      'Automatic within grants',
      'North (HTTP)',
      'worker · Not applied: no new sessions',
      '1',
    ]);
  });

  it('shows labels for saved non-HTTP decision and execution models', () => {
    render(
      <I18nProvider language="en">
        <InboxModelSummary
          view={{
            ...view,
            modelServiceIds: ['model1', 'worker'],
            settings: {
              ...view.settings,
              mode: 'automatic',
              modelServiceId: 'model1',
              executionModelServiceId: 'worker',
              session: { ...view.settings.session, allowCreate: true },
            },
          }}
          models={[
            { id: 'model1', label: 'Regular' },
            { id: 'worker', label: 'Worker' },
          ]}
        />
      </I18nProvider>,
    );
    expect(
      screen.getAllByRole('definition').map((el) => el.textContent),
    ).toEqual(['Automatic within grants', 'Regular', 'Worker']);
  });

  it('distinguishes forced off from saved off and identifies each missing model', () => {
    const summary = (mode: 'assist' | 'off') => (
      <I18nProvider language="en">
        <InboxModelSummary
          view={{
            ...view,
            unavailableModels: {
              mode,
              modelServiceId: 'lost',
              executionModelServiceId: 'removed',
            },
          }}
        />
      </I18nProvider>
    );
    const { rerender } = render(summary('assist'));
    expect(
      screen.getAllByRole('definition').map((el) => el.textContent),
    ).toEqual([
      'Require confirmation · Paused: model unavailable',
      'lost · Unavailable',
      'removed · Unavailable',
    ]);
    rerender(summary('off'));
    expect(screen.getByText('Off')).toBeTruthy();
    expect(screen.queryByText(/Paused/)).toBeNull();
  });
});
