// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LocalFilesBrowser,
  type LocalFilesBrowserProps,
} from './LocalFilesBrowser';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(overrides: Partial<LocalFilesBrowserProps> = {}) {
  const props: LocalFilesBrowserProps = {
    rootName: 'project',
    listDirectory: vi.fn(async (path: string) => ({
      entries:
        path === '.'
          ? [
              { name: 'src', path: 'src', kind: 'directory' as const },
              { name: 'README.md', path: 'README.md', kind: 'file' as const },
            ]
          : [{ name: 'app.ts', path: 'src/app.ts', kind: 'file' as const }],
      truncated: false,
    })),
    readFile: vi.fn(async () => ({
      content: 'const answer = 42;',
      totalLines: 1,
      truncated: false,
    })),
    onReferenceFile: vi.fn(),
    onCopyPath: vi.fn(),
    ...overrides,
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<LocalFilesBrowser {...props} />);
  });
  return props;
}

function button(name: string): HTMLButtonElement {
  const element = Array.from(document.body.querySelectorAll('button')).find(
    (candidate) =>
      candidate.textContent?.trim() === name ||
      candidate.getAttribute('aria-label') === name,
  );
  if (!element) throw new Error(`Button not found: ${name}`);
  return element;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

describe('LocalFilesBrowser', () => {
  it('loads the root directory and shows a loading state first', async () => {
    let resolveRoot!: (value: {
      entries: Array<{
        name: string;
        path: string;
        kind: 'file' | 'directory';
      }>;
      truncated: boolean;
    }) => void;
    const listDirectory = vi.fn(
      () =>
        new Promise<{
          entries: Array<{
            name: string;
            path: string;
            kind: 'file' | 'directory';
          }>;
          truncated: boolean;
        }>((resolve) => {
          resolveRoot = resolve;
        }),
    );
    render({ listDirectory });
    expect(document.body.textContent).toContain('Loading…');
    expect(listDirectory).toHaveBeenCalledWith('.');

    await act(async () => {
      resolveRoot({
        entries: [{ name: 'README.md', path: 'README.md', kind: 'file' }],
        truncated: true,
      });
    });
    expect(document.body.textContent).toContain('README.md');
    expect(document.body.textContent).toContain('Some entries are hidden');
  });

  it('expands directories lazily and previews a file', async () => {
    const listDirectory = vi.fn(async (path: string) => ({
      entries:
        path === '.'
          ? [{ name: 'src', path: 'src', kind: 'directory' as const }]
          : [{ name: 'app.ts', path: 'src/app.ts', kind: 'file' as const }],
      truncated: false,
    }));
    const readFile = vi.fn(async () => ({
      content: 'export const app = true;',
      totalLines: 1,
      truncated: false,
    }));
    render({ listDirectory, readFile });
    await flush();
    expect(listDirectory).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('app.ts');

    await act(async () => {
      button('src').click();
    });
    await flush();
    expect(listDirectory).toHaveBeenLastCalledWith('src');
    expect(document.body.textContent).toContain('app.ts');

    await act(async () => {
      button('app.ts').click();
    });
    await flush();
    expect(readFile).toHaveBeenCalledWith('src/app.ts');
    expect(document.body.textContent).toContain('export const app = true;');
  });

  it('references and copies the selected file path', async () => {
    const onReferenceFile = vi.fn();
    const onCopyPath = vi.fn();
    render({ onReferenceFile, onCopyPath });
    await flush();
    await act(async () => {
      button('README.md').click();
    });
    await flush();

    const actionButtons = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((candidate) =>
      ['Copy path', 'Reference'].some((label) =>
        candidate.textContent?.includes(label),
      ),
    );
    expect(actionButtons).toHaveLength(2);
    await act(async () => {
      actionButtons[0]!.click();
      actionButtons[1]!.click();
    });
    expect(onCopyPath).toHaveBeenCalledWith('README.md');
    expect(onReferenceFile).toHaveBeenCalledWith('README.md');
  });

  it('renders directory errors and allows retrying', async () => {
    const listDirectory = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [{ name: 'src', path: 'src', kind: 'directory' as const }],
        truncated: false,
      })
      .mockRejectedValueOnce(new Error('Directory unavailable'))
      .mockResolvedValueOnce({
        entries: [
          { name: 'app.ts', path: 'src/app.ts', kind: 'file' as const },
        ],
        truncated: false,
      });
    render({ listDirectory });
    await flush();
    await act(async () => {
      button('src').click();
    });
    await flush();
    expect(document.body.textContent).toContain('Directory unavailable');

    await act(async () => {
      button('Retry src').click();
    });
    await flush();
    expect(document.body.textContent).toContain('app.ts');
  });

  it('ignores stale directory listings when the same path reloads', async () => {
    let resolveFirst!: (value: {
      entries: Array<{
        name: string;
        path: string;
        kind: 'file' | 'directory';
      }>;
      truncated: boolean;
    }) => void;
    const firstListDirectory = vi.fn(
      () =>
        new Promise<{
          entries: Array<{
            name: string;
            path: string;
            kind: 'file' | 'directory';
          }>;
          truncated: boolean;
        }>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const props = render({ listDirectory: firstListDirectory });
    const secondListDirectory = vi.fn(async () => ({
      entries: [{ name: 'fresh.ts', path: 'fresh.ts', kind: 'file' as const }],
      truncated: false,
    }));
    act(() => {
      root!.render(
        <LocalFilesBrowser {...props} listDirectory={secondListDirectory} />,
      );
    });
    await flush();
    expect(document.body.textContent).toContain('fresh.ts');

    await act(async () => {
      resolveFirst({
        entries: [{ name: 'stale.ts', path: 'stale.ts', kind: 'file' }],
        truncated: false,
      });
    });
    await flush();
    expect(document.body.textContent).toContain('fresh.ts');
    expect(document.body.textContent).not.toContain('stale.ts');
  });

  it('ignores stale directory errors when the same path reloads', async () => {
    let rejectFirst!: (error: Error) => void;
    const firstListDirectory = vi.fn(
      () =>
        new Promise<{
          entries: Array<{
            name: string;
            path: string;
            kind: 'file' | 'directory';
          }>;
          truncated: boolean;
        }>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    const props = render({ listDirectory: firstListDirectory });
    const secondListDirectory = vi.fn(async () => ({
      entries: [{ name: 'fresh.ts', path: 'fresh.ts', kind: 'file' as const }],
      truncated: false,
    }));
    act(() => {
      root!.render(
        <LocalFilesBrowser {...props} listDirectory={secondListDirectory} />,
      );
    });
    await flush();
    expect(document.body.textContent).toContain('fresh.ts');

    await act(async () => {
      rejectFirst(new Error('stale failure'));
    });
    await flush();
    expect(document.body.textContent).toContain('fresh.ts');
    expect(document.body.textContent).not.toContain('Unable to load');
  });

  it.each(['success', 'failure'])('ignores stale %s', async (outcome) => {
    let rejectFirst!: (error: Error) => void;
    let resolveFirst!: (value: {
      content: string;
      totalLines: number;
      truncated: boolean;
    }) => void;
    const listDirectory = vi.fn(async () => ({
      entries: [
        { name: 'slow.ts', path: 'slow.ts', kind: 'file' as const },
        { name: 'fast.ts', path: 'fast.ts', kind: 'file' as const },
      ],
      truncated: false,
    }));
    const readFile = vi.fn((path: string) => {
      if (path === 'slow.ts') {
        return new Promise<{
          content: string;
          totalLines: number;
          truncated: boolean;
        }>((resolve, reject) => {
          resolveFirst = resolve;
          rejectFirst = reject;
        });
      }
      return Promise.resolve({
        content: 'fast content',
        totalLines: 1,
        truncated: false,
      });
    });
    render({ listDirectory, readFile });
    await flush();

    await act(async () => {
      button('slow.ts').click();
    });
    await act(async () => {
      button('fast.ts').click();
    });
    await flush();
    expect(document.body.textContent).toContain('fast content');

    await act(async () => {
      if (outcome === 'failure') {
        rejectFirst(new Error('stale failure'));
      } else {
        resolveFirst({
          content: 'stale slow content',
          totalLines: 1,
          truncated: false,
        });
      }
    });
    await flush();
    expect(document.body.textContent).toContain('fast content');
    expect(document.body.textContent).not.toContain('stale slow content');
    expect(document.body.textContent).not.toContain('stale failure');
  });

  it('disables reference on preview errors and hides reference when omitted', async () => {
    const onReferenceFile = vi.fn();
    render({
      readFile: vi.fn(async () => {
        throw new Error('Binary files are not supported.');
      }),
      onReferenceFile,
    });
    await flush();
    await act(async () => {
      button('README.md').click();
    });
    await flush();
    const refButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((candidate) => candidate.textContent?.includes('Reference'));
    expect(refButton?.disabled).toBe(true);

    act(() => root!.unmount());
    container?.remove();
    root = undefined;
    container = undefined;

    render({ onReferenceFile: undefined });
    await flush();
    await act(async () => {
      button('README.md').click();
    });
    await flush();
    const hiddenRef = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((candidate) => candidate.textContent?.includes('Reference'));
    expect(hiddenRef).toBeUndefined();
  });
});
