/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { ArtifactPanel } from './ArtifactPanel';

const previewProps = vi.hoisted(() => ({
  current: undefined as Record<string, unknown> | undefined,
}));

vi.mock('../preview/WebPreviewPanel', () => ({
  WebPreviewPanel: (props: Record<string, unknown>) => {
    previewProps.current = props;
    return createElement('iframe', { title: 'Preview frame' });
  },
}));

const mockWorkspace = vi.hoisted(() => ({
  capabilities: {
    features: [] as string[],
    workspaceCwd: '/primary',
    workspaces: [
      {
        id: 'primary-id',
        cwd: '/primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'secondary-id',
        cwd: '/secondary',
        primary: false,
        trusted: true,
      },
    ],
  },
  client: {
    workspaceByCwd: vi.fn(() => ({})),
    readSessionArtifactContent: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useActions: () => ({}),
  useWorkspace: () => mockWorkspace,
  useConnection: () => ({ sessionId: 'active-session', clientId: 'viewer' }),
  useWorkspaceActions: () => ({}),
}));

vi.mock('../../config/daemon-target', () => ({
  useDaemonTargetOptional: () => undefined,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  previewProps.current = undefined;
});

function renderPanel(
  currentSessionId: string | undefined,
  workspaceCwd: string,
) {
  return (
    <I18nProvider language="en">
      <ArtifactPanel
        currentSessionId={currentSessionId}
        workspaceCwd={workspaceCwd}
        artifacts={[]}
        tabs={[
          {
            id: 'preview',
            kind: 'web_preview',
            title: 'Web preview',
            url: 'http://localhost:6543',
            viewport: 'desktop',
          },
        ]}
        activeTabId="preview"
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onOpenFilePreview={() => {}}
        onClose={() => {}}
      />
    </I18nProvider>
  );
}

describe('ArtifactPanel preview selection scope', () => {
  it('pins workspace and session in selectionScope without remounting the frame', () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    act(() => root!.render(renderPanel('first', '/primary')));
    const frame = container.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(previewProps.current?.selectionScope).toBe(
      JSON.stringify(['/primary', 'first']),
    );

    act(() => root!.render(renderPanel('second', '/primary')));
    expect(container.querySelector('iframe')).toBe(frame);
    expect(previewProps.current?.selectionScope).toBe(
      JSON.stringify(['/primary', 'second']),
    );

    act(() => root!.render(renderPanel('second', '/secondary')));
    expect(container.querySelector('iframe')).toBe(frame);
    expect(previewProps.current?.selectionScope).toBe(
      JSON.stringify(['/secondary', 'second']),
    );
  });

  it('keeps the draft scope when the draft materializes into its first session', () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    act(() => root!.render(renderPanel(undefined, '/primary')));
    const draftScope = previewProps.current?.selectionScope;
    expect(draftScope).toBe(JSON.stringify(['/primary', null]));

    act(() => root!.render(renderPanel('s1', '/primary')));
    expect(previewProps.current?.selectionScope).toBe(draftScope);

    act(() => root!.render(renderPanel('s2', '/primary')));
    expect(previewProps.current?.selectionScope).not.toBe(draftScope);

    act(() => root!.render(renderPanel('s2', '/secondary')));
    expect(previewProps.current?.selectionScope).not.toBe(draftScope);
  });
});
