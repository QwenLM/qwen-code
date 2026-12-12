// @vitest-environment jsdom

// The plain configured-model hook shares the cwd-attribution loader with the
// image variant; these cases pin it for the plain one so a regression in either
// direction cannot hide behind the other's coverage.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DaemonUnavailableError } from '../daemon/availability.js';
import { useModelConfigurations } from './useModelConfigurations';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { load, workspaceByCwd, clientHolder, makeClient } = vi.hoisted(() => {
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
  };
});
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: clientHolder.current }),
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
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
  clientHolder.current = makeClient();
  vi.clearAllMocks();
});

it('keeps a late response from the previous workspace out of the picker', async () => {
  let resolveFirst!: (value: { models: { modelId: string }[] }) => void;
  load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
  );
  load.mockResolvedValueOnce({ models: [{ modelId: 'second' }] });
  await render(true, '/first');
  await render(true, '/second');
  expect(workspaceByCwd).toHaveBeenLastCalledWith('/second');
  expect(result.models.map((model) => model.modelId)).toEqual(['second']);
  await act(async () => resolveFirst({ models: [{ modelId: 'first' }] }));
  expect(result.models.map((model) => model.modelId)).toEqual(['second']);
});

it('surfaces a plain rejection for the new workspace after a success elsewhere', async () => {
  load.mockResolvedValueOnce({ models: [{ modelId: 'a-model' }] });
  await render(true, '/work/a');
  expect(result.models.map((m) => m.modelId)).toEqual(['a-model']);

  load.mockRejectedValueOnce(new Error('GET /workspaces/b/models 500'));
  await render(true, '/work/b');

  expect(result.models).toEqual([]);
  expect(String(result.error)).toContain('500');
});

it('reads the session catalog when no workspace is selected', async () => {
  load.mockResolvedValue({ models: [{ modelId: 'session' }] });
  await render(true);
  expect(workspaceByCwd).not.toHaveBeenCalled();
  expect(result.models.map((m) => m.modelId)).toEqual(['session']);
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
