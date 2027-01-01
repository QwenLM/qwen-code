// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ToolCallDetail } from '../artifacts/tool-call-detail';
import {
  ManagedToolResultContent,
  ManagedToolResultPanel,
  MANAGED_OUTPUT_PAGE_BYTES,
} from './ManagedToolResultPanel';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import {
  artifact,
  result,
  notStartedResult,
  blockedResult,
  previewOnlyResult,
} from './managed-tool-result.test-fixtures';
import type { ManagedToolResultReader } from './managed-tool-result-types';

describe('ManagedToolResultPanel', () => {
  let root: Root;
  let container: HTMLDivElement;
  let reader: ManagedToolResultReader;
  let close: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    close = vi.fn();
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
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  async function render(
    sessionId = 'session-1',
    itemId: string | null = 'item-1',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedToolResultPanel
            reader={reader}
            sessionId={sessionId}
            itemId={itemId ?? undefined}
            clientId="client"
            onClose={close}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }
  async function renderContent(onClose?: () => void) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedToolResultContent
            reader={reader}
            sessionId="session-1"
            itemId="item-1"
            clientId="client"
            onClose={onClose}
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

  it('keeps listed artifacts and selection when loading another page', async () => {
    const second = { ...artifact, id: 'artifact-2', byte_length: 6 };
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        data: [{ artifact: second, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      });
    await render('session-1', null);
    await click('Load more');
    expect(document.body.textContent).toContain('stdout · 5 B');
    expect(document.body.textContent).toContain('stdout · 6 B');
    expect(
      document.body.querySelector('button[aria-pressed="true"]')?.textContent,
    ).toBe('stdout · 5 B');
  });

  it('preserves the current page and retries the same cursor after paging fails', async () => {
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'page-2',
      })
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce({ data: [], hasMore: false, nextCursor: null });
    await render('session-1', null);
    await click('Load more');
    expect(document.body.textContent).toContain('stdout · 5 B');
    await click('Load more');
    expect(
      vi.mocked(reader.listArtifacts).mock.calls.map((call) => call[1]?.cursor),
    ).toEqual([undefined, 'page-2', 'page-2']);
  });

  it('checks current content access separately from the shared result before reading', async () => {
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact,
      access: { can_read_content: false },
    });
    await render();
    expect(document.body.textContent).toContain(
      'Original output is not available to your account.',
    );
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(
      [...document.body.querySelectorAll('button')].some(
        (node) => node.textContent === 'Download',
      ),
    ).toBe(false);
  });

  it('hides download when the host lacks a streaming sink while keeping bounded reading', async () => {
    reader = { ...reader, canDownload: false };
    await render();
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('hello');
    expect(document.body.textContent).toContain('needs a host integration');
    expect(
      [...document.body.querySelectorAll('button')].some(
        (node) => node.textContent === 'Download',
      ),
    ).toBe(false);
  });

  it('decodes a UTF-8 character crossing two pages without replacement or a full-body read', async () => {
    const bytes = new Uint8Array(MANAGED_OUTPUT_PAGE_BYTES + 5).fill(65);
    bytes.set(new TextEncoder().encode('😀end'), MANAGED_OUTPUT_PAGE_BYTES - 2);
    const large = { ...artifact, byte_length: bytes.byteLength };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, offset, length) => bytes.slice(offset, offset + length),
    );
    await render();
    expect(reader.readRange).toHaveBeenCalledTimes(1);
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).not.toContain('�');
    await click('Next page');
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('😀end');
    expect(reader.readRange).toHaveBeenCalledTimes(2);
    expect(reader.readRange).toHaveBeenLastCalledWith(
      large,
      MANAGED_OUTPUT_PAGE_BYTES,
      MANAGED_OUTPUT_PAGE_BYTES,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await click('Previous page');
    expect(reader.readRange).toHaveBeenCalledTimes(2);
  });

  it('evicts old pages instead of retaining or rendering a large output', async () => {
    const large = { ...artifact, byte_length: 100 * 1024 * 1024 };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, _offset, length) => new Uint8Array(length).fill(65),
    );
    await render();
    for (let index = 0; index < 5; index++) await click('Next page');
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent
        ?.length,
    ).toBe(MANAGED_OUTPUT_PAGE_BYTES);
    const calls = vi.mocked(reader.readRange).mock.calls.length;
    for (let index = 0; index < 3; index++) await click('Previous page');
    expect(reader.readRange).toHaveBeenCalledTimes(calls);
    await click('Previous page');
    expect(reader.readRange).toHaveBeenLastCalledWith(
      large,
      MANAGED_OUTPUT_PAGE_BYTES - 3,
      3,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(reader.readRange).toHaveBeenCalledTimes(calls + 2);
    expect(
      vi
        .mocked(reader.readRange)
        .mock.calls.every((call) => call[2] <= MANAGED_OUTPUT_PAGE_BYTES),
    ).toBe(true);
  });

  it('shows expiry and requires explicit refresh rather than reading latest implicitly', async () => {
    vi.mocked(reader.readRange).mockRejectedValueOnce(
      new JavaManagedAgentHttpError(410, 'expired', 'expired'),
    );
    await render();
    expect(document.body.textContent).toContain(
      'This output revision has expired.',
    );
    expect(reader.getResult).toHaveBeenCalledTimes(1);
    await click('Refresh output');
    expect(reader.getResult).toHaveBeenCalledTimes(2);
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('hello');
  });

  it('shows the localized denial text when a content read is forbidden', async () => {
    vi.mocked(reader.readRange).mockRejectedValue(
      new JavaManagedAgentHttpError(403, 'forbidden', 'forbidden'),
    );
    await render();
    expect(document.body.textContent).toContain(
      'Original output is not available to your account.',
    );
  });

  it('aborts pending reads on session change and discards their late response', async () => {
    let finish: (bytes: Uint8Array) => void = () => undefined;
    vi.mocked(reader.readRange).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await render();
    const signal = vi.mocked(reader.readRange).mock.calls[0][3].signal!;
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, session_id: 'session-2', artifacts: [] },
      access: { can_read_content: false },
    });
    await render('session-2');
    expect(signal.aborted).toBe(true);
    await act(async () => {
      finish(new TextEncoder().encode('wrong session'));
      await flush();
    });
    expect(document.body.textContent).not.toContain('wrong session');
  });

  it('discards late reads without repainting or poisoning the page cache', async () => {
    const large = { ...artifact, byte_length: 2 * MANAGED_OUTPUT_PAGE_BYTES };
    const finishes: Array<(bytes: Uint8Array) => void> = [];
    vi.mocked(reader.readRange).mockImplementation(
      () => new Promise((resolve) => finishes.push(resolve)),
    );
    vi.mocked(reader.getArtifact).mockImplementation(async () => ({
      artifact: { ...large },
      access: { can_read_content: true },
    }));
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact: large, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({
        data: [{ artifact: { ...large }, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      });
    await render('session-1', null);
    const signal = vi.mocked(reader.readRange).mock.calls[0][3].signal!;
    await click('Load more');
    expect(signal.aborted).toBe(true);
    expect(finishes.length).toBeGreaterThanOrEqual(2);
    const stale = finishes.slice(0, -1);
    await act(async () => {
      finishes.at(-1)!(new Uint8Array(MANAGED_OUTPUT_PAGE_BYTES).fill(70));
      await flush();
    });
    await act(async () => {
      for (const finish of stale)
        finish(new Uint8Array(MANAGED_OUTPUT_PAGE_BYTES).fill(83));
      await flush();
    });
    const output = () =>
      document.body.querySelector('[data-managed-output-bytes]')?.textContent;
    expect(output()).toBe('F'.repeat(MANAGED_OUTPUT_PAGE_BYTES));
    await click('Next page');
    await act(async () => {
      finishes.at(-1)!(new Uint8Array(MANAGED_OUTPUT_PAGE_BYTES).fill(78));
      await flush();
    });
    await click('Previous page');
    expect(output()).toBe('F'.repeat(MANAGED_OUTPUT_PAGE_BYTES));
  });

  it('reuses decoded page text during an unrelated parent render', async () => {
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      await render();
      const count = decode.mock.calls.length;
      expect(count).toBeGreaterThan(0);
      await render();
      expect(decode).toHaveBeenCalledTimes(count);
    } finally {
      decode.mockRestore();
    }
  });

  it('retains four full pages while returning to the first page', async () => {
    const large = { ...artifact, byte_length: 8 * MANAGED_OUTPUT_PAGE_BYTES };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, _offset, length) => new Uint8Array(length).fill(65),
    );
    await render();
    for (let i = 0; i < 3; i++) await click('Next page');
    const before = vi.mocked(reader.readRange).mock.calls.length;
    for (let i = 0; i < 3; i++) await click('Previous page');
    expect(reader.readRange).toHaveBeenCalledTimes(before);
  });

  it('rejects unavailable and mismatched metadata without reading content', async () => {
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: { ...artifact, availability: 'unavailable' },
      access: { can_read_content: true },
    });
    await render();
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('unavailable');
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: { ...artifact, revision: 'b'.repeat(64) },
      access: { can_read_content: true },
    });
    await click('Refresh output');
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('changed');
  });

  it('aborts a download when the panel unmounts', async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(reader.downloadArtifact).mockImplementation(
      async (_artifact, options) => {
        signal = options?.signal;
        await new Promise<void>((resolve) =>
          signal?.addEventListener('abort', () => resolve(), { once: true }),
        );
      },
    );
    await render();
    await click('Download');
    expect(signal?.aborted).toBe(false);
    await act(async () => root.unmount());
    expect(signal?.aborted).toBe(true);
    // Keep afterEach safe after this intentional unmount.
    root = createRoot(container);
  });

  it('clears cached content when the provider changes even for the same Session ID', async () => {
    await render();
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('hello');
    let release!: (
      value: Awaited<ReturnType<ManagedToolResultReader['getResult']>>,
    ) => void;
    const fresh = {
      ...reader,
      getResult: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      ),
      getArtifact: vi
        .fn()
        .mockResolvedValue({ artifact, access: { can_read_content: true } }),
      readRange: vi.fn().mockResolvedValue(new TextEncoder().encode('fresh')),
    };
    reader = fresh;
    await render();
    expect(
      document.body.querySelector('[data-managed-output-bytes]'),
    ).toBeNull();
    await act(async () => {
      release({ result, access: { can_read_content: true } });
      await flush();
    });
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('fresh');
    expect(fresh.readRange).toHaveBeenCalledTimes(1);
  });

  it('preserves a boundary emoji after its predecessor is evicted and checks the lookback', async () => {
    const bytes = new Uint8Array(9 * MANAGED_OUTPUT_PAGE_BYTES).fill(65);
    bytes.set(
      new TextEncoder().encode('😀'),
      3 * MANAGED_OUTPUT_PAGE_BYTES - 2,
    );
    const large = { ...artifact, byte_length: bytes.length };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, offset, length) => bytes.slice(offset, offset + length),
    );
    await render();
    for (let i = 0; i < 7; i++) await click('Next page');
    for (let i = 0; i < 4; i++) await click('Previous page');
    const text = document.body.querySelector(
      '[data-managed-output-bytes]',
    )?.textContent;
    expect(text?.startsWith('😀')).toBe(true);
    expect(text).not.toContain('�');
    expect(
      vi.mocked(reader.readRange).mock.calls.map((call) => [call[1], call[2]]),
    ).toContainEqual([3 * MANAGED_OUTPUT_PAGE_BYTES - 3, 3]);
  });

  it('downloads the selected revision with a signal and shows sink failures', async () => {
    vi.mocked(reader.downloadArtifact).mockRejectedValue(
      new Error('save failed'),
    );
    await render();
    await click('Download');
    expect(reader.downloadArtifact).toHaveBeenCalledWith(
      artifact,
      expect.objectContaining({
        clientId: 'client',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(document.body.textContent).toContain('save failed');
    await click('Close output');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('reads an empty artifact without issuing a byte request', async () => {
    const empty = { ...artifact, byte_length: 0 };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [empty] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: empty,
      access: { can_read_content: true },
    });
    await render();
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('Empty output (0 bytes)');
  });

  it('resets the page when selecting another stream', async () => {
    const large = { ...artifact, byte_length: MANAGED_OUTPUT_PAGE_BYTES * 2 };
    const other = {
      ...artifact,
      id: 'artifact-2',
      stream_role: 'stderr' as const,
    };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large, other] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockImplementation(async (_session, id) => ({
      artifact: id === large.id ? large : other,
      access: { can_read_content: true },
    }));
    vi.mocked(reader.readRange).mockImplementation(
      async (a, _offset, length) =>
        a.id === other.id
          ? new TextEncoder().encode('other')
          : new Uint8Array(length).fill(65),
    );
    await render();
    await click('Next page');
    await click('stderr · 5 B');
    expect(reader.readRange).toHaveBeenLastCalledWith(
      other,
      0,
      MANAGED_OUTPUT_PAGE_BYTES,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('other');
  });
  it.each([
    [notStartedResult, 'Command not executed'],
    [blockedResult, 'Output delivery blocked'],
    [previewOnlyResult, 'approved excerpt'],
  ])(
    'renders shared execution/capture facts when raw access is denied: %s',
    async (fixture, expected) => {
      vi.mocked(reader.getResult).mockResolvedValue({
        result: fixture,
        access: { can_read_content: false },
      });
      vi.mocked(reader.getArtifact).mockResolvedValue({
        artifact,
        access: { can_read_content: false },
      });
      await render();
      expect(document.body.textContent).toContain(expected);
      expect(reader.readRange).not.toHaveBeenCalled();
      expect(reader.downloadArtifact).not.toHaveBeenCalled();
    },
  );

  it('renders embeddable content without a dialog or close button', async () => {
    await renderContent();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('hello');
    expect(
      [...document.body.querySelectorAll('button')].some(
        (node) => node.textContent === 'Close output',
      ),
    ).toBe(false);
    expect(
      [...document.body.querySelectorAll('button')].some(
        (node) => node.textContent === 'Refresh output',
      ),
    ).toBe(true);
  });

  it('renders the close button only when onClose is provided', async () => {
    await renderContent(close);
    await click('Close output');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog wrapper for existing consumers', async () => {
    await render();
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
  });

  it('renders a JSON preview through the shared ToolCallDetail view', async () => {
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
    await render();
    const section = document.body.querySelector(
      'section[aria-label="Approved preview"]',
    )!;
    expect(
      section.querySelector('[data-selection-code-language="json"]'),
    ).toBeTruthy();
    expect(section.textContent).toContain('"status": "ok"');
    expect(
      [...section.querySelectorAll('button')].some(
        (node) => node.textContent === 'Copy',
      ),
    ).toBe(true);
    const reference = document.createElement('div');
    document.body.appendChild(reference);
    const referenceRoot = createRoot(reference);
    await act(async () => {
      referenceRoot.render(
        <I18nProvider language="en">
          <ToolCallDetail text={previewText} limit={Number.MAX_SAFE_INTEGER} />
        </I18nProvider>,
      );
      await flush();
    });
    expect(
      section
        .querySelector('[data-selection-code-language]')
        ?.getAttribute('data-selection-code-language'),
    ).toBe(
      reference
        .querySelector('[data-selection-code-language]')
        ?.getAttribute('data-selection-code-language'),
    );
    expect(section.textContent).toBe(reference.textContent);
    await act(async () => referenceRoot.unmount());
    reference.remove();
  });

  it('renders a plain-text preview through the shared sanitized pre', async () => {
    vi.mocked(reader.getResult).mockResolvedValue({
      result: previewOnlyResult,
      access: { can_read_content: true },
    });
    await render();
    const section = document.body.querySelector(
      'section[aria-label="Approved preview"]',
    )!;
    const pre = section.querySelector('pre');
    expect(pre?.textContent).toBe('approved excerpt');
    expect(pre?.className).toContain('detailBody');
    expect(section.textContent).toContain('Preview clipped');
  });

  it('shows the full approved preview beyond the transcript-card cap', async () => {
    const long = 'x'.repeat(5000);
    vi.mocked(reader.getResult).mockResolvedValue({
      result: {
        ...result,
        preview: {
          text: long,
          truncated: false,
          stream_id: 'stdout',
          source_start: 0,
          source_end: long.length,
        },
      },
      access: { can_read_content: true },
    });
    await render();
    const section = document.body.querySelector(
      'section[aria-label="Approved preview"]',
    )!;
    expect(section.textContent).toBe(long);
  });

  it('sanitizes control and bidi characters in the preview', async () => {
    const raw = 'a\u001b[31mb\u202ec';
    vi.mocked(reader.getResult).mockResolvedValue({
      result: {
        ...result,
        preview: {
          text: raw,
          truncated: false,
          stream_id: 'stdout',
          source_start: 0,
          source_end: raw.length,
        },
      },
      access: { can_read_content: true },
    });
    await render();
    const section = document.body.querySelector(
      'section[aria-label="Approved preview"]',
    )!;
    expect(section.textContent).toContain('\\u001b');
    expect(section.textContent).toContain('\\u202e');
    expect(section.textContent).not.toContain('\u001b');
    expect(section.textContent).not.toContain('\u202e');
  });

  it('copies the displayed page text with copied feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    try {
      await render();
      await click('Copy');
      expect(writeText).toHaveBeenCalledWith('hello');
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(true);
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('surfaces clipboard failure feedback', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });
    try {
      await render();
      await click('Copy');
      expect(document.body.textContent).toContain('Could not copy content');
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('discards a late clipboard settlement after a page change', async () => {
    const large = { ...artifact, byte_length: 2 * MANAGED_OUTPUT_PAGE_BYTES };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, _offset, length) => new Uint8Array(length).fill(65),
    );
    let settle!: () => void;
    const writeText = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    try {
      await render();
      await click('Copy');
      await click('Next page');
      await act(async () => {
        settle();
        await flush();
      });
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(false);
      expect(document.body.textContent).not.toContain('Could not copy content');
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('never offers copy when content access is denied', async () => {
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact,
      access: { can_read_content: false },
    });
    await render();
    expect(
      [...document.body.querySelectorAll('button')].some(
        (node) => node.textContent === 'Copy',
      ),
    ).toBe(false);
  });

  it('disables copy for an empty artifact', async () => {
    const empty = { ...artifact, byte_length: 0 };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [empty] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: empty,
      access: { can_read_content: true },
    });
    await render();
    const copy = [...document.body.querySelectorAll('button')].find(
      (node) => node.textContent === 'Copy',
    );
    expect(copy).toBeTruthy();
    expect(copy!.disabled).toBe(true);
  });

  it('restores the Copy label after a page change following a successful copy', async () => {
    const large = { ...artifact, byte_length: 2 * MANAGED_OUTPUT_PAGE_BYTES };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, _offset, length) => new Uint8Array(length).fill(65),
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    try {
      await render();
      await click('Copy');
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(true);
      await click('Next page');
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(false);
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copy',
        ),
      ).toBe(true);
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('sanitizes control and bidi characters in artifact pages and copies the escaped text', async () => {
    const raw = 'a\u001b[31mb\u202ec';
    const bytes = new TextEncoder().encode(raw);
    const hostile = { ...artifact, byte_length: bytes.byteLength };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [hostile] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: hostile,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockResolvedValue(bytes);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    try {
      await render();
      const shown = document.body.querySelector(
        '[data-managed-output-bytes]',
      )!.textContent!;
      expect(shown).toContain('\\u001b');
      expect(shown).toContain('\\u202e');
      expect(shown).not.toContain('\u001b');
      expect(shown).not.toContain('\u202e');
      await click('Copy');
      expect(writeText).toHaveBeenCalledWith(shown);
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('disables copy and writes nothing when the byte read fails after access was granted', async () => {
    vi.mocked(reader.readRange).mockRejectedValue(
      new JavaManagedAgentHttpError(403, 'forbidden', 'read denied'),
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    try {
      await render();
      const copy = [...document.body.querySelectorAll('button')].find(
        (node) => node.textContent === 'Copy',
      );
      expect(copy).toBeTruthy();
      expect(copy!.disabled).toBe(true);
      await act(async () => {
        copy!.click();
        await flush();
      });
      expect(writeText).not.toHaveBeenCalled();
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(false);
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('announces both copy outcomes through one persistent status region', async () => {
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('denied'))
      .mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });
    try {
      await render();
      const region = document.body.querySelector(
        'section[aria-label="stdout"] p[role="status"]',
      );
      expect(region).toBeTruthy();
      expect(region!.textContent).toBe('');
      await click('Copy');
      expect(region!.textContent).toBe('Could not copy content');
      await click('Copy');
      expect(region!.textContent).toBe('Copied');
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('names the page copy button after its stream, unlike the preview copy', async () => {
    const previewText = JSON.stringify({ status: 'ok' }, null, 2);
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
    await render();
    const preview = document.body.querySelector(
      'section[aria-label="Approved preview"]',
    )!;
    const stream = document.body.querySelector('section[aria-label="stdout"]')!;
    const previewCopy = [...preview.querySelectorAll('button')].find(
      (node) => node.textContent === 'Copy',
    );
    const pageCopy = [...stream.querySelectorAll('button')].find(
      (node) => node.textContent === 'Copy',
    );
    expect(previewCopy).toBeTruthy();
    expect(pageCopy).toBeTruthy();
    expect(pageCopy!.getAttribute('aria-label')).toBe('Copy stdout');
    expect(pageCopy!.getAttribute('title')).toBe('Copy stdout');
    expect(pageCopy!.getAttribute('aria-label')).not.toBe(
      previewCopy!.getAttribute('aria-label') ?? previewCopy!.textContent,
    );
  });

  it('discards a late clipboard rejection after a page change', async () => {
    const large = { ...artifact, byte_length: 2 * MANAGED_OUTPUT_PAGE_BYTES };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, _offset, length) => new Uint8Array(length).fill(65),
    );
    let settle!: (reason: Error) => void;
    const writeText = vi.fn().mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          settle = reject;
        }),
    );
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });
    try {
      await render();
      await click('Copy');
      await click('Next page');
      await act(async () => {
        settle(new Error('denied'));
        await flush();
      });
      const region = document.body.querySelector(
        'section[aria-label="stdout"] p[role="status"]',
      )!;
      expect(region.textContent).toBe('');
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(false);
      expect(document.body.textContent).not.toContain('Could not copy content');
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('returns the Copy label to rest after the flash window', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    try {
      await render();
      vi.useFakeTimers();
      await click('Copy');
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(true);
      await act(async () => {
        vi.advanceTimersByTime(2000);
        await flush();
      });
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(false);
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copy',
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('clears stale copy feedback as soon as a new copy starts', async () => {
    let settle!: () => void;
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('denied'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            settle = resolve;
          }),
      );
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });
    try {
      await render();
      await click('Copy');
      expect(document.body.textContent).toContain('Could not copy content');
      await click('Copy');
      expect(document.body.textContent).not.toContain('Could not copy content');
      await act(async () => {
        settle();
        await flush();
      });
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(true);
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('keeps the newer success when an older same-page copy rejects late', async () => {
    let rejectFirst!: (reason: Error) => void;
    const writeText = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });
    try {
      await render();
      await click('Copy');
      await click('Copy');
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(true);
      await act(async () => {
        rejectFirst(new Error('denied'));
        await flush();
      });
      expect(document.body.textContent).not.toContain('Could not copy content');
      expect(
        [...document.body.querySelectorAll('button')].some(
          (node) => node.textContent === 'Copied',
        ),
      ).toBe(true);
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('hides Download and explains the streaming requirement when an artifact exceeds maxDownloadBytes', async () => {
    const oversized = { ...artifact, byte_length: 16 * 1024 * 1024 + 1 };
    reader = {
      ...reader,
      canDownload: true,
      maxDownloadBytes: 16 * 1024 * 1024,
    };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [oversized] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: oversized,
      access: { can_read_content: true },
    });
    await render();
    expect(document.body.textContent).toContain(
      'Outputs larger than 16 MiB require a browser or host that supports streaming downloads.',
    );
    expect(
      Array.from(document.body.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toBeUndefined();
  });

  it('keeps Download enabled when an artifact fits within maxDownloadBytes', async () => {
    reader = {
      ...reader,
      canDownload: true,
      maxDownloadBytes: 16 * 1024 * 1024,
    };
    await render();
    await click('Download');
    expect(reader.downloadArtifact).toHaveBeenCalledWith(
      artifact,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});
