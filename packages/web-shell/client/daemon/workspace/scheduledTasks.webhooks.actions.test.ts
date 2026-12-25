/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { createDaemonWorkspaceActions } from './actions.js';
function makeActions(
  token?: string,
  features: string[] = ['scheduled_task_owner_selection'],
) {
  return createDaemonWorkspaceActions({
    getClient: () => ({ capabilities: async () => ({ features }) }) as never,
    getWorkspaceCwd: () => '/ws',
    baseUrl: '',
    token,
  });
}
describe('scheduled-task webhook workspace actions', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it('handles get (including 404 webhook_not_configured -> null), upsert, rotate, deliveries, and delete', async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          { error: 'Webhook not configured', code: 'webhook_not_configured' },
          { status: 404 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          webhook: {
            taskId: 't1',
            enabled: true,
            authMode: 'bearer',
            secret: 'qwh_once',
            secretPreview: 'qwh_once…',
            triggerPath: '/workspaces/ws-2/scheduled-tasks/t1/webhook/trigger',
            secretUpdatedAt: 1000,
            createdAt: 1000,
            updatedAt: 1000,
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          webhook: {
            taskId: 't1',
            enabled: true,
            authMode: 'bearer',
            secret: 'qwh_rotated',
            secretPreview: 'qwh_rota…ated',
            triggerPath: '/workspaces/ws-2/scheduled-tasks/t1/webhook/trigger',
            secretUpdatedAt: 2000,
            createdAt: 1000,
            updatedAt: 2000,
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          deliveries: [
            {
              id: 'd1',
              receivedAt: 2001,
              eventType: 'push',
              matched: true,
              status: 'triggered',
              payloadPreview: '{"ref":"main"}',
            },
          ],
          total: 1,
        }),
      )
      .mockResolvedValueOnce(Response.json({ deleted: true, id: 't1' }));
    const actions = makeActions('op-tok');
    await expect(
      actions.getScheduledTaskWebhook!('t1', 'ws-2', 'sess-1'),
    ).resolves.toBeNull();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      '/workspaces/ws-2/scheduled-tasks/t1/webhook?expectedSessionId=sess-1',
    );
    const created = await actions.upsertScheduledTaskWebhook!(
      't1',
      { enabled: true, authMode: 'bearer' },
      'ws-2',
      'sess-1',
    );
    expect(created.secret).toBe('qwh_once');
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).method).toBe('PUT');
    const rotated = await actions.rotateScheduledTaskWebhookSecret!(
      't1',
      'ws-2',
      'sess-1',
    );
    expect(rotated.secret).toBe('qwh_rotated');
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain('/rotate-secret');
    const deliveries = await actions.listScheduledTaskWebhookDeliveries!('t1', {
      workspaceId: 'ws-2',
      expectedSessionId: 'sess-1',
      limit: 50,
    });
    expect(deliveries.total).toBe(1);
    expect(String(fetchMock.mock.calls[3]?.[0])).toContain('limit=50');
    const deleted = await actions.deleteScheduledTaskWebhook!(
      't1',
      'ws-2',
      'sess-1',
    );
    expect(deleted).toBe(true);
    expect((fetchMock.mock.calls[4]?.[1] as RequestInit).method).toBe('DELETE');
  });
  it('throws DaemonHttpError when task itself is missing (404 task_not_found)', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: 'Task not found', code: 'task_not_found' },
        { status: 404 },
      ),
    );
    const actions = makeActions('op-tok');
    await expect(
      actions.getScheduledTaskWebhook!('missing'),
    ).rejects.toBeInstanceOf(DaemonHttpError);
  });
});
