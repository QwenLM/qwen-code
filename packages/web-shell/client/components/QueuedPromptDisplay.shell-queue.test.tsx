// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WebShellCustomizationProvider } from '../customization';
import { getTranslator } from '../i18n';
import { QueuedPromptDisplay } from './QueuedPromptDisplay';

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

function renderDisplay(
  overrides: Partial<React.ComponentProps<typeof QueuedPromptDisplay>> = {},
) {
  const handlers = {
    onDelete: vi.fn(),
    onInsert: vi.fn(),
    onEdit: vi.fn(),
    onShellCommandDelete: vi.fn(),
    onShellCommandEdit: vi.fn(),
  };
  const container = render(
    <WebShellCustomizationProvider value={{}}>
      <QueuedPromptDisplay prompts={[]} t={t} {...handlers} {...overrides} />
    </WebShellCustomizationProvider>,
  );
  return { container, handlers };
}

describe('QueuedPromptDisplay shell command queue', () => {
  it('renders nothing when both prompt and shell queues are empty', () => {
    const { container } = renderDisplay();
    expect(container.textContent).toBe('');
    expect(
      container.querySelector('[data-web-shell-queued-prompts]'),
    ).toBeNull();
  });

  it('shows queued shell commands with a visible ! badge in the unified queue', () => {
    const { container } = renderDisplay({
      prompts: [{ id: 7, text: '普通排队消息' }],
      shellCommands: [
        { id: 1, command: 'git status' },
        { id: 2, command: 'npm run build' },
      ],
    });

    const rows = container.querySelectorAll(
      '[data-web-shell-queued-shell-command]',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('!');
    expect(rows[0]?.textContent).toContain('git status');
    expect(rows[1]?.textContent).toContain('npm run build');
    // Still unified with ordinary queued prompts in the same container.
    expect(container.textContent).toContain('普通排队消息');
  });

  it('wires per-command edit and delete actions with localized labels', () => {
    const { container, handlers } = renderDisplay({
      shellCommands: [{ id: 4, command: 'ls -la' }],
    });

    const editButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="编辑 Shell 命令: ls -la"]',
    );
    const deleteButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="移除 Shell 命令: ls -la"]',
    );
    expect(editButton?.getAttribute('title')).toBe('移出队列并填回输入框');
    expect(deleteButton?.getAttribute('title')).toBe(
      '移除这条排队中的 Shell 命令',
    );
    expect(editButton?.getAttribute('aria-label')).toContain('ls -la');
    expect(deleteButton?.getAttribute('aria-label')).toContain('ls -la');

    act(() => editButton?.click());
    expect(handlers.onShellCommandEdit).toHaveBeenCalledWith(4);
    act(() => deleteButton?.click());
    expect(handlers.onShellCommandDelete).toHaveBeenCalledWith(4);
  });
});
