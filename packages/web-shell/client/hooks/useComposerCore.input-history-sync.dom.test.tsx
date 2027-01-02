// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import { act } from 'react';
import { waitFor } from '@testing-library/react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { TOUCH_COMPOSER_QUERY } from './useIsTouchComposer';
import { createFakeIndexedDB } from '../test/fake-indexeddb';
import { createInputAnnotationsFromComposerTags } from '../utils/composerTag';
import { selectionTag } from '../components/table-selection/selection';
import { TABLE_PREVIEW_PREFIX } from '../utils/table-preview';
import { publishSidechannelRemotePrompt } from '../daemon/remotePromptSidechannel';
import type {
  DaemonInputHistoryResult,
  DaemonWorkspaceContextValue,
} from '../daemon/workspace/types';
import { ComposerWorkspaceProvider } from './useComposerWorkspace';
import {
  getComposerDraftStorageKey,
  useComposerCore,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from './useComposerCore';
import {
  getPromptHistoryStorageKey,
  getShellHistoryStorageKey,
} from './useInputHistory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let currentWorkspace:
  | {
      workspaceCwd?: string;
      capabilities?: {
        features?: string[];
        shell?: 'bash' | 'powershell' | 'cmd';
        workspaces?: Array<{
          id: string;
          cwd: string;
          primary?: boolean;
          trusted?: boolean;
        }>;
      };
      actions?: {
        loadInputHistory?: ReturnType<typeof vi.fn>;
        recordInputHistory?: ReturnType<typeof vi.fn>;
        setInputHistoryPinned?: ReturnType<typeof vi.fn>;
        deleteInputHistoryEntry?: ReturnType<typeof vi.fn>;
      };
      client: {
        workspaceByCwd: ReturnType<typeof vi.fn>;
      };
    }
  | undefined;

function makeFakeClient() {
  return {
    workspaceByCwd: vi.fn(() => ({
      globWorkspace: vi.fn(),
      readWorkspaceFileBytes: vi.fn(),
      statWorkspaceFile: vi.fn(),
      listWorkspaceDirectory: vi.fn(),
    })),
  };
}

const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

function mockDesktopDevice() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: 0,
    configurable: true,
  });
}

function mockTouchDevice() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === TOUCH_COMPOSER_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: 5,
    configurable: true,
  });
}

function Harness({
  options,
}: {
  options: UseComposerCoreOptions;
}): React.JSX.Element {
  latest = useComposerCore(options);
  return latest.mobileComposer ? (
    <textarea
      ref={latest.mobileComposer.textareaRef}
      value={latest.mobileComposer.value}
      onChange={latest.mobileComposer.onChange}
      placeholder={latest.mobileComposer.placeholder}
    />
  ) : (
    <div ref={latest.containerRef} />
  );
}

async function mount(overrides: Partial<UseComposerCoreOptions> = {}) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const options: UseComposerCoreOptions = {
    onSubmit: vi.fn(),
    commands: [],
    sessionId: 'session-shared',
    ...overrides,
  };
  await act(async () => {
    root!.render(
      <I18nProvider>
        <WebShellPortalRootContext.Provider value={container}>
          <ComposerWorkspaceProvider
            value={
              currentWorkspace as unknown as
                | DaemonWorkspaceContextValue
                | undefined
            }
          >
            <Harness options={options} />
          </ComposerWorkspaceProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    await Promise.resolve();
  });
}

describe('useComposerCore cross-device input history sync', () => {
  beforeEach(() => {
    mockTouchDevice();
    currentWorkspace = undefined;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    latest = null;
    currentWorkspace = undefined;
    window.matchMedia = originalMatchMedia;
    if (originalMaxTouchPoints) {
      Object.defineProperty(
        Navigator.prototype,
        'maxTouchPoints',
        originalMaxTouchPoints,
      );
    }
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState({}, '', '/');
  });

  it('isolates tab drafts while keeping prompt and shell history in the workspace', async () => {
    const cwd = '/repo/side-task';
    const openTab = (draftScopeKey: string) =>
      mount({
        sessionId: undefined,
        atWorkspaceCwd: cwd,
        draftScopeKey,
        shellModeEnabled: true,
      });
    await openTab('tab-a');
    act(() => latest!.setText('explain changes'));
    await act(async () => latest!.submitText());
    act(() => latest!.setShellMode(true));
    act(() => latest!.setText('git status'));
    await act(async () => latest!.submitText());
    for (const [key, text] of [
      [getPromptHistoryStorageKey, 'explain changes'],
      [getShellHistoryStorageKey, 'git status'],
    ] as const) {
      expect(localStorage.getItem(key('tab-a'))).toBeNull();
      expect(JSON.parse(localStorage.getItem(key(cwd))!)).toContain(text);
    }
    act(() => latest!.setShellMode(false));
    act(() => latest!.setText('draft A'));
    await openTab('tab-b');
    expect(latest!.getText()).toBe('');
    act(() => latest!.setText('draft B'));
    await openTab('tab-a');
    expect(latest!.getText()).toBe('draft A');
    await openTab('tab-b');
    expect(latest!.getText()).toBe('draft B');
  });

  it('isolates and restores draftScopeKey drafts on desktop', async () => {
    mockDesktopDevice();
    const cwd = '/repo/side-task-desktop';
    const openTab = (draftScopeKey: string) =>
      mount({
        sessionId: undefined,
        atWorkspaceCwd: cwd,
        draftScopeKey,
        shellModeEnabled: false,
      });
    await openTab('tab-a');
    act(() => latest!.setText('desktop draft A'));
    await openTab('tab-b');
    expect(latest!.getText()).toBe('');
    act(() => latest!.setText('desktop draft B'));
    await openTab('tab-a');
    expect(latest!.getText()).toBe('desktop draft A');
    await openTab('tab-b');
    expect(latest!.getText()).toBe('desktop draft B');
  });

  it('hydrates a stored draftScopeKey draft on initial desktop mount', async () => {
    mockDesktopDevice();
    const key = getComposerDraftStorageKey(undefined, 'side-task:stored')!;
    localStorage.setItem(key, 'persisted side task draft');
    await mount({
      sessionId: undefined,
      atWorkspaceCwd: '/repo/side-task-reload',
      draftScopeKey: 'side-task:stored',
      shellModeEnabled: false,
    });
    expect(latest!.getText()).toBe('persisted side task draft');
  });

  it('restores a saved welcome draft in the selected workspace without submitting', async () => {
    const draft = "Summarize yesterday's failed jobs";
    const recommendation = 'Show my upcoming jobs';
    const onSubmit = vi.fn();
    const recordInputHistory = vi.fn().mockRejectedValue(new Error('offline'));
    let revision = 0;
    const loadInputHistory = vi.fn(
      async (): Promise<DaemonInputHistoryResult> => ({
        notModified: false,
        kind: 'prompt',
        entries: [],
        revision: `rev${++revision}`,
      }),
    );
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'primary', cwd: '/repo/primary', primary: true },
          { id: 'secondary', cwd: '/repo/secondary', trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory },
      client: makeFakeClient(),
    };
    const options = { sessionId: undefined, onSubmit };
    await mount({ ...options, atWorkspaceCwd: '/repo/secondary' });
    await act(async () => {
      const { handle } = latest!;
      handle.setText(' \n ');
      handle.saveCurrentDraftToHistory();
      handle.setText(` ${draft} `);
      handle.saveCurrentDraftToHistory();
      handle.setText(recommendation);
    });
    expect(latest!.handle.getText()).toBe(recommendation);
    expect(recordInputHistory).toHaveBeenCalledExactlyOnceWith({
      kind: 'prompt',
      workspaceId: 'secondary',
      entry: draft,
      recordUsage: false,
    });

    // The draft survives successive remote revisions even if the write fails.
    for (let attempt = 0; attempt < 3; attempt++) {
      await act(async () => latest!.searchState.openHistorySearch());
      expect(latest!.searchState.searchMatches).toEqual([draft]);
      act(() => latest!.searchState.closeSearch(true));
    }
    expect(loadInputHistory).toHaveBeenCalledTimes(4);
    act(() => latest!.searchState.restoreSearchMatch!(draft));
    expect(latest!.handle.getText()).toBe(draft);
    expect(onSubmit).not.toHaveBeenCalled();

    await mount({ ...options, atWorkspaceCwd: '/repo/primary' });
    await act(async () => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual([]);
  });

  it.each(['tag', 'restored range'])(
    'keeps only the question across remote revisions after a table send with a %s',
    async (mode) => {
      const onSubmit = vi.fn();
      let revision = 0;
      const loadInputHistory = vi.fn(async () => ({
        notModified: false,
        kind: 'prompt',
        entries: [],
        revision: `rev${++revision}`,
      }));
      currentWorkspace = {
        workspaceCwd: '/repo/primary',
        capabilities: { features: ['workspace_input_history'] },
        actions: { loadInputHistory },
        client: makeFakeClient(),
      };
      await mount({ onSubmit });
      const tag = {
        id: 'table-selection:a',
        kind: 'table-selection',
        serialized: 'PREVIEW',
      };
      const text = 'PREVIEW\n\ncompare';
      act(() => {
        if (mode === 'tag') {
          latest!.handle.setText('compare');
          latest!.handle.addTags([tag]);
        } else {
          latest!.handle.setText(text);
          latest!.handle.restoreInputAnnotations?.(
            createInputAnnotationsFromComposerTags(text, [tag]),
          );
        }
      });
      await act(async () => latest!.submitText());
      expect(onSubmit.mock.calls[0][0]).toBe(text);
      for (let i = 0; i < 3; i++) {
        await act(async () => latest!.searchState.openHistorySearch());
        expect(latest!.searchState.searchMatches).toEqual(['compare']);
        act(() => latest!.searchState.closeSearch(true));
      }
      expect(loadInputHistory).toHaveBeenCalledTimes(4);
    },
  );

  describe('edited table preview history', () => {
    const tag = selectionTag(
      {
        source: 'CSV',
        columns: [0],
        rowCount: 1,
        sourceRow: () => 2,
        heading: () => 'heading',
        value: () => 'CONFIDENTIAL-alpha',
      },
      'en',
    );
    const preview = tag.serialized!;
    const original = `${preview}\n\ncompare`;
    const fragment = preview
      .slice(TABLE_PREVIEW_PREFIX.length + 1)
      .replace('"rowBasis":', '"rowBasis": ')
      .replace('"omitted":', '"omitted": ');
    const row = preview.slice(preview.indexOf('{"row":2'));
    const spaced = preview
      .slice(TABLE_PREVIEW_PREFIX.length)
      .replaceAll('":', '": ');
    const cell = preview.slice(preview.indexOf('CONFIDENTIAL-alpha'));
    const example = 'Is {"omitted":{"rows":0},"a":1} wrong?';
    const valuesExample = 'Explain\n\n"values":["Bob",27]}]}\n\nwhy?';
    const basis = preview.slice(
      preview.indexOf('"rowBasis"'),
      preview.indexOf(',"rowCount"'),
    );
    const splitKey = preview
      .slice(TABLE_PREVIEW_PREFIX.length, preview.indexOf(',"omitted"'))
      .replace('rowBasis', 'row\nBasis');

    it('forgets preview suffixes when switching sessions', async () => {
      const recordInputHistory = vi.fn().mockResolvedValue(undefined);
      const loadInputHistory = vi.fn().mockResolvedValue({
        notModified: false,
        kind: 'prompt',
        entries: [],
        revision: 'rev1',
      });
      currentWorkspace = {
        workspaceCwd: '/repo/primary',
        capabilities: { features: ['workspace_input_history'] },
        actions: { loadInputHistory, recordInputHistory },
        client: makeFakeClient(),
      };
      await mount({ sessionId: 'a' });
      act(() => {
        latest!.handle.setText(original);
        latest!.handle.restoreInputAnnotations?.(
          createInputAnnotationsFromComposerTags(original, [tag]),
        );
      });
      await mount({ sessionId: 'b' });
      const entry = 'compare\n' + preview.slice(preview.lastIndexOf('filters'));
      act(() => latest!.handle.setText(entry));
      act(() => latest!.handle.saveCurrentDraftToHistory());
      expect(recordInputHistory).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ entry }),
      );
    });

    for (const action of ['submit', 'save draft']) {
      it.each([
        ['space-edited fragment', fragment, false],
        ['row suffix', row, false],
        ['row suffix after remount', row, true],
        ['complete JSON example', example, false, '', `${example}\n\ncompare`],
        [
          'quoted question',
          ']}],"omitted":{"rows":0}}',
          true,
          '"Why did Q3 drop?"',
        ],
        [
          'values example',
          valuesExample,
          true,
          '',
          `${valuesExample}\n\ncompare`,
        ],
        ['JSON above a sample after remount', cell, true, example],
        [
          'braces inside a cell after remount',
          cell.replace('alpha', 'alpha{x}'),
          true,
        ],
        ['cell suffix', cell, false],
        ['split omitted key', cell.replace('omitted', 'omi\ntted'), true],
        ['extra quote in a cell', preview.replace('alpha', 'al"pha'), false],
        [
          'missing quote after remount',
          preview.replace('alpha"', 'alpha'),
          true,
        ],
        [
          'truncated spaced rows after remount',
          spaced.slice(0, spaced.indexOf(',"omitted"')),
          true,
        ],
        ['split key after remount', splitKey + '}', true],
        ['short values tail after remount', '"values":["Bob",27]}]}', true],
        ['bare cell', '"CONFIDENTIAL-alpha"]}],', false],
        [
          'bare cell after remount',
          'Check Q3\n\n"CONFIDENTIAL-alpha"]}],',
          true,
          '',
          'Check Q3\n\ncompare',
        ],
        [
          'quoted sample after remount',
          '"CONFIDENTIAL-alpha"\n]}],"omitted":{"rows":0}}',
          true,
          'Check Q3',
        ],
        [
          'spaced sample after remount',
          'Check Q3\n\n"values" : [ "CONFIDENTIAL-alpha" ]}]}',
          true,
          '',
          'Check Q3\n\ncompare',
        ],
        [
          'a sample cut after remounting an intact preview',
          'Check Q3\n\n"values":["CONFIDENTIAL-alpha"]}]}',
          true,
          '',
          'Check Q3\n\ncompare',
          original,
        ],
        [
          'an example and a matching sample after remount',
          `${valuesExample}\n\n"values":["CONFIDENTIAL-alpha"]}]}`,
          true,
          '',
          `${valuesExample}\n\ncompare`,
        ],
        ['trailing comma', cell.slice(2), false, 'Compare these two,'],
        ['bracket after remount', cell.slice(2), true, 'See the values ['],
        [
          'blank line before closing delimiters',
          '\n]}],\n"omitted":{"rows":50}}',
          true,
          'What happened in Q3',
        ],
        [
          'fragment requiring the remembered preview',
          `note ${basis},"rows":[1 hm`,
          false,
          '',
          'note\n\ncompare',
        ],
        ['space-edited fragment after remount', fragment, true],
        ['spaced JSON after remount', spaced, true],
        [
          'newline before omitted',
          preview.replace(',"omitted":', '\n,"omitted":'),
          false,
        ],
        [
          'newline before values',
          preview.replace(',"values":', ',\n"values":'),
          false,
        ],
      ] as const)(
        `keeps only the question on ${action} for %s`,
        async (
          _,
          snapshot,
          remount,
          precedingQuestion = '',
          expected = precedingQuestion || 'compare',
          beforeRemount?: string,
        ) => {
          const onSubmit = vi.fn();
          const recordInputHistory = vi.fn().mockResolvedValue(undefined);
          let revision = 0;
          const loadInputHistory = vi.fn(async () => ({
            notModified: false,
            kind: 'prompt',
            entries: [],
            revision: `rev${++revision}`,
          }));
          currentWorkspace = {
            workspaceCwd: '/repo/primary',
            capabilities: { features: ['workspace_input_history'] },
            actions: { loadInputHistory, recordInputHistory },
            client: makeFakeClient(),
          };
          await mount({ onSubmit });
          const edited = precedingQuestion
            ? `${precedingQuestion}\n${snapshot}`
            : `${snapshot}\n\ncompare`;
          act(() => {
            latest!.handle.setText(original);
            latest!.handle.restoreInputAnnotations?.(
              createInputAnnotationsFromComposerTags(original, [tag]),
            );
          });
          act(() => latest!.handle.setText(beforeRemount ?? edited));
          if (remount) {
            act(() => root?.unmount());
            container?.remove();
            root = null;
            container = null;
            latest = null;
            await mount({ onSubmit });
            expect(latest!.handle.getText()).toBe(beforeRemount ?? edited);
            if (beforeRemount) act(() => latest!.handle.setText(edited));
          }
          if (action === 'submit') {
            await act(async () => latest!.submitText());
            expect(onSubmit.mock.calls[0][0]).toBe(edited);
          } else {
            act(() => latest!.handle.saveCurrentDraftToHistory());
            expect(recordInputHistory).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ kind: 'prompt', entry: expected }),
            );
          }
          await act(async () => latest!.searchState.openHistorySearch());
          expect(latest!.searchState.searchMatches).toEqual([expected]);
        },
      );
    }
  });

  it('stashes a shell-mode draft into shell history before editing a command', async () => {
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    const loadInputHistory = vi.fn(async ({ kind }: { kind?: string }) => ({
      notModified: false,
      kind: kind ?? 'prompt',
      entries: [],
      revision: 'rev1',
    }));
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory },
      client: makeFakeClient(),
    };
    await mount({ atWorkspaceCwd: '/repo/a', shellModeEnabled: true });
    await act(async () => {
      latest!.setShellMode(true);
    });
    await act(async () => {
      latest!.handle.setText('unsent shell');
      latest!.handle.addTags([{ id: 'file:@a', kind: 'file', value: '@a' }]);
    });
    expect(latest!.composerTags).toHaveLength(1);

    await act(async () => {
      latest!.handle.editShellCommand('make test');
      await Promise.resolve();
    });

    expect(latest!.handle.getText()).toBe('make test');
    expect(latest!.shellMode).toBe(true);
    expect(latest!.composerTags).toEqual([]);
    expect(recordInputHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'shell',
        entry: 'unsent shell',
      }),
    );
    expect(recordInputHistory).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'prompt' }),
    );

    await act(async () => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toContain('unsent shell');
  });

  it('prefixes an edited shell command when shell mode is disabled', async () => {
    await mount({ shellModeEnabled: false });
    await act(async () => {
      latest!.handle.editShellCommand('make test');
      await Promise.resolve();
    });
    expect(latest!.shellMode).toBe(false);
    expect(latest!.handle.getText()).toBe('!make test');
  });

  it('clears prompt tags and saves the prompt draft when editing a command in prompt mode', async () => {
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: {
        loadInputHistory: vi.fn().mockResolvedValue({
          notModified: false,
          kind: 'prompt',
          entries: [],
          revision: 'rev1',
        }),
        recordInputHistory,
      },
      client: makeFakeClient(),
    };
    await mount({ atWorkspaceCwd: '/repo/a', shellModeEnabled: true });
    await act(async () => {
      latest!.handle.setText('unsent prompt');
      latest!.handle.addTags([{ id: 'file:@a', kind: 'file', value: '@a' }]);
    });

    await act(async () => {
      latest!.handle.editShellCommand('make test');
      await Promise.resolve();
    });

    expect(latest!.shellMode).toBe(true);
    expect(latest!.handle.getText()).toBe('make test');
    expect(latest!.composerTags).toEqual([]);
    expect(recordInputHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'prompt',
        entry: 'unsent prompt',
      }),
    );
  });

  it('shows desktop history in mobile Input history panel and live-updates while open', async () => {
    let resolveOpenRefresh!: (value: DaemonInputHistoryResult) => void;
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop 1'],
        revision: 'rev1',
      } satisfies DaemonInputHistoryResult)
      .mockImplementationOnce(
        () =>
          new Promise<DaemonInputHistoryResult>((resolve) => {
            resolveOpenRefresh = resolve;
          }),
      );

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
    });

    // Open mobile Input history: initially shows prefetched desktop entry.
    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual(['from desktop 1']);
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:rev1"',
    });

    // Desktop submits another prompt while mobile panel is open -> panel updates live.
    await act(async () => {
      resolveOpenRefresh({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop 1', 'from desktop 2'],
        revision: 'rev2',
      });
      await Promise.resolve();
    });
    expect(latest!.searchState.searchMatches).toEqual([
      'from desktop 2',
      'from desktop 1',
    ]);
  });

  it('refreshes remote history on the first touch editing-row Up', async () => {
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop 1'],
        revision: 'rev1',
      } satisfies DaemonInputHistoryResult)
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop 1', 'from desktop 2'],
        revision: 'rev2',
      } satisfies DaemonInputHistoryResult);

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    await act(async () => {
      latest!.pressEditingKey('up');
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:rev1"',
    });
    expect(latest!.mobileComposer!.value).toBe('from desktop 1');

    // The run keeps its starting snapshot, then the next run picks up the
    // refreshed entry without opening the panel.
    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('from desktop 1');
    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('');
    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('from desktop 2');
    expect(loadInputHistory).toHaveBeenCalledTimes(3);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:rev2"',
    });
  });

  it('refreshes prompt history when another client submits on the same session via SSE sidechannel', async () => {
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['initial'],
        revision: 'rev1',
      } satisfies DaemonInputHistoryResult)
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['initial', 'live from desktop'],
        revision: 'rev2',
      } satisfies DaemonInputHistoryResult);

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ sessionId: 'session-live', atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    // Other session's signal is ignored.
    await act(async () => {
      publishSidechannelRemotePrompt({
        sessionId: 'session-other',
        kind: 'prompt',
      });
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    // Same session's remote prompt signal triggers refresh immediately.
    await act(async () => {
      publishSidechannelRemotePrompt({
        sessionId: 'session-live',
        kind: 'prompt',
      });
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(2);

    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual([
      'live from desktop',
      'initial',
    ]);
  });

  it('routes trusted non-primary workspaces by workspaceId and never falls back to primary for untrusted ones', async () => {
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: ['secondary entry'],
      revision: 'rev-sec',
    } satisfies DaemonInputHistoryResult);

    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          {
            id: 'ws-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
          {
            id: 'ws-secondary',
            cwd: '/repo/secondary',
            primary: false,
            trusted: true,
          },
          {
            id: 'ws-untrusted',
            cwd: '/repo/untrusted',
            primary: false,
            trusted: false,
          },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ atWorkspaceCwd: '/repo/secondary' });
    expect(loadInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      workspaceId: 'ws-secondary',
    });

    loadInputHistory.mockClear();
    await mount({ atWorkspaceCwd: '/repo/untrusted' });
    expect(loadInputHistory).not.toHaveBeenCalled();

    await mount({ atWorkspaceCwd: '/repo/unknown' });
    expect(loadInputHistory).not.toHaveBeenCalled();
  });

  it('syncs shell history on entering shellMode and stays local-only without capability', async () => {
    const loadInputHistory = vi.fn().mockImplementation(async ({ kind }) => ({
      notModified: false,
      kind,
      entries: kind === 'shell' ? ['git status', 'npm test'] : ['hello'],
      revision: `rev-${kind}`,
    }));

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ atWorkspaceCwd: '/repo/a', shellModeEnabled: true });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);
    expect(loadInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
    });

    await act(async () => {
      latest!.setShellMode(true);
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledWith({
      kind: 'shell',
      workspaceId: undefined,
    });
    await waitFor(() => {
      expect(latest!.shellHistoryQuickItems).toEqual([
        'npm test',
        'git status',
      ]);
    });

    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual([
      'npm test',
      'git status',
    ]);

    // Without workspace_input_history capability, no daemon calls happen.
    loadInputHistory.mockClear();
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: { features: [] },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };
    await mount({ atWorkspaceCwd: '/repo/a', shellModeEnabled: true });
    expect(loadInputHistory).not.toHaveBeenCalled();
  });

  it('saves a shell-mode draft to shell history and remote sync as kind shell', async () => {
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'shell',
      entries: [],
      revision: 'rev-shell',
    });
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory },
      client: makeFakeClient(),
    };
    await mount({ atWorkspaceCwd: '/repo/a', shellModeEnabled: true });
    await act(async () => {
      latest!.setShellMode(true);
      await Promise.resolve();
    });
    act(() => {
      latest!.handle.setText('  git push --force-with-lease  ');
      latest!.handle.saveCurrentDraftToHistory();
    });
    await waitFor(() => {
      expect(recordInputHistory).toHaveBeenCalledWith({
        kind: 'shell',
        workspaceId: undefined,
        entry: 'git push --force-with-lease',
        recordUsage: false,
      });
    });
    act(() => latest!.handle.setText(''));
    await waitFor(() => {
      expect(latest!.shellHistoryQuickItems).toContain(
        'git push --force-with-lease',
      );
    });
  });

  it('quotes shell-mode @ paths for the daemon shell kind from capabilities', async () => {
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        shell: 'cmd',
        features: [],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      client: makeFakeClient(),
    };
    const globWorkspace = vi
      .fn()
      .mockResolvedValue({ matches: ["src/it's a note.md"] });
    await mount({
      atWorkspaceCwd: '/repo/a',
      shellModeEnabled: true,
      fileReferenceActions: { globWorkspace },
    });
    await act(async () => {
      latest!.setShellMode(true);
    });
    const textarea = document.querySelector('textarea')!;
    act(() => latest!.pressEditingKey('at'));
    act(() => {
      latest!.mobileComposer!.onChange({
        target: Object.assign(textarea, {
          value: '@it',
          selectionStart: 3,
          selectionEnd: 3,
        }),
      } as React.ChangeEvent<HTMLTextAreaElement>);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
    expect(latest!.atMenu?.items).toHaveLength(1);
    act(() => expect(latest!.acceptAtCompletion(0)).toBe(true));
    expect(latest!.getText()).toBe(`"src/it's a note.md" `);
  });

  it('does not refetch on workspace context re-render and queues a follow-up when SSE arrives mid-flight', async () => {
    let resolveFirst!: (value: DaemonInputHistoryResult) => void;
    const loadInputHistory = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DaemonInputHistoryResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['first', 'arrived mid-flight'],
        revision: 'rev2',
      } satisfies DaemonInputHistoryResult);

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ sessionId: 'session-flight', atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    // Re-rendering with a fresh workspace object for the same targetKey must not trigger a refetch.
    currentWorkspace = { ...currentWorkspace };
    await mount({ sessionId: 'session-flight', atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    // An SSE remote prompt signal arriving while the first GET is in-flight queues one follow-up.
    publishSidechannelRemotePrompt({
      sessionId: 'session-flight',
      kind: 'prompt',
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({
        notModified: false,
        kind: 'prompt',
        entries: ['first'],
        revision: 'rev1',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:rev1"',
    });
  });

  it('does not create pending history without a resolved workspace target', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    currentWorkspace = {
      workspaceCwd: '/repo/unresolved',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'known', cwd: '/repo/known', primary: true, trusted: true },
        ],
      },
      actions: {
        loadInputHistory: vi.fn().mockResolvedValue({
          notModified: false,
          kind: 'prompt',
          entries: [],
          revision: 'rev',
        } satisfies DaemonInputHistoryResult),
      },
      client: makeFakeClient(),
    };

    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn();
    const storageKey = getPromptHistoryStorageKey('/repo/unresolved');
    await mount({ atWorkspaceCwd: '/repo/unresolved', onSubmit });
    act(() => latest!.setText('/init'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalled();

    expect(localStorage.getItem(`${storageKey}:pending-remote`)).toBeNull();
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(['/init']);

    currentWorkspace = {
      ...currentWorkspace,
      capabilities: {
        ...currentWorkspace.capabilities,
        workspaces: [
          ...currentWorkspace.capabilities.workspaces!,
          { id: 'resolved', cwd: '/repo/unresolved', trusted: true },
        ],
      },
    };
    await mount({ atWorkspaceCwd: '/repo/unresolved', onSubmit });
    act(() => latest!.setText('/init'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(localStorage.getItem(`${storageKey}:pending-remote`)).not.toBeNull();
  });

  it('supports implicit primary history and keeps local input from an unsupported daemon', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: [],
      revision: 'r0',
    } satisfies DaemonInputHistoryResult);
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn();
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: { features: [] },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };

    await mount({ onSubmit });
    act(() => latest!.setText('local input'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(
      localStorage.getItem('qwen-web-shell-history:pending-remote'),
    ).toBeNull();
    expect(loadInputHistory).not.toHaveBeenCalled();

    loadInputHistory
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop'],
        revision: 'r1',
      } satisfies DaemonInputHistoryResult)
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from another desktop'],
        revision: 'r2',
      } satisfies DaemonInputHistoryResult);
    currentWorkspace = {
      ...currentWorkspace,
      capabilities: {
        ...currentWorkspace.capabilities,
        features: ['workspace_input_history'],
      },
    };
    await mount({ onSubmit });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem('qwen-web-shell-history')!),
      ).toEqual(['local input', 'from desktop']),
    );
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem('qwen-web-shell-history')!),
      ).toEqual(['local input', 'from another desktop']),
    );
  });

  it('creates pending history for an implicit primary target', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: [],
      revision: 'rev',
    } satisfies DaemonInputHistoryResult);
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn();
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: { features: ['workspace_input_history'] },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };

    await mount({ onSubmit });
    act(() => latest!.setText('implicit primary input'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(
      JSON.parse(
        localStorage.getItem('qwen-web-shell-history:pending-remote')!,
      ),
    ).toEqual([expect.objectContaining({ text: 'implicit primary input' })]);
    expect(loadInputHistory).toHaveBeenCalled();
  });

  it('keeps deferred primary history when the capability list becomes specific', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    let commitAccepted: (() => void) | undefined;
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn(
      (_text, _images, _files, accepted) => {
        commitAccepted = accepted;
        return false;
      },
    );
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: { features: ['workspace_input_history'] },
      actions: {
        loadInputHistory: vi.fn().mockResolvedValue({
          notModified: false,
          kind: 'prompt',
          entries: [],
          revision: 'rev',
        } satisfies DaemonInputHistoryResult),
        recordInputHistory,
      },
      client: makeFakeClient(),
    };
    const options: Partial<UseComposerCoreOptions> = {
      composerScopeKey: 'same-primary',
      atWorkspaceCwd: '/repo/primary',
      onSubmit,
    };

    await mount(options);
    act(() => latest!.setText('/init'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalled();

    currentWorkspace = {
      ...currentWorkspace,
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          {
            id: 'primary-id',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    await mount(options);
    await act(async () => {
      commitAccepted?.();
      await Promise.resolve();
    });

    expect(recordInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      entry: '/init',
    });
  });

  it('records a deferred slash acceptance after a new session is allocated', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    let commitAccepted: (() => void) | undefined;
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn(
      (_text, _images, _files, accepted) => {
        commitAccepted = accepted;
        return false;
      },
    );
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          {
            id: 'primary-id',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
        ],
      },
      actions: {
        loadInputHistory: vi.fn().mockResolvedValue({
          notModified: false,
          kind: 'prompt',
          entries: [],
          revision: 'rev',
        } satisfies DaemonInputHistoryResult),
        recordInputHistory,
      },
      client: makeFakeClient(),
    };

    await mount({
      sessionId: undefined,
      atWorkspaceCwd: '/repo/primary',
      onSubmit,
    });
    act(() => latest!.setText('/goal improve shared history'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalled();

    await mount({
      sessionId: 'allocated-session',
      atWorkspaceCwd: '/repo/primary',
    });
    await act(async () => {
      commitAccepted?.();
      await Promise.resolve();
    });

    expect(recordInputHistory).toHaveBeenCalledTimes(1);
    expect(recordInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      entry: '/goal improve shared history',
    });
  });

  it('does not commit deferred slash history to a newly selected workspace', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: [],
      revision: 'rev-a',
    } satisfies DaemonInputHistoryResult);
    let commitAccepted: (() => void) | undefined;
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn(
      (_text, _images, _files, accepted) => {
        commitAccepted = accepted;
        return false;
      },
    );
    const options: Partial<UseComposerCoreOptions> = {
      composerScopeKey: 'shared-live-key',
      onSubmit,
    };
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', trusted: true },
          { id: 'ws-b', cwd: '/repo/b', trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory },
      client: makeFakeClient(),
    };

    await mount({ ...options, atWorkspaceCwd: '/repo/a' });
    act(() => latest!.setText('/init'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    expect(latest!.getText()).toBe('/init');
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalled();
    expect(commitAccepted).toEqual(expect.any(Function));

    currentWorkspace = { ...currentWorkspace, workspaceCwd: '/repo/b' };
    await mount({ ...options, atWorkspaceCwd: '/repo/b' });
    await act(async () => {
      commitAccepted?.();
      await Promise.resolve();
    });
    expect(recordInputHistory).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        localStorage.getItem('qwen-web-shell-history:shared-live-key')!,
      ),
    ).toEqual(['/init']);

    // A control acceptance in the original workspace does record its target.
    currentWorkspace = { ...currentWorkspace, workspaceCwd: '/repo/a' };
    await mount({ ...options, atWorkspaceCwd: '/repo/a' });
    act(() => latest!.setText('/init again'));
    await act(async () => {
      latest!.submitText();
      commitAccepted?.();
    });
    expect(recordInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      entry: '/init again',
      workspaceId: 'ws-a',
    });
  });

  it('does not fetch remote data for an explicitly shared non-workspace key', async () => {
    localStorage.setItem(
      'qwen-web-shell-history:shared-sync-scope',
      JSON.stringify(['local-a']),
    );
    localStorage.setItem(
      'qwen-web-shell-history:shared-sync-scope:pending-remote',
      JSON.stringify([
        {
          text: 'local-a',
          seenRemoteRevision: 'rev-a',
          missedRemoteSnapshots: 0,
        },
      ]),
    );
    const loadInputHistory = vi.fn();
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', trusted: true },
          { id: 'ws-b', cwd: '/repo/b', trusted: true },
        ],
      },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };
    await mount({
      composerScopeKey: 'shared-sync-scope',
      atWorkspaceCwd: '/repo/a',
    });
    currentWorkspace = { ...currentWorkspace, workspaceCwd: '/repo/b' };
    await mount({
      composerScopeKey: 'shared-sync-scope',
      atWorkspaceCwd: '/repo/b',
    });
    await act(async () => {
      publishSidechannelRemotePrompt({
        sessionId: 'session-shared',
        kind: 'prompt',
        baseSeq: 1,
      });
      latest!.searchState.openHistorySearch();
      await Promise.resolve();
    });

    expect(loadInputHistory).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        localStorage.getItem('qwen-web-shell-history:shared-sync-scope')!,
      ),
    ).toEqual(['local-a']);
    expect(
      localStorage.getItem(
        'qwen-web-shell-history:shared-sync-scope:pending-remote',
      ),
    ).toBe(
      JSON.stringify([
        {
          text: 'local-a',
          seenRemoteRevision: 'rev-a',
          missedRemoteSnapshots: 0,
        },
      ]),
    );
  });

  it('namespaces a reserved secondary id when switching away from primary', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const resolvers: Array<(result: DaemonInputHistoryResult) => void> = [];
    const loadInputHistory = vi.fn(
      () =>
        new Promise<DaemonInputHistoryResult>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    let accept: (() => void) | undefined;
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn(
      (_text, _images, _files, accepted) => {
        accept = accepted;
        return false;
      },
    );
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          {
            id: 'root-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
          { id: '<primary>', cwd: '/repo/other', trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory },
      client: makeFakeClient(),
    };
    await mount({ onSubmit, atWorkspaceCwd: '/repo/primary' });
    act(() => latest!.setText('/init'));
    await vi.waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(accept).toEqual(expect.any(Function));

    currentWorkspace = { ...currentWorkspace, workspaceCwd: '/repo/other' };
    await mount({ atWorkspaceCwd: '/repo/other' });
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(loadInputHistory.mock.calls[1][0]).toMatchObject({
      kind: 'prompt',
      workspaceId: '<primary>',
    });
    await act(async () => {
      accept?.();
      await Promise.resolve();
    });
    expect(recordInputHistory).not.toHaveBeenCalled();

    act(() => latest!.searchState.openHistorySearch());
    await act(async () => {
      resolvers[0]({
        notModified: false,
        kind: 'prompt',
        entries: ['old-main'],
        revision: 'old',
      });
      await Promise.resolve();
    });
    expect(latest!.searchState.searchMatches).not.toContain('old-main');
    await act(async () => {
      resolvers[1]({
        notModified: false,
        kind: 'prompt',
        entries: ['other-workspace'],
        revision: 'other',
      });
      await Promise.resolve();
    });
    expect(latest!.searchState.searchMatches).toContain('other-workspace');
  });

  it('keeps the latest A request authoritative across A → B → A switches', async () => {
    const responses: Array<(value: DaemonInputHistoryResult) => void> = [];
    const loadInputHistory = vi.fn(
      () =>
        new Promise<DaemonInputHistoryResult>((resolve) => {
          responses.push(resolve);
        }),
    );
    const snapshot = (
      entries: string[],
      revision: string,
    ): DaemonInputHistoryResult => ({
      notModified: false,
      kind: 'prompt',
      entries,
      revision,
    });
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', trusted: true },
          { id: 'ws-b', cwd: '/repo/b', trusted: true },
        ],
      },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };
    const select = async (workspaceCwd: string) => {
      currentWorkspace = { ...currentWorkspace, workspaceCwd };
      await mount({
        composerScopeKey: workspaceCwd,
        atWorkspaceCwd: workspaceCwd,
      });
    };
    const settle = async (
      index: number,
      entries: string[],
      revision: string,
    ) => {
      await act(async () => {
        responses[index](snapshot(entries, revision));
        await Promise.resolve();
      });
    };

    await select('/repo/a');
    await select('/repo/b');
    await select('/repo/a');
    expect(loadInputHistory).toHaveBeenCalledTimes(3);

    // The new A wins, even though the older A carries the same target key.
    await settle(2, ['old', 'new'], 'new-a');
    act(() => latest!.searchState.openHistorySearch());
    expect(loadInputHistory).toHaveBeenCalledTimes(4);
    expect(latest!.searchState.searchMatches).toEqual(['new', 'old']);

    // An older A must neither apply its snapshot nor clear the newest GET.
    await settle(0, ['stale'], 'stale-a');
    await act(async () => {
      publishSidechannelRemotePrompt({
        sessionId: 'session-shared',
        kind: 'prompt',
        baseSeq: 1,
      });
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(4);
    expect(latest!.searchState.searchMatches).toEqual(['new', 'old']);

    // The unrelated B response is ignored; the queued current A is refreshed once.
    await settle(1, ['other-workspace'], 'b');
    await settle(3, ['old', 'new', 'latest'], 'latest-a');
    expect(latest!.searchState.searchMatches).toEqual(['latest', 'new', 'old']);
    await vi.waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(5));
    await act(async () => {
      responses[4]({ notModified: true, kind: 'prompt' });
      await Promise.resolve();
    });
  });

  it('syncs pin/unpin/delete via daemon when workspace_input_history_metadata is advertised and ignores stale GETs', async () => {
    let resolveStaleGet!: (res: DaemonInputHistoryResult) => void;
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['older', 'newer'],
        items: [
          { text: 'older', count: 3, lastUsedAt: 1000 },
          { text: 'newer', count: 1, lastUsedAt: 2000 },
        ],
        revision: 'r1',
      })
      .mockImplementationOnce(
        () =>
          new Promise<DaemonInputHistoryResult>((resolve) => {
            resolveStaleGet = resolve;
          }),
      );
    const setInputHistoryPinned = vi.fn().mockResolvedValue({
      kind: 'prompt',
      entries: ['older', 'newer'],
      items: [
        {
          text: 'older',
          count: 3,
          lastUsedAt: 1000,
          pinned: true,
          pinnedAt: 3000,
        },
        { text: 'newer', count: 1, lastUsedAt: 2000 },
      ],
      revision: 'r2',
    });
    const deleteInputHistoryEntry = vi.fn().mockResolvedValue({
      kind: 'prompt',
      entries: ['older'],
      items: [
        {
          text: 'older',
          count: 3,
          lastUsedAt: 1000,
          pinned: true,
          pinnedAt: 3000,
        },
      ],
      revision: 'r3',
    });

    currentWorkspace = {
      workspaceCwd: '/repo/meta',
      capabilities: {
        features: [
          'workspace_input_history',
          'workspace_input_history_metadata',
        ],
        workspaces: [{ id: 'primary', cwd: '/repo/meta', primary: true }],
      },
      actions: {
        loadInputHistory,
        setInputHistoryPinned,
        deleteInputHistoryEntry,
      },
      client: makeFakeClient(),
    };

    await mount({
      composerScopeKey: '/repo/meta',
      atWorkspaceCwd: '/repo/meta',
    });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));

    // Open search triggers second GET (in-flight).
    act(() => latest!.searchState.openHistorySearch());
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(latest!.searchState.searchItems?.map((m) => m.section)).toEqual([
      'frequent',
      'recent',
    ]);

    // Optimistic pin increments mutationVersion so the stale in-flight GET is ignored.
    act(() => latest!.searchState.toggleHistoryPin!('older', true));
    expect(latest!.searchState.searchItems?.[0]?.section).toBe('pinned');

    await act(async () => {
      resolveStaleGet({
        notModified: false,
        kind: 'prompt',
        entries: ['older', 'newer'],
        items: [
          { text: 'older', count: 3, lastUsedAt: 1000 },
          { text: 'newer', count: 1, lastUsedAt: 2000 },
        ],
        revision: 'r1-stale',
      });
      await Promise.resolve();
    });

    expect(latest!.searchState.searchItems?.[0]?.section).toBe('pinned');
    expect(setInputHistoryPinned).toHaveBeenCalledWith({
      entry: 'older',
      pinned: true,
      workspaceId: undefined,
    });

    act(() => latest!.searchState.deleteHistoryEntry!('newer'));
    await waitFor(() =>
      expect(deleteInputHistoryEntry).toHaveBeenCalledWith({
        entry: 'newer',
        workspaceId: undefined,
      }),
    );
    expect(latest!.searchState.searchMatches).toEqual(['older']);
  });

  it('keeps pin and delete local without calling PATCH/DELETE on legacy daemons lacking workspace_input_history_metadata', async () => {
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: ['first', 'second'],
      revision: 'legacy-1',
    });
    const setInputHistoryPinned = vi.fn();
    const deleteInputHistoryEntry = vi.fn();

    currentWorkspace = {
      workspaceCwd: '/repo/legacy',
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [{ id: 'primary', cwd: '/repo/legacy', primary: true }],
      },
      actions: {
        loadInputHistory,
        setInputHistoryPinned,
        deleteInputHistoryEntry,
      },
      client: makeFakeClient(),
    };

    await mount({
      composerScopeKey: '/repo/legacy',
      atWorkspaceCwd: '/repo/legacy',
    });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));

    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.toggleHistoryPin!('first', true));
    expect(latest!.searchState.searchItems?.[0]).toMatchObject({
      section: 'pinned',
      item: expect.objectContaining({ text: 'first', pinned: true }),
    });
    act(() => latest!.searchState.deleteHistoryEntry!('second'));
    expect(latest!.searchState.searchMatches).toEqual(['first']);

    expect(setInputHistoryPinned).not.toHaveBeenCalled();
    expect(deleteInputHistoryEntry).not.toHaveBeenCalled();
  });

  it('serializes rapid pin and delete mutations so an earlier PATCH cannot overtake DELETE on the daemon', async () => {
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: ['alpha', 'beta'],
      items: [
        { text: 'alpha', count: 2, lastUsedAt: 1000 },
        { text: 'beta', count: 1, lastUsedAt: 2000 },
      ],
      revision: 'r1',
    });
    let resolvePin!: (snapshot: {
      kind: 'prompt';
      entries: string[];
      items: Array<{
        text: string;
        count: number;
        lastUsedAt: number;
        pinned?: boolean;
        pinnedAt?: number;
      }>;
      revision: string;
    }) => void;
    const setInputHistoryPinned = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePin = resolve;
        }),
    );
    const deleteInputHistoryEntry = vi.fn().mockResolvedValue({
      kind: 'prompt',
      entries: ['beta'],
      items: [{ text: 'beta', count: 1, lastUsedAt: 2000 }],
      revision: 'r3',
    });

    currentWorkspace = {
      workspaceCwd: '/repo/serial',
      capabilities: {
        features: [
          'workspace_input_history',
          'workspace_input_history_metadata',
        ],
        workspaces: [{ id: 'primary', cwd: '/repo/serial', primary: true }],
      },
      actions: {
        loadInputHistory,
        setInputHistoryPinned,
        deleteInputHistoryEntry,
      },
      client: makeFakeClient(),
    };

    await mount({
      composerScopeKey: '/repo/serial',
      atWorkspaceCwd: '/repo/serial',
    });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));

    act(() => latest!.searchState.openHistorySearch());
    // User pins `alpha` then immediately deletes `alpha` before PATCH returns.
    act(() => {
      latest!.searchState.toggleHistoryPin!('alpha', true);
      latest!.searchState.deleteHistoryEntry!('alpha');
    });

    // Local UI reflects deletion immediately, and DELETE must wait for the
    // earlier PATCH to finish so network reordering cannot resurrect `alpha`.
    expect(latest!.searchState.searchMatches).toEqual(['beta']);
    expect(setInputHistoryPinned).toHaveBeenCalledTimes(1);
    expect(deleteInputHistoryEntry).toHaveBeenCalledTimes(0);

    await act(async () => {
      resolvePin({
        kind: 'prompt',
        entries: ['alpha', 'beta'],
        items: [
          {
            text: 'alpha',
            count: 2,
            lastUsedAt: 1000,
            pinned: true,
            pinnedAt: 3000,
          },
          { text: 'beta', count: 1, lastUsedAt: 2000 },
        ],
        revision: 'r2',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(deleteInputHistoryEntry).toHaveBeenCalledTimes(1),
    );
    expect(latest!.searchState.searchMatches).toEqual(['beta']);
  });

  it('defers prompt GET syncs while a PATCH/DELETE mutation is in flight so stale server snapshots cannot revert optimistic state', async () => {
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['alpha', 'beta'],
        items: [
          { text: 'alpha', count: 1, lastUsedAt: 1000 },
          { text: 'beta', count: 1, lastUsedAt: 2000 },
        ],
        revision: 'r1',
      })
      .mockResolvedValueOnce({
        // Simulates a racing GET that arrives at the daemon BEFORE the in-flight PATCH lands.
        notModified: false,
        kind: 'prompt',
        entries: ['alpha', 'beta'],
        items: [
          { text: 'alpha', count: 1, lastUsedAt: 1000 },
          { text: 'beta', count: 1, lastUsedAt: 2000 },
        ],
        revision: 'r1-before-patch',
      });
    let resolvePin!: (snapshot: {
      kind: 'prompt';
      entries: string[];
      items: Array<{
        text: string;
        count: number;
        lastUsedAt: number;
        pinned?: boolean;
        pinnedAt?: number;
      }>;
      revision: string;
    }) => void;
    const setInputHistoryPinned = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePin = resolve;
        }),
    );

    currentWorkspace = {
      workspaceCwd: '/repo/defer-get',
      capabilities: {
        features: [
          'workspace_input_history',
          'workspace_input_history_metadata',
        ],
        workspaces: [{ id: 'primary', cwd: '/repo/defer-get', primary: true }],
      },
      actions: {
        loadInputHistory,
        setInputHistoryPinned,
      },
      client: makeFakeClient(),
    };

    await mount({
      composerScopeKey: '/repo/defer-get',
      atWorkspaceCwd: '/repo/defer-get',
    });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));

    act(() => latest!.searchState.openHistorySearch());
    // Wait for the open-panel GET to settle so only the initial mount + open GET ran.
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(2));

    // User pins `alpha` -> PATCH is now in flight; optimistic state shows pinned.
    act(() => latest!.searchState.toggleHistoryPin!('alpha', true));
    expect(latest!.searchState.searchItems?.[0]).toMatchObject({
      section: 'pinned',
      item: expect.objectContaining({ text: 'alpha', pinned: true }),
    });

    // While PATCH is still in flight, a window focus triggers syncRemoteHistory('prompt').
    // That GET must be deferred until PATCH finishes, not allowed to race ahead and revert the pin.
    loadInputHistory.mockResolvedValueOnce({
      notModified: false,
      kind: 'prompt',
      entries: ['alpha', 'beta'],
      items: [
        { text: 'alpha', count: 1, lastUsedAt: 1000 },
        { text: 'beta', count: 1, lastUsedAt: 2000 },
      ],
      revision: 'r1-raced',
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(latest!.searchState.searchItems?.[0]).toMatchObject({
      section: 'pinned',
      item: expect.objectContaining({ text: 'alpha', pinned: true }),
    });

    // Once PATCH completes, the deferred GET runs with the updated ETag.
    loadInputHistory.mockReset().mockResolvedValueOnce({
      notModified: true,
      kind: 'prompt',
    });
    await act(async () => {
      resolvePin({
        kind: 'prompt',
        entries: ['alpha', 'beta'],
        items: [
          {
            text: 'alpha',
            count: 1,
            lastUsedAt: 1000,
            pinned: true,
            pinnedAt: 3000,
          },
          { text: 'beta', count: 1, lastUsedAt: 2000 },
        ],
        revision: 'r2',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));
    expect(loadInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:r2"',
    });
    expect(latest!.searchState.searchItems?.[0]).toMatchObject({
      section: 'pinned',
      item: expect.objectContaining({ text: 'alpha', pinned: true }),
    });
  });

  it('forwards non-primary workspaceId on pin/delete and drains queued mutations after workspace switches without polluting the new workspace', async () => {
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: ['alpha', 'beta'],
      items: [
        { text: 'alpha', count: 1, lastUsedAt: 1000 },
        { text: 'beta', count: 1, lastUsedAt: 2000 },
      ],
      revision: 'wb-1',
    });
    let resolvePin!: (snapshot: {
      kind: 'prompt';
      entries: string[];
      items: Array<{
        text: string;
        count: number;
        lastUsedAt: number;
        pinned?: boolean;
        pinnedAt?: number;
      }>;
      revision: string;
    }) => void;
    const setInputHistoryPinned = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePin = resolve;
        }),
    );
    const deleteInputHistoryEntry = vi.fn().mockResolvedValue({
      kind: 'prompt',
      entries: ['alpha'],
      items: [
        {
          text: 'alpha',
          count: 1,
          lastUsedAt: 1000,
          pinned: true,
          pinnedAt: 3000,
        },
      ],
      revision: 'wb-3',
    });

    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: [
          'workspace_input_history',
          'workspace_input_history_metadata',
          'workspace_qualified_rest_core',
        ],
        workspaces: [
          { id: 'primary', cwd: '/repo/primary', primary: true, trusted: true },
          { id: 'ws-b', cwd: '/repo/b', primary: false, trusted: true },
          { id: 'ws-c', cwd: '/repo/c', primary: false, trusted: true },
        ],
      },
      actions: {
        loadInputHistory,
        setInputHistoryPinned,
        deleteInputHistoryEntry,
      },
      client: makeFakeClient(),
    };

    await mount({
      composerScopeKey: '/repo/b',
      atWorkspaceCwd: '/repo/b',
    });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));

    act(() => latest!.searchState.openHistorySearch());
    // Queue DELETE('beta') behind an unresolved PATCH('alpha', true) on ws-b.
    act(() => {
      latest!.searchState.toggleHistoryPin!('alpha', true);
      latest!.searchState.deleteHistoryEntry!('beta');
    });
    expect(setInputHistoryPinned).toHaveBeenCalledWith({
      entry: 'alpha',
      pinned: true,
      workspaceId: 'ws-b',
    });
    expect(deleteInputHistoryEntry).toHaveBeenCalledTimes(0);

    // Switch to ws-c BEFORE ws-b's PATCH finishes.
    loadInputHistory.mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: ['gamma'],
      items: [{ text: 'gamma', count: 1, lastUsedAt: 4000 }],
      revision: 'wc-1',
    });
    await mount({
      composerScopeKey: '/repo/c',
      atWorkspaceCwd: '/repo/c',
    });

    // Resolve ws-b's PATCH -> queued DELETE for ws-b MUST still dispatch with
    // workspaceId: 'ws-b' and MUST NOT overwrite ws-c's local history.
    await act(async () => {
      resolvePin({
        kind: 'prompt',
        entries: ['alpha', 'beta'],
        items: [
          {
            text: 'alpha',
            count: 1,
            lastUsedAt: 1000,
            pinned: true,
            pinnedAt: 3000,
          },
          { text: 'beta', count: 1, lastUsedAt: 2000 },
        ],
        revision: 'wb-2',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(deleteInputHistoryEntry).toHaveBeenCalledWith({
        entry: 'beta',
        workspaceId: 'ws-b',
      }),
    );
    // ws-c's local history remains untouched by ws-b's responses.
    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual(['gamma']);
  });

  it('refreshes searchItems when openHistorySearch GET resolves in the same microtask before React commits searchMode', async () => {
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['initial'],
        items: [{ text: 'initial', count: 1, lastUsedAt: 1000 }],
        revision: 'fast-1',
      })
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['initial', 'daemon-only-entry'],
        items: [
          { text: 'initial', count: 1, lastUsedAt: 1000 },
          { text: 'daemon-only-entry', count: 1, lastUsedAt: 2000 },
        ],
        revision: 'fast-2',
      });

    currentWorkspace = {
      workspaceCwd: '/repo/fast-open',
      capabilities: {
        features: [
          'workspace_input_history',
          'workspace_input_history_metadata',
        ],
        workspaces: [{ id: 'primary', cwd: '/repo/fast-open', primary: true }],
      },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };

    await mount({
      composerScopeKey: '/repo/fast-open',
      atWorkspaceCwd: '/repo/fast-open',
    });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));

    await act(async () => {
      latest!.searchState.openHistorySearch();
      await Promise.resolve();
    });
    expect(latest!.searchState.searchMatches).toEqual([
      'daemon-only-entry',
      'initial',
    ]);
  });

  it('retries failed metadata writes when subsequent remote reads are 304', async () => {
    const workspaceCwd = '/repo/304-retry';
    const storageKey = getPromptHistoryStorageKey(workspaceCwd);
    const metaKey = `${storageKey}:meta`;
    const revision = 1;
    const loadInputHistory = vi.fn(
      async (): Promise<DaemonInputHistoryResult> => ({
        notModified: false,
        kind: 'prompt',
        entries: ['alpha'],
        revision: `rev${revision}`,
      }),
    );
    const setInputHistoryPinned = vi.fn(async () => ({
      kind: 'prompt' as const,
      entries: ['alpha'],
      revision: 'rev2',
      items: [
        {
          text: 'alpha',
          count: 1,
          lastUsedAt: 100,
          pinned: true,
          pinnedAt: 200,
        },
      ],
    }));
    currentWorkspace = {
      workspaceCwd,
      capabilities: {
        features: [
          'workspace_input_history',
          'workspace_input_history_metadata',
        ],
        workspaces: [{ id: 'retry', cwd: workspaceCwd, primary: true }],
      },
      actions: { loadInputHistory, setInputHistoryPinned },
      client: makeFakeClient(),
    };
    await mount({ atWorkspaceCwd: workspaceCwd });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));

    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(
      function (key, value) {
        if (key === metaKey) throw new Error('quota metadata only');
        return originalSetItem.call(this, key, value);
      },
    );
    act(() => latest!.searchState.toggleHistoryPin!('alpha', true));
    await waitFor(() => expect(setInputHistoryPinned).toHaveBeenCalledTimes(1));
    vi.restoreAllMocks();
    expect(localStorage.getItem(metaKey)).toBeNull();

    loadInputHistory.mockImplementation(
      async (): Promise<DaemonInputHistoryResult> => ({
        notModified: true,
        kind: 'prompt',
      }),
    );
    await act(async () => {
      latest!.searchState.openHistorySearch();
      await Promise.resolve();
    });
    expect(JSON.parse(localStorage.getItem(metaKey)!)).toMatchObject({
      alpha: { pinned: true, pinnedAt: 200 },
    });
  });
});
