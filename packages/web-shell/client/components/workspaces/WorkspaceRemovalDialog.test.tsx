// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { WorkspaceRemovalController } from './useWorkspaceRemoval';
import { WorkspaceRemovalDialog } from './WorkspaceRemovalDialog';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

function makeController(
  candidate: DaemonWorkspaceCapability | null,
): WorkspaceRemovalController {
  return {
    candidate,
    activity: null,
    submitting: false,
    remoteInProgress: false,
    request: vi.fn(),
    dismiss: vi.fn(),
    confirm: vi.fn().mockResolvedValue(undefined),
  };
}

describe('WorkspaceRemovalDialog', () => {
  it('shows the --workspace startup notice when candidate.startup is true', async () => {
    const startupWorkspace: DaemonWorkspaceCapability = {
      id: 'ws-startup',
      cwd: '/tmp/startup-repo',
      primary: false,
      trusted: true,
      removable: true,
      startup: true,
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceRemovalDialog
            removal={makeController(startupWorkspace)}
            currentSessionInCandidate={false}
          />
        </I18nProvider>,
      );
    });

    expect(document.body.textContent).toContain('--workspace');
    expect(document.body.textContent).toContain('qwen daemon restart');
  });

  it('omits the --workspace startup notice for dynamic workspaces', async () => {
    const dynamicWorkspace: DaemonWorkspaceCapability = {
      id: 'ws-dynamic',
      cwd: '/tmp/dynamic-repo',
      primary: false,
      trusted: true,
      removable: true,
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceRemovalDialog
            removal={makeController(dynamicWorkspace)}
            currentSessionInCandidate={false}
          />
        </I18nProvider>,
      );
    });

    expect(document.body.textContent).toContain('/tmp/dynamic-repo');
    expect(document.body.textContent).not.toContain('--workspace');
  });
});
