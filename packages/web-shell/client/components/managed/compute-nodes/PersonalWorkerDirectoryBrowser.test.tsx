// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { PersonalWorkerDirectoryBrowser } from './PersonalWorkerDirectoryBrowser';
import { setInputValue } from './personal-worker-test-fixtures';
import type { WorkerGatewayNode } from './worker-gateway-client';

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function makeNode(
  overrides: Partial<WorkerGatewayNode> = {},
): WorkerGatewayNode {
  return {
    nodeId: 'pwn_1',
    displayName: 'mac',
    status: 'ACTIVE',
    onlineState: 'ONLINE',
    online: true,
    tokenGeneration: 1,
    protocolVersion: 1,
    clientVersion: '0.32.0',
    platform: 'darwin',
    capabilities: ['files/list-dir/1'],
    allowedRoots: ['/Users/alice/Work'],
    lastHeartbeatAt: 1,
    revokedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('PersonalWorkerDirectoryBrowser remount breadcrumbs', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('restores ancestor breadcrumbs and Up navigation when mounted at a nested path', async () => {
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    const onPathChange = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode()}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path="/Users/alice/Work/sub/deep"
            onPathChange={onPathChange}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();

    expect(listDirectory).toHaveBeenCalledWith(
      'pwn_1',
      '/Users/alice/Work/sub/deep',
      expect.any(AbortSignal),
    );
    const navButtons = [...container.querySelectorAll('nav button')].map((b) =>
      b.textContent?.trim(),
    );
    expect(navButtons).toEqual(['Work', 'sub', 'deep']);
    expect(container.querySelector('nav button')?.getAttribute('title')).toBe(
      '/Users/alice/Work',
    );
    expect(container.textContent).not.toContain('Allowed roots');

    const upButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Up',
    );
    expect(upButton).toBeDefined();
    listDirectory.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => {
      upButton!.click();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(listDirectory).toHaveBeenLastCalledWith(
      'pwn_1',
      '/Users/alice/Work/sub',
      expect.any(AbortSignal),
    );
    expect(onPathChange).toHaveBeenCalledWith('/Users/alice/Work/sub');
  });

  it('matches Windows drive roots case-insensitively when initial path casing differs', async () => {
    const node = { ...makeNode(), allowedRoots: ['C:\\Users\\Alice\\Work'] };
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={node}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path={'c:\\users\\alice\\work\\sub'}
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();

    const navButtons = [...container.querySelectorAll('nav button')].map((b) =>
      b.textContent?.trim(),
    );
    expect(navButtons).toEqual(['Work', 'sub']);
    expect(container.querySelector('nav button')?.getAttribute('title')).toBe(
      'C:\\Users\\Alice\\Work',
    );
    expect(
      [...container.querySelectorAll('button')].some(
        (b) => b.textContent?.trim() === 'Up',
      ),
    ).toBe(true);
    expect(container.textContent).not.toContain('Allowed roots');
  });

  it('omits the shortcut when the single root is the filesystem root', async () => {
    const node = { ...makeNode(), allowedRoots: ['/'] };
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={node}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path="/tmp/work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(container.textContent).not.toContain('Allowed roots');
  });

  it('keeps the single allowed-root shortcut visible for a manually typed path outside the root', async () => {
    const node = makeNode();
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    function Harness() {
      const [path, setPath] = useState('/Users/alice/Work');
      return (
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={node}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path={path}
            onPathChange={setPath}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>
      );
    }
    await act(async () => {
      root.render(<Harness />);
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();

    // At the root itself the breadcrumb already provides navigation back.
    expect(container.textContent).not.toContain('Allowed roots');

    const input = () =>
      container.querySelector<HTMLInputElement>(
        '#managed-personal-worker-path',
      )!;
    await act(async () => {
      setInputValue(input(), '/etc/secret');
    });
    expect(container.textContent).toContain('Allowed roots');
    expect(
      [...container.querySelectorAll('button')].some(
        (b) => b.textContent?.trim() === '/Users/alice/Work',
      ),
    ).toBe(true);

    await act(async () => {
      setInputValue(input(), '/Users/alice/Work/sub');
    });
    expect(container.textContent).not.toContain('Allowed roots');
  });

  it('keeps the single allowed-root shortcut reachable when the first listing fails', async () => {
    const listDirectory = vi.fn().mockRejectedValue(new Error('gateway down'));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode()}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path="/Users/alice/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();

    expect(container.textContent).toContain('Allowed roots');
    expect(
      [...container.querySelectorAll('button')].some(
        (b) => b.textContent?.trim() === '/Users/alice/Work',
      ),
    ).toBe(true);
    const rootButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '/Users/alice/Work',
    )!;
    await act(async () => {
      rootButton.click();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(listDirectory).toHaveBeenCalledTimes(2);
  });

  it('keeps the single allowed-root shortcut available after a child listing fails', async () => {
    const listDirectory = vi.fn(async (_id: string, p: string) => {
      if (p === '/Users/alice/Work') {
        return {
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: p,
          directories: [
            { name: 'child', canonicalPath: '/Users/alice/Work/child' },
          ],
          truncated: false,
        };
      }
      throw new Error('gateway down');
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode()}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path="/Users/alice/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(container.textContent).not.toContain('Allowed roots');

    const childButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'child',
    )!;
    await act(async () => {
      childButton.click();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(container.textContent).toContain('Allowed roots');
  });

  it('renders the probe result before the directory tree so failures stay visible', async () => {
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [{ name: 'child', canonicalPath: `${p}/child` }],
      truncated: false,
    }));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode()}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path="/Users/alice/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            probeError="This path is outside the worker’s allowed roots."
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();

    const result = container.querySelector(
      '[data-testid="remote-directory-probe-result"]',
    )!;
    const tree = container.querySelector(
      '[data-testid="remote-directory-tree"]',
    )!;
    expect(result).not.toBeNull();
    expect(
      result.compareDocumentPosition(tree) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('keeps a probe failure when the current breadcrumb is clicked again', async () => {
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    const onProbeErrorChange = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode()}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path="/Users/alice/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            probeError="This path is outside the worker’s allowed roots."
            onProbeErrorChange={onProbeErrorChange}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(onProbeErrorChange).not.toHaveBeenCalled();

    const currentCrumb =
      container.querySelector<HTMLButtonElement>('nav button')!;
    await act(async () => {
      currentCrumb.click();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(onProbeErrorChange).not.toHaveBeenCalled();
  });

  it('clears browsing when switching to a node without directory browsing during a probe', async () => {
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    const probeDirectory = vi.fn(() => new Promise<never>(() => {}));
    const onBrowsingChange = vi.fn();
    const renderNode = async (node: WorkerGatewayNode) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <PersonalWorkerDirectoryBrowser
              node={node}
              client={{ listDirectory, probeDirectory }}
              path="/Users/alice/Work"
              onPathChange={() => {}}
              isolationClass="session"
              onIsolationClassChange={() => {}}
              onProbeErrorChange={vi.fn()}
              onBrowsingChange={onBrowsingChange}
            />
          </I18nProvider>,
        );
        await new Promise((r) => setTimeout(r, 10));
      });
    };

    await renderNode(makeNode());
    const probeButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Probe directory',
    )!;
    await act(async () => {
      probeButton.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(onBrowsingChange).toHaveBeenLastCalledWith(true);

    await renderNode(
      makeNode({
        nodeId: 'pwn_no_browse',
        displayName: 'no-browse',
        capabilities: ['files/1'],
        allowedRoots: ['/srv/other'],
      }),
    );
    expect(onBrowsingChange).toHaveBeenLastCalledWith(false);
  });

  it('keeps a failed probe when a stale child entry matches the selected path', async () => {
    const startDir = '/Users/alice/Work';
    const child = `${startDir}/app-repo`;
    const listDirectory = vi.fn(async (_id: string, p: string) => {
      if (p === startDir) {
        return {
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: p,
          directories: [{ name: 'app-repo', canonicalPath: child }],
          truncated: false,
        };
      }
      return {
        exists: false,
        isDirectory: false,
        allowed: false,
        reason: 'path_not_found',
      };
    });
    const onProbeErrorChange = vi.fn();
    const client = { listDirectory, probeDirectory: vi.fn() };
    function Harness() {
      const [path, setPath] = useState(startDir);
      return (
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode()}
            client={client}
            path={path}
            onPathChange={setPath}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            probeError="This directory is not available."
            onProbeErrorChange={onProbeErrorChange}
          />
        </I18nProvider>
      );
    }
    await act(async () => {
      root.render(<Harness />);
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();

    const input = container.querySelector<HTMLInputElement>(
      '#managed-personal-worker-path',
    )!;
    await act(async () => {
      setInputValue(input, child);
    });
    onProbeErrorChange.mockClear();

    const childButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'app-repo',
    )!;
    await act(async () => {
      childButton.click();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(onProbeErrorChange).not.toHaveBeenCalled();
  });

  it('reloads the tree when Up targets the manually edited parent path', async () => {
    const startDir = '/Users/alice/Work';
    const child = `${startDir}/app-repo`;
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories:
        p === startDir ? [{ name: 'app-repo', canonicalPath: child }] : [],
      truncated: false,
    }));
    const client = { listDirectory, probeDirectory: vi.fn() };
    function Harness() {
      const [path, setPath] = useState(startDir);
      return (
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode()}
            client={client}
            path={path}
            onPathChange={setPath}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>
      );
    }
    await act(async () => {
      root.render(<Harness />);
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const childButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'app-repo',
    )!;
    await act(async () => {
      childButton.click();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });

    const input = container.querySelector<HTMLInputElement>(
      '#managed-personal-worker-path',
    )!;
    await act(async () => {
      setInputValue(input, startDir);
    });
    listDirectory.mockClear();
    const rootCrumb = container.querySelector<HTMLButtonElement>('nav button')!;
    await act(async () => {
      rootCrumb.click();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(listDirectory).toHaveBeenCalledWith(
      'pwn_1',
      startDir,
      expect.anything(),
    );
  });

  it('treats a bare Windows drive root as containing its paths', async () => {
    const driveRoot = 'C:\\';
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode({ allowedRoots: ['C:\\'] })}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path={driveRoot}
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(container.textContent).not.toContain('Allowed roots');
  });

  it('retries the current root after a listing failure without clearing a probe failure', async () => {
    const listDirectory = vi.fn(async (_id: string, p: string) => {
      if (p !== '/Users/alice/Work') throw new Error('gateway down');
      return {
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: p,
        directories: [
          { name: 'child', canonicalPath: '/Users/alice/Work/child' },
        ],
        truncated: false,
      };
    });
    const onProbeErrorChange = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode()}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path="/Users/alice/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            probeError="This directory is not available."
            onProbeErrorChange={onProbeErrorChange}
          />
        </I18nProvider>,
      );
    });
    await act(flush);
    const childButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'child',
    )!;
    await act(async () => {
      childButton.click();
      await flush();
    });
    expect(container.textContent).toContain('gateway down');
    onProbeErrorChange.mockClear();
    listDirectory.mockClear();

    const rootButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '/Users/alice/Work',
    )!;
    await act(async () => {
      rootButton.click();
      await flush();
    });
    expect(listDirectory).toHaveBeenCalledWith(
      'pwn_1',
      '/Users/alice/Work',
      expect.anything(),
    );
    expect(onProbeErrorChange).not.toHaveBeenCalled();
  });

  it('navigates children of a bare Windows drive root case-insensitively', async () => {
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={makeNode({ allowedRoots: ['C:\\'] })}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path={'c:\\users\\alice'}
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const navButtons = [...container.querySelectorAll('nav button')].map((b) =>
      b.textContent?.trim(),
    );
    expect(navButtons.length).toBeGreaterThanOrEqual(3);
    expect(container.textContent).not.toContain('Allowed roots');
  });
});
