// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedToolResultsTab } from './ManagedToolResultsTab';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import {
  artifact,
  result,
  previewOnlyResult,
} from './managed-tool-result.test-fixtures';
import type { ManagedToolResultReader } from './managed-tool-result-types';

describe('ManagedToolResultsTab', () => {
  let root: Root;
  let container: HTMLDivElement;
  let reader: ManagedToolResultReader;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    reader = {
      canDownload: true,
      getResult: vi
        .fn()
        .mockResolvedValue({ result, access: { can_read_content: true } }),
      getArtifact: vi
        .fn()
        .mockResolvedValue({ artifact, access: { can_read_content: true } }),
      listArtifacts: vi.fn().mockResolvedValue({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      }),
      readRange: vi
        .fn()
        .mockImplementation(async (_artifact, offset: number, length: number) =>
          new TextEncoder().encode('hello').slice(offset, offset + length),
        ),
      downloadArtifact: vi.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const flush = async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };

  async function render(itemId?: string) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedToolResultsTab
            reader={reader}
            sessionId="session-1"
            clientId="client"
            itemId={itemId}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }

  async function click(label: string) {
    const button = [...document.body.querySelectorAll('button')].find(
      (node) => node.textContent === label,
    );
    expect(button).toBeTruthy();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  it('lists artifacts, selects the first, and renders its bytes', async () => {
    await render();
    expect(reader.listArtifacts).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ clientId: 'client', limit: 50 }),
    );
    expect(document.body.textContent).toContain('stdout · 5 B');
    expect(
      document.body.querySelector('[data-managed-output-bytes="5"]'),
    ).toBeTruthy();
    expect(document.body.textContent).toContain('hello');
  });

  it('renders the item-scoped result summary and approved preview', async () => {
    vi.mocked(reader.getResult).mockResolvedValue({
      result: previewOnlyResult,
      access: { can_read_content: true },
    });
    await render('item-1');
    expect(reader.getResult).toHaveBeenCalledWith(
      'session-1',
      'item-1',
      expect.objectContaining({ clientId: 'client' }),
    );
    expect(
      document.body.querySelector('[data-managed-tool-result="result-1"]'),
    ).toBeTruthy();
    expect(document.body.textContent).toContain('approved excerpt');
    expect(
      document.body.querySelector('section[aria-label="Approved preview"]'),
    ).toBeTruthy();
  });

  it('renders a JSON approved preview through the shared detail view', async () => {
    const previewText = JSON.stringify(
      { status: 'ok', items: [1, 2, 3] },
      null,
      2,
    );
    vi.mocked(reader.getResult).mockResolvedValue({
      result: {
        ...result,
        preview: {
          text: previewText,
          truncated: false,
          stream_id: 'stdout',
          source_start: 0,
          source_end: previewText.length,
        },
      },
      access: { can_read_content: true },
    });
    await render('item-1');
    const preview = document.body.querySelector(
      'section[aria-label="Approved preview"]',
    )!;
    expect(
      preview.querySelector('[data-selection-code-language="json"]'),
    ).toBeTruthy();
    expect(preview.textContent).toContain('"status": "ok"');
  });

  it('appends the next page, deduplicates overlapping artifact ids, and keeps the selection', async () => {
    const second = { ...artifact, id: 'artifact-2', byte_length: 6 };
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        data: [
          { artifact, access: { can_read_content: true } },
          { artifact: second, access: { can_read_content: true } },
        ],
        hasMore: false,
        nextCursor: null,
      });
    await render();
    await click('Load more');
    const artifactButtons = [
      ...document.body.querySelectorAll('button[aria-pressed]'),
    ];
    expect(artifactButtons.map((node) => node.textContent)).toEqual([
      'stdout · 5 B',
      'stdout · 6 B',
    ]);
    expect(
      document.body.querySelectorAll('button[aria-pressed="true"]').length,
    ).toBe(1);
    expect(
      document.body.querySelector('button[aria-pressed="true"]')?.textContent,
    ).toBe('stdout · 5 B');
  });

  it('keeps loaded artifacts and retries the failed cursor when loading the next page rejects', async () => {
    const second = { ...artifact, id: 'artifact-2', byte_length: 6 };
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'page-2',
      })
      .mockRejectedValueOnce(new Error('page 2 failed'))
      .mockResolvedValueOnce({
        data: [{ artifact: second, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      });
    await render();
    await click('Load more');
    expect(document.body.textContent).toContain('stdout · 5 B');
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      'page 2 failed',
    );
    await click('Load more');
    expect(document.body.textContent).toContain('stdout · 6 B');
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(
      vi.mocked(reader.listArtifacts).mock.calls.map((call) => call[1]?.cursor),
    ).toEqual([undefined, 'page-2', 'page-2']);
  });

  it('refreshes the current scope', async () => {
    await render();
    await click('Refresh output');
    expect(vi.mocked(reader.listArtifacts).mock.calls.length).toBe(2);
  });

  it('reports the empty list', async () => {
    vi.mocked(reader.listArtifacts).mockResolvedValue({
      data: [],
      hasMore: false,
      nextCursor: null,
    });
    await render();
    expect(document.body.textContent).toContain('No published output yet.');
  });

  it.each([
    [403, 'Original output is not available to your account.'],
    [410, 'This output revision has expired.'],
    [
      412,
      'This output revision changed. Refresh to choose the current revision.',
    ],
  ])('maps HTTP %i to the managed error message', async (status, message) => {
    vi.mocked(reader.listArtifacts).mockRejectedValue(
      new JavaManagedAgentHttpError(status, 'code', 'raw server message'),
    );
    await render();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      message,
    );
  });

  it('surfaces a generic error message', async () => {
    vi.mocked(reader.listArtifacts).mockRejectedValue(
      new Error('temporary failure'),
    );
    await render();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      'temporary failure',
    );
  });
});
