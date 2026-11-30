// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { useSubSessionTasks } from './useSubSessionTasks';

const { getTasks } = vi.hoisted(() => ({ getTasks: vi.fn() }));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => ({ getTasks }),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
  useWorkspaceEventSignals: () => ({}),
}));

function send(id: string): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id,
    sessionId: id,
    workspaceCwd: '/work/b',
    label: `look at ${id}`,
    status: 'running',
    startTime: 1_000,
    runtimeMs: 2_000,
    byPerson: true,
  };
}

describe('useSubSessionTasks', () => {
  let container: HTMLDivElement;
  let root: Root;

  // The hook reads in an effect and sets state from its promise; waiting a
  // macrotask lets the root apply its render and the update land.
  function Probe() {
    return <span>{JSON.stringify(useSubSessionTasks('parent-1', true))}</span>;
  }

  async function handedOn(): Promise<DaemonSessionSubSessionTaskStatus[]> {
    act(() => root.render(<Probe />));
    await new Promise((resolve) => setTimeout(resolve, 0));
    return JSON.parse(container.textContent ?? 'null');
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    getTasks.mockReset();
  });

  it('keeps out a run whose target lives on another runtime', async () => {
    const kid = send('kid-1');
    getTasks.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [
        kid,
        {
          ...send('native-1'),
          // The agent's native session on its Host: an entry the chip row
          // draws from the daemon directly, and one this daemon cannot open.
          remote: { hostId: 'host-a', runId: 'run-1', target: 'remote' },
        },
      ],
    });

    // The send this daemon can open is handed on exactly as before; the
    // remote one is not, so no consumer here can treat it as openable.
    expect(await handedOn()).toEqual([kid]);
  });

  it('hands on a send whose target this daemon can open', async () => {
    const local = {
      ...send('kid-1'),
      remote: { hostId: 'host-a', runId: 'run-1', target: 'local' as const },
    };
    getTasks.mockResolvedValue({ sessionId: 'parent-1', subSessions: [local] });

    expect(await handedOn()).toEqual([local]);
  });
});
