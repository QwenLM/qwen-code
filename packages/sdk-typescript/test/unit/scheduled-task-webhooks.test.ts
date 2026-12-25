/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
import {
  buildScheduledTaskWebhookPath,
  deleteScheduledTaskWebhook,
  getScheduledTaskWebhook,
  listScheduledTaskWebhookDeliveries,
  rotateScheduledTaskWebhookSecret,
  upsertScheduledTaskWebhook,
  type DaemonScheduledTaskWebhookClient,
  type DaemonScheduledTaskWebhookConfig,
} from '../../src/daemon/scheduled-task-webhooks.js';
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
const SAMPLE_CONFIG: DaemonScheduledTaskWebhookConfig = {
  taskId: 'task-1',
  enabled: true,
  authMode: 'bearer',
  secretPreview: 'qwh_abcd…wxyz',
  triggerPath: '/scheduled-tasks/task-1/webhook/trigger',
  secretUpdatedAt: 1_700_000_000_000,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};
describe('scheduled-task-webhooks SDK helpers', () => {
  it('builds primary and workspace-qualified paths with expectedSessionId and limit', () => {
    expect(buildScheduledTaskWebhookPath('task/1')).toBe(
      '/scheduled-tasks/task%2F1/webhook',
    );
    expect(
      buildScheduledTaskWebhookPath('task-1', '/deliveries', {
        workspaceId: 'ws/a',
        expectedSessionId: 'sess-1',
        limit: 20,
      }),
    ).toBe(
      '/workspaces/ws%2Fa/scheduled-tasks/task-1/webhook/deliveries?expectedSessionId=sess-1&limit=20',
    );
    expect(
      buildScheduledTaskWebhookPath('task-1', '', { expectedSessionId: null }),
    ).toBe('/scheduled-tasks/task-1/webhook?expectedSessionId=');
    expect(() => buildScheduledTaskWebhookPath('   ')).toThrow(
      /non-empty string/i,
    );
  });
  it('returns null when webhook is not configured (404 webhook_not_configured) and throws on task 404', async () => {
    const requestRest = vi
      .fn<DaemonScheduledTaskWebhookClient['requestRest']>()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: 'Webhook not configured', code: 'webhook_not_configured' },
          404,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Task not found', code: 'task_not_found' }, 404),
      );
    const client: DaemonScheduledTaskWebhookClient = { requestRest };
    await expect(getScheduledTaskWebhook(client, 'task-1')).resolves.toBeNull();
    await expect(
      getScheduledTaskWebhook(client, 'missing'),
    ).rejects.toBeInstanceOf(DaemonHttpError);
  });
  it('supports upsert, secret rotation, delete, and deliveries listing', async () => {
    const requestRest = vi
      .fn<DaemonScheduledTaskWebhookClient['requestRest']>()
      .mockResolvedValueOnce(
        jsonResponse({
          webhook: { ...SAMPLE_CONFIG, secret: 'qwh_once_secret' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          webhook: { ...SAMPLE_CONFIG, secret: 'qwh_rotated_secret' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          deliveries: [
            {
              id: 'del-1',
              receivedAt: 1_700_000_001_000,
              eventType: 'pull_request',
              matched: true,
              status: 'triggered',
              payloadPreview: '{"action":"opened"}',
            },
          ],
          total: 1,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ deleted: true }));
    const client: DaemonScheduledTaskWebhookClient = { requestRest };
    const created = await upsertScheduledTaskWebhook(
      client,
      'task-1',
      {
        enabled: true,
        authMode: 'hmac_sha256',
        filter: {
          eventTypes: ['pull_request'],
          mode: 'all',
          conditions: [{ path: 'action', operator: 'equals', value: 'opened' }],
        },
      },
      { workspaceId: 'ws-1', expectedSessionId: 'sess-1' },
    );
    expect(created.secret).toBe('qwh_once_secret');
    expect(requestRest).toHaveBeenNthCalledWith(
      1,
      '/workspaces/ws-1/scheduled-tasks/task-1/webhook?expectedSessionId=sess-1',
      expect.objectContaining({ method: 'PUT' }),
    );
    const rotated = await rotateScheduledTaskWebhookSecret(client, 'task-1');
    expect(rotated.secret).toBe('qwh_rotated_secret');
    expect(requestRest).toHaveBeenNthCalledWith(
      2,
      '/scheduled-tasks/task-1/webhook/rotate-secret',
      expect.objectContaining({ method: 'POST' }),
    );
    const deliveries = await listScheduledTaskWebhookDeliveries(
      client,
      'task-1',
      { limit: 10 },
    );
    expect(deliveries.total).toBe(1);
    expect(deliveries.deliveries[0]?.id).toBe('del-1');
    expect(await deleteScheduledTaskWebhook(client, 'task-1')).toBe(true);
    expect(requestRest).toHaveBeenNthCalledWith(
      4,
      '/scheduled-tasks/task-1/webhook',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});
