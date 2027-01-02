/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorView } from 'codemirror';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { TerminalLinkActions } from '../terminal/TerminalLinks';

const mocks = vi.hoisted(() => ({
  actions: {
    readFileBytes: vi.fn(),
    readWorkspaceFile: vi.fn(),
    stat: vi.fn(),
    listDirectory: vi.fn(),
    listScheduledTasks: vi.fn(),
    updateScheduledTask: vi.fn(),
    deleteScheduledTask: vi.fn(),
  },
  workspace: {
    capabilities: {
      workspaceCwd: '/primary',
      features: [] as string[],
      workspaces: [
        { id: 'primary-id', cwd: '/primary', primary: true, trusted: true },
        {
          id: 'secondary-id',
          cwd: '/secondary',
          primary: false,
          trusted: true,
        },
      ],
    },
    client: { workspaceByCwd: vi.fn(() => ({})) },
  },
  terminals: [] as Array<{
    terminalId: string;
    active?: boolean;
    links?: TerminalLinkActions;
  }>,
}));

vi.mock('docx-preview', () => ({ renderAsync: vi.fn() }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.actions,
  useConnection: () => ({
    sessionId: 'active-session',
    clientId: 'active-viewer',
    workspaceCwd: '/primary',
    capabilities: { features: [] },
  }),
  useActions: () => ({
    cancelTask: vi.fn(),
    getTasks: vi.fn(),
    getTaskRuntime: vi.fn(),
  }),
}));
vi.mock('../terminal/TerminalPanel', async () => {
  const React = await import('react');
  return {
    TerminalPanel: (props: {
      terminalId: string;
      active?: boolean;
      links?: TerminalLinkActions;
    }) => {
      mocks.terminals.push(props);
      return React.createElement('div', {
        'data-testid': 'terminal-panel',
        'data-terminal-id': props.terminalId,
        'data-active': String(Boolean(props.active)),
        'data-links': String(Boolean(props.links)),
      });
    },
  };
});

const { ArtifactPanel } = await import('./ArtifactPanel');
type Tab = Parameters<typeof ArtifactPanel>[0]['tabs'][number];
type PanelProps = Parameters<typeof ArtifactPanel>[0];

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  mocks.terminals.length = 0;
  mocks.actions.readFileBytes.mockReset();
  mocks.actions.readWorkspaceFile.mockReset();
  mocks.actions.stat.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function flushPreview() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function renderPanel(
  tabs: Tab[],
  activeTabId: string,
  extra: Partial<PanelProps> = {},
) {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={tabs}
          activeTabId={activeTabId}
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
          {...extra}
        />
      </I18nProvider>,
    );
  });
  await flushPreview();
}

function fileTab(
  workspacePath: string,
  location?: { line: number; column?: number },
): Tab {
  return {
    id: `file:${workspacePath}`,
    kind: 'file',
    title: workspacePath,
    workspacePath,
    workspaceCwd: '/primary',
    workspaceId: 'primary-id',
    ...(location ? { location } : {}),
  };
}

function previewFile(content: string, path = 'src/a.ts') {
  mocks.actions.stat.mockResolvedValue({
    kind: 'stat',
    path,
    type: 'file',
    sizeBytes: content.length,
    modifiedMs: 1,
  });
  mocks.actions.readWorkspaceFile.mockResolvedValue({
    content,
    truncated: false,
  });
}

function editorView() {
  const editor = container.querySelector('.cm-editor');
  expect(editor).not.toBeNull();
  return EditorView.findFromDOM(editor!)!;
}

describe('ArtifactPanel located file previews', () => {
  it('positions a located source preview at its line and column', async () => {
    const content = 'line one\nline two\nline three';
    previewFile(content);
    const scrollIntoView = vi.spyOn(EditorView, 'scrollIntoView');
    await renderPanel(
      [fileTab('src/a.ts', { line: 2, column: 4 })],
      'file:src/a.ts',
    );
    const view = editorView();
    const anchor = view.state.doc.line(2).from + 3;
    expect(view.state.selection.main.anchor).toBe(anchor);
    expect(scrollIntoView).toHaveBeenCalledWith(anchor, { y: 'center' });
    scrollIntoView.mockRestore();
  });

  it('positions a line-only location at column 1', async () => {
    const content = 'line one\nline two\nline three';
    previewFile(content);
    await renderPanel([fileTab('src/a.ts', { line: 2 })], 'file:src/a.ts');
    const view = editorView();
    expect(view.state.selection.main.anchor).toBe(view.state.doc.line(2).from);
  });

  it('clamps a column past the end of its line', async () => {
    const content = 'line one\nline two\nline three';
    previewFile(content);
    await renderPanel(
      [fileTab('src/a.ts', { line: 2, column: 99 })],
      'file:src/a.ts',
    );
    const view = editorView();
    expect(view.state.selection.main.anchor).toBe(view.state.doc.line(2).to);
  });

  it.each([0, 99])('ignores line %i outside the document', async (line) => {
    const content = 'line one\nline two\nline three';
    previewFile(content);
    await renderPanel(
      [fileTab('src/a.ts', { line, column: 2 })],
      'file:src/a.ts',
    );
    const view = editorView();
    expect(view.state.selection.main.anchor).toBe(0);
  });

  it('forces a located Markdown preview into read-only source mode', async () => {
    const content = '# Heading\n\nbody';
    previewFile(content, 'README.md');
    await renderPanel(
      [fileTab('README.md', { line: 1, column: 1 })],
      'file:README.md',
    );
    const view = editorView();
    expect(view.state.doc.toString()).toBe(content);
  });

  it('keeps located image files on the image preview path', async () => {
    mocks.actions.stat.mockResolvedValue({
      kind: 'stat',
      path: 'logo.png',
      type: 'file',
      sizeBytes: 0,
      modifiedMs: 1,
    });
    mocks.actions.readFileBytes.mockResolvedValue({
      contentBase64: '',
      offset: 0,
      returnedBytes: 0,
      sizeBytes: 0,
    });
    await renderPanel(
      [fileTab('logo.png', { line: 1, column: 1 })],
      'file:logo.png',
    );
    expect(container.querySelector('.cm-editor')).toBeNull();
    expect(mocks.actions.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.actions.readFileBytes).toHaveBeenCalledWith(
      'logo.png',
      expect.anything(),
    );
  });
});

describe('ArtifactPanel terminal link ownership', () => {
  it('passes terminal links only to terminal tabs with the matching root', async () => {
    const links: TerminalLinkActions = {
      baseUrl: 'http://localhost:4171',
      remote: false,
      cwd: '/secondary',
      openFile: vi.fn(),
    };
    await renderPanel(
      [
        {
          id: 'terminal:a',
          kind: 'terminal',
          title: 'Terminal A',
          workspaceCwd: '/secondary',
        },
        {
          id: 'terminal:b',
          kind: 'terminal',
          title: 'Terminal B',
          workspaceCwd: '/primary',
        },
      ],
      'terminal:a',
      { terminalLinks: links },
    );
    const matching = mocks.terminals.find(
      (props) => props.terminalId === 'terminal:a',
    );
    const other = mocks.terminals.find(
      (props) => props.terminalId === 'terminal:b',
    );
    expect(matching?.links).toBe(links);
    expect(matching?.active).toBe(true);
    expect(other?.links).toBeUndefined();
    expect(other?.active).toBe(false);
  });
});
