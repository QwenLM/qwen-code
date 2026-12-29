// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedLocalOpsOpenContext } from './ManagedStandaloneSidebar';
import { ManagedStandalonePrimaryNav } from './ManagedStandalonePrimaryNav';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('ManagedStandalonePrimaryNav', () => {
  it('renders the managed home, session and capability-gated entries', async () => {
    const onHome = vi.fn();
    const onSessions = vi.fn();
    const onArtifacts = vi.fn();
    const onPullRequests = vi.fn();

    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedStandalonePrimaryNav
            onHome={onHome}
            onSessions={onSessions}
            onOpenArtifactLibrary={onArtifacts}
            onOpenGitHubPrs={onPullRequests}
            pendingInbox={<button type="button">Pending</button>}
          />
        </I18nProvider>,
      ),
    );

    expect(host.querySelector('[data-managed-primary-nav]')).not.toBeNull();
    expect(
      host.querySelector('[data-managed-primary-nav-item="home"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-managed-primary-nav-item="sessions"]'),
    ).not.toBeNull();
    expect(host.textContent).toContain('Pending');
    expect(
      host.querySelector('[data-managed-primary-nav-item="artifacts"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-managed-primary-nav-item="pull-requests"]'),
    ).not.toBeNull();

    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-managed-primary-nav-item="home"]',
        )!
        .click(),
    );
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-managed-primary-nav-item="sessions"]',
        )!
        .click(),
    );
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-managed-primary-nav-item="artifacts"]',
        )!
        .click(),
    );
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-managed-primary-nav-item="pull-requests"]',
        )!
        .click(),
    );
    expect(onHome).toHaveBeenCalledOnce();
    expect(onSessions).toHaveBeenCalledOnce();
    expect(onArtifacts).toHaveBeenCalledOnce();
    expect(onPullRequests).toHaveBeenCalledOnce();
  });

  it('opens local ops through the sidebar context', async () => {
    const openLocalOps = vi.fn();
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsOpenContext.Provider value={openLocalOps}>
            <ManagedStandalonePrimaryNav
              onHome={vi.fn()}
              onSessions={vi.fn()}
              localOpsEntry="Local Ops"
            />
          </ManagedLocalOpsOpenContext.Provider>
        </I18nProvider>,
      ),
    );

    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-managed-primary-nav-item="local-ops"]',
        )!
        .click(),
    );
    expect(openLocalOps).toHaveBeenCalledOnce();
  });

  it('does not render workspace-scoped entries without their capabilities', async () => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedStandalonePrimaryNav onHome={vi.fn()} onSessions={vi.fn()} />
        </I18nProvider>,
      ),
    );

    expect(
      host.querySelector('[data-managed-primary-nav-item="artifacts"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-managed-primary-nav-item="pull-requests"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-managed-primary-nav-item="local-ops"]'),
    ).toBeNull();
  });
});
