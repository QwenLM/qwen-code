// @vitest-environment jsdom

// The plain configured-model hook shares the cwd-attribution loader with the
// image variant; these cases pin it for the plain one so a regression in either
// direction cannot hide behind the other's coverage.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useModelConfigurations } from './useModelConfigurations';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { load, workspaceByCwd } = vi.hoisted(() => {
  const load = vi.fn();
  return {
    load,
    workspaceByCwd: vi.fn(() => ({ modelConfigurations: load })),
  };
});
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client }),
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));
const client = { modelConfigurations: load, workspaceByCwd };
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
