// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { makeWorkerNode, setInputValue } from './personal-worker-test-fixtures';
import { WorkspaceExecutionTargetSection } from './WorkspaceExecutionTargetSection';
import { PersonalWorkerDirectoryBrowser } from './PersonalWorkerDirectoryBrowser';
import {
  WorkerDirectorySpace,
  WorkerResourceSummary,
} from './PersonalWorkerResources';

let container: HTMLDivElement;
let root: Root;
const GiB = 1024 ** 3;
beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it('keeps specs after expiry, never shows offline usage or multi-root estimates and allows selection under load', () => {
  const resources = {
    arch: 'arm64',
    cpuCount: 8,
    cpuPercent: 91,
    totalMemoryBytes: 16 * GiB,
    availableMemoryBytes: 0,
    singleRootFreeBytes: GiB,
    sampledAt: new Date().toISOString(),
  };
  const nodes = [
    makeWorkerNode({ resources }),
    makeWorkerNode({
      nodeId: 'off',
      platform: 'win32',
      online: false,
      onlineState: 'OFFLINE',
      resources,
    }),
    makeWorkerNode({
      nodeId: 'multi',
      platform: 'linux',
      allowedRoots: ['/a', '/b'],
      resources,
    }),
    makeWorkerNode({ nodeId: 'old' }),
  ];
  const select = vi.fn();
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkspaceExecutionTargetSection
          target="remote-worker"
          onTargetChange={vi.fn()}
          selectedNodeId="old"
          onSelectedNodeIdChange={select}
          nodes={nodes}
        />
      </I18nProvider>,
    ),
  );
  const option = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-node-id="${id}"]`)!;
  const first = option(nodes[0].nodeId);
  expect(first.textContent).toContain('macOS');
  expect(first.textContent).toContain('CPU 91%');
  expect(first.textContent).toContain('0 KiB RAM available');
  expect(first.textContent).toContain('Root: 1.0 GiB free');
  expect(first.textContent).toContain('Low resources');
  expect(option('off').textContent).toContain('Windows');
  expect(option('off').textContent).toContain('8 CPUs');
  expect(option('off').textContent).not.toMatch(
    /%|available|free|Low resources/,
  );
  expect(option('multi').textContent).toContain('Linux');
  expect(option('multi').textContent).not.toContain('Root:');
  expect(option('old').textContent).not.toMatch(/CPU|RAM|free/);
  act(() => first.click());
  expect(select).toHaveBeenCalledWith(nodes[0].nodeId);
  act(() => {
    vi.advanceTimersByTime(90_001);
  });
  expect(first.textContent).toContain('arm64 · 8 CPUs · 16.0 GiB RAM');
  expect(first.textContent).not.toMatch(/%|available|free|Low resources/);
});

it('expires a snapshot that crosses the deadline before effects run', () => {
  const node = makeWorkerNode({
    resources: {
      arch: 'arm64',
      cpuPercent: 94,
      sampledAt: new Date(Date.now() - 89_999).toISOString(),
    },
  });
  function Picker() {
    useLayoutEffect(() => {
      expect(container.textContent).toContain('CPU 94%');
      vi.advanceTimersByTime(2);
    }, []);
    return <WorkerResourceSummary node={node} showRoot />;
  }
  act(() =>
    root.render(
      <I18nProvider language="en">
        <Picker />
      </I18nProvider>,
    ),
  );
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(container.textContent).toBe('arm64');
});

it('still shows a snapshot stamped slightly ahead when the gateway clock leads the browser', () => {
  const node = makeWorkerNode({
    allowedRoots: ['/work'],
    resources: {
      cpuPercent: 20,
      singleRootFreeBytes: 9 * GiB,
      sampledAt: new Date(Date.now() + 30_000).toISOString(),
    },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerResourceSummary node={node} showRoot />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain('CPU 20%');
  expect(container.textContent).toContain('Root: 9.0 GiB free');
});

it('re-arms expiry after the wall clock jumps backwards', () => {
  const node = makeWorkerNode({
    resources: { cpuPercent: 20, sampledAt: new Date().toISOString() },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerResourceSummary node={node} showRoot={false} />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain('CPU 20%');
  act(() => {
    vi.setSystemTime(Date.now() - 60_000);
    vi.advanceTimersByTime(90_000);
  });
  expect(container.textContent).toContain('CPU 20%');
  act(() => {
    vi.advanceTimersByTime(61_000);
  });
  expect(container.textContent).not.toContain('CPU 20%');
});

it('hides a snapshot stamped beyond the clock-skew tolerance', () => {
  const node = makeWorkerNode({
    resources: {
      cpuPercent: 20,
      sampledAt: new Date(Date.now() + 61_000).toISOString(),
    },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerResourceSummary node={node} showRoot={false} />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).not.toContain('CPU 20%');
});

it('re-arms expiry across two consecutive backward jumps', () => {
  const node = makeWorkerNode({
    resources: { cpuPercent: 20, sampledAt: new Date().toISOString() },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerResourceSummary node={node} showRoot={false} />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain('CPU 20%');
  act(() => {
    vi.setSystemTime(Date.now() - 60_000);
    vi.advanceTimersByTime(90_000);
  });
  expect(container.textContent).toContain('CPU 20%');
  act(() => {
    vi.setSystemTime(Date.now() - 60_000);
    vi.advanceTimersByTime(90_000);
  });
  expect(container.textContent).toContain('CPU 20%');
  act(() => {
    vi.advanceTimersByTime(61_000);
  });
  expect(container.textContent).not.toContain('CPU 20%');
});

it('keeps dynamic values for a draining node that is still connected', () => {
  const node = makeWorkerNode({
    draining: true,
    online: true,
    resources: { cpuPercent: 33, sampledAt: new Date().toISOString() },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerResourceSummary node={node} showRoot={false} />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain('CPU 33%');
});

it('hides directory space for an offline node even when a measurement exists', () => {
  const node = makeWorkerNode({
    online: false,
    onlineState: 'OFFLINE',
    resources: {
      singleRootFreeBytes: 9 * GiB,
      sampledAt: new Date().toISOString(),
    },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerDirectorySpace
          node={node}
          measurement={{ bytes: 5 * GiB, sampledAt: Date.now() }}
        />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toBe('');
});

it('does not fall back to root space on a multi-root node', () => {
  const node = makeWorkerNode({
    allowedRoots: ['/a', '/b'],
    resources: {
      singleRootFreeBytes: 9 * GiB,
      sampledAt: new Date().toISOString(),
    },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerDirectorySpace node={node} />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toBe('');
});

it('omits root space from the summary when a directory surface owns it', () => {
  const node = makeWorkerNode({
    resources: {
      cpuPercent: 12,
      singleRootFreeBytes: 9 * GiB,
      sampledAt: new Date().toISOString(),
    },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerResourceSummary node={node} showRoot={false} />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain('CPU 12%');
  expect(container.textContent).not.toContain('Root:');
});

it('falls back to fresh root space when the directory measurement expires', () => {
  const node = makeWorkerNode({
    allowedRoots: ['/work'],
    resources: { singleRootFreeBytes: 0, sampledAt: new Date().toISOString() },
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkerDirectorySpace
          node={node}
          measurement={{ bytes: 9 * GiB, sampledAt: Date.now() - 89_000 }}
        />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toBe('Folder: 9.0 GiB free');
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(container.textContent).toBe('Root: 0 KiB free · Low resources');
});

it('replaces root space with list and probe observations only for the selected path, without polling', async () => {
  const node = makeWorkerNode({
    allowedRoots: ['/work'],
    capabilities: [],
    resources: {
      singleRootFreeBytes: GiB,
      sampledAt: new Date().toISOString(),
    },
  });
  const dir = {
    exists: true,
    isDirectory: true,
    allowed: true,
    canonicalPath: '/work',
  };
  const client = {
    listDirectory: vi.fn(async () => ({
      ...dir,
      directories: [],
      truncated: false,
      diskFreeBytes: 9 * GiB,
    })),
    probeDirectory: vi.fn(async () => ({ ...dir, diskFreeBytes: 0 })),
  };
  function Browser() {
    const [path, setPath] = useState('/work');
    return (
      <PersonalWorkerDirectoryBrowser
        node={node}
        client={client}
        path={path}
        onPathChange={setPath}
        isolationClass="session"
        onIsolationClassChange={vi.fn()}
        onProbeErrorChange={vi.fn()}
      />
    );
  }
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <Browser />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain('Folder: 9.0 GiB free');
  expect(container.textContent).not.toMatch(/Root:|Low resources/);
  await act(async () => {
    [...container.querySelectorAll('button')]
      .find((b) => b.textContent === 'Probe directory')!
      .click();
  });
  expect(container.textContent).toContain('Folder: 0 KiB free · Low resources');
  act(() => setInputValue(container.querySelector('input')!, '/work/sub'));
  expect(container.textContent).not.toContain('Folder:');
  expect(container.textContent).toContain('Root: 1.0 GiB free');
  act(() => {
    vi.advanceTimersByTime(90_001);
  });
  expect(container.textContent).not.toContain('Root:');
  expect(client.listDirectory).toHaveBeenCalledTimes(1);
  expect(client.probeDirectory).toHaveBeenCalledTimes(1);
});
