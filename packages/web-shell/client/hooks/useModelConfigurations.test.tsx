// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DaemonUnavailableError } from '../daemon/availability.js';
import { useImageModelConfigurations } from './useModelConfigurations';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { load, workspaceByCwd, clientHolder, makeClient } = vi.hoisted(() => {
  const load = vi.fn();
  const workspaceByCwd = vi.fn(() => ({ imageModelConfigurations: load }));
  const makeClient = (customLoad = load) => ({
    imageModelConfigurations: customLoad,
    workspaceByCwd: vi.fn((cwd: string) => {
      workspaceByCwd(cwd);
      return { imageModelConfigurations: customLoad };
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
let result: ReturnType<typeof useImageModelConfigurations>;
function Host({ enabled, cwd }: { enabled: boolean; cwd?: string }) {
  result = useImageModelConfigurations(enabled, cwd);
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
it('fetches on every picker opening, not at startup', async () => {
  load.mockResolvedValue({ models: [] });
  await render(false);
  expect(load).not.toHaveBeenCalled();
  await render(true);
  expect(load).toHaveBeenCalledTimes(1);
  await render(false);
  await render(true);
  expect(load).toHaveBeenCalledTimes(2);
});
it('keeps late responses from another workspace out of the picker', async () => {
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

it('surfaces a failure for the new workspace after a successful load elsewhere', async () => {
  // The resource keeps the previous payload across a failed load, so inferring
  // the error's workspace from `data.cwd` would mask this failure entirely:
  // the picker would show zero rows with no error and no retry.
  load.mockResolvedValueOnce({ models: [{ modelId: 'a-image' }] });
  await render(true, '/work/a');
  expect(result.models.map((m) => m.modelId)).toEqual(['a-image']);

  load.mockRejectedValueOnce(new Error('GET /workspaces/b/image-models 404'));
  await render(true, '/work/b');

  expect(result.models).toEqual([]);
  expect(String(result.error)).toContain('404');
});

it('drops a retained session error and data when the workspace client is replaced', async () => {
  const c1Load = vi.fn().mockRejectedValueOnce(new Error('C1 image failed'));
  clientHolder.current = makeClient(c1Load);
  await render(true);
  expect(result.error?.message).toBe('C1 image failed');

  const c2Load = vi.fn(() => new Promise(() => {}));
  clientHolder.current = makeClient(c2Load);
  await render(true);
  expect(result.error).toBeUndefined();

  const c3Load = vi.fn().mockRejectedValueOnce(new DaemonUnavailableError());
  clientHolder.current = makeClient(c3Load);
  await render(true);
  expect(result.error).toBeUndefined();

  const c4Load = vi
    .fn()
    .mockResolvedValueOnce({ models: [{ modelId: 'c4-img' }] });
  clientHolder.current = makeClient(c4Load);
  await render(true);
  expect(result.models.map((m) => m.modelId)).toEqual(['c4-img']);

  const c5Load = vi.fn(() => new Promise(() => {}));
  clientHolder.current = makeClient(c5Load);
  await render(true);
  expect(result.data).toBeUndefined();
  expect(result.models).toEqual([]);
});
