// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonScheduledTask,
  DaemonScheduledTaskWebhookConfig,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ScheduledTasksDialog } from './ScheduledTasksDialog';
import { WebhookCopyButton } from './ScheduledTaskWebhookDialog';
const {
  listScheduledTasks,
  createScheduledTask,
  getScheduledTaskWebhook,
  upsertScheduledTaskWebhook,
  rotateScheduledTaskWebhookSecret,
  deleteScheduledTaskWebhook,
  listScheduledTaskWebhookDeliveries,
  mockWorkspaceState,
  mockActions,
} = vi.hoisted(() => {
  const listScheduledTasks = vi.fn();
  const createScheduledTask = vi.fn();
  const getScheduledTaskWebhook = vi.fn();
  const upsertScheduledTaskWebhook = vi.fn();
  const rotateScheduledTaskWebhookSecret = vi.fn();
  const deleteScheduledTaskWebhook = vi.fn();
  const listScheduledTaskWebhookDeliveries = vi.fn();
  const mockActions = {
    listScheduledTasks,
    createScheduledTask,
    updateScheduledTask: vi.fn(),
    runScheduledTask: vi.fn(),
    deleteScheduledTask: vi.fn(),
    assertScheduledTaskOwnerSelection: vi.fn(async () => undefined),
    getScheduledTaskWebhook,
    upsertScheduledTaskWebhook,
    rotateScheduledTaskWebhookSecret,
    deleteScheduledTaskWebhook,
    listScheduledTaskWebhookDeliveries,
    listAutofixPrWatches: vi.fn(async () => ({ watches: [] })),
    listAutofixPrWatchesBatch: vi.fn(async () => new Map()),
    listChannels: vi.fn(async () => []),
    listSessionGroups: vi.fn(async () => ({
      groups: [],
      colorOptions: ['blue'],
    })),
    loadProviders: vi.fn(async () => ({ providers: [] })),
    loadModelsStatus: vi.fn(async () => ({ models: [] })),
  };
  return {
    listScheduledTasks,
    createScheduledTask,
    getScheduledTaskWebhook,
    upsertScheduledTaskWebhook,
    rotateScheduledTaskWebhookSecret,
    deleteScheduledTaskWebhook,
    listScheduledTaskWebhookDeliveries,
    mockWorkspaceState: {
      baseUrl: 'https://daemon.example',
      client: null,
      capabilities: { features: ['scheduled_task_webhooks'] as string[] },
    },
    mockActions,
  };
});
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => mockWorkspaceState,
  useWorkspaceActions: () => mockActions,
}));
const dm = listScheduledTaskWebhookDeliveries;
const SAMPLE_TASK: DaemonScheduledTask = {
  id: 'task-1',
  name: 'Daily PR patrol',
  cron: '0 9 * * *',
  prompt: 'Inspect open pull requests.',
  recurring: true,
  enabled: true,
  createdAt: 1_700_000_000_000,
  lastFiredAt: null,
  nextRunAt: 1_700_003_600_000,
  sessionId: 'sess-1',
  sessionMode: 'persistent',
  runs: [],
};
function renderWithProviders(ui: React.ReactElement) {
  const portalEl = document.createElement('div');
  portalEl.dataset.testid = 'custom-portal-root';
  document.body.appendChild(portalEl);
  return {
    portalEl,
    ...render(
      <WebShellPortalRootContext.Provider value={portalEl}>
        <I18nProvider language="en">{ui}</I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  };
}
function webhookConfig(
  secretPreview: string,
  overrides: Partial<DaemonScheduledTaskWebhookConfig> = {},
): DaemonScheduledTaskWebhookConfig {
  return {
    taskId: 'task-1',
    enabled: true,
    authMode: 'bearer',
    secretPreview,
    triggerPath: '/scheduled-tasks/task-1/webhook/trigger',
    secretUpdatedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}
const renderWebhookDialog = (onOpenSession?: (id: string) => void) =>
  renderWithProviders(
    <ScheduledTasksDialog
      onRunPrompt={vi.fn()}
      onError={vi.fn()}
      onOpenSession={onOpenSession}
      webhooksAvailable
    />,
  );
async function openWebhookDialog() {
  renderWebhookDialog();
  await screen.findByText('Daily PR patrol');
  fireEvent.keyDown(screen.getByRole('button', { name: 'More task actions' }), {
    key: 'Enter',
  });
  fireEvent.click(screen.getByRole('menuitem', { name: /^webhook/i }));
}
const defer = <T = unknown,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const deliveryRow = (id: string, eventType: string) => ({
  id,
  receivedAt: 1,
  eventType,
  matched: true,
  status: 'triggered',
});
const clickButton = (name: RegExp) =>
  fireEvent.click(screen.getByRole('button', { name }));
const findSave = () => screen.findByRole('button', { name: /save webhook/i });
const getSaveButton = () =>
  screen.getByRole('button', { name: /save webhook/i }) as HTMLButtonElement;
const change = (el: HTMLElement, value: string) =>
  fireEvent.change(el, { target: { value } });
const clickTab = (name: RegExp) =>
  fireEvent.click(screen.getByRole('tab', { name }));
const settleList = (d: ReturnType<typeof defer>, eventType: string) =>
  act(async () => {
    d.resolve({ deliveries: [deliveryRow('r', eventType)], total: 1 });
  });
describe('ScheduledTasksDialog templates and webhooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listScheduledTasks.mockResolvedValue([SAMPLE_TASK]);
    createScheduledTask.mockResolvedValue({ ...SAMPLE_TASK, id: 'task-new' });
    getScheduledTaskWebhook.mockResolvedValue(null);
    listScheduledTaskWebhookDeliveries.mockResolvedValue({
      deliveries: [],
      total: 0,
    });
  });
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });
  it('keeps templates off the main task list and pre-fills prompt, name, and schedule inside the create form', async () => {
    renderWithProviders(
      <ScheduledTasksDialog onRunPrompt={vi.fn()} onError={vi.fn()} />,
    );
    await screen.findByText('Daily PR patrol');
    // No permanent template footprint on the main list screen.
    expect(screen.queryByTestId('scheduled-task-templates')).toBeNull();
    clickButton(/new scheduled task/i);
    const templates = await screen.findByTestId('scheduled-task-templates');
    expect(templates).toBeTruthy();
    clickButton(/dependency security audit/i);
    const nameInput = screen.getByLabelText(/^name$/i) as HTMLInputElement;
    expect(nameInput.value).toBe('Dependency security audit');
    // User can edit the pre-filled name before creating.
    fireEvent.change(nameInput, { target: { value: 'Custom security audit' } });
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }));
    await waitFor(() => {
      expect(createScheduledTask).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Custom security audit',
          cron: '30 9 * * 1',
          prompt: expect.stringMatching(/security advisories/i),
        }),
        undefined,
      );
    });
  });
  it('restores focus to the card More button after closing the Webhook dialog', async () => {
    renderWebhookDialog();
    await screen.findByText('Daily PR patrol');
    const more = screen.getByRole('button', { name: 'More task actions' });
    fireEvent.keyDown(more, { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: /^webhook/i }));
    await screen.findByText(/external webhook trigger/i);
    fireEvent.click(screen.getByRole('button', { name: /^close$/i }));
    await waitFor(() => expect(document.activeElement).toBe(more));
  });
  it('configures webhook filters, reveals one-time secret on create/rotate, and inspects redacted deliveries', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const createdConfig = webhookConfig('qwh_init…alue', {
      authMode: 'hmac_sha256',
      secret: 'qwh_initial_secret_value',
      filter: {
        eventTypes: ['pull_request'],
        mode: 'all',
        conditions: [{ path: 'action', operator: 'equals', value: 'opened' }],
      },
    });
    upsertScheduledTaskWebhook.mockResolvedValue(createdConfig);
    rotateScheduledTaskWebhookSecret.mockResolvedValue({
      ...createdConfig,
      secret: 'qwh_rotated_secret_value',
      secretPreview: 'qwh_rota…alue',
    });
    listScheduledTaskWebhookDeliveries.mockResolvedValue({
      deliveries: [
        {
          id: 'del-1',
          receivedAt: 1_700_000_123_000,
          eventType: 'pull_request',
          matched: true,
          status: 'triggered',
          runSessionId: 'sess-run-9',
          payloadPreview: '{"action":"opened","token":"[REDACTED]"}',
          headers: { 'x-github-event': 'pull_request' },
        },
      ],
      total: 1,
    });
    const onOpenSession = vi.fn();
    const { portalEl } = renderWebhookDialog(onOpenSession);
    await screen.findByText('Daily PR patrol');
    fireEvent.keyDown(
      screen.getByRole('button', { name: 'More task actions' }),
      { key: 'Enter' },
    );
    fireEvent.click(screen.getByRole('menuitem', { name: /^webhook/i }));
    const dialogHeading = await screen.findByText(/external webhook trigger/i);
    expect(portalEl.contains(dialogHeading)).toBe(true);
    // Copy trigger URL once webhook config finishes loading
    const copyUrlBtn = await screen.findByRole('button', { name: /copy url/i });
    fireEvent.click(copyUrlBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        'https://daemon.example/scheduled-tasks/task-1/webhook/trigger',
      );
    });
    // Configure auth mode + event type + payload condition
    change(screen.getByLabelText(/authentication/i), 'hmac_sha256');
    change(screen.getByLabelText(/allowed event types/i), 'pull_request');
    fireEvent.click(screen.getByRole('button', { name: /add condition/i }));
    change(screen.getByPlaceholderText(/field path/i), 'action');
    change(screen.getByPlaceholderText(/expected value/i), 'opened');
    fireEvent.click(screen.getByRole('button', { name: /save webhook/i }));
    await waitFor(() => {
      expect(upsertScheduledTaskWebhook).toHaveBeenCalledWith(
        'task-1',
        {
          enabled: true,
          authMode: 'hmac_sha256',
          filter: {
            eventTypes: ['pull_request'],
            mode: 'all',
            conditions: [
              { path: 'action', operator: 'equals', value: 'opened' },
            ],
          },
        },
        undefined,
        'sess-1',
      );
    });
    // One-time secret banner shown
    await screen.findByText('qwh_initial_secret_value');
    // Rotate secret with confirmation
    fireEvent.click(screen.getByRole('button', { name: /rotate secret/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm rotate/i }));
    await screen.findByText('qwh_rotated_secret_value');
    // Switch to Deliveries tab and inspect redacted payload + open session
    fireEvent.click(screen.getByRole('tab', { name: /deliveries/i }));
    await screen.findByText('pull_request');
    fireEvent.click(screen.getByRole('button', { name: /payload preview/i }));
    await screen.findByText(/\[REDACTED\]/);
    fireEvent.click(screen.getByRole('button', { name: /open session/i }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-run-9');
  });
  it('shows masked secret preview on reload and deletes webhook after confirmation', async () => {
    getScheduledTaskWebhook.mockResolvedValue(webhookConfig('qwh_mask…1234'));
    deleteScheduledTaskWebhook.mockResolvedValue(true);
    await openWebhookDialog();
    await screen.findByText('qwh_mask…1234');
    expect(getScheduledTaskWebhook).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /remove webhook/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm remove/i }));
    await waitFor(() => {
      expect(deleteScheduledTaskWebhook).toHaveBeenCalledWith(
        'task-1',
        undefined,
        'sess-1',
      );
    });
  });
  it('blocks saving when webhook config loading fails and recovers after retry', async () => {
    getScheduledTaskWebhook.mockRejectedValueOnce(new Error('Load timed out'));
    const existingConfig = webhookConfig('qwh_retry…9999', {
      enabled: false,
      authMode: 'hmac_sha256',
      filter: {
        eventTypes: ['pull_request'],
        mode: 'all',
        conditions: [{ path: 'action', operator: 'equals', value: 'opened' }],
      },
    });
    getScheduledTaskWebhook.mockResolvedValueOnce(existingConfig);
    await openWebhookDialog();
    await screen.findByText('Load timed out');
    const saveButton = getSaveButton();
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    expect(upsertScheduledTaskWebhook).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^retry$/i }));
    await screen.findByText('qwh_retry…9999');
    expect(getSaveButton().disabled).toBe(false);
  });
  it('keeps config saving independent from webhook delivery loading failures', async () => {
    const existingConfig = webhookConfig('qwh_deliv…8888');
    getScheduledTaskWebhook.mockResolvedValue(existingConfig);
    listScheduledTaskWebhookDeliveries.mockRejectedValue(
      new Error('Deliveries timed out'),
    );
    upsertScheduledTaskWebhook.mockResolvedValue(existingConfig);
    await openWebhookDialog();
    await screen.findByText('qwh_deliv…8888');
    fireEvent.click(screen.getByRole('tab', { name: /deliveries/i }));
    await screen.findByText('Deliveries timed out');
    fireEvent.click(screen.getByRole('tab', { name: /configuration/i }));
    const saveButton = getSaveButton();
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);
    await waitFor(() => {
      expect(upsertScheduledTaskWebhook).toHaveBeenCalled();
    });
  });
  it('disables webhook saving for an unbound task', async () => {
    listScheduledTasks.mockResolvedValue([{ ...SAMPLE_TASK, sessionId: null }]);
    getScheduledTaskWebhook.mockResolvedValue(null);
    await openWebhookDialog();
    await screen.findByText(/has no bound session yet/i);
    const saveButton = getSaveButton();
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    expect(upsertScheduledTaskWebhook).not.toHaveBeenCalled();
  });
  it('blocks saving while webhook deletion is in flight', async () => {
    const existingConfig = webhookConfig('qwh_del…7777');
    getScheduledTaskWebhook.mockResolvedValue(existingConfig);
    let resolveDelete!: (deleted: boolean) => void;
    deleteScheduledTaskWebhook.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveDelete = resolve;
      }),
    );
    await openWebhookDialog();
    await screen.findByText('qwh_del…7777');
    fireEvent.click(screen.getByRole('button', { name: /remove webhook/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm remove/i }));
    await waitFor(() => {
      expect(deleteScheduledTaskWebhook).toHaveBeenCalledTimes(1);
    });
    const saveButton = getSaveButton();
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    expect(upsertScheduledTaskWebhook).not.toHaveBeenCalled();
    resolveDelete(true);
    await waitFor(() => {
      expect(screen.queryByText(/external webhook trigger/i)).toBeNull();
    });
  });
  it('keeps unsaved filter edits across rotation and slow save responses', async () => {
    const existingConfig = webhookConfig('qwh_keep…1111', {
      filter: { eventTypes: ['push'] },
    });
    getScheduledTaskWebhook.mockResolvedValue(existingConfig);
    rotateScheduledTaskWebhookSecret.mockResolvedValue({
      ...existingConfig,
      secret: 'qwh_rotated_keep_secret',
      secretPreview: 'qwh_rota…cret',
    });
    await openWebhookDialog();
    await screen.findByText('qwh_keep…1111');
    const eventsInput = screen.getByLabelText(
      /allowed event types/i,
    ) as HTMLInputElement;
    expect(eventsInput.value).toBe('push');
    fireEvent.change(eventsInput, { target: { value: 'release' } });
    fireEvent.click(screen.getByRole('button', { name: /rotate secret/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm rotate/i }));
    await screen.findByText('qwh_rotated_keep_secret');
    expect(eventsInput.value).toBe('release');
    let resolveSave!: (value: DaemonScheduledTaskWebhookConfig) => void;
    upsertScheduledTaskWebhook.mockReturnValue(
      new Promise<DaemonScheduledTaskWebhookConfig>((resolve) => {
        resolveSave = resolve;
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: /save webhook/i }));
    await waitFor(() => {
      expect(upsertScheduledTaskWebhook).toHaveBeenCalledTimes(1);
    });
    fireEvent.change(eventsInput, { target: { value: 'draft-while-saving' } });
    resolveSave({ ...existingConfig, filter: { eventTypes: ['release'] } });
    await waitFor(() => {
      expect(getSaveButton().disabled).toBe(false);
    });
    expect(eventsInput.value).toBe('draft-while-saving');
  });
  it('explains the recurring-only limit and disables saving for a one-shot task', async () => {
    listScheduledTasks.mockResolvedValue([
      { ...SAMPLE_TASK, recurring: false },
    ]);
    getScheduledTaskWebhook.mockResolvedValue(null);
    await openWebhookDialog();
    await screen.findByText(/one-shot tasks cannot use webhook triggers/i);
    const saveButton = getSaveButton();
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    expect(upsertScheduledTaskWebhook).not.toHaveBeenCalled();
  });
  it('uses the saved auth mode in the copied curl example after rotation without reverting draft edits', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const config = webhookConfig('qwh_save…1234');
    getScheduledTaskWebhook.mockResolvedValue(config);
    rotateScheduledTaskWebhookSecret.mockResolvedValue({
      ...config,
      secret: 'qwh_rotated_curl_secret',
      secretPreview: 'qwh_rota…cret',
    });
    await openWebhookDialog();
    await screen.findByText('qwh_save…1234');
    const authSelect = screen.getByLabelText(
      /authentication/i,
    ) as HTMLSelectElement;
    fireEvent.change(authSelect, { target: { value: 'hmac_sha256' } });
    fireEvent.click(screen.getByRole('button', { name: /rotate secret/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm rotate/i }));
    await screen.findByText('qwh_rotated_curl_secret');
    fireEvent.click(screen.getByRole('button', { name: /copy curl/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining(
          'Authorization: Bearer qwh_rotated_curl_secret',
        ),
      );
    });
    expect(writeText.mock.calls[0]?.[0]).not.toContain('X-Qwen-Signature');
    expect(authSelect.value).toBe('hmac_sha256');
  });
  it('keeps the dialog open when delete reports no deletion', async () => {
    getScheduledTaskWebhook.mockResolvedValue(webhookConfig('qwh_keep…5678'));
    deleteScheduledTaskWebhook.mockResolvedValue(false);
    await openWebhookDialog();
    await screen.findByText('qwh_keep…5678');
    fireEvent.click(screen.getByRole('button', { name: /remove webhook/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm remove/i }));
    await screen.findByText('Failed to remove webhook configuration.');
    expect(screen.getByText(/external webhook trigger/i)).toBeTruthy();
  });
  it('keeps newer delivery results when an earlier tab-triggered load resolves last', async () => {
    await openWebhookDialog();
    await findSave();
    const [d1, d2] = [defer(), defer()];
    dm.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    clickTab(/deliveries/i);
    clickTab(/^configuration$/i);
    clickTab(/deliveries/i);
    await settleList(d2, 'fresh-event-type');
    await screen.findByText('fresh-event-type');
    await settleList(d1, 'stale-event-type');
    expect(screen.queryByText('stale-event-type')).toBeNull();
  });
  it('ignores stale initial-effect deliveries that resolve after a newer tab load', async () => {
    const [d0, d1] = [defer(), defer()];
    dm.mockReturnValueOnce(d0.promise).mockReturnValueOnce(d1.promise);
    await openWebhookDialog();
    await waitFor(() => expect(dm).toHaveBeenCalledTimes(1));
    clickTab(/deliveries/i);
    await waitFor(() => expect(dm).toHaveBeenCalledTimes(2));
    await settleList(d1, 'fresh-after-tab');
    await screen.findByText('fresh-after-tab');
    expect(
      (screen.getByRole('button', { name: /refresh/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    await settleList(d0, 'stale-initial-effect');
    expect(screen.queryByText('stale-initial-effect')).toBeNull();
  });
  it('ignores stale initial-effect delivery errors that settle after a newer tab load', async () => {
    let reject0!: (err: unknown) => void;
    const d0 = new Promise<never>((_, reject) => (reject0 = reject));
    d0.catch(() => undefined);
    const d1 = defer();
    dm.mockReturnValueOnce(d0).mockReturnValueOnce(d1.promise);
    await openWebhookDialog();
    await waitFor(() => expect(dm).toHaveBeenCalledTimes(1));
    clickTab(/deliveries/i);
    await waitFor(() => expect(dm).toHaveBeenCalledTimes(2));
    await settleList(d1, 'fresh-after-tab');
    await act(async () => reject0(new Error('stale-err')));
    await screen.findByText('fresh-after-tab');
    expect(screen.queryByText('stale-err')).toBeNull();
  });
  it('keeps loading state owned by the newest delivery load until it resolves', async () => {
    await openWebhookDialog();
    await findSave();
    const [d1, d2] = [defer(), defer()];
    dm.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    clickTab(/deliveries/i);
    clickTab(/^configuration$/i);
    clickTab(/deliveries/i);
    await settleList(d1, 'older-loading-row');
    const rBtn = screen.getByRole('button', {
      name: /refresh/i,
    }) as HTMLButtonElement;
    expect(rBtn.disabled).toBe(true);
    expect(screen.getByText('Loading deliveries…')).toBeTruthy();
    await settleList(d2, 'newest-loading-row');
    await screen.findByText('newest-loading-row');
    expect(rBtn.disabled).toBe(false);
  });
  it('ignores pre-reset delivery loads after retrying a failed config load', async () => {
    getScheduledTaskWebhook
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValue(null);
    await openWebhookDialog();
    const retry = await screen.findByRole('button', { name: /retry/i });
    const d1 = defer();
    dm.mockReturnValueOnce(d1.promise);
    clickTab(/deliveries/i);
    await waitFor(() => expect(dm).toHaveBeenCalledTimes(2));
    fireEvent.click(retry);
    await waitFor(() => expect(dm).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    await settleList(d1, 'pre-reset-stale-row');
    expect(screen.getByRole('tab', { name: /deliveries/i }).textContent).toBe(
      'Deliveries',
    );
    expect(screen.queryByText('pre-reset-stale-row')).toBeNull();
  });
  it('preserves comma-containing event type names when the field was not edited', async () => {
    const config = webhookConfig('qwh_order…1234', {
      filter: { mode: 'all', eventTypes: ['order,shipped'] },
    });
    getScheduledTaskWebhook.mockResolvedValue(config);
    upsertScheduledTaskWebhook.mockResolvedValue(config);
    await openWebhookDialog();
    fireEvent.click(await findSave());
    await waitFor(() =>
      expect(upsertScheduledTaskWebhook).toHaveBeenCalledTimes(1),
    );
    expect(
      upsertScheduledTaskWebhook.mock.calls[0]?.[1]?.filter?.eventTypes,
    ).toEqual(['order,shipped']);
  });
  it('blocks both Escape and delivery navigation while a secret rotation is in flight', async () => {
    getScheduledTaskWebhook.mockResolvedValue(webhookConfig('qwh_old…1234'));
    const open = vi.fn();
    dm.mockResolvedValue({
      deliveries: [{ ...deliveryRow('recent', 'push'), runSessionId: 'run' }],
      total: 1,
    });
    renderWebhookDialog(open);
    fireEvent.keyDown(
      await screen.findByRole('button', { name: 'More task actions' }),
      { key: 'Enter' },
    );
    fireEvent.click(screen.getByRole('menuitem', { name: /^webhook/i }));
    fireEvent.click(
      await screen.findByRole('button', { name: /rotate secret/i }),
    );
    const rotated = defer<DaemonScheduledTaskWebhookConfig>();
    rotateScheduledTaskWebhookSecret.mockReturnValueOnce(rotated.promise);
    fireEvent.click(screen.getByRole('button', { name: /confirm rotate/i }));
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    expect(screen.getByRole('button', { name: /rotating/i })).toBeTruthy();
    clickTab(/deliveries/i);
    expect(screen.queryByRole('button', { name: /open session/i })).toBeNull();
    expect(
      screen
        .getByRole('tab', { name: /deliveries/i })
        .getAttribute('aria-selected'),
    ).toBe('false');
    await act(async () =>
      rotated.resolve(
        webhookConfig('qwh_new…1234', { secret: 'qwh_new_secret_once' }),
      ),
    );
    await screen.findByText('qwh_new_secret_once');
    clickTab(/deliveries/i);
    fireEvent.click(
      await screen.findByRole('button', { name: /open session/i }),
    );
    expect(open).toHaveBeenCalledWith('run');
  });
  it('forwards ref through WebhookCopyButton to the underlying HTMLButtonElement', () => {
    const buttonRef = React.createRef<HTMLButtonElement>();
    renderWithProviders(
      <WebhookCopyButton
        ref={buttonRef}
        value="https://example.invalid/trigger"
        idleLabel="Copy"
        copiedLabel="Copied"
        failedLabel="Failed"
      />,
    );
    expect(buttonRef.current).toBeInstanceOf(HTMLButtonElement);
  });
});
