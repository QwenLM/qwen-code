// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  DaemonClient,
  DaemonInboxAgentSettingsView,
} from '@qwen-code/sdk/daemon';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxLearningPanel } from './InboxLearningPanel';

afterEach(cleanup);
const item = {
  workspaceId: 'alpha',
  eventKind: 'pr_attention',
  routine: 'maintenance',
  preference: 'flash',
};
const draft = { ...item, confidence: 'explicit', reviewReason: null };
const token = 'a'.repeat(64);
const result = { drafts: [draft], token };
const choose = (value: string) =>
  fireEvent.change(screen.getByLabelText('Filter by project'), {
    target: { value },
  });
const preview = () => fireEvent.click(screen.getByText('Preview preference'));
const input = () => screen.findByLabelText('PR model preferences');
const change = (value: string) =>
  fireEvent.change(screen.getByLabelText('PR model preferences'), {
    target: { value },
  });

async function setup() {
  const empty = { items: [] };
  const learning = {
    listInboxProposals: vi.fn().mockResolvedValue(empty),
    listInboxExperience: vi.fn().mockResolvedValue(empty),
    listInboxEpisodes: vi.fn().mockResolvedValue(empty),
    listInboxObservations: vi.fn().mockResolvedValue({
      items: [],
      summary: {
        totalCount: 0,
        withUsageCount: 0,
        byAction: {},
        byPrSignal: {},
        byModel: [],
        tokens: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      },
    }),
    listInboxKnowledge: vi
      .fn()
      .mockResolvedValue({ ...empty, revision: 'empty' }),
    previewInboxKnowledge: vi.fn().mockResolvedValue(result),
    saveInboxKnowledge: vi.fn(),
    revokeInboxKnowledge: vi.fn(),
    askInboxAgentManager: vi.fn(),
  };
  const client = { inboxLearning: learning } as unknown as DaemonClient;
  const unavailable = vi.fn();
  const panel = (
    enabled = true,
    visible = ['alpha', 'beta'],
    authorized = ['alpha', 'beta'],
    revision = 1,
    refreshToken = 0,
  ) => (
    <I18nProvider language="en">
      <InboxLearningPanel
        client={client}
        view={
          {
            revision,
            workspaceIds: visible,
            settings: { workspaceIds: authorized, learning: { enabled } },
          } as DaemonInboxAgentSettingsView
        }
        onUnavailable={unavailable}
        onRefreshSettings={vi.fn()}
        onSettingsUpdated={vi.fn()}
        refreshToken={refreshToken}
      />
    </I18nProvider>
  );
  const { rerender } = render(panel());
  await waitFor(() =>
    expect(
      screen.getByLabelText('Filter by project').hasAttribute('disabled'),
    ).toBe(false),
  );
  expect(learning.listInboxKnowledge).not.toHaveBeenCalled();
  return {
    learning,
    unavailable,
    update: (...args: Parameters<typeof panel>) => rerender(panel(...args)),
  };
}

it('isolates an older daemon and does not expose errors or fall back to management', async () => {
  const { learning, unavailable } = await setup();
  learning.listInboxKnowledge.mockRejectedValueOnce(
    Object.assign(new Error(token), { status: 404 }),
  );
  choose('alpha');
  await screen.findByText(/does not support preference management/);
  expect(screen.queryByText('Reload preferences')).toBeNull();
  expect(document.body.textContent).not.toContain(token);
  expect(unavailable).not.toHaveBeenCalled();
  expect(learning.askInboxAgentManager).not.toHaveBeenCalled();
  expect(screen.getByText('Experience knowledge')).toBeTruthy();
});

it.each([
  ['no token', { drafts: [draft] }, 'does not support preference management'],
  [
    'ambiguous',
    {
      drafts: [
        {
          ...draft,
          routine: null,
          preference: null,
          reviewReason: 'ambiguous',
          confidence: 'low',
        },
      ],
    },
    'Unclear',
  ],
  [
    'conflict',
    {
      drafts: [
        {
          ...draft,
          preference: null,
          reviewReason: 'conflict',
          confidence: 'low',
        },
      ],
    },
    'Unclear',
  ],
  ['empty', { drafts: [] }, 'Unclear'],
] as const)('rejects %s', async (_, response, message) => {
  const { learning } = await setup();
  learning.previewInboxKnowledge.mockResolvedValueOnce(response);
  choose('alpha');
  await input();
  change('维护用 Flash');
  preview();
  await screen.findByText(new RegExp(message));
  expect(screen.queryByText('Confirm save')).toBeNull();
  expect(learning.saveInboxKnowledge).not.toHaveBeenCalled();
});

it('keeps the draft across a refresh token update while reloading the list', async () => {
  const { learning, update } = await setup();
  choose('alpha');
  await input();
  change('维护用 Flash');
  const before = learning.listInboxKnowledge.mock.calls.length;
  await act(async () => update(true, undefined, undefined, 1, 1));
  const field = (await input()) as HTMLInputElement;
  expect(field.value).toBe('维护用 Flash');
  expect(learning.listInboxKnowledge.mock.calls.length).toBeGreaterThan(before);
});

it('keeps drafts through failures and reload, clearing them only after save', async () => {
  const { learning } = await setup();
  learning.previewInboxKnowledge.mockRejectedValueOnce(new Error('offline'));
  choose('alpha');
  await input();
  change('维护用 Flash');
  preview();
  await screen.findByText('Reload preferences');
  fireEvent.click(screen.getByText('Reload preferences'));
  expect(((await input()) as HTMLInputElement).value).toBe('维护用 Flash');
  learning.saveInboxKnowledge.mockResolvedValueOnce({ saved: true });
  preview();
  await screen.findByText('Confirm save');
  fireEvent.click(screen.getByText('Confirm save'));
  await waitFor(() =>
    expect(
      (screen.getByLabelText('PR model preferences') as HTMLInputElement).value,
    ).toBe(''),
  );
  expect(document.activeElement).toBe(
    screen.getByLabelText('PR model preferences'),
  );
  expect(learning.saveInboxKnowledge).toHaveBeenCalledWith(
    {
      preview: {
        workspaceId: 'alpha',
        eventKind: 'pr_attention',
        source: 'user_preference',
        text: '维护用 Flash',
      },
      token,
      confirmed: true,
    },
    expect.anything(),
  );
});

it('keeps an unsaved draft while revoking, distinguishes items and focuses confirmation', async () => {
  const { learning } = await setup();
  learning.listInboxKnowledge.mockResolvedValueOnce({
    revision: 'r1',
    items: [item, { ...item, prSignal: 'conflict' }],
  });
  choose('alpha');
  await input();
  change('draft text');
  const revokes = await screen.findAllByRole('button', { name: /^Revoke:/ });
  expect(revokes).toHaveLength(2);
  expect(
    new Set(revokes.map((button) => button.getAttribute('aria-label'))).size,
  ).toBe(2);
  const revokeLabel = revokes[0]!.getAttribute('aria-label');
  fireEvent.click(revokes[0]!);
  const confirm = await screen.findByRole('button', {
    name: /^Confirm revocation:/,
  });
  expect(document.activeElement).toBe(confirm);
  fireEvent.click(screen.getByText('Cancel'));
  await waitFor(() =>
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      revokeLabel,
    ),
  );
  expect(((await input()) as HTMLInputElement).value).toBe('draft text');
});

it('discards late replies even after reverting the text and invalidates on signal changes', async () => {
  const { learning } = await setup();
  const pending = Promise.withResolvers<typeof result>();
  learning.previewInboxKnowledge.mockReturnValueOnce(pending.promise);
  choose('alpha');
  await input();
  change('维护用 Flash');
  preview();
  expect(learning.previewInboxKnowledge).toHaveBeenCalledWith(
    {
      workspaceId: 'alpha',
      eventKind: 'pr_attention',
      source: 'user_preference',
      text: '维护用 Flash',
    },
    expect.anything(),
  );
  change('other');
  change('维护用 Flash');
  await act(async () => pending.resolve(result));
  expect(screen.queryByText('Confirm save')).toBeNull();
  preview();
  await screen.findByText('Confirm save');
  fireEvent.change(
    screen.getByText('Any PR signal', { selector: 'option' }).parentElement!,
    { target: { value: 'conflict' } },
  );
  expect(screen.queryByText('Confirm save')).toBeNull();
  expect(learning.saveInboxKnowledge).not.toHaveBeenCalled();
});

it('drops pending previews on project switch and ignores stale lists', async () => {
  const { learning } = await setup();
  const pending = Promise.withResolvers<typeof result>();
  learning.previewInboxKnowledge.mockReturnValueOnce(pending.promise);
  choose('alpha');
  await input();
  change('维护用 Flash');
  preview();
  choose('beta');
  await input();
  await act(async () => pending.resolve(result));
  expect(screen.queryByText('Confirm save')).toBeNull();
  expect(((await input()) as HTMLInputElement).value).toBe('');
  const list = Promise.withResolvers<unknown>();
  learning.listInboxKnowledge.mockReturnValueOnce(list.promise);
  choose('alpha');
  choose('beta');
  await input();
  await act(async () => list.resolve({ items: [item] }));
  expect(screen.queryByText('Revoke')).toBeNull();
});

it('clears confirmations on settings revision, visibility, learning or authorization changes', async () => {
  const { update, learning } = await setup();
  choose('alpha');
  for (const invalidate of [
    () => update(true, undefined, undefined, 2),
    () => update(true, []),
    () => update(false),
    () => update(true, undefined, []),
  ]) {
    await input();
    change('维护用 Flash');
    preview();
    await screen.findByText('Confirm save');
    await act(async () => invalidate());
    expect(screen.queryByText('Confirm save')).toBeNull();
    await act(async () => update());
    expect(screen.queryByText('Confirm save')).toBeNull();
  }
  expect(learning.saveInboxKnowledge).not.toHaveBeenCalled();
});

it('blocks saved conflicts, filters non-PR entries and drops stale revocation after 409', async () => {
  const { learning } = await setup();
  learning.listInboxKnowledge.mockResolvedValueOnce({
    revision: 'r1',
    items: [
      { ...item, preference: 'low_cost' },
      { ...item, eventKind: 'turn_completed' },
    ],
  });
  learning.revokeInboxKnowledge.mockRejectedValueOnce(
    Object.assign(new Error(token), { status: 409 }),
  );
  choose('alpha');
  await input();
  change('维护用 Flash');
  preview();
  await screen.findByText(/Unclear/);
  expect(screen.queryByText('Confirm save')).toBeNull();
  fireEvent.click(screen.getByText('Revoke'));
  change('edited');
  expect(screen.queryByText('Confirm revocation')).toBeNull();
  fireEvent.click(screen.getByText('Revoke'));
  fireEvent.click(screen.getByText('Confirm revocation'));
  await screen.findByText('Reload preferences');
  expect(screen.queryByText('Revoke')).toBeNull();
  expect(document.body.textContent).not.toContain(token);
});
