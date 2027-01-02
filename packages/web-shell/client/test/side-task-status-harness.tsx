/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, type ComponentProps } from 'react';
import { vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionLiveState,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';
import { ArtifactPanel } from '../components/artifacts/ArtifactPanel';

export const client = {} as DaemonClient;
export const store = getSessionCatalogStore(client);
export const child = {
  sessionId: 'child',
  title: 'Build',
  workspaceCwd: '/w',
};
export const tab = {
  ...child,
  kind: 'side_task' as const,
  id: 'tab',
  parentSessionId: 'parent',
};
export const connection = {
  ...child,
  status: 'connected',
  catchingUp: false,
};
export const archiveTasks = vi.fn();

export function live(
  patch: Partial<DaemonSessionLiveState> = {},
): DaemonSessionLiveState {
  return {
    sessionId: 'child',
    clientCount: 1,
    hasActivePrompt: false,
    activeWorkState: 'idle',
    hasTurnError: false,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

export function publish(...rows: DaemonSessionLiveState[]) {
  act(() => {
    store.applyLiveState('/w', rows, performance.now());
  });
}

export function panel(
  open = true,
  parent = 'parent',
  archive = false,
  props: Partial<ComponentProps<typeof ArtifactPanel>> = {},
  portalRoot?: HTMLElement,
) {
  const content = (
    <ArtifactPanel
      artifacts={[]}
      tabs={open ? [tab] : []}
      activeTabId={open ? 'tab' : null}
      reviewChanges={[]}
      selectedReviewPath={null}
      currentSessionId={parent}
      workspaceCwd="/w"
      sideTaskAvailable
      sideTaskLiveStateEnabled
      sideTasks={[
        { ...child, archivable: true },
        { ...child, sessionId: 'other', title: 'Other', archivable: true },
        {
          ...child,
          sessionId: 'foreign',
          workspaceCwd: '/other',
          title: 'Foreign',
        },
      ]}
      onCreateSideTask={vi.fn()}
      onArchiveSideTasks={archive ? archiveTasks : undefined}
      onSelectTab={vi.fn()}
      onCloseTab={vi.fn()}
      onOpenFilePreview={vi.fn()}
      onClose={vi.fn()}
      {...props}
    />
  );
  return (
    <I18nProvider language="en">
      {portalRoot ? (
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {content}
        </WebShellPortalRootContext.Provider>
      ) : (
        content
      )}
    </I18nProvider>
  );
}

export function openSideTaskMenu(root: HTMLElement) {
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
}

export function pressKey(target: HTMLElement, key: string, shiftKey = false) {
  const event = new KeyboardEvent('keydown', {
    key,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

export function pointerEvent(type: string, props: MouseEventInit = {}) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: 1,
    clientY: 1,
    ...props,
  });
  Object.defineProperty(event, 'pointerType', { value: 'mouse' });
  return event;
}
