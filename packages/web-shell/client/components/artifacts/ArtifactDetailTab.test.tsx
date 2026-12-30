/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ArtifactWorkspaceActions } from './artifact-workspace-target';
import { ArtifactDetailTab } from './ArtifactDetailTab';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const artifact = (id: string): DaemonSessionArtifact => ({
  id,
  title: id,
  kind: 'html',
  storage: 'workspace',
  source: 'tool',
  status: 'available',
  retention: 'restorable',
  clientRetained: false,
  createdAt: '2026-09-07T00:00:00.000Z',
  updatedAt: '2026-09-07T00:00:00.000Z',
});

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function renderTab(props: Parameters<typeof ArtifactDetailTab>[0]) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <ArtifactDetailTab {...props} />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('ArtifactDetailTab', () => {
  it('renders the artifact matching artifactId from a multi-artifact list', () => {
    const artifacts = [artifact('first'), artifact('second')];
    const renderArtifact = vi.fn(
      (
        item: DaemonSessionArtifact,
        props: {
          sourceSessionId?: string;
          workspaceActions?: ArtifactWorkspaceActions;
          previewContent?: string;
        },
      ) => (
        <span data-testid="detail">
          {`${item.id}|${props.sourceSessionId}|${props.previewContent}`}
        </span>
      ),
    );
    renderTab({
      artifacts,
      artifactId: 'second',
      sourceSessionId: 'source-session',
      previewContent: '<h1>Preview</h1>',
      renderArtifact,
    });
    expect(renderArtifact).toHaveBeenCalledTimes(1);
    expect(renderArtifact.mock.calls[0]?.[0].id).toBe('second');
    expect(container?.textContent).toBe(
      'second|source-session|<h1>Preview</h1>',
    );
  });

  it('renders loading, error, and not-found states when artifactId is absent', () => {
    const artifacts = [artifact('first')];
    const renderArtifact = vi.fn(() => <span>unexpected</span>);

    renderTab({
      artifacts,
      artifactId: 'missing',
      loading: true,
      renderArtifact,
    });
    expect(container?.textContent).toBe('Loading artifact...');
    expect(renderArtifact).not.toHaveBeenCalled();

    act(() => root!.unmount());
    container?.remove();
    root = undefined;
    container = undefined;

    renderTab({
      artifacts,
      artifactId: 'missing',
      error: 'Failed to load artifacts',
      renderArtifact,
    });
    expect(container?.textContent).toBe('Failed to load artifacts');
    expect(renderArtifact).not.toHaveBeenCalled();

    act(() => root!.unmount());
    container?.remove();
    root = undefined;
    container = undefined;

    renderTab({ artifacts, artifactId: 'missing', renderArtifact });
    expect(container?.textContent).toBe('Artifact not found.');
    expect(renderArtifact).not.toHaveBeenCalled();
  });
});
