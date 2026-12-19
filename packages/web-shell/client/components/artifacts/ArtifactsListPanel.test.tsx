// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../../customization';
import { ARTIFACT_ICON_URLS } from './ArtifactIcon';
import { ArtifactsListPanel } from './ArtifactsListPanel';
import type { WebShellSessionArtifact } from './session-artifact-contract';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

function artifact(
  overrides: Partial<WebShellSessionArtifact> & { id: string },
): WebShellSessionArtifact {
  return {
    kind: 'document',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: 'Quarterly report',
    workspacePath: 'reports/report.md',
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-08-26T00:00:00.000Z',
    updatedAt: '2026-08-26T00:00:00.000Z',
    ...overrides,
  } as WebShellSessionArtifact;
}

function mount(
  props: Partial<Parameters<typeof ArtifactsListPanel>[0]> = {},
  customization: WebShellCustomization = {},
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={customization}>
          <ArtifactsListPanel artifacts={[]} {...props} />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  return container;
}

describe('ArtifactsListPanel', () => {
  it('lists one row per artifact by display name', () => {
    const view = mount({
      artifacts: [
        artifact({ id: 'a1', workspacePath: 'reports/report.md' }),
        artifact({
          id: 'a2',
          kind: 'link',
          storage: 'external_url',
          title: 'Table details',
          url: 'https://example.com/orders',
          workspacePath: undefined,
        }),
      ],
    });

    const list = view.querySelector('[data-testid="artifacts-list"]');
    expect(list?.querySelectorAll('li')).toHaveLength(2);
    expect(view.textContent).toContain('report.md');
    expect(view.textContent).toContain('Table details');
  });

  it('opens the clicked artifact', () => {
    const onOpenArtifact = vi.fn();
    const view = mount({
      artifacts: [artifact({ id: 'a1' })],
      onOpenArtifact,
    });

    const row = view.querySelector<HTMLButtonElement>(
      '[data-testid="artifacts-list"] button',
    );
    expect(row?.getAttribute('title')).toBe('report.md');
    act(() => row?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('a1');
  });

  it('describes the empty state', () => {
    const view = mount({ artifacts: [] });
    expect(
      view.querySelector('[data-testid="artifacts-list-empty"]')?.textContent,
    ).toContain('Artifacts generated in this session will appear here.');
  });

  it('shows a skeleton while loading', () => {
    const view = mount({ artifacts: [artifact({ id: 'a1' })], loading: true });
    expect(
      view.querySelector('[data-testid="artifacts-list-skeleton"]'),
    ).not.toBeNull();
    expect(view.querySelector('[data-testid="artifacts-list"]')).toBeNull();
  });

  it('shows the skeleton over the empty state while loading with no artifacts', () => {
    const view = mount({ artifacts: [], loading: true });
    expect(
      view.querySelector('[data-testid="artifacts-list-skeleton"]'),
    ).not.toBeNull();
    expect(
      view.querySelector('[data-testid="artifacts-list-empty"]'),
    ).toBeNull();
  });

  it('applies pure-data resolveMeta overrides and routes clicks through artifact.onClick', () => {
    const onOpenArtifact = vi.fn();
    const onClick = vi.fn((item) => item.id === 'a1');
    const view = mount(
      {
        sessionId: 'sess-1',
        artifacts: [
          artifact({ id: 'a1', title: 'raw-1' }),
          artifact({ id: 'a2', title: 'raw-2' }),
          artifact({ id: 'a3', title: 'raw-3' }),
        ],
        onOpenArtifact,
      },
      {
        artifact: {
          resolveMeta: (item) =>
            item.id === 'a1'
              ? { title: 'Resolved Issue', badge: 'Issue', subtitle: 'iss_1' }
              : item.id === 'a3'
                ? { title: 'Readonly Item', clickable: false }
                : undefined,
          onClick,
        },
      },
    );

    const buttons = Array.from(
      view.querySelectorAll<HTMLButtonElement>(
        '[data-testid="artifacts-list"] button',
      ),
    );
    expect(buttons).toHaveLength(3);
    expect(buttons[0]?.textContent).toContain('Resolved Issue');
    expect(buttons[0]?.textContent).toContain('Issue');
    expect(buttons[0]?.getAttribute('title')).toBe('Resolved Issue — iss_1');
    expect(buttons[2]?.disabled).toBe(true);

    act(() => buttons[0]?.click());
    expect(onClick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a1' }),
      expect.objectContaining({ sourceSessionId: 'sess-1' }),
    );
    expect(onOpenArtifact).not.toHaveBeenCalled();

    act(() => buttons[1]?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('a2');

    act(() => buttons[2]?.click());
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('honors the host iconKey override and marks reference artifacts', () => {
    const view = mount(
      {
        artifacts: [
          artifact({ id: 'a1', title: 'Spec' }),
          artifact({ id: 'a2', title: 'Cited source', role: 'reference' }),
        ],
      },
      {
        artifact: {
          resolveMeta: (item) =>
            item.id === 'a1' ? { iconKey: 'pdf' } : undefined,
        },
      },
    );

    const rows = Array.from(
      view.querySelectorAll<HTMLButtonElement>(
        '[data-testid="artifacts-list"] button',
      ),
    );
    expect(rows[0]?.querySelector('img')?.getAttribute('src')).toBe(
      ARTIFACT_ICON_URLS.pdf,
    );
    // No host iconKey: the default extension icon stays, so daemon lists are
    // unchanged.
    expect(rows[1]?.querySelector('img')).toBeNull();
    expect(
      view.querySelector('[data-testid="artifact-list-badge"]')?.textContent,
    ).toBe('Reference');
  });
});
