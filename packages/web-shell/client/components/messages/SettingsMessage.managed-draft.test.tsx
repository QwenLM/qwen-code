// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { createJavaManagedAgentProvider } from '../managed/java-managed-agent-provider';
import { SettingsMessage } from './SettingsMessage';
import { SettingsWorkspaceSelector } from './SettingsWorkspaceSelector';
import {
  boolSetting,
  makeState,
  noop,
  subDialogSetting,
} from '../../test/settingsMessageHarness';
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useWorkspace: () => ({
    baseUrl: 'http://127.0.0.1:8080/',
    token: 'test-token',
    client: {
      workspaceByCwd: () => ({
        modelPreferences: vi.fn(),
        updateModelPreferences: vi.fn(),
      }),
    },
  }),
}));
vi.mock('../../daemon/session/DaemonSessionProvider', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));
const models = [
  { modelId: 'a', label: 'Alpha', reasoningEfforts: ['high', 'low'] },
  { modelId: 'b', label: 'Beta' },
];
const user = { modelId: 'a', reasoningEffort: 'high' };
const workspace = { modelId: 'a', reasoningEffort: 'low' };
const workspacesJson = {
  capabilities: { workspaceBinding: true },
  data: [{ workspaceId: 'w', displayName: 'Project', canCreateSession: true }],
};
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
type RenderOptions = {
  initialCategory?: string;
  initialScope?: 'user' | 'workspace';
  focusRequest?: { targetId: string; nonce: number };
  onNavigationChange?: (next: {
    category?: string;
    scope?: 'user' | 'workspace';
  }) => void;
  workspaceControl?: ReactNode;
  workspaceDirectoriesSection?: ReactNode;
  registerCloseGuard?: (
    guard: ((action: () => void, onCancel?: () => void) => void) | null,
  ) => void;
};
async function renderManagedSettings(options: RenderOptions = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const fetchMock = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith('/workspaces/query')) {
        return Response.json(workspacesJson);
      }
      if (href.endsWith('/model-preferences/query')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          models,
          user,
          ...(body.workspaceId ? { workspace } : {}),
        });
      }
      if (href.endsWith('/model-preferences/update')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          models,
          user: body.selection ?? user,
          ...(body.workspaceId
            ? { workspace: body.selection ?? workspace }
            : {}),
        });
      }
      throw new Error(`Unexpected fetch ${href}`);
    },
  );
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://example.test',
    productScope: 'actor-a',
    enableWorkspaceBinding: true,
    fetch: fetchMock as unknown as typeof fetch,
  });
  const state = makeState([boolSetting(), subDialogSetting()], vi.fn());
  const element = (overrides: RenderOptions = {}) => {
    const merged = { ...options, ...overrides };
    return (
      <I18nProvider language="en">
        <SettingsMessage
          managedProvider={provider}
          settingsState={state}
          embedded
          initialCategory={merged.initialCategory ?? 'Model'}
          initialScope={merged.initialScope}
          focusRequest={merged.focusRequest}
          onNavigationChange={merged.onNavigationChange}
          workspaceControl={merged.workspaceControl}
          workspaceDirectoriesSection={merged.workspaceDirectoriesSection}
          registerCloseGuard={merged.registerCloseGuard}
          onLanguageChange={noop}
          onOutputLanguageChange={noop}
          onThemeChange={noop}
          onSubDialog={noop}
          chatWidthMode="1000"
          onChatWidthModeChange={noop}
        />
      </I18nProvider>
    );
  };
  await act(async () => {
    root.render(element());
  });
  await flush();
  return {
    container,
    fetchMock,
    rerender: (overrides: RenderOptions) =>
      act(() => root.render(element(overrides))),
    unmount: () => {
      const index = mounted.findIndex((entry) => entry.root === root);
      if (index !== -1) mounted.splice(index, 1);
      act(() => root.unmount());
      container.remove();
    },
  };
}
async function chooseOption(trigger: HTMLElement, label: string) {
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role=option]'),
  ).find((element) => element.textContent === label);
  expect(item).toBeDefined();
  await act(async () => {
    item!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
}
async function choose(container: HTMLElement, index: number, label: string) {
  await chooseOption(
    container.querySelectorAll<HTMLButtonElement>('[role=combobox]')[index],
    label,
  );
}
async function chooseModel(container: HTMLElement, label: string) {
  await chooseOption(
    container.querySelector<HTMLButtonElement>(
      '[role=combobox][aria-label="New session model"]',
    )!,
    label,
  );
}
function setSearchValue(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    'input[role="searchbox"]',
  );
  if (!input) throw new Error('searchbox not found');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function clickCategory(container: HTMLElement, label: string) {
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>('nav button'),
  ).find((candidate) => candidate.textContent?.includes(label));
  if (!button) throw new Error(`category ${label} not found`);
  act(() => button.click());
}
function buttonIn(root: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(
    root.querySelectorAll<HTMLButtonElement>('button'),
  ).find((candidate) => candidate.textContent?.trim() === text);
  if (!button) throw new Error(`button "${text}" not found`);
  return button;
}
const alertDialog = () =>
  document.querySelector<HTMLElement>('[role="alertdialog"]');
const indicator = (container: HTMLElement) =>
  container.querySelector('[data-unsaved-indicator="model-category"]');
const modelSelect = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[aria-label="New session model"]');
const modifiedButton = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('[data-filter-modified-only]')!;
const searchbox = (container: HTMLElement) =>
  container.querySelector<HTMLInputElement>('input[role="searchbox"]');
describe('SettingsMessage managed model default draft guard', () => {
  it('tracks Managed defaults and guards category, search, and scope changes', async () => {
    const { container, fetchMock } = await renderManagedSettings();
    expect(modelSelect(container)).not.toBeNull();
    expect(indicator(container)).toBeNull();
    await choose(container, 1, 'Beta');
    expect(indicator(container)).not.toBeNull();
    const dirtyUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);
    clickCategory(container, 'General');
    let dialog = alertDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Unsaved model default changes');
    act(() => buttonIn(dialog!, 'Continue editing').click());
    expect(alertDialog()).toBeNull();
    expect(modelSelect(container)?.textContent).toContain('Beta');
    setSearchValue(container, 'zzz-missing');
    expect(alertDialog()).toBeNull();
    expect(searchbox(container)?.value).toBe('zzz-missing');
    expect(indicator(container)).not.toBeNull();
    expect(modelSelect(container)?.closest('.hidden')).not.toBeNull();
    const hiddenUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(hiddenUnload);
    expect(hiddenUnload.defaultPrevented).toBe(true);
    setSearchValue(container, '');
    await flush();
    expect(modelSelect(container)?.textContent).toContain('Beta');
    expect(modelSelect(container)?.closest('.hidden')).toBeNull();
    expect(indicator(container)).not.toBeNull();
    await choose(container, 1, 'Beta');
    await choose(container, 0, 'Workspace · Project');
    dialog = alertDialog();
    expect(dialog).not.toBeNull();
    act(() => buttonIn(dialog!, 'Continue editing').click());
    expect(alertDialog()).toBeNull();
    const queriesBefore = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith('/model-preferences/query'),
    ).length;
    await choose(container, 0, 'Workspace · Project');
    dialog = alertDialog();
    expect(dialog).not.toBeNull();
    act(() => buttonIn(dialog!, 'Discard changes').click());
    await flush();
    expect(alertDialog()).toBeNull();
    expect(indicator(container)).toBeNull();
    expect(modelSelect(container)?.textContent).toContain('Alpha');
    expect(container.textContent).toContain('Low');
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith('/model-preferences/query'),
      ).length,
    ).toBeGreaterThan(queriesBefore);
  });
  it('keeps the unsaved Managed draft visible and counted under Modified only', async () => {
    const { container } = await renderManagedSettings();
    await choose(container, 1, 'Beta');
    expect(indicator(container)).not.toBeNull();
    act(() => modifiedButton(container).click());
    expect(alertDialog()).toBeNull();
    expect(modifiedButton(container).getAttribute('aria-pressed')).toBe('true');
    expect(modifiedButton(container).textContent).toContain('Modified only1');
    expect(indicator(container)).not.toBeNull();
    expect(modelSelect(container)?.closest('.hidden')).toBeNull();
    expect(modelSelect(container)?.textContent).toContain('Beta');
    act(() => modifiedButton(container).click());
    await flush();
    expect(modelSelect(container)?.textContent).toContain('Beta');
    expect(modelSelect(container)?.closest('.hidden')).toBeNull();
    expect(indicator(container)).not.toBeNull();
  });
  it('guards the secondary workspace selector while a Managed draft is unsaved', async () => {
    const onWorkspaceChange = vi.fn();
    const { container } = await renderManagedSettings({
      workspaceControl: (
        <SettingsWorkspaceSelector
          value="/repo/a"
          onValueChange={onWorkspaceChange}
          ariaLabel="Workspace selector"
          workspaces={[
            { id: 'ws-a', cwd: '/repo/a', trusted: true },
            { id: 'ws-b', cwd: '/repo/b', trusted: true },
          ]}
          getLabel={(entry) => entry.cwd}
        />
      ),
    });
    await chooseModel(container, 'Beta');
    await chooseOption(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Workspace selector"]',
      )!,
      '/repo/b',
    );
    expect(onWorkspaceChange).not.toHaveBeenCalled();
    const dialog = alertDialog();
    expect(dialog).not.toBeNull();
    act(() => buttonIn(dialog!, 'Discard changes').click());
    await flush();
    expect(alertDialog()).toBeNull();
    expect(onWorkspaceChange).toHaveBeenCalledExactlyOnceWith('/repo/b');
    expect(indicator(container)).toBeNull();
  });
  it('guards a focusRequest category jump while a Managed draft is unsaved', async () => {
    const onNavigationChange = vi.fn();
    const { container, rerender } = await renderManagedSettings({
      onNavigationChange,
    });
    await choose(container, 1, 'Beta');
    expect(indicator(container)).not.toBeNull();
    const activeCategory = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('nav button'))
        .find((button) => button.getAttribute('aria-current') === 'page')
        ?.textContent?.trim();
    await rerender({
      initialCategory: 'General',
      focusRequest: { targetId: 'setting:some', nonce: 1 },
    });
    expect(alertDialog()).not.toBeNull();
    act(() => buttonIn(alertDialog()!, 'Continue editing').click());
    expect(alertDialog()).toBeNull();
    expect(modelSelect(container)?.textContent).toContain('Beta');
    expect(activeCategory()).toContain('Model');
    expect(onNavigationChange).toHaveBeenCalledWith({ category: 'Model' });
    await rerender({
      initialCategory: 'General',
      focusRequest: { targetId: 'setting:some', nonce: 2 },
    });
    expect(alertDialog()).not.toBeNull();
    act(() => buttonIn(alertDialog()!, 'Discard changes').click());
    await flush();
    expect(alertDialog()).toBeNull();
    expect(indicator(container)).toBeNull();
    expect(activeCategory()).toContain('General');
  });
  it('withdraws a pending focus jump when the route returns to Model', async () => {
    const { container, rerender } = await renderManagedSettings();
    await chooseModel(container, 'Beta');
    setSearchValue(container, 'temp');
    const focusRequest = { targetId: 'setting:some', nonce: 1 };
    await rerender({ initialCategory: 'General', focusRequest });
    expect(alertDialog()).not.toBeNull();
    await rerender({ initialCategory: 'Model', focusRequest });
    expect(alertDialog()).toBeNull();
    expect(indicator(container)).not.toBeNull();
    expect(searchbox(container)?.value).toBe('temp');
  });
  it('does not replay a cancelled focusRequest after the draft is saved', async () => {
    const { container, rerender } = await renderManagedSettings();
    await choose(container, 1, 'Beta');
    await rerender({
      initialCategory: 'General',
      focusRequest: { targetId: 'setting:some', nonce: 1 },
    });
    expect(alertDialog()).not.toBeNull();
    act(() => buttonIn(alertDialog()!, 'Continue editing').click());
    expect(alertDialog()).toBeNull();
    act(() => buttonIn(container, 'Save').click());
    await flush();
    expect(indicator(container)).toBeNull();
    await rerender({
      initialCategory: 'General',
      focusRequest: { targetId: 'setting:some', nonce: 1 },
    });
    await flush();
    expect(alertDialog()).toBeNull();
    setSearchValue(container, 'zzz');
    expect(searchbox(container)?.value).toBe('zzz');
    await rerender({
      focusRequest: { targetId: 'setting:some', nonce: 2 },
    });
    await flush();
    expect(searchbox(container)?.value).toBe('');
  });
  it('registers a close guard that confirms or cancels before leaving', async () => {
    const registerCloseGuard =
      vi.fn<
        (
          guard: ((action: () => void, onCancel?: () => void) => void) | null,
        ) => void
      >();
    const { container } = await renderManagedSettings({ registerCloseGuard });
    expect(registerCloseGuard).toHaveBeenCalledTimes(1);
    const guard = registerCloseGuard.mock.calls[0][0]!;
    await choose(container, 1, 'Beta');
    const action = vi.fn();
    const action2 = vi.fn();
    const cancel = vi.fn();
    const cancel2 = vi.fn();
    act(() => guard(action, cancel));
    act(() => guard(action2, cancel2));
    expect(action).not.toHaveBeenCalled();
    expect(alertDialog()).not.toBeNull();
    act(() => buttonIn(alertDialog()!, 'Continue editing').click());
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel2).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    expect(action2).not.toHaveBeenCalled();
    act(() => guard(action));
    act(() => guard(action2));
    expect(alertDialog()).not.toBeNull();
    act(() => buttonIn(alertDialog()!, 'Discard changes').click());
    await flush();
    expect(action).toHaveBeenCalledOnce();
    expect(action2).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel2).toHaveBeenCalledOnce();
  });
  it('consumes the echoed initialCategory after a manual Model switch without prompting', async () => {
    const onNavigationChange = vi.fn();
    const { container, rerender } = await renderManagedSettings({
      initialCategory: 'General',
      onNavigationChange,
    });
    setSearchValue(container, 'serve.newSessionModel');
    await flush();
    await chooseModel(container, 'Beta');
    expect(indicator(container)).not.toBeNull();
    clickCategory(container, 'Model');
    expect(onNavigationChange).toHaveBeenCalledWith({ category: 'Model' });
    expect(alertDialog()).toBeNull();
    expect(modelSelect(container)?.textContent).toContain('Beta');
    await rerender({
      initialCategory: 'Model',
      onNavigationChange,
    });
    expect(alertDialog()).toBeNull();
    expect(indicator(container)).not.toBeNull();
    expect(modelSelect(container)?.textContent).toContain('Beta');
  });
  it('guards external category targets with scope changes and restores both on continue editing', async () => {
    const onNavigationChange = vi.fn();
    const { container, rerender } = await renderManagedSettings({
      initialCategory: 'Model',
      initialScope: 'workspace',
      onNavigationChange,
    });
    await chooseModel(container, 'Beta');
    expect(indicator(container)).not.toBeNull();
    await rerender({
      initialCategory: 'General',
      initialScope: 'user',
      onNavigationChange,
    });
    const dialog = alertDialog();
    expect(dialog).not.toBeNull();
    expect(indicator(container)).not.toBeNull();
    act(() => buttonIn(dialog!, 'Continue editing').click());
    expect(alertDialog()).toBeNull();
    expect(onNavigationChange).toHaveBeenCalledWith({
      category: 'Model',
      scope: 'workspace',
    });
    expect(indicator(container)).not.toBeNull();
    expect(modelSelect(container)?.textContent).toContain('Beta');
  });
  it('restores the previous scope when a deferred guard targets a workspace-only category', async () => {
    const onNavigationChange = vi.fn();
    const { container, rerender } = await renderManagedSettings({
      initialCategory: 'Model',
      initialScope: 'user',
      onNavigationChange,
    });
    await chooseModel(container, 'Beta');
    await rerender({
      initialCategory: 'Workspace',
      initialScope: 'workspace',
      workspaceDirectoriesSection: <div />,
      onNavigationChange,
    });
    const dialog = alertDialog();
    expect(dialog).not.toBeNull();
    act(() => buttonIn(dialog!, 'Continue editing').click());
    expect(alertDialog()).toBeNull();
    expect(onNavigationChange).toHaveBeenCalledWith({
      category: 'Model',
      scope: 'user',
    });
  });
  it('clears the close guard when SettingsMessage unmounts', async () => {
    const registerCloseGuard =
      vi.fn<
        (
          guard: ((action: () => void, onCancel?: () => void) => void) | null,
        ) => void
      >();
    const { unmount } = await renderManagedSettings({ registerCloseGuard });
    expect(registerCloseGuard).toHaveBeenCalledTimes(1);
    expect(registerCloseGuard.mock.calls[0][0]).toEqual(expect.any(Function));
    unmount();
    expect(registerCloseGuard).toHaveBeenCalledTimes(2);
    expect(registerCloseGuard.mock.calls[1][0]).toBeNull();
  });
});
