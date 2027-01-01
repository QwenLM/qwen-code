// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  DaemonArtifactLibrarySessionEnvelope,
  DaemonSessionArtifact,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  WORKSPACE_ARTIFACT_LIBRARY_FEATURE,
  WORKSPACE_ARTIFACT_LIBRARY_STREAM_FEATURE,
  type WorkspaceArtifactLibraryReader,
} from '../../hooks/useWorkspaceArtifactLibrary';
import { WorkspaceArtifactLibraryPage } from './WorkspaceArtifactLibraryPage';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({}),
  useWorkspaceActions: () => ({}),
  useConnection: () => ({}),
}));
vi.mock('./useArtifactWorkspaceTarget', () => ({
  useArtifactWorkspaceTarget: () => undefined,
}));

const createdAt = '2026-11-01T00:00:00Z';
function file(
  id: string,
  overrides: Partial<DaemonSessionArtifact> = {},
): DaemonSessionArtifact {
  return {
    id,
    title: id,
    kind: 'file',
    storage: 'workspace',
    workspacePath: id,
    status: 'available',
    source: 'tool',
    retention: 'restorable',
    clientRetained: false,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}
function session(
  sessionId: string,
  artifacts: DaemonSessionArtifact[],
  archiveState: 'active' | 'archived' = 'active',
  displayName = 'Report',
): DaemonArtifactLibrarySessionEnvelope {
  return {
    v: 1,
    sessionId,
    generatedAt: createdAt,
    limits: { maxArtifacts: 100 },
    session: {
      displayName,
      createdAt,
      archiveState,
      sourceType: 'web',
    },
    artifacts,
  };
}
const sessions = [
  session('first', [
    file('10.md', { sizeBytes: 0 }),
    file('2.XLSX', { kind: 'document', sizeBytes: 12 }),
    file('unknown.bin', { kind: 'future' }),
  ]),
  session(
    'second',
    [
      file('clip', { mimeType: 'Audio/MPEG; codecs=mp3' }),
      file('photo.png', { sizeBytes: 90 }),
      file('snapshot', {
        metadata: { artifactType: 'web_preview_snapshot' },
        updatedAt: '2026-12-01T00:00:00Z',
      }),
    ],
    'archived',
  ),
];
const reader: WorkspaceArtifactLibraryReader = {
  artifactLibrary: vi.fn().mockResolvedValue({ v: 1, sessions, errors: [] }),
  artifactLibraryStream: vi.fn(),
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root.unmount());
});
async function render(
  cwd = '/a',
  step = 50,
  stream?: WorkspaceArtifactLibraryReader,
  language: WebShellLanguage = 'en',
  useStream = Boolean(stream),
) {
  await act(async () =>
    root.render(
      <I18nProvider language={language}>
        <WorkspaceArtifactLibraryPage
          workspaceCwd={cwd}
          reader={stream ?? reader}
          features={
            useStream
              ? [
                  WORKSPACE_ARTIFACT_LIBRARY_FEATURE,
                  WORKSPACE_ARTIFACT_LIBRARY_STREAM_FEATURE,
                ]
              : [WORKSPACE_ARTIFACT_LIBRARY_FEATURE]
          }
          renderLimitStep={step}
          onOpenSession={vi.fn()}
          onJumpToSessionArtifact={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
}
function ids() {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-artifact-id]'),
    (row) => row.dataset.artifactId,
  );
}
function rowIconClass(id: string): string {
  return (
    container
      .querySelector(`[data-artifact-id="${id}"] svg`)
      ?.getAttribute('class') ?? ''
  );
}
async function pick(label: string, value: string) {
  const select = container.querySelector<HTMLSelectElement>(
    `select[aria-label="${label}"]`,
  )!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(select.value).toBe(value);
}
it('classifies descriptors into six groups without refetching', async () => {
  await render();
  expect(
    container.querySelector(
      '[data-testid="workspace-artifact-library-status"] [aria-live="off"]',
    )?.textContent,
  ).toContain('Results');
  for (const [type, id] of Object.entries({
    web: 'snapshot',
    document: '10.md',
    image: 'photo.png',
    table: '2.XLSX',
    media: 'clip',
    other: 'unknown.bin',
  })) {
    await pick('Artifact type', type);
    expect(ids()).toEqual([id]);
    if (id === 'clip') {
      expect(
        container.querySelector(
          '[data-artifact-id="clip"] [data-file-type-icon]',
        ),
      ).toBeNull();
    }
  }
  expect(reader.artifactLibrary).toHaveBeenCalledTimes(1);
});
it('classifies icon-aligned extensions, links, Office MIME types and workspace paths with # or ?', async () => {
  const extendedReader: WorkspaceArtifactLibraryReader = {
    artifactLibrary: vi.fn().mockResolvedValue({
      v: 1,
      sessions: [
        session('s1', [
          file('external-link', {
            kind: 'link',
            workspacePath: undefined,
            url: 'https://example.com/app',
          }),
          file('tld-md-link', {
            kind: 'link',
            workspacePath: undefined,
            url: 'https://example.md?tab=1',
          }),
          file('tld-mov-link', {
            kind: 'link',
            workspacePath: undefined,
            url: 'https://promo.mov',
          }),
          file('protocol-relative-tld', {
            kind: 'link',
            workspacePath: undefined,
            url: '//example.md?tab=1',
          }),
          file('mailto-link', {
            kind: 'link',
            workspacePath: undefined,
            url: 'mailto:user@example.md',
          }),
          file('query-docx-link', {
            kind: 'link',
            workspacePath: undefined,
            url: 'https://example.com/view?file=spec.docx',
          }),
          file('signed-pdf-link', {
            kind: 'link',
            workspacePath: '   ',
            url: ' https://example.com/report.pdf?token=abc ',
            title: 'Quarterly report',
          }),
          file('query-only-url', {
            kind: 'file',
            workspacePath: undefined,
            url: '?download=1',
            title: 'report.pdf',
          }),
          file('html-by-mime', {
            workspacePath: 'landing',
            mimeType: 'text/html; charset=utf-8',
          }),
          file('notebook-file', {
            workspacePath: 'analysis.ipynb',
            mimeType: 'application/x-ipynb+json',
          }),
          file('ts-source', {
            workspacePath: 'src/app.ts',
            mimeType: 'video/mp2t',
          }),
          file('mts-source', {
            workspacePath: 'src/mod.mts',
            mimeType: 'video/mp2t',
          }),
          file('cts-source', {
            workspacePath: 'src/app.cts',
            mimeType: 'video/mp2t',
          }),
          file('tsx-source', {
            workspacePath: 'src/app.tsx',
            mimeType: 'video/mp2t',
          }),
          file('mpeg-ts-video', {
            kind: 'video',
            workspacePath: 'stream.ts',
            mimeType: 'video/mp2t',
          }),
          file('index.html', { kind: 'html' }),
          file('heic-photo', {
            workspacePath: 'images/IMG_0001.heic',
          }),
          file('scan.tiff'),
          file('report.pdf#final.svg'),
          file('voice.flac'),
          file('holiday.m4v'),
          file('voice.opus'),
          file('demo.mkv'),
          file('run.log'),
          file('memo.rtf'),
          file('Q3#final.pdf'),
          file('managed-hash-pdf', {
            workspacePath: undefined,
            title: 'PR #123 report.pdf',
          }),
          file('notes?draft.txt'),
          file('report.pdf#draft'),
          file('managed-hash-other', {
            workspacePath: undefined,
            title: 'report.pdf#draft',
          }),
          file('macro-sheet', {
            workspacePath: 'macro-sheet',
            mimeType: 'application/vnd.ms-excel.sheet.macroEnabled.12',
          }),
          file('docx-by-mime', {
            workspacePath: 'report.v2',
            mimeType:
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          }),
        ]),
      ],
      errors: [],
    }),
    artifactLibraryStream: vi.fn(),
  };
  await render('/extended', 50, extendedReader, 'en', false);
  const titleInput = container.querySelector<HTMLInputElement>(
    '[data-testid="workspace-artifact-library-filter"]',
  )!;
  const setTitleFilter = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(titleInput, value);
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  await setTitleFilter('external-link');
  expect(ids()).toEqual(['external-link']);
  await setTitleFilter('');
  await pick('Artifact type', 'web');
  expect(ids().sort()).toEqual([
    'external-link',
    'html-by-mime',
    'index.html',
    'mailto-link',
    'protocol-relative-tld',
    'query-docx-link',
    'tld-md-link',
    'tld-mov-link',
  ]);
  expect(
    container
      .querySelector(
        '[data-artifact-id="query-docx-link"] [data-file-type-icon]',
      )
      ?.getAttribute('data-file-type-icon'),
  ).toBe('file');
  expect(
    container
      .querySelector('[data-artifact-id="tld-md-link"] [data-file-type-icon]')
      ?.getAttribute('data-file-type-icon'),
  ).toBe('file');
  await pick('Artifact type', 'image');
  expect(ids().sort()).toEqual([
    'heic-photo',
    'report.pdf#final.svg',
    'scan.tiff',
  ]);
  expect(rowIconClass('heic-photo')).toContain('lucide-file-image');
  await pick('Artifact type', 'media');
  expect(ids().sort()).toEqual([
    'demo.mkv',
    'holiday.m4v',
    'mpeg-ts-video',
    'voice.flac',
    'voice.opus',
  ]);
  expect(rowIconClass('holiday.m4v')).toContain('lucide-file-play');
  expect(rowIconClass('voice.opus')).toContain('lucide-file-headphone');
  expect(
    container
      .querySelector('[data-artifact-id="mpeg-ts-video"] [data-file-type-icon]')
      ?.getAttribute('data-file-type-icon'),
  ).toBe('video');
  await pick('Artifact type', 'document');
  expect(ids().sort()).toEqual([
    'Q3#final.pdf',
    'docx-by-mime',
    'managed-hash-pdf',
    'memo.rtf',
    'notebook-file',
    'notes?draft.txt',
    'query-only-url',
    'run.log',
    'signed-pdf-link',
  ]);
  expect(
    container
      .querySelector(
        '[data-artifact-id="signed-pdf-link"] [data-file-type-icon]',
      )
      ?.getAttribute('data-file-type-icon'),
  ).toBe('pdf');
  expect(
    container
      .querySelector(
        '[data-artifact-id="managed-hash-pdf"] [data-file-type-icon]',
      )
      ?.getAttribute('data-file-type-icon'),
  ).toBe('pdf');
  expect(
    container
      .querySelector(
        '[data-artifact-id="query-only-url"] [data-file-type-icon]',
      )
      ?.getAttribute('data-file-type-icon'),
  ).toBe('pdf');
  await pick('Artifact type', 'table');
  expect(ids()).toEqual(['macro-sheet']);
  await pick('Artifact type', 'other');
  expect(ids().sort()).toEqual([
    'cts-source',
    'managed-hash-other',
    'mts-source',
    'report.pdf#draft',
    'ts-source',
    'tsx-source',
  ]);
  for (const id of ['ts-source', 'mts-source', 'cts-source', 'tsx-source']) {
    expect(rowIconClass(id)).toContain('lucide-file-code-corner');
    expect(
      container
        .querySelector(`[data-artifact-id="${id}"] [data-file-type-icon]`)
        ?.getAttribute('data-file-type-icon'),
    ).not.toBe('video');
  }
});
it('intersects same-name session IDs, archive state, type and search and resets on workspace change', async () => {
  await render();
  const expectedSources = ['All sessions', 'Report · second', 'Report · first'];
  const readSources = () =>
    Array.from(
      container.querySelectorAll('select[aria-label="Source session"] option'),
      (option) => option.textContent,
    );
  expect(readSources()).toEqual(expectedSources);
  const longSessionLink = container.querySelector<HTMLButtonElement>(
    '[data-testid="workspace-artifact-library-session-link"]',
  )!;
  expect(longSessionLink.title).toBe('Open session: Report · second');
  await pick('Source session', 'second');
  expect(readSources()).toEqual(expectedSources);
  expect(ids()).toEqual(['snapshot', 'clip', 'photo.png']);
  await pick('Session status', 'active');
  expect(readSources()).toEqual(expectedSources);
  expect(ids()).toEqual([]);
  expect(container.textContent).toContain('No artifacts match');
  await pick('Session status', 'archived');
  await pick('Artifact type', 'image');
  await pick('Sort by', 'size');
  expect(ids()).toEqual(['photo.png']);
  const input = container.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set?.call(input, 'clip');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.textContent).toContain('Results 0/6');
  await pick('Source session', '');
  await pick('Session status', '');
  await pick('Artifact type', '');
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set?.call(input, 'first');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(ids().sort()).toEqual(['10.md', '2.XLSX', 'unknown.bin']);
  await render('/b');
  expect(
    Array.from(container.querySelectorAll('select'), (s) => s.value),
  ).toEqual(['', '', '', 'time']);
  expect(ids()).toHaveLength(6);
});
it('hides filter selects on empty and failed libraries', async () => {
  const emptyReader: WorkspaceArtifactLibraryReader = {
    artifactLibrary: vi
      .fn()
      .mockResolvedValue({ v: 1, sessions: [], errors: [] }),
    artifactLibraryStream: vi.fn(),
  };
  await render('/empty', 50, emptyReader, 'en', false);
  expect(container.querySelectorAll('select')).toHaveLength(0);
  expect(
    container.querySelector('[data-testid="workspace-artifact-library-empty"]'),
  ).not.toBeNull();

  const failedReader: WorkspaceArtifactLibraryReader = {
    artifactLibrary: vi.fn().mockRejectedValue(new Error('network down')),
    artifactLibraryStream: vi.fn(),
  };
  await render('/failed', 50, failedReader, 'en', false);
  expect(container.querySelectorAll('select')).toHaveLength(0);
  expect(
    container.querySelector(
      '[data-testid="workspace-artifact-library-request-error"]',
    ),
  ).not.toBeNull();
});
it('distinguishes shared ID prefixes and recognizes an extensionless slide deck', async () => {
  await render('/a', 50, {
    artifactLibrary: vi.fn(),
    async *artifactLibraryStream(): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent> {
      yield {
        type: 'session',
        ...session('abcdefgh-1', [
          file('slides', {
            mimeType:
              'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          }),
        ]),
      };
      yield {
        type: 'session',
        ...session('abcdefgh-2', [file('video', { kind: 'video' })]),
      };
      yield {
        type: 'complete',
        v: 1,
        total: 2,
        succeeded: 2,
        failed: 0,
        skipped: 0,
      };
    },
  });
  await pick('Artifact type', 'document');
  expect(ids()).toEqual(['slides']);
  expect(container.textContent).toContain('Report · abcdefgh-1');
  expect(container.textContent).toContain('Report · abcdefgh-2');
});

it('sorts before slicing, keeps ties in time order, puts unknown sizes below zero and follows UI locale', async () => {
  await render('/a', 3);
  expect(container.textContent).toContain('Results 6/6');
  const initial = ids();
  expect(initial[0]).toBe('snapshot');
  await pick('Sort by', 'name');
  expect(ids()).toEqual(['2.XLSX', '10.md', 'clip']);
  await pick('Sort by', 'size');
  expect(ids()).toEqual(['photo.png', '2.XLSX', '10.md']);
  await pick('Sort by', 'time');
  expect(ids()).toEqual(initial);

  const tieAndLocaleReader: WorkspaceArtifactLibraryReader = {
    artifactLibrary: vi.fn().mockResolvedValue({
      v: 1,
      sessions: [
        session('ties', [
          file('z-newer-tie', {
            title: 'Same.md',
            workspacePath: undefined,
            sizeBytes: 100,
            updatedAt: '2026-12-03T00:00:00Z',
          }),
          file('a-older-tie', {
            title: 'same.md',
            workspacePath: undefined,
            sizeBytes: 100,
            updatedAt: '2026-12-01T00:00:00Z',
          }),
          file('z-cyrillic', {
            title: 'Яблоко.txt',
            workspacePath: undefined,
            sizeBytes: 50,
            updatedAt: '2026-12-02T00:00:00Z',
          }),
          file('a-latin', {
            title: 'apple.txt',
            workspacePath: undefined,
            sizeBytes: 50,
            updatedAt: '2026-11-30T00:00:00Z',
          }),
        ]),
      ],
      errors: [],
    }),
    artifactLibraryStream: vi.fn(),
  };
  await render('/locale', 50, tieAndLocaleReader, 'ru', false);
  await pick('Сортировка', 'name');
  expect(ids()).toEqual([
    'z-cyrillic',
    'a-latin',
    'z-newer-tie',
    'a-older-tie',
  ]);
  await pick('Сортировка', 'size');
  expect(ids()).toEqual([
    'z-newer-tie',
    'a-older-tie',
    'z-cyrillic',
    'a-latin',
  ]);
});
it('keeps the selected session label stable across a refresh scan and partial batches', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let scan = 0;
  const refreshReader: WorkspaceArtifactLibraryReader = {
    artifactLibrary: vi.fn(),
    async *artifactLibraryStream(): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent> {
      scan += 1;
      yield { type: 'start', v: 1, total: 2 };
      if (scan === 1) {
        yield { type: 'session', ...sessions[0] };
        yield { type: 'session', ...sessions[1] };
        yield {
          type: 'complete',
          v: 1,
          total: 2,
          succeeded: 2,
          failed: 0,
          skipped: 0,
        };
        return;
      }
      yield { type: 'session', ...sessions[0] };
      await gate;
      yield { type: 'session', ...sessions[1] };
      yield {
        type: 'complete',
        v: 1,
        total: 2,
        succeeded: 2,
        failed: 0,
        skipped: 0,
      };
    },
  };
  await render('/refresh-scan', 50, refreshReader, 'en', true);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const sourceSelect = () =>
    container.querySelector<HTMLSelectElement>(
      'select[aria-label="Source session"]',
    )!;
  await pick('Source session', 'second');
  expect(sourceSelect().selectedOptions[0]?.textContent).toBe(
    'Report · second',
  );

  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(
        '[data-testid="workspace-artifact-library-refresh"]',
      )!
      .click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(sourceSelect().selectedOptions[0]?.textContent).toBe(
    'Report · second',
  );

  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(ids()).toEqual(['snapshot', 'clip', 'photo.png']);
  expect(sourceSelect().selectedOptions[0]?.textContent).toBe(
    'Report · second',
  );
});
it('keeps a filter through streamed batches without declaring no matches prematurely', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await render('/a', 50, {
    artifactLibrary: vi.fn(),
    async *artifactLibraryStream(): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent> {
      yield { type: 'start', v: 1, total: 2 };
      yield { type: 'session', ...sessions[0] };
      await gate;
      yield { type: 'session', ...sessions[1] };
    },
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await pick('Artifact type', 'image');
  expect(container.textContent).toContain('Results 0/3');
  expect(container.textContent).not.toContain('No artifacts match');
  await act(async () => release());
  expect(ids()).toEqual(['photo.png']);
  expect(container.textContent).toContain('Results 1/6');
  expect(container.textContent).toContain('showing partial results');
});
