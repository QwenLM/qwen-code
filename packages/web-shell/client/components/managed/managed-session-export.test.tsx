import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectManagedReadingExport,
  renderManagedReadingExport,
  MANAGED_EXPORT_MAX_BYTES,
} from './managed-session-export';
import type {
  ManagedAgentProvider,
  ManagedExportItem,
  ManagedExportPage,
} from './managed-agent-provider';

const item = (id: string, value = '你好 **world**'): ManagedExportItem => ({
  itemId: id,
  sessionId: 's',
  turnId: 't',
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [
    {
      partId: id,
      type: 'output_text',
      text: value,
      firstSequence: 1,
      lastSequence: 2,
    },
  ],
  attributes: {},
  firstSequence: 1,
  lastSequence: 2,
  createdAt: 1,
  updatedAt: 2,
});
function provider(pages: ManagedExportPage[], watermark = 2) {
  return {
    getSession: vi.fn().mockResolvedValue({
      sessionId: 's',
      title: 'Title',
      lastSequence: watermark,
    }),
    exportSnapshot: vi.fn().mockImplementation(async () => pages.shift()),
  } as unknown as ManagedAgentProvider;
}
afterEach(() => vi.useRealTimers());
describe('Managed reading exports', () => {
  it('exports live bodies updated after the membership bound without waiting for a snapshot', async () => {
    const first = item('first');
    const second = {
      ...item('second', 'updated live'),
      firstSequence: 2,
      lastSequence: 9,
    };
    const api = {
      ...provider(
        [
          {
            items: [first],
            hasMore: true,
            nextCursor: 'next',
            snapshotThroughSequence: 3,
          },
          { items: [second], hasMore: false, snapshotThroughSequence: 3 },
        ],
        3,
      ),
      exportConsistency: 'live' as const,
    };
    const data = await collectManagedReadingExport(
      api,
      'c',
      's',
      new AbortController().signal,
    );
    expect(api.exportSnapshot).toHaveBeenCalledTimes(2);
    expect(data.consistency).toBe('live');
    expect(data.blocks.map((block) => block.text)).toContain('updated live');
    expect(renderManagedReadingExport(data, 'md')).toContain(
      'Live export range: 3',
    );
    expect(renderManagedReadingExport(data, 'html')).toContain(
      'Live export range',
    );
  });

  it.each(['future membership', 'duplicate', 'scope', 'range', 'cursor'])(
    'keeps the live export guard for %s',
    async (violation) => {
      const first = {
        items: [item('first')],
        hasMore: true,
        nextCursor: 'next',
        snapshotThroughSequence: 3,
      };
      const second = {
        items: [item('second')],
        hasMore: false,
        nextCursor: 'next',
        snapshotThroughSequence: 3,
      };
      if (violation === 'future membership') second.items[0]!.firstSequence = 4;
      if (violation === 'duplicate') second.items[0]!.itemId = 'first';
      if (violation === 'scope') second.items[0]!.sessionId = 'other';
      if (violation === 'range') second.snapshotThroughSequence = 4;
      if (violation === 'cursor') second.hasMore = true;
      const api = {
        ...provider([first, second], 3),
        exportConsistency: 'live' as const,
      };
      await expect(
        collectManagedReadingExport(
          api,
          'c',
          's',
          new AbortController().signal,
        ),
      ).rejects.toThrow('invalid_export_snapshot');
    },
  );

  it('collects immutable pages for inert HTML and original Markdown source', async () => {
    const api = provider([
      {
        items: [
          item(
            '1',
            '<script>alert(1)</script>\n\n![remote](https://example.com/a.png)',
          ),
        ],
        hasMore: true,
        nextCursor: 'page2',
        snapshotThroughSequence: 2,
      },
      { items: [item('2')], hasMore: false, snapshotThroughSequence: 2 },
    ]);
    const data = await collectManagedReadingExport(
      api,
      'c',
      's',
      new AbortController().signal,
    );
    expect(api.exportSnapshot).toHaveBeenLastCalledWith(
      's',
      expect.objectContaining({ cursor: 'page2' }),
    );
    expect(data.blocks).toHaveLength(2);
    const html = renderManagedReadingExport(data, 'html');
    expect(html).toContain('你好');
    expect(html).toContain('default-src');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('src="https:');
    expect(html).not.toContain('example.com/a.png');
    const markdown = renderManagedReadingExport(data, 'md');
    expect(markdown).toContain('你好 **world**');
    expect(markdown).toContain('<script>alert(1)</script>');
    expect(markdown).toContain('![remote](https://example.com/a.png)');
  });
  it('waits for the captured watermark instead of exporting a stale tail', async () => {
    vi.useFakeTimers();
    const api = provider([
      { items: [], hasMore: false, snapshotThroughSequence: 1 },
      { items: [item('1')], hasMore: false, snapshotThroughSequence: 2 },
    ]);
    const result = collectManagedReadingExport(
      api,
      'c',
      's',
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect((await result).snapshotThroughSequence).toBe(2);
  });
  it('fails after 30 seconds if materialization never catches up', async () => {
    vi.useFakeTimers();
    const api = provider([]);
    vi.mocked(api.exportSnapshot!).mockResolvedValue({
      items: [],
      hasMore: false,
      snapshotThroughSequence: 1,
    });
    const result = collectManagedReadingExport(
      api,
      'c',
      's',
      new AbortController().signal,
    );
    const rejected = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await rejected).toMatchObject({ message: 'export_not_ready' });
  });
  it.each(['watermark', 'identity', 'duplicate', 'cursor'])(
    'rejects inconsistent %s pages',
    async (mode) => {
      const first = {
        items: [item('1')],
        hasMore: true,
        nextCursor: 'next',
        snapshotThroughSequence: 2,
      };
      const second = {
        items: [item('2')],
        hasMore: false,
        nextCursor: undefined as string | undefined,
        snapshotThroughSequence: 2,
      };
      if (mode === 'watermark') second.snapshotThroughSequence = 3;
      if (mode === 'identity') second.items[0]!.sessionId = 'other';
      if (mode === 'duplicate') second.items[0]!.itemId = '1';
      if (mode === 'cursor') {
        second.hasMore = true;
        second.nextCursor = 'next';
      }
      await expect(
        collectManagedReadingExport(
          provider([first, second]),
          'c',
          's',
          new AbortController().signal,
        ),
      ).rejects.toThrow('invalid_export_snapshot');
    },
  );
  it('exports only approved public presentation fields, raster attachments and explicit truncation', async () => {
    const image = item('1');
    image.role = 'user';
    image.attributes = {
      inputAttachments: [
        { type: 'image', mimeType: 'image/png', data: 'YQ==' },
        {
          type: 'resource',
          resource: {
            uri: 'managed-input:///hello.txt',
            text: 'attached text',
          },
        },
      ],
      credential: 'SECRET',
      storageRef: 'PRIVATE',
    };
    const tool = item('2');
    tool.type = 'tool_call';
    tool.content = [];
    tool.attributes = {
      kind: 'tool_call',
      toolCallId: 'call',
      callId: 'call',
      title: 'Public shell title',
      name: 'run_shell_command',
      status: 'completed',
      sourceSequence: 2,
      result: {
        preview: { text: 'preview', truncated: true },
        storageRef: 'PRIVATE',
      },
      receipt: 'SECRET',
    };
    const data = await collectManagedReadingExport(
      provider([
        { items: [image, tool], hasMore: false, snapshotThroughSequence: 2 },
      ]),
      'c',
      's',
      new AbortController().signal,
    );
    const html = renderManagedReadingExport(data, 'html');
    expect(html).toContain('data:image/png;base64,YQ==');
    expect(html).toContain('attached text');
    expect(html).toContain('Public shell title');
    expect(html).toContain('Arguments not included in this public snapshot');
    expect(html).toContain('1970-01-01T00:00:00.001Z');
    expect(html).toContain('Truncated preview');
    expect(renderManagedReadingExport(data, 'md')).toContain('preview');
    expect(html).not.toContain('SECRET');
    expect(html).not.toContain('PRIVATE');
  });
  it('omits mount wait-only items from reading exports', async () => {
    const waits = [
      {
        ...item('wait-queued'),
        type: 'tool_call' as const,
        content: [],
        status: 'in_progress',
        attributes: {
          kind: 'tool_call_update',
          status: 'queued',
          name: 'task_create',
          toolCallId: 'wait-call',
        },
      },
      {
        ...item('wait-pending'),
        type: 'tool_call' as const,
        content: [],
        status: 'cancelled',
        attributes: {
          kind: 'tool_call_update',
          status: 'pending',
          name: 'task_create',
          toolCallId: 'wait-call',
        },
      },
    ];
    const tool = {
      ...item('real-tool'),
      type: 'tool_call' as const,
      content: [],
      status: 'completed',
      attributes: {
        kind: 'tool_call_update',
        status: 'completed',
        name: 'read_file',
        title: 'Read README',
      },
    };
    const data = await collectManagedReadingExport(
      provider([
        {
          items: [...waits, tool],
          hasMore: false,
          snapshotThroughSequence: 2,
        },
      ]),
      'c',
      's',
      new AbortController().signal,
    );
    expect(data.blocks).toHaveLength(1);
    for (const format of ['html', 'md'] as const) {
      const output = renderManagedReadingExport(data, format);
      expect(output).toContain('Read README');
      expect(output).not.toContain('task_create');
    }
  });
  it('marks unavailable tool details instead of implying a complete transcript', async () => {
    const tool = item('1');
    tool.type = 'tool_call';
    tool.content = [];
    tool.attributes = {
      name: 'read_file',
      title: 'Read README',
      status: 'completed',
      callId: 'read-call',
      sourceSequence: 2,
      input: { secret: 'PRIVATE' },
      output: 'SECRET',
    };
    const data = await collectManagedReadingExport(
      provider([{ items: [tool], hasMore: false, snapshotThroughSequence: 2 }]),
      'c',
      's',
      new AbortController().signal,
    );
    for (const format of ['html', 'md'] as const) {
      const output = renderManagedReadingExport(data, format);
      expect(output).toContain('Read README');
      expect(output).toContain(
        'Arguments not included in this public snapshot',
      );
      expect(output).toContain(
        'Result preview not included in this public snapshot',
      );
      expect(output).not.toContain('PRIVATE');
      expect(output).not.toContain('SECRET');
    }
  });
  it('distinguishes public reasoning parts from the final assistant answer', async () => {
    const mixed = item('mixed', 'FINAL_ANSWER');
    mixed.content.unshift({
      partId: 'thought',
      type: 'reasoning',
      text: 'PUBLIC_THOUGHT',
      firstSequence: 1,
      lastSequence: 2,
    });
    const thought = item('thought-only', 'ONLY_THOUGHT');
    thought.content[0]!.type = 'reasoning';
    const data = await collectManagedReadingExport(
      provider([
        { items: [mixed, thought], hasMore: false, snapshotThroughSequence: 2 },
      ]),
      'c',
      's',
      new AbortController().signal,
    );
    expect(data.blocks[1]!.role).toBe('reasoning');
    for (const format of ['html', 'md'] as const) {
      const output = renderManagedReadingExport(data, format);
      expect(output).toContain('Public reasoning');
      expect(output).toContain('Assistant answer');
      expect(output).toContain('PUBLIC_THOUGHT');
      expect(output).toContain('FINAL_ANSWER');
      expect(output).toContain('ONLY_THOUGHT');
      expect(output.indexOf('PUBLIC_THOUGHT')).toBeLessThan(
        output.indexOf('FINAL_ANSWER'),
      );
    }
  });
  it('propagates cursor expiry without downloading a partial transcript', async () => {
    const api = provider([]);
    vi.mocked(api.exportSnapshot!)
      .mockResolvedValueOnce({
        items: [item('1')],
        hasMore: true,
        nextCursor: 'next',
        snapshotThroughSequence: 2,
      })
      .mockRejectedValueOnce(new Error('cursor_expired'));
    await expect(
      collectManagedReadingExport(api, 'c', 's', new AbortController().signal),
    ).rejects.toThrow('cursor_expired');
    expect(api.exportSnapshot).toHaveBeenCalledTimes(2);
    expect(api.exportSnapshot).toHaveBeenLastCalledWith(
      's',
      expect.objectContaining({ cursor: 'next' }),
    );
  });
  it('stops bare URLs before CJK punctuation in HTML exports', () => {
    const html = renderManagedReadingExport(
      {
        session: { title: 'title', sessionId: 's' } as never,
        exportedAt: 'now',
        snapshotThroughSequence: 1,
        blocks: [
          {
            role: 'assistant',
            text: '- **上游 PR**：https://github.com/QwenLM/qwen-code/pull/21083（非 draft、`OPEN`）',
            images: [],
          },
        ],
      },
      'html',
    );
    expect(html).toContain(
      '<a href="https://github.com/QwenLM/qwen-code/pull/21083">https://github.com/QwenLM/qwen-code/pull/21083</a>（非 draft、<code>OPEN</code>）',
    );
  });
  it('rejects oversized output', () => {
    expect(() =>
      renderManagedReadingExport(
        {
          session: { title: 'title', sessionId: 's' } as never,
          exportedAt: 'now',
          snapshotThroughSequence: 1,
          blocks: [
            {
              role: 'assistant',
              text: 'x'.repeat(MANAGED_EXPORT_MAX_BYTES),
              images: [],
            },
          ],
        },
        'md',
      ),
    ).toThrow('export_too_large');
  });
});
