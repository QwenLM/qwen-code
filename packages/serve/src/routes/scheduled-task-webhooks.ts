/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  appendCronRun,
  annotateCronRunSession,
  generateCronTaskId,
  readCronTasks,
  taskHasLegacyCondition,
  updateCronTasks,
  type CronRunSessionOutcome,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  SessionNotFoundError,
  SystemOverloadedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import { buildGatedManualRunPrompt } from '../support/runtime/scheduled-task-run.js';
import type {
  DaemonScheduledTaskWebhookAuthMode,
  DaemonScheduledTaskWebhookDelivery,
} from '@qwen-code/sdk/daemon';
import type { DaemonLogger } from '../daemon-logger.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
  sendConversationRuntimeUnavailable,
  sendDaemonDrainingError as sendActivityGateError,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  WEBHOOK_MAX_BODY_BYTES,
  SCHEDULED_TASK_WEBHOOK_WRITE_BUDGET_MS,
  ScheduledTaskWebhookGuard,
  ScheduledTaskWebhookStoreError,
  appendScheduledTaskWebhookDelivery,
  buildScheduledTaskWebhookPrompt,
  buildWebhookTriggerPath,
  createWebhookDeliveryRecord,
  deleteScheduledTaskWebhookRecord,
  evaluateWebhookFilter,
  extractSafeWebhookHeaders,
  extractWebhookEventType,
  findScheduledTaskWebhooksByTaskId,
  getScheduledTaskWebhookRecord,
  listScheduledTaskWebhookDeliveryRecords,
  loadScheduledTaskLatestDeliveries,
  redactAndTruncatePayloadPreview,
  reconcileScheduledTaskWebhooks,
  rotateScheduledTaskWebhookRecordSecret,
  scheduledTaskWebhookIdentity,
  toWebhookConfigView,
  upsertScheduledTaskWebhookRecord,
  validateAndNormalizeWebhookFilter,
  verifyWebhookRequestAuth,
  webhookDeliveryStorageKey,
  webhookOwnerStorageKey,
  withScheduledTaskWebhookTaskLock,
} from '../scheduled-task-webhooks.js';
import type {
  ExpectedScheduledTaskOwner,
  ScheduledTaskTarget,
  ScheduledTasksSessionBridge,
} from './scheduled-tasks.js';
import {
  dispatchTaskToFreshSession,
  findScheduledTaskIndex,
  readExpectedScheduledTaskOwner,
  requireOpenGeneration,
  runWithScheduledTaskTarget,
  sendAmbiguousScheduledTaskIdError,
  sendScheduledTaskOverload,
} from './scheduled-tasks.js';

class WebhookTriggerAbortedError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WebhookTriggerAbortedError';
  }
}

export interface RegisterScheduledTaskWebhookManagementDeps {
  prefix: string;
  base: string;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  withTarget: (
    handler: (
      req: Request,
      res: Response,
      target: ScheduledTaskTarget,
    ) => Promise<void>,
  ) => RequestHandler;
}

export function registerScheduledTaskWebhookManagementRoutes(
  app: Application,
  deps: RegisterScheduledTaskWebhookManagementDeps,
): void {
  const { prefix, base, mutate, safeBody, withTarget } = deps;

  const resolveTaskForManagement = async (
    req: Request,
    res: Response,
    target: ScheduledTaskTarget,
  ): Promise<{
    task: DurableCronTask;
    expectedOwner: ExpectedScheduledTaskOwner;
  } | null> => {
    const id = typeof req.params['id'] === 'string' ? req.params['id'] : '';
    if (id.length === 0) {
      res
        .status(400)
        .json({ error: 'Task id is required', code: 'invalid_id' });
      return null;
    }
    const expectedOwner = readExpectedScheduledTaskOwner(req, res);
    if (!expectedOwner) return null;
    const tasks = await runWithScheduledTaskTarget(target, () =>
      readCronTasks(target.workspaceCwd),
    );
    if (!requireOpenGeneration(target, res)) return null;
    const match = findScheduledTaskIndex(tasks, id, expectedOwner);
    if (sendAmbiguousScheduledTaskIdError(res, match.ambiguous)) return null;
    if (match.index < 0) {
      res.status(404).json({ error: 'Task not found', code: 'task_not_found' });
      return null;
    }
    return { task: tasks[match.index]!, expectedOwner };
  };

  const withManagementTarget = (
    handler: (
      req: Request,
      res: Response,
      target: ScheduledTaskTarget,
    ) => Promise<void>,
  ): RequestHandler =>
    withTarget(async (req, res, target) => {
      try {
        await runWithScheduledTaskTarget(target, () =>
          reconcileScheduledTaskWebhooks(target.workspaceCwd),
        );
        await handler(req, res, target);
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        if (error instanceof ScheduledTaskWebhookStoreError) {
          res.status(500).json({ error: error.message, code: error.code });
          return;
        }
        throw error;
      }
    });

  const loadLatestDeliveriesSafely = (
    target: ScheduledTaskTarget,
  ): Promise<Map<string, DaemonScheduledTaskWebhookDelivery>> =>
    runWithScheduledTaskTarget(target, () =>
      loadScheduledTaskLatestDeliveries(target.workspaceCwd).catch(
        () => new Map(),
      ),
    );

  app.get(
    `${base}/:id/webhook`,
    withManagementTarget(async (req, res, target) => {
      const resolved = await resolveTaskForManagement(req, res, target);
      if (!resolved) return;
      const { task } = resolved;
      const sessionId = task.sessionId ?? null;
      const record = await runWithScheduledTaskTarget(target, () =>
        getScheduledTaskWebhookRecord(target.workspaceCwd, task.id, sessionId),
      );
      if (!record) {
        res.status(404).json({
          error: 'Webhook is not configured for this task',
          code: 'webhook_not_configured',
        });
        return;
      }
      const latestMap = await loadLatestDeliveriesSafely(target);
      const workspaceParam =
        typeof req.params['workspace'] === 'string'
          ? req.params['workspace']
          : undefined;
      const triggerPath = buildWebhookTriggerPath(
        prefix,
        workspaceParam,
        task.id,
      );
      const latest = latestMap.get(webhookDeliveryStorageKey(record));
      res.status(200).json({
        webhook: toWebhookConfigView(record, triggerPath, {
          exposeSecret: false,
          latestDelivery: latest,
        }),
      });
    }),
  );

  app.put(
    `${base}/:id/webhook`,
    mutate(),
    withManagementTarget(async (req, res, target) => {
      const id = typeof req.params['id'] === 'string' ? req.params['id'] : '';
      if (id.length === 0) {
        res
          .status(400)
          .json({ error: 'Task id is required', code: 'invalid_id' });
        return;
      }
      const deadline = Date.now() + SCHEDULED_TASK_WEBHOOK_WRITE_BUDGET_MS;
      await runWithScheduledTaskTarget(target, () =>
        withScheduledTaskWebhookTaskLock(
          target.workspaceCwd,
          id,
          async () => {
            const resolved = await resolveTaskForManagement(req, res, target);
            if (!resolved) return;
            const { task } = resolved;
            if (taskHasLegacyCondition(task)) {
              res.status(409).json({
                error:
                  'This task uses the removed isolated run mode with a precondition and cannot configure a webhook. Recreate it first.',
                code: 'task_legacy_unsupported',
              });
              return;
            }
            if (!task.recurring) {
              res.status(409).json({
                error: 'External webhook triggers require a recurring task.',
                code: 'webhook_requires_recurring',
              });
              return;
            }
            if (!task.sessionId) {
              res.status(409).json({
                error:
                  'Bind this task to a dedicated session before configuring a webhook.',
                code: 'webhook_session_unbound',
              });
              return;
            }

            const body = safeBody(req);
            if (typeof body['enabled'] !== 'boolean') {
              res.status(400).json({
                error: '`enabled` must be a boolean',
                code: 'invalid_webhook_enabled',
              });
              return;
            }

            let authMode: DaemonScheduledTaskWebhookAuthMode | undefined;
            if ('authMode' in body && body['authMode'] !== undefined) {
              if (
                body['authMode'] !== 'bearer' &&
                body['authMode'] !== 'hmac_sha256'
              ) {
                res.status(400).json({
                  error: '`authMode` must be "bearer" or "hmac_sha256"',
                  code: 'invalid_webhook_auth_mode',
                });
                return;
              }
              authMode = body['authMode'];
            }

            let clearFilter = false;
            let parsedFilter:
              | ReturnType<typeof validateAndNormalizeWebhookFilter>['value']
              | undefined;
            if ('filter' in body) {
              if (body['filter'] === null) {
                clearFilter = true;
              } else {
                const filterResult = validateAndNormalizeWebhookFilter(
                  body['filter'],
                );
                if (filterResult.error) {
                  res.status(400).json({
                    error: filterResult.error,
                    code: 'invalid_webhook_filter',
                  });
                  return;
                }
                if (filterResult.value === undefined) {
                  clearFilter = true;
                } else {
                  parsedFilter = filterResult.value;
                }
              }
            }

            const sessionId = task.sessionId ?? null;
            const { record, secretGenerated } =
              await runWithScheduledTaskTarget(target, () =>
                upsertScheduledTaskWebhookRecord(
                  target.workspaceCwd,
                  {
                    taskId: task.id,
                    sessionId,
                    enabled: body['enabled'] as boolean,
                    authMode,
                    filter: parsedFilter,
                    clearFilter,
                  },
                  Date.now(),
                  { assertCanCommit: target.assertGenerationOpen, deadline },
                ),
              );
            const latestMap = await loadLatestDeliveriesSafely(target);
            const workspaceParam =
              typeof req.params['workspace'] === 'string'
                ? req.params['workspace']
                : undefined;
            const triggerPath = buildWebhookTriggerPath(
              prefix,
              workspaceParam,
              task.id,
            );
            const latest = latestMap.get(webhookDeliveryStorageKey(record));
            res.status(200).json({
              webhook: toWebhookConfigView(record, triggerPath, {
                exposeSecret: secretGenerated,
                latestDelivery: latest,
              }),
            });
          },
          { deadline },
        ),
      );
    }),
  );

  app.post(
    `${base}/:id/webhook/rotate-secret`,
    mutate(),
    withManagementTarget(async (req, res, target) => {
      const deadline = Date.now() + SCHEDULED_TASK_WEBHOOK_WRITE_BUDGET_MS;
      const resolved = await resolveTaskForManagement(req, res, target);
      if (!resolved) return;
      const { task } = resolved;
      const sessionId = task.sessionId ?? null;
      const rotated = await runWithScheduledTaskTarget(target, () =>
        rotateScheduledTaskWebhookRecordSecret(
          target.workspaceCwd,
          task.id,
          sessionId,
          Date.now(),
          { assertCanCommit: target.assertGenerationOpen, deadline },
        ),
      );
      if (!rotated) {
        res.status(404).json({
          error: 'Webhook is not configured for this task',
          code: 'webhook_not_configured',
        });
        return;
      }
      const latestMap = await loadLatestDeliveriesSafely(target);
      const workspaceParam =
        typeof req.params['workspace'] === 'string'
          ? req.params['workspace']
          : undefined;
      const triggerPath = buildWebhookTriggerPath(
        prefix,
        workspaceParam,
        task.id,
      );
      const latest = latestMap.get(webhookDeliveryStorageKey(rotated));
      res.status(200).json({
        webhook: toWebhookConfigView(rotated, triggerPath, {
          exposeSecret: true,
          latestDelivery: latest,
        }),
      });
    }),
  );

  app.delete(
    `${base}/:id/webhook`,
    mutate(),
    withManagementTarget(async (req, res, target) => {
      const deadline = Date.now() + SCHEDULED_TASK_WEBHOOK_WRITE_BUDGET_MS;
      const resolved = await resolveTaskForManagement(req, res, target);
      if (!resolved) return;
      const { task } = resolved;
      const sessionId = task.sessionId ?? null;
      const deleted = await runWithScheduledTaskTarget(target, () =>
        withScheduledTaskWebhookTaskLock(
          target.workspaceCwd,
          task.id,
          () =>
            deleteScheduledTaskWebhookRecord(
              target.workspaceCwd,
              task.id,
              sessionId,
              {
                assertCanCommit: target.assertGenerationOpen,
                throwOnIndeterminateMissing: true,
                deadline,
              },
            ),
          { deadline },
        ),
      );
      res.status(200).json({ deleted, id: task.id });
    }),
  );

  app.get(
    `${base}/:id/webhook/deliveries`,
    withManagementTarget(async (req, res, target) => {
      const resolved = await resolveTaskForManagement(req, res, target);
      if (!resolved) return;
      const { task } = resolved;
      const sessionId = task.sessionId ?? null;
      const rawLimit = req.query['limit'];
      let limit = 20;
      if (typeof rawLimit === 'string' && rawLimit.trim().length > 0) {
        const parsed = Number(rawLimit);
        if (!Number.isInteger(parsed) || parsed < 1) {
          res.status(400).json({
            error: '`limit` must be a positive integer',
            code: 'invalid_limit',
          });
          return;
        }
        limit = parsed;
      }
      const result = await runWithScheduledTaskTarget(target, () =>
        listScheduledTaskWebhookDeliveryRecords(
          target.workspaceCwd,
          task.id,
          sessionId,
          limit,
        ),
      );
      res.status(200).json(result);
    }),
  );
}

interface RegisterWebhookTriggerBaseDeps {
  prefix: string;
  resolveTarget: (req: Request, res: Response) => ScheduledTaskTarget | null;
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  guard?: ScheduledTaskWebhookGuard;
  daemonLog?: Pick<DaemonLogger, 'info' | 'warn'>;
}

function createRawWebhookBodyParser(): RequestHandler[] {
  const rawParser = express.raw({
    type: () => true,
    limit: WEBHOOK_MAX_BODY_BYTES,
  });
  const handleParserError: express.ErrorRequestHandler = (
    err,
    _req,
    res,
    next,
  ) => {
    if (!err) {
      next();
      return;
    }
    const status =
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 400;
    const type = (err as { type?: unknown }).type;
    if (status === 413 || type === 'entity.too.large') {
      res.status(413).json({
        error: `Webhook payload exceeds ${Math.round(WEBHOOK_MAX_BODY_BYTES / 1024)} KiB limit`,
        code: 'webhook_payload_too_large',
      });
      return;
    }
    res.status(400).json({
      error: 'Failed to read webhook request body',
      code: 'invalid_webhook_body',
    });
  };
  return [rawParser, handleParserError as unknown as RequestHandler];
}

function readRequestIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function registerScheduledTaskWebhookTriggerSurface(
  app: Application,
  deps: RegisterWebhookTriggerBaseDeps,
): void {
  const { prefix, resolveTarget, rateLimiter, daemonLog } = deps;
  const guard = deps.guard ?? new ScheduledTaskWebhookGuard();
  const routePath = `${prefix}/scheduled-tasks/:id/webhook/trigger`;

  app.post(
    routePath,
    (req, res, next) => {
      if (
        rateLimiter &&
        !rateLimiter.checkRate(
          `scheduled-webhook:preauth:${readRequestIp(req)}`,
          'mutation',
        )
      ) {
        res.status(429).json({
          error: 'Rate limit exceeded',
          code: 'rate_limit_exceeded',
          tier: 'mutation',
        });
        return;
      }
      next();
    },
    ...createRawWebhookBodyParser(),
    async (req, res) => {
      const target = resolveTarget(req, res);
      if (!target) return;

      const operation = async () => {
        const receivedAt = Date.now();
        if (!requireOpenGeneration(target, res)) return;
        const id = typeof req.params['id'] === 'string' ? req.params['id'] : '';
        if (id.length === 0) {
          res.status(401).json({
            error: 'Invalid webhook credentials',
            code: 'webhook_unauthorized',
          });
          return;
        }

        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');

        const candidates = await runWithScheduledTaskTarget(target, () =>
          findScheduledTaskWebhooksByTaskId(target.workspaceCwd, id),
        );
        // Evaluate every candidate in constant-time rather than short-circuiting
        // on the first match so callers cannot distinguish missing vs ambiguous ids.
        const matchedRecords = candidates.filter((candidate) =>
          verifyWebhookRequestAuth(req, rawBody, candidate),
        );
        if (matchedRecords.length !== 1) {
          daemonLog?.warn('scheduled task webhook authentication failed', {
            taskId: id,
          });
          res.status(401).json({
            error: 'Invalid webhook credentials',
            code: 'webhook_unauthorized',
          });
          return;
        }
        const webhookRecord = matchedRecords[0]!;
        const ownerSessionId = webhookRecord.sessionId;
        const expectedWebhookId = scheduledTaskWebhookIdentity(webhookRecord);
        const safeHeaders = extractSafeWebhookHeaders(req);
        const rawText = rawBody.toString('utf8');
        const contentType = (req.get('content-type') ?? '').toLowerCase();

        let parsedPayload: unknown = undefined;
        let jsonParseError = false;
        if (rawText.trim().length === 0) {
          parsedPayload = {};
        } else if (
          contentType.includes('application/json') ||
          contentType.includes('+json') ||
          rawText.trimStart().startsWith('{') ||
          rawText.trimStart().startsWith('[')
        ) {
          try {
            parsedPayload = JSON.parse(rawText) as unknown;
          } catch {
            jsonParseError = contentType.includes('json');
          }
        }

        const eventType = extractWebhookEventType(req, parsedPayload);
        const payloadPreview = redactAndTruncatePayloadPreview(
          parsedPayload,
          rawText,
        );

        const recordDelivery = async (input: {
          matched: boolean;
          status:
            | 'triggered'
            | 'filtered'
            | 'rate_limited'
            | 'concurrency_limited'
            | 'disabled'
            | 'failed';
          reason?: string;
          runSessionId?: string;
        }) => {
          const delivery = createWebhookDeliveryRecord({
            receivedAt,
            eventType,
            matched: input.matched,
            status: input.status,
            reason: input.reason,
            runSessionId: input.runSessionId,
            payloadPreview,
            headers: safeHeaders,
          });
          await runWithScheduledTaskTarget(target, () =>
            appendScheduledTaskWebhookDelivery(
              target.workspaceCwd,
              id,
              ownerSessionId,
              delivery,
              expectedWebhookId,
            ),
          ).catch((error) => {
            writeStderrLine(
              `qwen serve: failed to persist webhook delivery for task ${id}: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
          return delivery;
        };

        const taskKey = `${target.workspaceCwd}\0${webhookOwnerStorageKey(id, ownerSessionId)}`;
        const rateCheck = guard.checkAndConsumeRateLimit(taskKey);
        if (!rateCheck.allowed) {
          const delivery = await recordDelivery({
            matched: false,
            status: 'rate_limited',
            reason: 'Per-task webhook rate limit exceeded',
          });
          if (rateCheck.retryAfterSec) {
            res.set('Retry-After', String(rateCheck.retryAfterSec));
          }
          res.status(429).json({
            error: 'Webhook rate limit exceeded for this scheduled task',
            code: 'webhook_rate_limited',
            retryAfterSec: rateCheck.retryAfterSec ?? 60,
            deliveryId: delivery.id,
          });
          return;
        }

        if (jsonParseError) {
          const delivery = await recordDelivery({
            matched: false,
            status: 'failed',
            reason: 'Malformed JSON request body',
          });
          res.status(400).json({
            error: 'Malformed JSON request body',
            code: 'invalid_json',
            deliveryId: delivery.id,
          });
          return;
        }

        if (!webhookRecord.enabled) {
          const delivery = await recordDelivery({
            matched: false,
            status: 'disabled',
            reason: 'Webhook trigger is disabled',
          });
          res.status(409).json({
            error: 'Webhook trigger is disabled for this task',
            code: 'webhook_disabled',
            deliveryId: delivery.id,
          });
          return;
        }

        const tasks = await runWithScheduledTaskTarget(target, () =>
          readCronTasks(target.workspaceCwd),
        );
        const taskMatch = findScheduledTaskIndex(tasks, id, {
          provided: true,
          sessionId: ownerSessionId,
        });
        let task =
          !taskMatch.ambiguous && taskMatch.index >= 0
            ? tasks[taskMatch.index]
            : undefined;
        if (!task) {
          const delivery = await recordDelivery({
            matched: false,
            status: 'disabled',
            reason: 'Scheduled task not found',
          });
          res.status(404).json({
            error: 'Scheduled task not found',
            code: 'task_not_found',
            deliveryId: delivery.id,
          });
          return;
        }
        if (!task.recurring) {
          const delivery = await recordDelivery({
            matched: false,
            status: 'disabled',
            reason: 'Webhook triggers require a recurring task',
          });
          res.status(409).json({
            error: 'Webhook triggers require a recurring task',
            code: 'webhook_requires_recurring',
            deliveryId: delivery.id,
          });
          return;
        }
        if (taskHasLegacyCondition(task) || task.enabled === false) {
          const delivery = await recordDelivery({
            matched: false,
            status: 'disabled',
            reason: 'Scheduled task is disabled',
          });
          res.status(409).json({
            error: 'Scheduled task is disabled',
            code: 'task_disabled',
            deliveryId: delivery.id,
          });
          return;
        }

        const filterEval = evaluateWebhookFilter(
          webhookRecord.filter,
          eventType,
          parsedPayload,
        );
        if (!filterEval.matched) {
          const delivery = await recordDelivery({
            matched: false,
            status: 'filtered',
            reason: filterEval.reason,
          });
          res.status(202).json({
            accepted: true,
            triggered: false,
            status: 'filtered',
            deliveryId: delivery.id,
            ...(filterEval.reason ? { reason: filterEval.reason } : {}),
          });
          return;
        }

        const releaseSlot = guard.tryAcquireConcurrencySlot(taskKey);
        if (!releaseSlot) {
          const delivery = await recordDelivery({
            matched: true,
            status: 'concurrency_limited',
            reason: 'Too many concurrent webhook triggers in flight',
          });
          res.set('Retry-After', '5');
          res.status(429).json({
            error: 'Too many concurrent webhook triggers for this task',
            code: 'webhook_concurrency_limited',
            deliveryId: delivery.id,
          });
          return;
        }

        try {
          const now = receivedAt;
          const runId = generateCronTaskId();
          const deliveryId = generateCronTaskId();
          const buildPromptForTask = (promptTask: DurableCronTask): string =>
            buildScheduledTaskWebhookPrompt({
              taskId: promptTask.id,
              name: promptTask.name,
              prompt: promptTask.gate
                ? buildGatedManualRunPrompt(promptTask.gate, promptTask.prompt)
                : promptTask.prompt,
              deliveryId,
              eventType,
              payloadPreview,
              triggeredAt: now,
            });
          let promptText = buildPromptForTask(task);

          const { bridge } = target;
          const sendPrompt = bridge?.sendPrompt?.bind(bridge);
          if (!bridge || !sendPrompt || !task.sessionId) {
            const delivery = await recordDelivery({
              matched: true,
              status: 'failed',
              reason:
                'Scheduled task session dispatch is unavailable (task must have a bound session)',
            });
            res.status(409).json({
              error:
                'Scheduled task session dispatch is unavailable for webhook trigger',
              code: 'webhook_dispatch_unavailable',
              deliveryId: delivery.id,
            });
            return;
          }

          const dispatchPerRun = async (): Promise<boolean> => {
            let updated: DurableCronTask | undefined;
            let latestTask: DurableCronTask | undefined;
            let blockedRecurring = false;
            let blockedDisabled = false;
            await runWithScheduledTaskTarget(target, () =>
              updateCronTasks(
                target.workspaceCwd,
                (currentTasks) => {
                  const idx = findScheduledTaskIndex(currentTasks, id, {
                    provided: true,
                    sessionId: ownerSessionId,
                  }).index;
                  if (idx < 0) return currentTasks;
                  const current = currentTasks[idx]!;
                  latestTask = current;
                  if (!current.recurring) {
                    blockedRecurring = true;
                    return currentTasks;
                  }
                  if (
                    taskHasLegacyCondition(current) ||
                    current.enabled === false
                  ) {
                    blockedDisabled = true;
                    return currentTasks;
                  }
                  if (current.sessionMode !== 'per_run') {
                    return currentTasks;
                  }
                  updated = current;
                  return currentTasks;
                },
                { assertCanCommit: target.assertGenerationOpen },
              ),
            );
            if (blockedRecurring) {
              const delivery = await recordDelivery({
                matched: false,
                status: 'disabled',
                reason: 'Webhook triggers require a recurring task',
              });
              res.status(409).json({
                error: 'Webhook triggers require a recurring task',
                code: 'webhook_requires_recurring',
                deliveryId: delivery.id,
              });
              return true;
            }
            if (blockedDisabled) {
              const delivery = await recordDelivery({
                matched: false,
                status: 'disabled',
                reason: 'Scheduled task is disabled',
              });
              res.status(409).json({
                error: 'Scheduled task is disabled',
                code: 'task_disabled',
                deliveryId: delivery.id,
              });
              return true;
            }
            if (!updated) {
              if (latestTask) {
                task = latestTask;
                promptText = buildPromptForTask(task);
                return false;
              }
              const delivery = await recordDelivery({
                matched: true,
                status: 'failed',
                reason: 'Scheduled task removed before dispatch',
              });
              res.status(404).json({
                error: 'Scheduled task not found',
                code: 'task_not_found',
                deliveryId: delivery.id,
              });
              return true;
            }
            const dispatchTask = updated;
            promptText = buildPromptForTask(dispatchTask);
            const persistOutcome = async (outcome: CronRunSessionOutcome) => {
              await runWithScheduledTaskTarget(target, () =>
                updateCronTasks(target.workspaceCwd, (currentTasks) =>
                  currentTasks.map((candidate) => {
                    if (
                      candidate.id !== dispatchTask.id ||
                      (candidate.sessionId ?? null) !==
                        (dispatchTask.sessionId ?? null)
                    ) {
                      return candidate;
                    }
                    const runs = Array.isArray(candidate.runs)
                      ? candidate.runs
                      : [];
                    const nextRuns = runs.some((run) => run.runId === runId)
                      ? (annotateCronRunSession(candidate, now, outcome, runId)
                          .runs ?? [])
                      : appendCronRun(runs, {
                          at: now,
                          runId,
                          kind: 'manual',
                          ...(outcome.sessionId
                            ? { sessionId: outcome.sessionId }
                            : {}),
                          ...(outcome.dispatchFailed
                            ? { sessionDispatchFailed: true }
                            : {}),
                        });
                    return {
                      ...candidate,
                      runs: nextRuns,
                      lastFiredAt: Math.max(candidate.lastFiredAt ?? 0, now),
                    };
                  }),
                ),
              );
            };
            const revalidateBeforePrompt = async () => {
              let latestTasks: DurableCronTask[] = [];
              await runWithScheduledTaskTarget(target, () =>
                updateCronTasks(
                  target.workspaceCwd,
                  (currentTasks) => {
                    latestTasks = currentTasks;
                    return currentTasks;
                  },
                  { assertCanCommit: target.assertGenerationOpen },
                ),
              );
              const match = findScheduledTaskIndex(latestTasks, id, {
                provided: true,
                sessionId: ownerSessionId,
              });
              const latest =
                !match.ambiguous && match.index >= 0
                  ? latestTasks[match.index]
                  : undefined;
              if (!latest) {
                throw new WebhookTriggerAbortedError(
                  404,
                  'task_not_found',
                  'Scheduled task not found',
                );
              }
              if (!latest.recurring) {
                throw new WebhookTriggerAbortedError(
                  409,
                  'webhook_requires_recurring',
                  'Webhook triggers require a recurring task',
                );
              }
              if (taskHasLegacyCondition(latest) || latest.enabled === false) {
                throw new WebhookTriggerAbortedError(
                  409,
                  'task_disabled',
                  'Scheduled task is disabled',
                );
              }
              if (latest.sessionMode !== 'per_run') {
                throw new WebhookTriggerAbortedError(
                  409,
                  'webhook_task_changed',
                  'Scheduled task mode changed before dispatch',
                );
              }
              if (
                (latest.modelServiceId ?? null) !==
                (dispatchTask.modelServiceId ?? null)
              ) {
                throw new WebhookTriggerAbortedError(
                  409,
                  'webhook_task_changed',
                  'Scheduled task model changed before dispatch',
                );
              }
              return {
                promptText: buildPromptForTask(latest),
                taskName: latest.name,
              };
            };
            let childSessionId: string;
            try {
              childSessionId = await dispatchTaskToFreshSession(
                target,
                dispatchTask,
                {
                  promptText,
                  triggeredAt: now,
                  revalidateBeforePrompt,
                },
              );
            } catch (error) {
              if (isGenerationClosedError(error)) {
                sendGenerationClosedError(res, error);
                return true;
              }
              if (error instanceof WebhookTriggerAbortedError) {
                const delivery = await recordDelivery({
                  matched: false,
                  status: 'disabled',
                  reason: error.message,
                });
                res.status(error.statusCode).json({
                  error: error.message,
                  code: error.code,
                  deliveryId: delivery.id,
                });
                return true;
              }
              const reason =
                error instanceof Error ? error.message : String(error);
              const delivery = await recordDelivery({
                matched: true,
                status: 'failed',
                reason,
              });
              if (error instanceof SystemOverloadedError) {
                sendScheduledTaskOverload(res, error, `POST ${routePath}`);
                return true;
              }
              res.status(500).json({
                error: 'Failed to dispatch webhook trigger to fresh session',
                code: 'webhook_dispatch_failed',
                deliveryId: delivery.id,
              });
              return true;
            }
            await persistOutcome({ sessionId: childSessionId }).catch(
              (persistError) => {
                writeStderrLine(
                  `qwen serve: POST ${routePath} could not attribute fresh session ${childSessionId}: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
                );
              },
            );
            const delivery = createWebhookDeliveryRecord({
              id: deliveryId,
              receivedAt: now,
              eventType,
              matched: true,
              status: 'triggered',
              runSessionId: childSessionId,
              payloadPreview,
              headers: safeHeaders,
            });
            await runWithScheduledTaskTarget(target, () =>
              appendScheduledTaskWebhookDelivery(
                target.workspaceCwd,
                id,
                ownerSessionId,
                delivery,
                expectedWebhookId,
              ),
            ).catch((deliveryError) => {
              writeStderrLine(
                `qwen serve: POST ${routePath} could not persist triggered webhook delivery ${delivery.id}: ${deliveryError instanceof Error ? deliveryError.message : String(deliveryError)}`,
              );
            });
            daemonLog?.info('scheduled task webhook triggered (per_run)', {
              taskId: id,
              deliveryId: delivery.id,
              runSessionId: childSessionId,
            });
            res.status(202).json({
              accepted: true,
              triggered: true,
              status: 'triggered',
              deliveryId: delivery.id,
              runSessionId: childSessionId,
            });
            return true;
          };

          if (task.sessionMode === 'per_run') {
            if (await dispatchPerRun()) return;
          }

          // Persistent bound-session mode: ensure session is alive and not
          // waiting on a pending user interaction before queueing a prompt.
          type SessionSummary = ReturnType<
            ScheduledTasksSessionBridge['getSessionSummary']
          >;
          const rejectUnavailableSummary = async (
            candidate: SessionSummary,
          ): Promise<boolean> => {
            if (
              candidate.workspaceCwd === target.workspaceCwd &&
              candidate.hasActivePrompt !== true &&
              (candidate.pendingInteractionCount ?? 0) === 0
            ) {
              return false;
            }
            const workspaceMismatch =
              candidate.workspaceCwd !== target.workspaceCwd;
            const reason = workspaceMismatch
              ? 'Bound session workspace mismatch'
              : candidate.hasActivePrompt === true
                ? 'Bound session already has an active turn'
                : 'Bound session has pending interaction';
            const status = workspaceMismatch ? 'failed' : 'concurrency_limited';
            const delivery = await recordDelivery({
              matched: true,
              status,
              reason,
            });
            if (status === 'concurrency_limited') {
              res.set('Retry-After', '5');
            }
            res.status(status === 'concurrency_limited' ? 429 : 409).json({
              error: reason,
              code:
                status === 'concurrency_limited'
                  ? 'webhook_concurrency_limited'
                  : 'session_workspace_mismatch',
              deliveryId: delivery.id,
            });
            return true;
          };
          let targetSessionId = task.sessionId;
          let summary: SessionSummary;
          try {
            summary = bridge.getSessionSummary(targetSessionId);
          } catch (error) {
            if (error instanceof SessionNotFoundError && bridge.resumeSession) {
              try {
                await runWithScheduledTaskTarget(target, () =>
                  bridge.resumeSession!({
                    sessionId: targetSessionId,
                    workspaceCwd: target.workspaceCwd,
                  }),
                );
                if (!requireOpenGeneration(target, res)) return;
                summary = bridge.getSessionSummary(targetSessionId);
              } catch (resumeError) {
                if (sendGenerationClosedError(res, resumeError)) return;
                const delivery = await recordDelivery({
                  matched: true,
                  status: 'failed',
                  reason:
                    resumeError instanceof Error
                      ? resumeError.message
                      : 'Failed to resume bound session',
                });
                res.status(409).json({
                  error: 'Scheduled task bound session is unavailable',
                  code: 'webhook_session_unavailable',
                  deliveryId: delivery.id,
                });
                return;
              }
            } else {
              const delivery = await recordDelivery({
                matched: true,
                status: 'failed',
                reason:
                  error instanceof Error
                    ? error.message
                    : 'Bound session unavailable',
              });
              res.status(409).json({
                error: 'Scheduled task bound session is unavailable',
                code: 'webhook_session_unavailable',
                deliveryId: delivery.id,
              });
              return;
            }
          }

          if (await rejectUnavailableSummary(summary)) return;

          await runWithScheduledTaskTarget(target, () =>
            withScheduledTaskWebhookTaskLock(
              target.workspaceCwd,
              id,
              async () => {
                let freshTasks: DurableCronTask[] = [];
                await updateCronTasks(
                  target.workspaceCwd,
                  (currentTasks) => {
                    freshTasks = currentTasks;
                    return currentTasks;
                  },
                  { assertCanCommit: target.assertGenerationOpen },
                );
                if (!requireOpenGeneration(target, res)) return;
                const freshMatch = findScheduledTaskIndex(freshTasks, id, {
                  provided: true,
                  sessionId: ownerSessionId,
                });
                const freshTask =
                  !freshMatch.ambiguous && freshMatch.index >= 0
                    ? freshTasks[freshMatch.index]
                    : undefined;
                if (!freshTask) {
                  const delivery = await recordDelivery({
                    matched: false,
                    status: 'disabled',
                    reason: 'Scheduled task not found',
                  });
                  res.status(404).json({
                    error: 'Scheduled task not found',
                    code: 'task_not_found',
                    deliveryId: delivery.id,
                  });
                  return;
                }
                if (!freshTask.recurring) {
                  const delivery = await recordDelivery({
                    matched: false,
                    status: 'disabled',
                    reason: 'Webhook triggers require a recurring task',
                  });
                  res.status(409).json({
                    error: 'Webhook triggers require a recurring task',
                    code: 'webhook_requires_recurring',
                    deliveryId: delivery.id,
                  });
                  return;
                }
                if (
                  taskHasLegacyCondition(freshTask) ||
                  freshTask.enabled === false
                ) {
                  const delivery = await recordDelivery({
                    matched: false,
                    status: 'disabled',
                    reason: 'Scheduled task is disabled',
                  });
                  res.status(409).json({
                    error: 'Scheduled task is disabled',
                    code: 'task_disabled',
                    deliveryId: delivery.id,
                  });
                  return;
                }
                if (freshTask.sessionMode === 'per_run') {
                  task = freshTask;
                  if (await dispatchPerRun()) return;
                } else {
                  task = freshTask;
                  promptText = buildPromptForTask(task);
                }
                targetSessionId = task.sessionId!;
                if (!requireOpenGeneration(target, res)) return;
                let latestSummary: SessionSummary;
                try {
                  latestSummary = bridge.getSessionSummary(targetSessionId);
                } catch (error) {
                  const delivery = await recordDelivery({
                    matched: true,
                    status: 'failed',
                    reason:
                      error instanceof Error
                        ? error.message
                        : 'Bound session unavailable',
                  });
                  res.status(409).json({
                    error: 'Scheduled task bound session is unavailable',
                    code: 'webhook_session_unavailable',
                    deliveryId: delivery.id,
                  });
                  return;
                }
                if (await rejectUnavailableSummary(latestSummary)) return;

                let markPromptAdmitted!: () => void;
                const promptAdmitted = new Promise<void>((resolve) => {
                  markPromptAdmitted = resolve;
                });
                try {
                  const turn = sendPrompt(
                    targetSessionId,
                    {
                      sessionId: targetSessionId,
                      _meta: { [META_KEYS.followupSuggestionCount]: 0 },
                      prompt: [{ type: 'text', text: promptText }],
                    },
                    undefined,
                    { onPromptAdmitted: markPromptAdmitted },
                  );
                  void turn.catch((error) => {
                    writeStderrLine(
                      `qwen serve: webhook-triggered session ${targetSessionId} prompt failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                  });
                  await Promise.race([
                    promptAdmitted,
                    turn.then(
                      () => undefined,
                      (error) => Promise.reject(error),
                    ),
                  ]);
                } catch (error) {
                  const reason =
                    error instanceof Error ? error.message : String(error);
                  const delivery = await recordDelivery({
                    matched: true,
                    status: 'failed',
                    reason,
                  });
                  if (error instanceof SystemOverloadedError) {
                    sendScheduledTaskOverload(res, error, `POST ${routePath}`);
                    return;
                  }
                  res.status(500).json({
                    error: 'Failed to dispatch webhook trigger to task session',
                    code: 'webhook_dispatch_failed',
                    deliveryId: delivery.id,
                  });
                  return;
                }

                await updateCronTasks(target.workspaceCwd, (currentTasks) => {
                  const idx = findScheduledTaskIndex(currentTasks, id, {
                    provided: true,
                    sessionId: ownerSessionId,
                  }).index;
                  if (idx < 0) return currentTasks;
                  const current = currentTasks[idx]!;
                  const next: DurableCronTask = {
                    ...current,
                    lastFiredAt: Math.max(current.lastFiredAt ?? 0, now),
                    runs: appendCronRun(current.runs, {
                      at: now,
                      runId,
                      kind: 'manual',
                      sessionId: targetSessionId,
                    }),
                  };
                  return currentTasks.map((item, i) =>
                    i === idx ? next : item,
                  );
                }).catch((persistError) => {
                  writeStderrLine(
                    `qwen serve: POST ${routePath} could not record persistent webhook run: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
                  );
                });

                const delivery = createWebhookDeliveryRecord({
                  id: deliveryId,
                  receivedAt: now,
                  eventType,
                  matched: true,
                  status: 'triggered',
                  runSessionId: targetSessionId,
                  payloadPreview,
                  headers: safeHeaders,
                });
                await appendScheduledTaskWebhookDelivery(
                  target.workspaceCwd,
                  id,
                  ownerSessionId,
                  delivery,
                  expectedWebhookId,
                ).catch((deliveryError) => {
                  writeStderrLine(
                    `qwen serve: POST ${routePath} could not persist triggered webhook delivery ${delivery.id}: ${deliveryError instanceof Error ? deliveryError.message : String(deliveryError)}`,
                  );
                });
                daemonLog?.info(
                  'scheduled task webhook triggered (persistent)',
                  {
                    taskId: id,
                    deliveryId: delivery.id,
                    runSessionId: targetSessionId,
                  },
                );
                res.status(202).json({
                  accepted: true,
                  triggered: true,
                  status: 'triggered',
                  deliveryId: delivery.id,
                  runSessionId: targetSessionId,
                });
              },
            ),
          );
        } finally {
          releaseSlot();
        }
      };

      try {
        if (target.activity) {
          await target.activity.run(operation);
        } else {
          await operation();
        }
      } catch (error) {
        if (sendActivityGateError(res, error)) return;
        if (sendGenerationClosedError(res, error)) return;
        if (error instanceof ScheduledTaskWebhookStoreError) {
          res.status(500).json({ error: error.message, code: error.code });
          return;
        }
        writeStderrLine(
          `qwen serve: POST ${routePath} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        res.status(500).json({
          error: 'Failed to process scheduled task webhook',
          code: 'webhook_internal_error',
        });
      }
    },
  );
}

export interface RegisterScheduledTaskWebhookTriggerRoutesDeps {
  boundWorkspace: string;
  bridge?: ScheduledTasksSessionBridge;
  getRuntime?: () => WorkspaceRuntime | undefined;
  cleanupSession?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<unknown>;
  workspaceRegistry?: WorkspaceRegistry;
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  guard?: ScheduledTaskWebhookGuard;
  daemonLog?: Pick<DaemonLogger, 'info' | 'warn'>;
}

/**
 * Legacy-primary webhook trigger route (`POST /scheduled-tasks/:id/webhook/trigger`).
 * Mounted before daemon `bearerAuth` and authenticated exclusively via the task's
 * high-entropy per-task Bearer or HMAC-SHA256 secret.
 */
export function registerScheduledTaskWebhookTriggerRoutes(
  app: Application,
  deps: RegisterScheduledTaskWebhookTriggerRoutesDeps,
): void {
  const { boundWorkspace, bridge, rateLimiter, guard, daemonLog } = deps;
  registerScheduledTaskWebhookTriggerSurface(app, {
    prefix: '',
    rateLimiter,
    guard,
    daemonLog,
    resolveTarget: (_req, res) => {
      const runtime = deps.getRuntime?.();
      if (deps.getRuntime && !runtime) {
        res.set('Retry-After', '1');
        res.status(503).json({
          error: 'Workspace runtime is not active',
          code: 'workspace_runtime_unavailable',
        });
        return null;
      }
      if (runtime && !requireTrustedWorkspaceRuntime(runtime, res)) return null;
      return {
        workspaceCwd: boundWorkspace,
        ...(runtime
          ? {
              runtimeBaseDir: runtime.sessionRuntimeBaseDir,
              ...(deps.cleanupSession
                ? {
                    cleanupSession: (sessionId: string) =>
                      deps.cleanupSession!(runtime, sessionId),
                  }
                : {}),
            }
          : {}),
        bridge: bridge === undefined ? undefined : (runtime?.bridge ?? bridge),
        ...(runtime?.generationGuard
          ? {
              assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
            }
          : {}),
        ...(deps.workspaceRegistry
          ? {
              resolveLiveSessionOwner: (sessionId: string) =>
                deps.workspaceRegistry!.resolveLiveSessionOwner(sessionId),
            }
          : {}),
      };
    },
  });
}

export interface RegisterWorkspaceQualifiedScheduledTaskWebhookTriggerRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  manageScheduledTaskSessions: boolean;
  cleanupSession?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<unknown>;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  guard?: ScheduledTaskWebhookGuard;
  daemonLog?: Pick<DaemonLogger, 'info' | 'warn'>;
}

/**
 * Workspace-scoped webhook trigger route
 * (`POST /workspaces/:workspace/scheduled-tasks/:id/webhook/trigger`).
 * Resolves `:workspace` strictly inside the registered runtime and never falls
 * back to the primary runtime.
 */
export function registerWorkspaceQualifiedScheduledTaskWebhookTriggerRoutes(
  app: Application,
  deps: RegisterWorkspaceQualifiedScheduledTaskWebhookTriggerRoutesDeps,
): void {
  const {
    workspaceRegistry,
    manageScheduledTaskSessions,
    cleanupSession,
    conversationRuntimeActivity,
    rateLimiter,
    guard,
    daemonLog,
  } = deps;
  registerScheduledTaskWebhookTriggerSurface(app, {
    prefix: '/workspaces/:workspace',
    rateLimiter,
    guard,
    daemonLog,
    resolveTarget: (req, res) => {
      const runtime = resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return null;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return null;
      if (
        runtime.provenance === 'live-conversation' &&
        !conversationRuntimeActivity
      ) {
        sendConversationRuntimeUnavailable(res);
        return null;
      }
      return {
        workspaceCwd: runtime.workspaceCwd,
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        ...(runtime.provenance === 'live-conversation' &&
        conversationRuntimeActivity
          ? { activity: conversationRuntimeActivity }
          : {}),
        ...(cleanupSession
          ? {
              cleanupSession: (sessionId: string) =>
                cleanupSession(runtime, sessionId),
            }
          : {}),
        bridge: manageScheduledTaskSessions ? runtime.bridge : undefined,
        ...(runtime.generationGuard
          ? {
              assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
            }
          : {}),
        resolveLiveSessionOwner: (sessionId: string) =>
          workspaceRegistry.resolveLiveSessionOwner(sessionId),
      };
    },
  });
}
