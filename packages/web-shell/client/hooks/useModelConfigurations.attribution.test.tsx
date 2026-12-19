// @vitest-environment jsdom

// The session-scoped configured-model hook shares useCwdAttributedLoader with
// the image variant so swapping the workspace client drops retained data and
// errors even though cwd stays undefined on both sides.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DaemonUnavailableError } from '../daemon/availability.js';
import { useModelConfigurations } from './useModelConfigurations';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { load, workspaceByCwd, clientHolder, makeClient, signalsHolder } =
  vi.hoisted(() => {
    const load = vi.fn();
    const workspaceByCwd = vi.fn(() => ({ modelConfigurations: load }));
    const makeClient = (customLoad = load) => ({
      modelConfigurations: customLoad,
      workspaceByCwd: vi.fn((cwd: string) => {
        workspaceByCwd(cwd);
        return { modelConfigurations: customLoad };
      }),
    });
    return {
      load,
      workspaceByCwd,
      makeClient,
      clientHolder: { current: makeClient() },
      signalsHolder: {
        current: undefined as { settingsVersion: number } | undefined,
      },
    };
  });
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: clientHolder.current }),
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonWorkspaceEventSignals: () => signalsHolder.current,
}));
let root: Root | undefined;
let result: ReturnType<typeof useModelConfigurations>;
function Host({ enabled, cwd }: { enabled: boolean; cwd?: string }) {
  result = useModelConfigurations(enabled, cwd);
  return null;
}
async function render(enabled: boolean, cwd?: string) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => {
    root!.render(<Host enabled={enabled} cwd={cwd} />);
  });
}
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  signalsHolder.current = undefined;
  clientHolder.current = makeClient();
  vi.clearAllMocks();
});

it('reads the session catalog directly without targeting a workspace', async () => {
  load.mockResolvedValue({ models: [{ modelId: 'session' }] });
  await render(true);
  expect(workspaceByCwd).not.toHaveBeenCalled();
  expect(result.models.map((m) => m.modelId)).toEqual(['session']);
});

it('reads the workspace-qualified catalog when a cwd is provided', async () => {
  const scopedLoad = vi.fn().mockResolvedValue({ models: [{ modelId: 'b' }] });
  clientHolder.current = {
    modelConfigurations: vi.fn().mockResolvedValue({ models: [] }),
    workspaceByCwd: vi.fn((cwd: string) => {
      workspaceByCwd(cwd);
      return { modelConfigurations: scopedLoad };
    }),
  };
  await render(true, '/work/b');
  expect(workspaceByCwd).toHaveBeenCalledWith('/work/b');
  expect(scopedLoad).toHaveBeenCalledTimes(1);
  expect(result.models.map((m) => m.modelId)).toEqual(['b']);
});

it('issues one scoped load when the cwd changes while workspace event signals are active', async () => {
  signalsHolder.current = { settingsVersion: 0 };
  const bLoad = vi.fn().mockResolvedValue({ models: [{ modelId: 'b' }] });
  const cLoad = vi.fn().mockResolvedValue({ models: [{ modelId: 'c' }] });
  const byCwd: Record<string, ReturnType<typeof vi.fn>> = {
    '/work/b': bLoad,
    '/work/c': cLoad,
  };
  clientHolder.current = {
    modelConfigurations: vi.fn().mockResolvedValue({ models: [] }),
    workspaceByCwd: vi.fn((cwd: string) => ({
      modelConfigurations: byCwd[cwd] ?? load,
    })),
  };

  await render(true, '/work/b');
  expect(bLoad).toHaveBeenCalledTimes(1);

  await render(true, '/work/c');
  expect(cLoad).toHaveBeenCalledTimes(1);
  expect(result.models.map((m) => m.modelId)).toEqual(['c']);
});

it('drops a retained session error and data when the workspace client is replaced', async () => {
  const c1Load = vi.fn().mockRejectedValueOnce(new Error('C1 failed'));
  clientHolder.current = makeClient(c1Load);
  await render(true);
  expect(result.error?.message).toBe('C1 failed');

  // Swap to a pending client at session scope (cwd stays undefined on both
  // sides): the previous client's retained error must not bleed across.
  const c2Load = vi.fn(() => new Promise(() => {}));
  clientHolder.current = makeClient(c2Load);
  await render(true);
  expect(result.error).toBeUndefined();

  // Swallowed unavailability rejection on C2 must likewise never revive C1's error.
  const c3Load = vi.fn().mockRejectedValueOnce(new DaemonUnavailableError());
  clientHolder.current = makeClient(c3Load);
  await render(true);
  expect(result.error).toBeUndefined();

  // Succeed on C4, then swap to a pending C5: retained data must clear too.
  const c4Load = vi.fn().mockResolvedValueOnce({ models: [{ modelId: 'c4' }] });
  clientHolder.current = makeClient(c4Load);
  await render(true);
  expect(result.models.map((m) => m.modelId)).toEqual(['c4']);

  const c5Load = vi.fn(() => new Promise(() => {}));
  clientHolder.current = makeClient(c5Load);
  await render(true);
  expect(result.data).toBeUndefined();
  expect(result.models).toEqual([]);
});

it('loads workspace-qualified configurations when cwd is set and drops stale data across workspace switches', async () => {
  const byWorkspace = new Map<string, ReturnType<typeof vi.fn>>([
    [
      '/work/secondary',
      vi.fn().mockResolvedValue({ models: [{ modelId: 'secondary-model' }] }),
    ],
    ['/work/tertiary', vi.fn(() => new Promise(() => {}))],
  ]);
  clientHolder.current = {
    modelConfigurations: vi
      .fn()
      .mockResolvedValue({ models: [{ modelId: 'primary-model' }] }),
    workspaceByCwd: vi.fn((cwd: string) => {
      workspaceByCwd(cwd);
      return {
        modelConfigurations:
          byWorkspace.get(cwd) ?? vi.fn().mockResolvedValue({ models: [] }),
      };
    }),
  };

  await render(true, undefined);
  expect(result.models.map((m) => m.modelId)).toEqual(['primary-model']);

  await render(true, '/work/secondary');
  expect(workspaceByCwd).toHaveBeenCalledWith('/work/secondary');
  expect(result.models.map((m) => m.modelId)).toEqual(['secondary-model']);

  // Switching to a pending workspace must clear /work/secondary data immediately.
  await render(true, '/work/tertiary');
  expect(workspaceByCwd).toHaveBeenCalledWith('/work/tertiary');
  expect(result.data).toBeUndefined();
  expect(result.models).toEqual([]);
});
