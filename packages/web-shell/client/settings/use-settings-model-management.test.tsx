// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelManagementProps } from '../components/messages/ModelManagementSection';
import {
  useSettingsModelManagementProps,
  type UseSettingsModelManagementPropsArgs,
} from './use-settings-model-management';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { useProvidersMock, useModelConfigurationsMock } = vi.hoisted(() => ({
  useProvidersMock: vi.fn(),
  useModelConfigurationsMock: vi.fn(),
}));

vi.mock('../daemon-react-sdk', () => ({
  useProviders: (options: unknown) => useProvidersMock(options),
}));
vi.mock('../hooks/useModelConfigurations', () => ({
  useModelConfigurations: (enabled: boolean, cwd?: string) =>
    useModelConfigurationsMock(enabled, cwd),
}));

const primaryProvider = { authType: 'openai', models: [{ modelId: 'a' }] };
const secondaryProvider = { authType: 'openai', models: [{ modelId: 'b' }] };
const primaryConfiguration = {
  key: 'cfg-a',
  authType: 'openai',
  modelId: 'a',
};
const secondaryConfiguration = {
  key: 'cfg-b',
  authType: 'openai',
  modelId: 'b',
};

function makeArgs(
  overrides: Partial<UseSettingsModelManagementPropsArgs> = {},
): UseSettingsModelManagementPropsArgs {
  return {
    enabled: true,
    policy: { allowAdd: true, allowDelete: true },
    providersState: {
      providers: [primaryProvider] as ModelManagementProps['providers'],
      loading: false,
      error: undefined,
    },
    modelConfigurations: {
      models: [primaryConfiguration] as ModelManagementProps['configurations'],
      loading: false,
      error: undefined,
    },
    connection: { sessionId: 'session-1', currentModel: 'a(openai)' },
    onUpdateContextWindow: vi.fn(),
    currentModel: 'a(openai)',
    busy: true,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    allowAddRef: { current: { allowAdd: true } },
    settingsPresentation: undefined,
    settingsDialogKeyRef: { current: undefined },
    setShowAuthDialog: vi.fn(),
    ...overrides,
  };
}

let root: Root | undefined;
let result: ModelManagementProps | undefined;

function Host(props: UseSettingsModelManagementPropsArgs) {
  result = useSettingsModelManagementProps(props);
  return null;
}

async function render(props: UseSettingsModelManagementPropsArgs) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => {
    root!.render(<Host {...props} />);
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  result = undefined;
  useProvidersMock.mockReset();
  useModelConfigurationsMock.mockReset();
});

it('keeps the active-session catalog and actions for the current workspace', async () => {
  useProvidersMock.mockReturnValue({
    providers: [primaryProvider],
    loading: false,
    error: undefined,
  });
  useModelConfigurationsMock.mockReturnValue({
    models: [primaryConfiguration],
    loading: false,
    error: undefined,
  });
  const args = makeArgs();
  await render(args);
  expect(useProvidersMock).toHaveBeenCalledWith({
    autoLoad: false,
    enabled: false,
    workspaceCwd: undefined,
  });
  expect(useModelConfigurationsMock).toHaveBeenCalledWith(false, undefined);
  expect(result?.providers).toEqual([primaryProvider]);
  expect(result?.configurations).toEqual([primaryConfiguration]);
  expect(result?.currentModelId).toBe('a(openai)');
  expect(result?.allowAdd).toBe(true);
  expect(result?.allowDelete).toBe(true);
  expect(result?.allowSelect).toBeUndefined();
  expect(result?.otherWorkspaceNotice).toBeUndefined();
  expect(result?.onSelectModel).toBe(args.onSelectModel);
  expect(result?.onDeleteModel).toBe(args.onDeleteModel);
  expect(result?.onUpdateContextWindow).toBe(args.onUpdateContextWindow);
});

it('reads workspace-qualified data and disables session-bound mutations for a secondary workspace', async () => {
  useProvidersMock.mockReturnValue({
    providers: [secondaryProvider],
    loading: true,
    error: undefined,
  });
  useModelConfigurationsMock.mockReturnValue({
    models: [secondaryConfiguration],
    loading: false,
    error: new Error('secondary config failed'),
  });
  const args = makeArgs({ secondaryWorkspaceCwd: '/work/secondary' });
  await render(args);

  expect(useProvidersMock).toHaveBeenCalledWith({
    autoLoad: true,
    enabled: true,
    workspaceCwd: '/work/secondary',
  });
  expect(useModelConfigurationsMock).toHaveBeenCalledWith(
    true,
    '/work/secondary',
  );
  expect(result?.providers).toEqual([secondaryProvider]);
  expect(result?.configurations).toEqual([secondaryConfiguration]);
  expect(result?.loading).toBe(true);
  expect(result?.error?.message).toBe('secondary config failed');
  expect(result?.currentModelId).toBeUndefined();
  expect(result?.allowAdd).toBe(false);
  expect(result?.allowDelete).toBe(false);
  expect(result?.allowSelect).toBe(false);
  expect(result?.otherWorkspaceNotice).toBe(true);
  expect(result?.suppressCurrent).toBe(true);
  expect(result?.busy).toBe(false);
  expect(result?.onUpdateContextWindow).toBeUndefined();

  result?.onSelectModel('b(openai)');
  result?.onDeleteModel({
    authType: 'openai',
    modelId: 'b',
  });
  result?.onAddModel();
  expect(args.onSelectModel).not.toHaveBeenCalled();
  expect(args.onDeleteModel).not.toHaveBeenCalled();
  expect(args.setShowAuthDialog).not.toHaveBeenCalled();
});

it('does not load a secondary catalog while model management is disabled', async () => {
  useProvidersMock.mockReturnValue({
    providers: [],
    loading: false,
    error: undefined,
  });
  useModelConfigurationsMock.mockReturnValue({
    models: [],
    loading: false,
    error: undefined,
  });
  await render(
    makeArgs({ enabled: false, secondaryWorkspaceCwd: '/work/secondary' }),
  );
  expect(useProvidersMock).toHaveBeenCalledWith({
    autoLoad: false,
    enabled: false,
    workspaceCwd: '/work/secondary',
  });
  expect(useModelConfigurationsMock).toHaveBeenCalledWith(
    false,
    '/work/secondary',
  );
  expect(result).toBeUndefined();
});

it('treats an unfetched secondary catalog as loading', async () => {
  useProvidersMock.mockReturnValue({
    providers: [],
    loading: false,
    error: undefined,
    data: undefined,
  });
  useModelConfigurationsMock.mockReturnValue({
    models: [],
    loading: false,
    error: undefined,
    data: undefined,
  });
  await render(makeArgs({ secondaryWorkspaceCwd: '/work/secondary' }));
  expect(result?.loading).toBe(true);
});
