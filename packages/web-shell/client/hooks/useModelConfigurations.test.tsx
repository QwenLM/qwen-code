// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useImageModelConfigurations } from './useModelConfigurations';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { load, workspaceByCwd } = vi.hoisted(() => {
  const load = vi.fn();
  return {
    load,
    workspaceByCwd: vi.fn(() => ({ imageModelConfigurations: load })),
  };
});
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client }),
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));
const client = { imageModelConfigurations: load, workspaceByCwd };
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
