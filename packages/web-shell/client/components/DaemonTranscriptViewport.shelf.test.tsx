// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import { I18nProvider } from '../i18n';
import { WebShellCustomizationProvider } from '../customization';
import { TableComposerProvider } from './table-selection/TableSelectionAction';
import { DaemonTranscriptViewport } from './DaemonTranscriptViewport';

vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonConnection: () => ({ sessionId: 's' }),
  useOptionalDaemonHistoryNavigationStore: () => ({}),
}));
vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: () => undefined,
}));
vi.mock('../hooks/useTranscriptViewport', () => ({
  useTranscriptViewport: (messages: Message[]) => ({
    messages,
    viewKey: 's',
    toolSources: new Set(),
    navigation: { sessionId: 's', mode: 'idle', effectiveTurnCount: 0 },
    blocks: [],
  }),
}));

const messages: Message[] = [
  { role: 'user', id: 'u', content: 'query' },
  {
    role: 'tool_group',
    id: 'm',
    tools: [
      {
        callId: 'same',
        toolName: 'query',
        status: 'completed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'data-result/v1 {"columns":[{"name":"n","type":"int"}],"rows":[[1]],"truncated":false,"displaySql":"select 1"}',
            },
          },
        ],
      },
    ],
  },
  { role: 'assistant', id: 'a', content: 'done' },
];

it('opens the collapsed result only in the requesting standalone viewport', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const editor = {
    getText: () => '',
    isShellMode: () => false,
    addTags: vi.fn(),
    insertText: vi.fn(),
    focus: vi.fn(),
  };
  const composer = {
    scope: 's',
    editor: { current: editor },
    enabled: true,
    isCurrent: () => true,
  };
  const render = (catchingUp = false) =>
    act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <TableComposerProvider value={composer}>
              {[1, 2].map((key) => (
                <DaemonTranscriptViewport
                  key={key}
                  sourceSessionId="s"
                  messages={messages}
                  pendingApproval={null}
                  catchingUp={catchingUp}
                />
              ))}
            </TableComposerProvider>
          </WebShellCustomizationProvider>
        </I18nProvider>,
      ),
    );
  const panes = () => host.querySelectorAll<Element>('[data-history-viewport]');
  const list = (pane: Element) =>
    pane.querySelector('[data-web-shell-message-list]')!;
  const sqlTab = (pane: Element) =>
    [...list(pane).querySelectorAll('button')].find(
      (button) => button.textContent === 'SQL',
    );
  const draftButton = (pane: Element) =>
    [...list(pane).querySelectorAll('button')].find(
      (button) => button.textContent === 'Draft explanation request',
    );
  try {
    await render();
    const [first, second] = panes();
    expect(sqlTab(first!)).toBeUndefined();
    expect(sqlTab(second!)).toBeUndefined();
    act(() => first!.querySelector('details > summary')!.click());
    await act(async () =>
      first!
        .querySelector<HTMLButtonElement>('button[aria-label^="Jump"]')!
        .click(),
    );
    expect(first!.querySelector('details')?.open).toBe(false);
    expect(sqlTab(first!)).toBeDefined();
    expect(sqlTab(second!)).toBeUndefined();
    act(() => sqlTab(first!)!.click());
    expect(list(first!).querySelector('code')?.textContent).toBe('select 1');
    expect(draftButton(first!)).toBeDefined();
    await render(true);
    expect(sqlTab(panes()[0]!)).toBeDefined();
    act(() => sqlTab(panes()[0]!)!.click());
    expect(list(panes()[0]!).querySelector('code')?.textContent).toBe(
      'select 1',
    );
    expect(draftButton(panes()[0]!)).toBeUndefined();
    await render(false);
    expect(draftButton(panes()[0]!)).toBeDefined();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
