// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagedUserMessageQueue } from './ManagedUserMessageQueue';
import type { ManagedUserMessageSnapshot } from './use-managed-user-messages';
import {
  expandPromptWithReplyQuotes,
  formatReplyQuoteBlock,
} from '../../utils/reply-quote';
import { replyQuote } from '../../test/replyQuoteHelper';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
function render(
  snapshot: ManagedUserMessageSnapshot,
  command = vi.fn().mockResolvedValue(undefined),
  active = false,
  docked = false,
) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <ManagedUserMessageQueue
        snapshot={snapshot}
        command={command}
        active={active}
        docked={docked}
      />,
    ),
  );
  mounted.push({ root, container });
  return { container, command };
}
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});
const pinnedResource = {
  type: 'resource' as const,
  resource: {
    uri: 'managed-input:///notes.md',
    mimeType: 'text/markdown',
    text: 'pinned content',
  },
};
const snapshot: ManagedUserMessageSnapshot = {
  paused: false,
  messages: [
    {
      id: 'umsg_1',
      sequence: 1,
      revision: 3,
      state: 'queued',
      input: [{ type: 'text', text: 'original' }, pinnedResource],
    },
  ],
};
function button(container: HTMLElement, label: string) {
  const found = [...container.querySelectorAll('button')].find(
    (button) =>
      button.textContent === label ||
      button.getAttribute('aria-label') === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
describe('ManagedUserMessageQueue', () => {
  it('shows attachment names alongside quoted body previews', () => {
    const quote = replyQuote(
      'assistant-queue-attachment',
      'Quoted attachment excerpt',
    );
    const rawPrompt = expandPromptWithReplyQuotes([quote], 'Why?');
    const { container } = render({
      paused: false,
      messages: [
        {
          ...snapshot.messages[0],
          input: [{ type: 'text', text: rawPrompt }, pinnedResource],
        },
      ],
    });
    expect(container.textContent).toContain('Why?');
    expect(container.textContent).toContain('Quoted attachment excerpt');
    expect(container.textContent).toContain('notes.md');
    expect(container.textContent).not.toContain('qwen-quote://');
  });

  it('withdraws using the exact message revision', async () => {
    const { container, command } = render(snapshot);
    await act(async () => button(container, 'managed.queue.withdraw').click());
    expect(command).toHaveBeenCalledWith({
      action: 'withdraw',
      messageId: 'umsg_1',
      expectedRevision: 3,
    });
  });
  it('preserves pinned file content when saving an edit', async () => {
    const { container, command } = render(snapshot);
    act(() => button(container, 'managed.queue.edit').click());
    await act(async () => button(container, 'managed.queue.save').click());
    expect(command).toHaveBeenCalledWith({
      action: 'edit',
      messageId: 'umsg_1',
      expectedRevision: 3,
      input: [
        { type: 'input_text', text: 'original' },
        {
          type: 'input_file',
          name: 'notes.md',
          mime_type: 'text/markdown',
          text: 'pinned content',
        },
      ],
    });
  });
  it('discards unknown delivery explicitly while keeping resume blocked', async () => {
    const { container, command } = render({
      paused: true,
      messages: [
        {
          ...snapshot.messages[0],
          state: 'recovery_blocked',
          turnId: 'turn_old',
        },
      ],
    });
    expect(container.textContent).toContain('managed.queue.unknownDelivery');
    expect(
      container.querySelector('[aria-label="managed.queue.edit"]'),
    ).toBeNull();
    expect(button(container, 'managed.queue.resume').disabled).toBe(true);
    const discardBtn = button(container, 'managed.queue.discard');
    expect(discardBtn.textContent).toBe('managed.queue.discard');
    await act(async () => discardBtn.click());
    expect(command).toHaveBeenCalledWith({
      action: 'withdraw',
      messageId: 'umsg_1',
      expectedRevision: 3,
    });
  });
  it('keeps an in-flight claim immutable', () => {
    const { container } = render({
      paused: false,
      messages: [{ ...snapshot.messages[0], state: 'claimed', turnId: 'turn' }],
    });
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });
  it('separates quote metadata from editable body and enforces expanded length', async () => {
    const quote = replyQuote('assistant-queued-quote', 'Quoted queued excerpt');
    const rawPrompt = expandPromptWithReplyQuotes([quote], 'Why?');
    const { container, command } = render({
      paused: false,
      messages: [
        {
          ...snapshot.messages[0],
          input: [{ type: 'text', text: rawPrompt }],
        },
      ],
    });
    expect(container.textContent).not.toContain('qwen-quote://');
    expect(container.textContent).toContain('Quoted queued excerpt');
    expect(container.textContent).toContain('Why?');
    act(() => button(container, 'managed.queue.edit').click());
    const textarea = container.querySelector('textarea')!;
    expect(textarea.value).toBe('Why?');
    const setValue = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(textarea, value);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const blockLength = formatReplyQuoteBlock(quote).length;

    act(() => setValue('x'.repeat(60001 - blockLength - 2)));
    await act(async () => button(container, 'managed.queue.save').click());
    expect(command).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'replyQuote.promptTooLong',
    );

    const body = 'y'.repeat(60000 - blockLength - 2);
    act(() => setValue(body));
    await act(async () => button(container, 'managed.queue.save').click());
    expect(command).toHaveBeenCalledWith({
      action: 'edit',
      messageId: 'umsg_1',
      expectedRevision: 3,
      input: [
        {
          type: 'input_text',
          text: expandPromptWithReplyQuotes([quote], body),
        },
      ],
    });
  });

  it('allows withdrawing a context mismatch that was never dispatched', async () => {
    const { container, command } = render({
      paused: true,
      messages: [{ ...snapshot.messages[0], state: 'recovery_blocked' }],
    });
    await act(async () => button(container, 'managed.queue.withdraw').click());
    expect(command).toHaveBeenCalledWith({
      action: 'withdraw',
      messageId: 'umsg_1',
      expectedRevision: 3,
    });
  });

  it('shows Send now while active for a single queued message and dispatches send_now', async () => {
    const { container, command } = render(snapshot, undefined, true);
    await act(async () => button(container, 'queue.sendNow').click());
    expect(command).toHaveBeenCalledWith({ action: 'send_now' });
  });

  it('shows Send all now while active when multiple messages are queued', async () => {
    const { container, command } = render(
      {
        paused: false,
        messages: [
          snapshot.messages[0],
          {
            id: 'umsg_2',
            sequence: 2,
            revision: 1,
            state: 'queued',
            input: [{ type: 'text', text: 'second' }],
          },
        ],
      },
      undefined,
      true,
    );
    await act(async () => button(container, 'queue.sendAll').click());
    expect(command).toHaveBeenCalledWith({ action: 'send_now' });
  });

  it('hides Send now when idle, paused, or editing single/multiple items', () => {
    const idle = render(snapshot, undefined, false);
    expect(idle.container.textContent).not.toContain('queue.sendNow');

    const paused = render({ ...snapshot, paused: true }, undefined, true);
    expect(paused.container.textContent).not.toContain('queue.sendNow');

    const active = render(snapshot, undefined, true);
    expect(button(active.container, 'queue.sendNow').disabled).toBe(false);
    act(() => button(active.container, 'managed.queue.edit').click());
    expect(active.container.textContent).not.toContain('queue.sendNow');
    const textarea = active.container.querySelector('textarea')!;
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(button(active.container, 'queue.sendNow').disabled).toBe(false);

    const multi = render(
      {
        paused: false,
        messages: [
          snapshot.messages[0],
          {
            id: 'umsg_2',
            sequence: 2,
            revision: 1,
            state: 'queued',
            input: [{ type: 'text', text: 'second' }],
          },
        ],
      },
      undefined,
      true,
    );
    const sendAllBtn = button(multi.container, 'queue.sendAll');
    expect(sendAllBtn.disabled).toBe(false);
    act(() => button(multi.container, 'managed.queue.edit').click());
    expect(sendAllBtn.disabled).toBe(true);
  });

  it('shares QueuedPromptDisplay row chrome and ComposerStatusStack docking', async () => {
    const activeSingle = render(snapshot, undefined, true, true);
    const stack = activeSingle.container.querySelector<HTMLElement>(
      '[data-testid="composer-status-stack"][data-has-queued="true"]',
    );
    expect(stack).not.toBeNull();
    const activeRoot = stack?.querySelector<HTMLElement>(
      'section[data-web-shell-queued-prompts]',
    );
    expect(activeRoot).not.toBeNull();
    expect(activeRoot?.getAttribute('aria-label')).toBe('managed.queue.title');
    // Single active queued message renders inline without an extra title header.
    expect(activeRoot?.textContent).not.toContain('managed.queue.title');
    const sendNowBtn = button(activeSingle.container, 'queue.sendNow');
    const withdrawBtn = button(
      activeSingle.container,
      'managed.queue.withdraw',
    );
    const editBtn = button(activeSingle.container, 'managed.queue.edit');
    expect(sendNowBtn.className).toContain('queuedPromptAction');
    expect(withdrawBtn.className).toContain('queuedPromptAction');
    expect(editBtn.className).toContain('queuedPromptAction');
    expect(withdrawBtn.textContent).toBe('');
    expect(editBtn.textContent).toBe('');

    const { container, command } = render({ ...snapshot, paused: true });
    const root = container.querySelector<HTMLElement>(
      'section[data-web-shell-queued-prompts]',
    );
    expect(root).not.toBeNull();
    expect(root?.getAttribute('aria-label')).toBe('managed.queue.title');

    const resumeBtn = button(container, 'managed.queue.resume');
    expect(resumeBtn.className).toContain('queuedPromptAction');
    // Resume lives inline inside the banner row alongside the paused title,
    // never as a direct stretched flex-col child of the section.
    expect(resumeBtn.parentElement?.parentElement?.textContent).toContain(
      'managed.queue.paused',
    );
    expect(resumeBtn.parentElement).not.toBe(root);

    await act(async () => resumeBtn.click());
    expect(command).toHaveBeenCalledWith({ action: 'resume' });
  });

  it('explains paused future submissions and offers Resume queue when paused with zero queued messages', async () => {
    const { container, command } = render({ paused: true, messages: [] });
    const root = container.querySelector<HTMLElement>(
      'section[data-web-shell-queued-prompts]',
    );
    expect(root).not.toBeNull();
    expect(root?.getAttribute('aria-label')).toBe('managed.queue.pausedTitle');
    expect(root?.dataset.queuePaused).toBe('true');
    expect(root?.dataset.queueEmpty).toBe('true');
    expect(container.textContent).toContain('managed.queue.pausedTitle');
    expect(container.textContent).toContain('managed.queue.emptyPausedNotice');
    expect(container.textContent).not.toContain('managed.queue.resume ');

    const resumeBtn = button(container, 'managed.queue.resumeEmpty');
    expect(resumeBtn.disabled).toBe(false);
    expect(
      [...container.querySelectorAll('button')].some(
        (btn) => btn.textContent === 'managed.queue.resume',
      ),
    ).toBe(false);

    await act(async () => resumeBtn.click());
    expect(command).toHaveBeenCalledWith({ action: 'resume' });
  });

  it('keeps the non-empty paused wording without the empty notice when messages are queued', () => {
    const { container } = render({ ...snapshot, paused: true });
    const root = container.querySelector<HTMLElement>(
      'section[data-web-shell-queued-prompts]',
    );
    expect(root?.dataset.queuePaused).toBe('true');
    expect(root?.dataset.queueEmpty).toBeUndefined();
    expect(container.textContent).toContain('managed.queue.title');
    expect(container.textContent).toContain('managed.queue.paused');
    expect(container.textContent).not.toContain(
      'managed.queue.emptyPausedNotice',
    );
    expect(button(container, 'managed.queue.resume')).toBeDefined();
  });
});
