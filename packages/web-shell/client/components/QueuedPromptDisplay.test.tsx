// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
  type UserMessageContentParser,
} from '../customization';
import { getTranslator } from '../i18n';
import { formatAsyncUserReply } from '@qwen-code/qwen-code-core/utils/async-user-reply.js';
import { QueuedPromptDisplay, type QueuedPrompt } from './QueuedPromptDisplay';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = getTranslator('zh-CN');
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function render(node: React.ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function setup(
  overrides: Partial<React.ComponentProps<typeof QueuedPromptDisplay>> = {},
  customization: WebShellCustomization = {},
) {
  const handlers = {
    onDelete: vi.fn(),
    onInsert: vi.fn(),
    onEdit: vi.fn(),
  };
  const prompts: QueuedPrompt[] = overrides.prompts
    ? [...overrides.prompts]
    : [
        { id: 1, text: '排队消息一' },
        { id: 2, text: '排队消息二' },
      ];
  const container = render(
    <WebShellCustomizationProvider value={customization}>
      <QueuedPromptDisplay
        prompts={prompts}
        t={t}
        canMutateMidTurn
        {...handlers}
        {...overrides}
      />
    </WebShellCustomizationProvider>,
  );
  return { container, handlers };
}

describe('QueuedPromptDisplay', () => {
  it('renders nothing when the queue is empty', () => {
    const { container } = setup({ prompts: [] });
    expect(container.textContent).toBe('');
  });

  it('lists each queued prompt', () => {
    const { container } = setup();
    expect(container.textContent).toContain('排队消息一');
    expect(container.textContent).toContain('排队消息二');
  });

  it('previews just the answer and offers delete without editing', () => {
    const text = formatAsyncUserReply('q1', { 0: '五月' });
    const { container, handlers } = setup({ prompts: [{ id: 1, text }] });
    expect(container.textContent).toContain('五月');
    expect(container.textContent).not.toContain('ask_user_reply');
    expect(container.textContent).not.toContain(t('queue.footer'));
    const edit = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.edit')}"]`,
    )!;
    const remove = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.delete')}"]`,
    )!;
    expect(edit.disabled).toBe(true);
    act(() => {
      edit.click();
      remove.click();
    });
    expect(handlers.onEdit).not.toHaveBeenCalled();
    expect(handlers.onDelete).toHaveBeenCalledWith(1);
  });

  it('renders image thumbnails after the text', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '带图消息',
          images: [{ data: 'aW1n', media_type: 'image/png' }],
        },
      ],
    });
    expect(container.textContent).toContain('带图消息');
    const img = container.querySelector<HTMLImageElement>(
      'img[class*="queuedPromptImage"]',
    );
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,aW1n');
    expect(img?.getAttribute('alt')).toBe('用户上传的图片 1');
    // The thumbnail sits in the row after the text span.
    const row = container.querySelector('[class*="queuedPromptText"]');
    expect(row).not.toBeNull();
    const position = row?.compareDocumentPosition(img as Node) ?? 0;
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders attached files after the text and opens their preview', () => {
    const onAttachmentPreview = vi.fn();
    const file = {
      name: 'notes.txt',
      media_type: 'text/plain',
      attachmentId: 'attachment-1',
    };
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '带附件消息',
          files: [file],
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
        },
      ],
      onAttachmentPreview,
    });

    const text = container.querySelector('[class*="queuedPromptText"]');
    const fileButton = container.querySelector<HTMLButtonElement>(
      '[class*="queuedPromptFile"]',
    );
    expect(text?.nextElementSibling).toContain(fileButton);
    expect(fileButton?.textContent).toContain('notes.txt');
    act(() => fileButton?.click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      mimeType: 'text/plain',
      attachmentId: 'attachment-1',
    });
  });

  it('does not render unsafe image data URIs', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '不安全图片',
          images: [{ data: 'PHNjcmlwdD4=', media_type: 'text/html' }],
        },
      ],
    });

    expect(
      container.querySelector('img[class*="queuedPromptImage"]'),
    ).toBeNull();
    expect(container.querySelector('[class*="queuedPromptImages"]')).toBeNull();
  });

  it('calls onImagePreview when a thumbnail is clicked', () => {
    const onImagePreview = vi.fn();
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '带图消息',
          images: [{ data: 'aW1n', media_type: 'image/png' }],
        },
      ],
      onImagePreview,
    });
    const img = container.querySelector<HTMLImageElement>(
      'img[class*="queuedPromptImage"]',
    );
    expect(img).not.toBeNull();
    expect(img?.classList.toString()).toContain('queuedPromptImageInteractive');
    act(() => img?.click());
    expect(onImagePreview).toHaveBeenCalledWith(
      'data:image/png;base64,aW1n',
      '用户上传的图片 1',
    );
    expect(img?.getAttribute('role')).toBe('button');
    expect(img?.tabIndex).toBe(0);
    act(() => {
      img?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      img?.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
      );
    });
    expect(onImagePreview).toHaveBeenCalledTimes(3);
  });

  it('shows server queue status without an insert action', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '等待处理', serverState: 'queued' }],
    });

    expect(container.textContent).toContain('服务器排队中...');
    expect(container.querySelector('[role="status"]')).toBeTruthy();
    expect(
      container.querySelector('[class*="queuedPromptSpinner"]'),
    ).toBeNull();
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => !button.disabled)).toBe(true);
    expect(container.textContent).not.toContain(t('queue.insert'));
  });

  it('keeps insert, delete and edit inline for a local prompt', () => {
    const { container, handlers } = setup({
      prompts: [{ id: 42, text: '等待处理' }],
    });
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      t('queue.insert'),
      t('queue.delete'),
      t('queue.edit'),
    ]);
    expect(buttons[0]!.textContent).toBe('插队');
    act(() => buttons[2]!.click());
    expect(handlers.onEdit).toHaveBeenCalledExactlyOnceWith(42);
  });

  it('hides insert when mid-turn mutation is unavailable', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '等待主动插入' }],
      canMutateMidTurn: false,
    });
    expect(
      container.querySelector(`[aria-label="${t('queue.insert')}"]`),
    ).toBeNull();
  });

  it('hides insert when there is no running turn', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '等待主动插入' }],
      canInsertMidTurn: false,
    });
    expect(
      container.querySelector(`[aria-label="${t('queue.insert')}"]`),
    ).toBeNull();
  });

  it('hides insert for prompts with input annotations', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: 'inspect this file',
          inputAnnotations: [
            {
              type: 'reference',
              start: 8,
              end: 17,
              text: 'this file',
              reference: {
                id: 'file-1',
                kind: 'data-table',
                label: 'File',
                value: '/tmp/a.ts',
                serialized: 'this file',
              },
            },
          ],
        },
      ],
    });
    expect(
      container.querySelector(`[aria-label="${t('queue.insert')}"]`),
    ).toBeNull();
  });

  it('hides insert for prompts with file attachments', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: 'inspect this file',
          files: [
            {
              name: 'a.ts',
              media_type: 'text/typescript',
              text: 'export {};',
            },
          ],
        },
      ],
    });
    expect(
      container.querySelector(`[aria-label="${t('queue.insert')}"]`),
    ).toBeNull();
  });

  it('allows deleting but not editing a summary-only server row', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '[image]',
          serverPromptId: 'server-1',
          serverState: 'queued',
          payloadCompleteness: 'summary-only',
        },
      ],
    });

    const deleteButton = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.delete')}"]`,
    );
    const editButton = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.edit')}"]`,
    );
    expect(deleteButton?.disabled).toBe(false);
    expect(editButton?.disabled).toBe(true);
    expect(editButton?.title).toBe(t('queue.summaryEditDisabled'));
    expect(container.textContent).not.toContain(t('queue.footer'));
  });

  it('keeps a mid-turn prompt queued until injection', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '补充信息',
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
        },
      ],
    });

    expect(container.textContent).toContain('排队中...');
    expect(container.querySelectorAll('button')).toHaveLength(2);
    const status = container.querySelector('[role="status"]');
    expect(status?.previousElementSibling?.textContent).toBe('补充信息');
    expect(status?.nextElementSibling?.querySelectorAll('button')).toHaveLength(
      2,
    );
    expect(
      [...container.querySelectorAll('button')].every(
        (button) => !button.disabled,
      ),
    ).toBe(true);
  });

  it('shares one pending send action across queued mid-turn rows only', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const onSendNow = vi.fn(() => pending);
    const { container } = setup({
      canSendMidTurnNow: true,
      onSendNow,
      prompts: [
        { id: 1, text: 'local' },
        { id: 2, text: 'a', midTurnState: 'queued', midTurnMessageId: 'a' },
        { id: 3, text: 'b', midTurnState: 'queued', midTurnMessageId: 'b' },
      ],
    });
    const buttons = [...container.querySelectorAll('button')];
    const send = buttons.filter((b) => b.textContent === t('queue.sendAll'));
    expect(send).toHaveLength(1);
    const marked = [...container.querySelectorAll('span')].filter(
      (span) => span.textContent === t('queue.thisTurn'),
    );
    expect(marked.map((span) => span.nextElementSibling?.textContent)).toEqual([
      'a',
      'b',
    ]);
    expect(send[0].parentElement?.textContent).toContain(
      t('queue.midTurnCount', { count: 2 }),
    );
    expect(buttons.map((b) => b.textContent)).not.toContain(t('queue.sendNow'));
    for (const label of [t('queue.edit'), t('queue.delete')]) {
      expect(
        buttons.filter((b) => b.getAttribute('aria-label') === label),
      ).toHaveLength(3);
    }
    act(() => send[0].click());
    expect(send[0].disabled).toBe(true);
    act(() => send[0].click());
    expect(onSendNow).toHaveBeenCalledTimes(1);
    expect(onSendNow).toHaveBeenCalledWith(2);
    await act(async () => finish());
    expect(send[0].disabled).toBe(false);
  });

  it('drags across confirmed messages in one move without adding buttons', async () => {
    let finish!: () => void;
    const onReorder = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const prompts: QueuedPrompt[] = [
      { id: 1, text: 'same', midTurnState: 'queued', midTurnMessageId: 'a' },
      { id: 2, text: 'pending', serverState: 'queued', serverPromptId: 'p' },
      { id: 3, text: 'same', midTurnState: 'queued', midTurnMessageId: 'b' },
      { id: 5, text: 'same', midTurnState: 'queued', midTurnMessageId: 'd' },
      {
        id: 4,
        text: 'upload',
        midTurnState: 'submitting',
        midTurnMessageId: 'c',
      },
    ];
    const { container } = setup({
      prompts,
      onReorder,
      canSendMidTurnNow: true,
      onSendNow: vi.fn(),
    });
    const legacy = setup({
      prompts,
      canSendMidTurnNow: true,
      onSendNow: vi.fn(),
    });
    const buttons = (root: HTMLElement) =>
      [...root.querySelectorAll('button')].map((button) =>
        button.getAttribute('aria-label'),
      );
    expect(buttons(container)).toEqual(buttons(legacy.container));
    expect(legacy.container.querySelector('[data-queue-index]')).toBeNull();
    const rows = [
      ...container.querySelectorAll<HTMLElement>('[data-queue-index]'),
    ];
    expect(rows).toHaveLength(3);
    rows.forEach((row, index) => {
      expect(row.textContent).toContain('same');
      row.getBoundingClientRect = () => new DOMRect(0, 40 * index, 200, 30);
    });
    const queue = rows[0].parentElement!;
    queue.style.rowGap = '10px';
    queue.setPointerCapture = vi.fn();
    const pointer = (type: string, y: number, target: Element = queue) =>
      act(() => {
        target.dispatchEvent(
          Object.assign(
            new MouseEvent(type, { bubbles: true, clientX: 20, clientY: y }),
            { pointerId: 7, isPrimary: true },
          ),
        );
      });

    pointer('pointerdown', 90, rows[2]);
    expect(queue.setPointerCapture).toHaveBeenCalledWith(7);
    pointer('pointermove', 10);
    expect(rows[0].dataset.drop).toBe('before');
    expect(onReorder).not.toHaveBeenCalled();
    pointer('pointerup', 10);
    expect(onReorder).toHaveBeenCalledWith('d', 'a', 'before');
    expect(container.querySelector('[data-queue-index]')).toBeNull();
    const send = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.sendAll')}"]`,
    )!;
    expect(send.disabled).toBe(true);
    await act(async () => finish());

    pointer('pointerdown', 10, rows[0].querySelector('button')!);
    pointer('pointerup', 90);
    pointer('pointerdown', 10, rows[0]);
    pointer('pointerup', -50);
    pointer('pointerdown', 10, rows[0]);
    pointer('pointercancel', 90);
    pointer('pointerup', 90);
    pointer('pointerdown', 10, rows[0]);
    pointer('lostpointercapture', 90);
    pointer('pointerup', 90);
    expect(onReorder).toHaveBeenCalledTimes(1);

    pointer('pointerdown', 10, rows[0]);
    pointer('pointermove', 90);
    expect(rows[2].dataset.drop).toBe('after');
    pointer('pointerup', 90);
    expect(onReorder).toHaveBeenNthCalledWith(2, 'a', 'd', 'after');
    await act(async () => finish());

    pointer('pointerdown', 90, rows[2]);
    pointer('pointermove', 50);
    expect(rows[1].dataset.drop).toBe('before');
    pointer('pointerup', 35);
    expect(onReorder).toHaveBeenNthCalledWith(3, 'd', 'b', 'before');
    await act(async () => finish());

    pointer('pointerdown', 90, rows[2]);
    pointer('pointermove', 10);
    act(() =>
      mounted[0].root.render(
        <WebShellCustomizationProvider value={{}}>
          <QueuedPromptDisplay
            t={t}
            prompts={[...prompts].reverse()}
            canMutateMidTurn
            onReorder={onReorder}
            onDelete={vi.fn()}
            onEdit={vi.fn()}
            onInsert={vi.fn()}
          />
        </WebShellCustomizationProvider>,
      ),
    );
    expect(queue.querySelector('[data-drop]')).toBeNull();
    pointer('pointerup', 10);
    expect(onReorder).toHaveBeenCalledTimes(3);
  });

  it('offers send-now on a queued mid-turn row when the daemon supports it', async () => {
    const onSendNow = vi.fn();
    const { container } = setup({
      canSendMidTurnNow: true,
      onSendNow,
      prompts: [
        { id: 1, text: '本地排队' },
        {
          id: 2,
          text: '补充信息',
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
        },
      ],
    });

    const sendNow = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].filter((button) => button.textContent === t('queue.sendNow'));
    expect(sendNow).toHaveLength(1);
    expect(sendNow[0]?.title).toBe(t('queue.sendNowTip'));
    await act(async () => sendNow[0]?.click());
    expect(onSendNow).toHaveBeenCalledWith(2);
  });

  it('shows sending progress and an inline pending notice for send-now', () => {
    const sending = setup({
      canSendMidTurnNow: true,
      onSendNow: vi.fn(),
      prompts: [
        {
          id: 1,
          text: '补充信息',
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
          sendNowState: 'sending',
        },
      ],
    });
    const sendingBtn = sending.container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t('queue.sendingNow')}"]`,
    );
    expect(sendingBtn).not.toBeNull();
    expect(sendingBtn?.disabled).toBe(true);
    expect(sendingBtn?.textContent).toBe(t('queue.sendingNow'));
    expect(
      sending.container.querySelector('[data-web-shell-send-now-pending]'),
    ).toBeNull();

    const requested = setup({
      canSendMidTurnNow: true,
      onSendNow: vi.fn(),
      prompts: [
        {
          id: 1,
          text: '补充信息',
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
          sendNowState: 'requested',
        },
      ],
    });
    const notice = requested.container.querySelector(
      '[data-web-shell-send-now-pending]',
    );
    expect(notice?.getAttribute('role')).toBe('status');
    expect(notice?.textContent).toContain(t('queue.sendNowPending'));
    const retryBtn = requested.container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t('queue.sendNow')}"]`,
    );
    expect(retryBtn?.disabled).toBe(false);
  });

  it('hides send-now without the capability or before the daemon owns the row', () => {
    const queued: QueuedPrompt = {
      id: 1,
      text: '补充信息',
      midTurnState: 'queued',
      midTurnMessageId: 'mid-1',
    };
    const labels = (container: HTMLElement) =>
      [...container.querySelectorAll('button')].map(
        (button) => button.textContent,
      );

    expect(
      labels(setup({ onSendNow: vi.fn(), prompts: [queued] }).container),
    ).not.toContain(t('queue.sendNow'));
    expect(
      labels(
        setup({
          canSendMidTurnNow: true,
          onSendNow: vi.fn(),
          prompts: [{ ...queued, midTurnState: 'submitting' }],
        }).container,
      ),
    ).not.toContain(t('queue.sendNow'));
    // An older daemon that answered without a message id.
    expect(
      labels(
        setup({
          canSendMidTurnNow: true,
          onSendNow: vi.fn(),
          prompts: [{ ...queued, midTurnMessageId: undefined }],
        }).container,
      ),
    ).not.toContain(t('queue.sendNow'));
    expect(
      labels(setup({ canSendMidTurnNow: true, prompts: [queued] }).container),
    ).not.toContain(t('queue.sendNow'));
  });

  it('keeps actions disabled when an older daemon returns no message id', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '补充信息', midTurnState: 'queued' }],
    });

    const buttons = [...container.querySelectorAll('button')];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });

  it('hides mid-turn mutation actions without the capability', () => {
    const { container } = setup({
      canMutateMidTurn: false,
      prompts: [
        {
          id: 1,
          text: '补充信息',
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
        },
      ],
    });

    expect(container.querySelectorAll('button')).toHaveLength(0);
  });

  it('keeps the spinner while a prompt is still submitting', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '正在发送', serverState: 'submitting' }],
    });

    expect(container.textContent).toContain('提交中...');
    expect(
      container.querySelector('[class*="queuedPromptSpinner"]'),
    ).toBeTruthy();
  });

  it('allows deleting an ordinary submission while keeping other busy actions locked', () => {
    const { container, handlers } = setup({
      prompts: [
        { id: 1, text: 'pending admission', serverState: 'submitting' },
        { id: 2, text: 'mid-turn admission', midTurnState: 'submitting' },
        { id: 3, text: 'already running', serverState: 'running' },
      ],
    });
    const deletes = container.querySelectorAll<HTMLButtonElement>(
      `[aria-label="${t('queue.delete')}"]`,
    );
    expect([...deletes].map((button) => button.disabled)).toEqual([
      false,
      true,
      true,
    ]);
    expect(
      container.querySelector<HTMLButtonElement>(
        `[aria-label="${t('queue.edit')}"]`,
      )?.disabled,
    ).toBe(true);
    act(() => deletes[0]!.click());
    expect(handlers.onDelete).toHaveBeenCalledWith(1);
  });

  it('renders queued reference annotations as tags', () => {
    const serialized = '<context id="orders">orders</context>';
    const text = `inspect ${serialized} now`;
    const start = text.indexOf(serialized);
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text,
          inputAnnotations: [
            {
              type: 'reference',
              start,
              end: start + serialized.length,
              text: serialized,
              reference: {
                id: 'orders',
                kind: 'data-table',
                label: 'Table',
                value: 'orders',
                serialized,
              },
            },
          ],
        },
      ],
    });

    expect(container.textContent).toContain('inspect');
    expect(container.textContent).toContain('Table');
    expect(container.textContent).toContain('orders');
    expect(container.textContent).not.toContain(serialized);
  });

  it('parses the complete legacy queued prompt before rendering its tag', () => {
    const serialized = `<context>${'x'.repeat(300)}</context>`;
    const text = `${serialized} explain the table`;
    const parser = vi.fn(() => [
      {
        type: 'tag' as const,
        tag: { id: 'orders', value: 'orders', serialized },
      },
      { type: 'text' as const, text: ' explain the table' },
    ]);
    const { container } = setup(
      { prompts: [{ id: 1, text }] },
      { parseUserMessageContent: parser },
    );

    expect(parser).toHaveBeenCalledWith(text);
    expect(container.textContent).toContain('orders');
    expect(container.textContent).not.toContain(serialized);
  });

  it('falls back to raw queued text when parser output cannot recreate it', () => {
    const text = '<context id="orders">orders</context>';
    const { container } = setup(
      { prompts: [{ id: 1, text }] },
      {
        parseUserMessageContent: () => [
          { type: 'text', text: 'different content' },
        ],
      },
    );

    expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain('different content');
  });

  it('falls back to raw queued text when a tag field is malformed', () => {
    const text = '<context id="orders">orders</context>';
    const malformedParser = (() => [
      {
        type: 'tag',
        tag: { id: 'orders', serialized: 1 },
      },
    ]) as unknown as UserMessageContentParser;
    const { container } = setup(
      { prompts: [{ id: 1, text }] },
      { parseUserMessageContent: malformedParser },
    );

    expect(container.textContent).toContain(text);
  });

  it('omits an atomic tag that exceeds the visible preview budget', () => {
    const visibleTag = 'x'.repeat(241);
    const serialized = `<context>${visibleTag}</context>`;
    const { container } = setup(
      { prompts: [{ id: 1, text: serialized }] },
      {
        parseUserMessageContent: () => [
          {
            type: 'tag',
            tag: { id: 'orders', value: visibleTag, serialized },
          },
        ],
      },
    );

    expect(container.textContent).toContain('...');
    expect(container.textContent).not.toContain(visibleTag);
    expect(container.textContent).not.toContain(serialized);
  });

  it('truncates a text-only queued prompt at the visible preview budget', () => {
    const text = 'x'.repeat(300);
    const { container } = setup({ prompts: [{ id: 1, text }] });

    expect(
      container.querySelector('[class*="queuedPromptText"]')?.textContent,
    ).toBe(`${text.slice(0, 240)}...`);
  });

  it('truncates trailing text after an atomic tag consumes the visible preview budget', () => {
    const visibleTag = 'x'.repeat(240);
    const serialized = `<context>${visibleTag}</context>`;
    const trailingText = ' explain the table';
    const { container } = setup(
      { prompts: [{ id: 1, text: `${serialized}${trailingText}` }] },
      {
        parseUserMessageContent: () => [
          {
            type: 'tag',
            tag: { id: 'orders', value: visibleTag, serialized },
          },
          { type: 'text', text: trailingText },
        ],
      },
    );

    expect(
      container.querySelector('[class*="queuedPromptText"]')?.textContent,
    ).toBe(`${visibleTag}...`);
  });

  it('falls back to raw queued text when parsing throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container } = setup(
      { prompts: [{ id: 1, text: 'raw <broken /> content' }] },
      {
        parseUserMessageContent: () => {
          throw new Error('bad host payload');
        },
      },
    );

    expect(container.textContent).toContain('raw <broken /> content');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('passes the prompt id to per-row delete', () => {
    const { container, handlers } = setup({
      prompts: [{ id: 42, text: 'only one' }],
    });
    const del = [...container.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === t('queue.delete'),
    );
    act(() => del!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(handlers.onDelete).toHaveBeenCalledWith(42);
  });

  it('keeps insert enabled for bang prose when shell commands are unsupported', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '!ls -la' }],
      shellCommandEnabled: false,
    });
    const insert = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.insert')}"]`,
    );
    expect(insert?.disabled).toBe(false);
    expect(insert?.title).toBe(t('queue.insertTip'));
  });
  it('keeps insert enabled for multiline bang prose when shell commands are supported', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '!quoted snippet\nsecond line' }],
      shellCommandEnabled: true,
    });
    const insert = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.insert')}"]`,
    );
    expect(insert?.disabled).toBe(false);
    expect(insert?.title).toBe(t('queue.insertTip'));
  });
  it('disables the insert action for a command prompt', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '/help me' }],
    });
    expect(container.querySelectorAll('button')).toHaveLength(3);
    const insert = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.insert')}"]`,
    );
    expect(insert?.disabled).toBe(true);
    expect(insert?.title).toBe(t('queue.insertCommandDisabled'));
  });

  it('renders banner, danger status, per-row notice, inline editor, and error alerts', () => {
    const onResume = vi.fn();
    const onSave = vi.fn();
    const onCancel = vi.fn();
    const { container } = setup({
      ariaLabel: 'Queued messages',
      paused: true,
      banner: {
        title: 'Queued messages · Paused',
        notice: 'Paused notice',
        action: { label: 'Resume', onClick: onResume },
      },
      prompts: [
        {
          id: 1,
          text: 'blocked item',
          statusLabel: 'Delivery needs recovery',
          statusTone: 'danger',
          notice: 'Unknown delivery',
          canEdit: false,
          deleteLabel: 'Discard from queue',
          deleteShowLabel: true,
          dataState: 'recovery_blocked',
          files: [{ name: 'notes.md', media_type: 'text/markdown' }],
        },
        { id: 2, text: 'editing item', dataState: 'queued' },
      ],
      inlineEditor: {
        promptId: 2,
        value: 'edited text',
        ariaLabel: 'Edit',
        statusLabel: 'Waiting to insert',
        saveLabel: 'Save',
        cancelLabel: 'Cancel',
        onChange: vi.fn(),
        onSave,
        onCancel,
      },
      error: 'Request failed',
    });

    const section = container.querySelector<HTMLElement>(
      'section[data-web-shell-queued-prompts][data-queue-paused="true"]',
    );
    expect(section?.getAttribute('aria-label')).toBe('Queued messages');
    expect(
      container.querySelector('span[class*="queuedPromptFile"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[class*="queuedPromptStateDanger"]')
        ?.textContent,
    ).toBe('Delivery needs recovery');
    expect(container.textContent).toContain('Unknown delivery');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Request failed',
    );

    const resumeBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Resume',
    );
    act(() => resumeBtn?.click());
    expect(onResume).toHaveBeenCalledOnce();

    const textarea = container.querySelector('textarea')!;
    expect(textarea.value).toBe('edited text');
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(onCancel).toHaveBeenCalledOnce();
    const saveBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Save',
    );
    act(() => saveBtn?.click());
    expect(onSave).toHaveBeenCalledOnce();
  });
});
