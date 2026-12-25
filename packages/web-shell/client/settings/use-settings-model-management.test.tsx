// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';
import type { ModelManagementProps } from '../components/messages/ModelManagementSection';
import {
  buildSettingsModelManagementProps,
  type BuildSettingsModelManagementPropsArgs,
} from './use-settings-model-management';

const primaryProvider = { authType: 'openai', models: [{ modelId: 'a' }] };
const primaryConfiguration = {
  key: 'cfg-a',
  authType: 'openai',
  modelId: 'a',
};

function makeArgs(
  overrides: Partial<BuildSettingsModelManagementPropsArgs> = {},
): BuildSettingsModelManagementPropsArgs {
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

it('keeps the active-session catalog and actions for the current workspace', () => {
  const args = makeArgs();
  const props = buildSettingsModelManagementProps(args)!;
  expect(props.providers).toEqual([primaryProvider]);
  expect(props.configurations).toEqual([primaryConfiguration]);
  expect(props.currentModelId).toBe('a(openai)');
  expect(props.allowAdd).toBe(true);
  expect(props.allowDelete).toBe(true);
  expect(props.selectionDisabled).toBe(false);
  expect(props.busy).toBe(true);
  expect(props.onDeleteModel).toBe(args.onDeleteModel);
  props.onSelectModel('b(openai)');
  expect(args.onSelectModel).toHaveBeenCalledWith('b(openai)');
});

it('aggregates loading and surfaces the configuration error for a secondary workspace', () => {
  const args = makeArgs({
    isSecondaryWorkspace: true,
    providersState: { providers: [], loading: true, error: undefined },
    modelConfigurations: {
      models: [],
      loading: false,
      error: new Error('secondary config failed'),
    },
  });
  const props = buildSettingsModelManagementProps(args)!;
  expect(props.loading).toBe(true);
  expect(props.refreshing).toBe(true);
  expect(props.error?.message).toBe('secondary config failed');
  expect(props.currentModelId).toBeUndefined();
  expect(props.selectionDisabled).toBe(true);
  props.onSelectModel('b(openai)');
  expect(args.onSelectModel).not.toHaveBeenCalled();
  expect(props.allowSelect).toBe(false);
  expect(props.suppressCurrent).toBe(true);
  // Catalog mutations reach this workspace through the workspace-qualified
  // routes, so adding stays available while the chat model does not.
  expect(props.allowAdd).toBe(true);
  props.onAddModel();
  expect(args.setShowAuthDialog).toHaveBeenCalledWith(true);
});

it('derives onUpdateContextWindow from onUpdateConfiguration only', async () => {
  const onUpdateConfiguration = vi.fn();
  const props = buildSettingsModelManagementProps(
    makeArgs({ onUpdateConfiguration }),
  )!;
  await props.onUpdateContextWindow?.('cfg-a', 65536);
  expect(onUpdateConfiguration).toHaveBeenCalledWith('cfg-a', {
    contextWindowSize: 65536,
  });
  expect(
    buildSettingsModelManagementProps(makeArgs())!.onUpdateContextWindow,
  ).toBeUndefined();
});

it('returns nothing while model management is disabled', () => {
  expect(
    buildSettingsModelManagementProps(makeArgs({ enabled: false })),
  ).toBeUndefined();
});
