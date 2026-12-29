// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  DaemonArtifactLibrarySessionEnvelope,
  DaemonSessionArtifact,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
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
): DaemonArtifactLibrarySessionEnvelope {
  return {
    v: 1,
    sessionId,
    generatedAt: createdAt,
    limits: { maxArtifacts: 100 },
    session: {
      displayName: 'Report',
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
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WorkspaceArtifactLibraryPage
          workspaceCwd={cwd}
          reader={stream ?? reader}
          features={
            stream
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
  }
  expect(reader.artifactLibrary).toHaveBeenCalledTimes(1);
});
it('intersects same-name session IDs, archive state, type and search and resets on workspace change', async () => {
  await render();
  const sources = container.querySelectorAll(
    'select[aria-label="Source session"] option',
  );
  expect(Array.from(sources, (option) => option.textContent)).toEqual([
    'All sessions',
    'Report · second',
    'Report · first',
  ]);
  await pick('Source session', 'second');
  expect(ids()).toEqual(['snapshot', 'clip', 'photo.png']);
  await pick('Session status', 'active');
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
  await render('/b');
  expect(
    Array.from(container.querySelectorAll('select'), (s) => s.value),
  ).toEqual(['', '', '', 'time']);
  expect(ids()).toHaveLength(6);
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

it('sorts before slicing, keeps ties in time order and puts unknown sizes below zero', async () => {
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
