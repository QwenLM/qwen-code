/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import { recordDaemonHttpRequest } from '@qwen-code/qwen-code-core/telemetry/daemon-metrics.js';
import {
  emitDaemonLog,
  extractDaemonHttpTraceContext,
  extractInboundTraceId,
  hashDaemonWorkspace,
  recordDaemonError,
  recordDaemonHttpResponse,
  withDaemonRequestSpan,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { isTelemetrySdkInitialized } from '@qwen-code/qwen-code-core/telemetry/sdk.js';
import { sanitizeLogText } from '@qwen-code/channel-base/sanitize';
import type { NextFunction, Request, Response } from 'express';
import {
  CLIENT_ID_HEADER,
  CLIENT_ID_RE,
  getDeferredRuntimeRequestTiming,
  MAX_CLIENT_ID_LENGTH,
} from './request-helpers.js';
import {
  daemonInboundTraceIdContext,
  daemonTelemetryResponseContext,
  type InboundTraceIdResponse,
  type TelemetryResponse,
} from './telemetry-context.js';

export { getDaemonTelemetryInboundTraceId } from './telemetry-context.js';

type LegacySessionTelemetryAttribution = 'handler_resolved' | 'pre_resolved';

interface LegacySessionTelemetryRoute {
  method: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';
  path: string;
  attribution: LegacySessionTelemetryAttribution;
  route: string;
}

export const legacySessionTelemetryRoutes = [
  {
    method: 'POST',
    path: '/sessions/live-state',
    attribution: 'handler_resolved',
    route: 'POST /sessions/live-state',
  },
  {
    method: 'POST',
    path: '/sessions/recovery',
    attribution: 'handler_resolved',
    route: 'POST /sessions/recovery',
  },
  {
    method: 'POST',
    path: '/sessions/recovery/continue',
    attribution: 'handler_resolved',
    route: 'POST /sessions/recovery/continue',
  },
  {
    method: 'POST',
    path: '/sessions/recovery/dismiss',
    attribution: 'handler_resolved',
    route: 'POST /sessions/recovery/dismiss',
  },
  {
    method: 'POST',
    path: '/sessions/catalog',
    attribution: 'handler_resolved',
    route: 'POST /sessions/catalog',
  },
  {
    method: 'POST',
    path: '/sessions/search/stream',
    attribution: 'handler_resolved',
    route: 'POST /sessions/search/stream',
  },
  {
    method: 'POST',
    path: '/session',
    attribution: 'handler_resolved',
    route: 'POST /session',
  },
  {
    method: 'POST',
    path: '/session/:id/load',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/load',
  },
  {
    method: 'POST',
    path: '/session/:id/resume',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/resume',
  },
  {
    method: 'POST',
    path: '/session/:id/worktree-reset',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/worktree-reset',
  },
  {
    method: 'POST',
    path: '/session/:id/worktree-restore',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/worktree-restore',
  },
  {
    method: 'POST',
    path: '/session/:id/worktree-branch',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/worktree-branch',
  },
  {
    method: 'POST',
    path: '/session/:id/worktree-handoff',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/worktree-handoff',
  },
  {
    method: 'POST',
    path: '/session/:id/move',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/move',
  },
  {
    method: 'POST',
    path: '/session/:id/branch',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/branch',
  },
  {
    method: 'POST',
    path: '/session/:id/fork',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/fork',
  },
  {
    method: 'POST',
    path: '/session/:id/side-task',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/side-task',
  },
  {
    method: 'POST',
    path: '/session/:id/sub-sessions',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/sub-sessions',
  },
  {
    method: 'POST',
    path: '/session/:id/cd',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/cd',
  },
  {
    method: 'GET',
    path: '/session/:id/status',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/status',
  },
  {
    method: 'GET',
    path: '/session/:id/export',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/export',
  },
  {
    method: 'GET',
    path: '/session/:id/transcript',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/transcript',
  },
  {
    method: 'GET',
    path: '/session/:id/turn-index',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/turn-index',
  },
  {
    method: 'PUT',
    path: '/session/:id/bookmarks/:turnId',
    attribution: 'handler_resolved',
    route: 'PUT /session/:id/bookmarks/:turnId',
  },
  {
    method: 'DELETE',
    path: '/session/:id/bookmarks/:turnId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/bookmarks/:turnId',
  },
  {
    method: 'POST',
    path: '/session/:id/compact',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/compact',
  },
  {
    method: 'POST',
    path: '/session/:id/turn-chapter-title',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/turn-chapter-title',
  },
  {
    method: 'GET',
    path: '/session/:id/turns/:promptId/hooks',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/turns/:promptId/hooks',
  },
  {
    method: 'GET',
    path: '/session/:id/context',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/context',
  },
  {
    method: 'GET',
    path: '/session/:id/context-usage',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/context-usage',
  },
  {
    method: 'GET',
    path: '/session/:id/stats',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/stats',
  },
  {
    method: 'GET',
    path: '/session/:id/supported-commands',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/supported-commands',
  },
  {
    method: 'GET',
    path: '/session/:id/tasks',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/tasks',
  },
  {
    method: 'GET',
    path: '/session/:id/tasks/:taskId/runtime',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/tasks/:taskId/runtime',
  },
  {
    method: 'GET',
    path: '/session/:id/agents',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/agents',
  },
  {
    method: 'GET',
    path: '/session/:id/agent-trace',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/agent-trace',
  },
  {
    method: 'GET',
    path: '/session/:id/subagents/:subagentRef',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/subagents/:subagentRef',
  },
  {
    method: 'POST',
    path: '/session/:id/subagents/:subagentRef/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/subagents/:subagentRef/cancel',
  },
  {
    method: 'GET',
    path: '/session/:id/lsp',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/lsp',
  },
  {
    method: 'POST',
    path: '/session/:id/mcp-app/tools/call',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mcp-app/tools/call',
  },
  {
    method: 'GET',
    path: '/session/:id/retirements/:operationId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/retirements/:operationId',
  },
  {
    method: 'PUT',
    path: '/session/:id/retirements/:operationId',
    attribution: 'handler_resolved',
    route: 'PUT /session/:id/retirements/:operationId',
  },
  {
    method: 'GET',
    path: '/session/:id/resources',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/resources',
  },
  {
    method: 'GET',
    path: '/session/:id/hooks',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/hooks',
  },
  {
    method: 'GET',
    path: '/session/:id/artifacts',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/artifacts',
  },
  {
    method: 'GET',
    path: '/session/:id/artifacts/:artifactId/content',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/artifacts/:artifactId/content',
  },
  {
    method: 'POST',
    path: '/session/:id/artifacts',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/artifacts',
  },
  {
    method: 'DELETE',
    path: '/session/:id/artifacts/:artifactId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/artifacts/:artifactId',
  },
  {
    method: 'GET',
    path: '/session/:id/sources',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/sources',
  },
  {
    method: 'POST',
    path: '/session/:id/sources',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/sources',
  },
  {
    method: 'DELETE',
    path: '/session/:id/sources/:sourceId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/sources/:sourceId',
  },
  {
    method: 'GET',
    path: '/session/:id/generated-ui/state/:cardId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/generated-ui/state/:cardId',
  },
  {
    method: 'PUT',
    path: '/session/:id/generated-ui/state/:cardId',
    attribution: 'handler_resolved',
    route: 'PUT /session/:id/generated-ui/state/:cardId',
  },
  {
    method: 'POST',
    path: '/session/:id/tasks/:taskId/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/tasks/:taskId/cancel',
  },
  {
    method: 'POST',
    path: '/session/:id/tasks/:taskId/retry-download',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/tasks/:taskId/retry-download',
  },
  {
    method: 'POST',
    path: '/session/:id/tasks/:taskId/workflow-action',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/tasks/:taskId/workflow-action',
  },
  {
    method: 'GET',
    path: '/session/:id/saved-workflows/:name',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/saved-workflows/:name',
  },
  {
    method: 'POST',
    path: '/session/:id/goal',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/goal',
  },
  {
    method: 'GET',
    path: '/session/:id/goal',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/goal',
  },
  {
    method: 'GET',
    path: '/session/:id/goal-stages',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/goal-stages',
  },
  {
    method: 'GET',
    path: '/session/:id/team',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/team',
  },
  {
    method: 'GET',
    path: '/session/:id/swarm',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/swarm',
  },
  {
    method: 'POST',
    path: '/session/:id/swarm/activate',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/swarm/activate',
  },
  {
    method: 'POST',
    path: '/session/:id/swarm/stop',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/swarm/stop',
  },
  {
    method: 'POST',
    path: '/session/:id/swarm/post',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/swarm/post',
  },
  {
    method: 'POST',
    path: '/session/:id/swarm/direct',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/swarm/direct',
  },
  {
    method: 'GET',
    path: '/session/:id/swarm/events',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/swarm/events',
  },
  {
    method: 'POST',
    path: '/session/:id/goal-stages/ack',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/goal-stages/ack',
  },
  {
    method: 'POST',
    path: '/session/:id/goal/clear',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/goal/clear',
  },
  {
    method: 'POST',
    path: '/session/:id/continue',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/continue',
  },
  {
    method: 'POST',
    path: '/session/:id/attachment-uploads',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/attachment-uploads',
  },
  {
    method: 'POST',
    path: '/session/:id/attachment-uploads/:uploadId/chunks',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/attachment-uploads/:uploadId/chunks',
  },
  {
    method: 'POST',
    path: '/session/:id/attachment-uploads/:uploadId/complete',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/attachment-uploads/:uploadId/complete',
  },
  {
    method: 'DELETE',
    path: '/session/:id/attachment-uploads/:uploadId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/attachment-uploads/:uploadId',
  },
  {
    method: 'POST',
    path: '/session/:id/attachments',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/attachments',
  },
  {
    method: 'GET',
    path: '/session/:id/attachments',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/attachments',
  },
  {
    method: 'GET',
    path: '/session/:id/attachments/:attachmentId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/attachments/:attachmentId',
  },
  {
    method: 'DELETE',
    path: '/session/:id/attachments/:attachmentId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/attachments/:attachmentId',
  },
  {
    method: 'POST',
    path: '/session/:id/prompt',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/prompt',
  },
  {
    method: 'POST',
    path: '/session/:id/external-records',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/external-records',
  },
  {
    method: 'POST',
    path: '/session/:id/generate',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/generate',
  },
  {
    method: 'POST',
    path: '/session/:id/heartbeat',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/heartbeat',
  },
  {
    method: 'POST',
    path: '/session/:id/detach',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/detach',
  },
  {
    method: 'POST',
    path: '/session/:id/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/cancel',
  },
  {
    method: 'POST',
    path: '/session/:id/retry-now',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/retry-now',
  },
  {
    method: 'DELETE',
    path: '/session/:id',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id',
  },
  {
    method: 'POST',
    path: '/sessions/delete',
    attribution: 'handler_resolved',
    route: 'POST /sessions/delete',
  },
  {
    method: 'POST',
    path: '/sessions/archive',
    attribution: 'handler_resolved',
    route: 'POST /sessions/archive',
  },
  {
    method: 'POST',
    path: '/sessions/unarchive',
    attribution: 'handler_resolved',
    route: 'POST /sessions/unarchive',
  },
  {
    method: 'PATCH',
    path: '/session/:id/metadata',
    attribution: 'handler_resolved',
    route: 'PATCH /session/:id/metadata',
  },
  {
    method: 'PATCH',
    path: '/session/:id/organization',
    attribution: 'handler_resolved',
    route: 'PATCH /session/:id/organization',
  },
  {
    method: 'POST',
    path: '/session/:id/model',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/model',
  },
  {
    method: 'POST',
    path: '/session/:id/feedback',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/feedback',
  },
  {
    method: 'POST',
    path: '/session/:id/config-option',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/config-option',
  },
  {
    method: 'GET',
    path: '/session/:id/report',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/report',
  },
  {
    method: 'PUT',
    path: '/session/:id/report',
    attribution: 'handler_resolved',
    route: 'PUT /session/:id/report',
  },
  {
    method: 'DELETE',
    path: '/session/:id/report',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/report',
  },
  {
    method: 'POST',
    path: '/session/:id/report/preview',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/report/preview',
  },
  {
    method: 'POST',
    path: '/session/:id/recap',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/recap',
  },
  {
    method: 'POST',
    path: '/session/:id/title/suggest',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/title/suggest',
  },
  {
    method: 'POST',
    path: '/session/:id/mod-row',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mod-row',
  },
  {
    method: 'POST',
    path: '/session/:id/btw',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/btw',
  },
  {
    method: 'POST',
    path: '/session/:id/btw/stream',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/btw/stream',
  },
  {
    method: 'DELETE',
    path: '/session/:id/btw/stream/:requestId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/btw/stream/:requestId',
  },
  {
    method: 'POST',
    path: '/session/:id/mid-turn-message',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mid-turn-message',
  },
  {
    method: 'POST',
    path: '/session/:id/mid-turn-messages/send-now',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mid-turn-messages/send-now',
  },
  {
    method: 'POST',
    path: '/session/:id/mid-turn-messages/reorder',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mid-turn-messages/reorder',
  },
  {
    method: 'DELETE',
    path: '/session/:id/mid-turn-messages/:messageId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/mid-turn-messages/:messageId',
  },
  {
    method: 'GET',
    path: '/session/:id/mid-turn-messages',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/mid-turn-messages',
  },
  {
    method: 'GET',
    path: '/session/:id/pending-prompts',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/pending-prompts',
  },
  {
    method: 'DELETE',
    path: '/session/:id/pending-prompts/:promptId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/pending-prompts/:promptId',
  },
  {
    method: 'GET',
    path: '/session/:id/turns/current',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/turns/current',
  },
  {
    method: 'GET',
    path: '/session/:id/turns/:promptId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/turns/:promptId',
  },
  {
    method: 'POST',
    path: '/session/:id/shell',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/shell',
  },
  {
    method: 'GET',
    path: '/session/:id/message-groups',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/message-groups',
  },
  {
    method: 'POST',
    path: '/session/:id/messages/delete',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/messages/delete',
  },
  {
    method: 'GET',
    path: '/session/:id/rewind/snapshots',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/rewind/snapshots',
  },
  {
    method: 'POST',
    path: '/session/:id/rewind',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/rewind',
  },
  {
    method: 'POST',
    path: '/session/:id/approval-mode',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/approval-mode',
  },
  {
    method: 'POST',
    path: '/session/:id/language',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/language',
  },
  {
    method: 'POST',
    path: '/session/:id/permission/:requestId',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/permission/:requestId',
  },
  {
    method: 'POST',
    path: '/permission/:requestId',
    attribution: 'pre_resolved',
    route: 'POST /permission/:requestId',
  },
  {
    method: 'GET',
    path: '/session/:id/events',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/events',
  },
  {
    method: 'POST',
    path: '/session/:id/a2ui-action',
    attribution: 'pre_resolved',
    route: 'POST /session/:id/a2ui-action',
  },
  {
    method: 'POST',
    path: '/session/:id/mcp/servers',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mcp/servers',
  },
  {
    method: 'DELETE',
    path: '/session/:id/mcp/servers/:name',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/mcp/servers/:name',
  },
  {
    method: 'POST',
    path: '/session/:id/sub-session-prepare',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/sub-session-prepare',
  },
  {
    method: 'DELETE',
    path: '/session/:id/sub-session-prepare',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/sub-session-prepare',
  },
  {
    method: 'POST',
    path: '/session/:id/sub-session-prepare/:requestId',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/sub-session-prepare/:requestId',
  },
] as const satisfies readonly LegacySessionTelemetryRoute[];

const hostedHarnessSessionTelemetryRoutes = [
  {
    method: 'POST',
    path: '/session/:id/lifecycle',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/lifecycle',
  },
  {
    method: 'POST',
    path: '/session/:id/managed-runtime/continue',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/managed-runtime/continue',
  },
  {
    method: 'POST',
    path: '/session/:id/managed-runtime/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/managed-runtime/cancel',
  },
  {
    method: 'POST',
    path: '/session/:id/recovery/recheck',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/recovery/recheck',
  },
  {
    method: 'POST',
    path: '/session/:id/user-messages:send-now',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/user-messages:send-now',
  },
  {
    method: 'POST',
    path: '/session/:id/actions/:requestId/resolve',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/actions/:requestId/resolve',
  },
  {
    method: 'POST',
    path: '/session/:id/events/push',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/events/push',
  },
  {
    method: 'POST',
    path: '/session/:id/ownership:release',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/ownership:release',
  },
  {
    method: 'POST',
    path: '/session/:id/context/compress',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/context/compress',
  },
  {
    method: 'GET',
    path: '/session/:id/context/compressions/:operationId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/context/compressions/:operationId',
  },
  {
    method: 'GET',
    path: '/session/:id/files/history',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/files/history',
  },
  {
    method: 'POST',
    path: '/session/:id/files/rewind',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/files/rewind',
  },
  {
    method: 'POST',
    path: '/session/:id/title',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/title',
  },
  {
    method: 'POST',
    path: '/session/:id/automations/operations',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/automations/operations',
  },
  {
    method: 'POST',
    path: '/session/:id/children/operations',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/children/operations',
  },
  {
    method: 'POST',
    path: '/session/:id/messages/operations',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/messages/operations',
  },
  {
    method: 'POST',
    path: '/session/:id/channels/operations',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/channels/operations',
  },
  {
    method: 'POST',
    path: '/session/:id/client-files',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/client-files',
  },
  {
    method: 'POST',
    path: '/session/:id/hooks/operations',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/hooks/operations',
  },
  {
    method: 'GET',
    path: '/session/:id/hooks/operations/:operationId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/hooks/operations/:operationId',
  },
  {
    method: 'POST',
    path: '/session/:id/hooks/operations/:operationId/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/hooks/operations/:operationId/cancel',
  },
  {
    method: 'POST',
    path: '/session/:id/hooks/registrations',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/hooks/registrations',
  },
  {
    method: 'GET',
    path: '/session/:id/extensions/management',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/extensions/management',
  },
  {
    method: 'POST',
    path: '/session/:id/extensions/management',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/extensions/management',
  },
  {
    method: 'GET',
    path: '/session/:id/extensions/management/operations/:operationId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/extensions/management/operations/:operationId',
  },
  {
    method: 'POST',
    path: '/session/:id/extensions/management/operations/:operationId/continue',
    attribution: 'handler_resolved',
    route:
      'POST /session/:id/extensions/management/operations/:operationId/continue',
  },
  {
    method: 'POST',
    path: '/session/:id/extensions/management/operations/:operationId/recover-previous',
    attribution: 'handler_resolved',
    route:
      'POST /session/:id/extensions/management/operations/:operationId/recover-previous',
  },
  {
    method: 'GET',
    path: '/session/:id/extensions/skills/candidates',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/extensions/skills/candidates',
  },
  {
    method: 'POST',
    path: '/session/:id/extensions/skills/snapshot',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/extensions/skills/snapshot',
  },
  {
    method: 'GET',
    path: '/session/:id/extensions/skills/archives/:preparationId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/extensions/skills/archives/:preparationId',
  },
  {
    method: 'GET',
    path: '/session/:id/mcp/management',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/mcp/management',
  },
  {
    method: 'POST',
    path: '/session/:id/mcp/management',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mcp/management',
  },
  {
    method: 'GET',
    path: '/session/:id/mcp/management/operations/:operationId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/mcp/management/operations/:operationId',
  },
  {
    method: 'GET',
    path: '/session/:id/mcp-catalog',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/mcp-catalog',
  },
  {
    method: 'POST',
    path: '/session/:id/mcp/configurations',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mcp/configurations',
  },
  {
    method: 'POST',
    path: '/session/:id/mcp/operations',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mcp/operations',
  },
  {
    method: 'GET',
    path: '/session/:id/mcp/operations/:operationId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/mcp/operations/:operationId',
  },
  {
    method: 'POST',
    path: '/session/:id/mcp/operations/:operationId/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mcp/operations/:operationId/cancel',
  },
] as const satisfies readonly LegacySessionTelemetryRoute[];

interface ResolvedDaemonTelemetryRoute {
  route: string;
  sessionId?: string;
  permissionRequestId?: string;
  attribution?: LegacySessionTelemetryAttribution;
}

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function matchSessionTelemetryRouteList(
  routes: readonly LegacySessionTelemetryRoute[],
  method: string,
  requestPath: string,
): ResolvedDaemonTelemetryRoute | undefined {
  const path =
    requestPath.length > 1 && requestPath.endsWith('/')
      ? requestPath.slice(0, -1)
      : requestPath;
  const requestSegments = path.split('/').slice(1);
  const prefix = requestSegments[0]?.toLowerCase();
  if (
    prefix !== 'session' &&
    prefix !== 'sessions' &&
    prefix !== 'permission'
  ) {
    return undefined;
  }

  for (const entry of routes) {
    if (entry.method !== method) continue;
    const templateSegments = entry.path.split('/').slice(1);
    if (templateSegments.length !== requestSegments.length) continue;
    const params = new Map<string, string>();
    let matched = true;
    for (let index = 0; index < templateSegments.length; index += 1) {
      const templateSegment = templateSegments[index]!;
      const requestSegment = requestSegments[index]!;
      if (templateSegment.startsWith(':')) {
        if (requestSegment === '') {
          matched = false;
          break;
        }
        params.set(templateSegment.slice(1), requestSegment);
      } else if (
        templateSegment.toLowerCase() !== requestSegment.toLowerCase()
      ) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    const rawSessionId = params.get('id');
    const rawRequestId = params.get('requestId');
    const requestId =
      rawRequestId !== undefined ? decodePathSegment(rawRequestId) : undefined;
    return {
      route: entry.route,
      attribution: entry.attribution,
      ...(rawSessionId ? { sessionId: decodePathSegment(rawSessionId) } : {}),
      ...(entry.path.endsWith('/permission/:requestId') &&
      requestId !== undefined &&
      requestId.length <= MAX_CLIENT_ID_LENGTH &&
      CLIENT_ID_RE.test(requestId)
        ? { permissionRequestId: requestId }
        : {}),
    };
  }
  return undefined;
}

export function setDaemonTelemetryWorkspace(
  res: Response,
  workspaceCwd: string,
): void {
  try {
    const context = (res as TelemetryResponse)[daemonTelemetryResponseContext];
    if (context && context.workspaceCwd === undefined) {
      context.workspaceCwd = workspaceCwd;
    }
  } catch {
    // Telemetry must not affect request handling.
  }
}

const cachedTelemetryRoutes = new WeakMap<
  Request,
  {
    method: string;
    path: string;
    route: ResolvedDaemonTelemetryRoute | undefined;
  }
>();

// Route handlers are split across `routes/*.ts`; any added or renamed route
// that needs daemon telemetry must keep these patterns in sync. Results are
// memoized per Request (keyed on method + path) so the in-flight tracker and
// telemetry middleware share one match pass per request.
export function resolveDaemonTelemetryRoute(
  req: Request,
): ResolvedDaemonTelemetryRoute | undefined {
  const cached = cachedTelemetryRoutes.get(req);
  if (cached && cached.method === req.method && cached.path === req.path) {
    return cached.route;
  }
  const route = computeDaemonTelemetryRoute(req.method, req.path);
  cachedTelemetryRoutes.set(req, {
    method: req.method,
    path: req.path,
    route,
  });
  return route;
}

function computeDaemonTelemetryRoute(
  method: string,
  reqPath: string,
): ResolvedDaemonTelemetryRoute | undefined {
  const legacyRoute = matchSessionTelemetryRouteList(
    legacySessionTelemetryRoutes,
    method,
    reqPath,
  );
  if (legacyRoute) return legacyRoute;
  const hostedRoute = matchSessionTelemetryRouteList(
    hostedHarnessSessionTelemetryRoutes,
    method,
    reqPath,
  );
  if (hostedRoute) return hostedRoute;
  const path = reqPath.replace(/\/$/, '') || '/';
  if (method === 'POST' && path === '/side-queries') {
    return { route: 'POST /side-queries' };
  }
  const sideQueryOp = path.match(/^\/side-queries\/[^/]+\/(status|cancel)$/);
  if (method === 'POST' && sideQueryOp?.[1]) {
    return { route: `POST /side-queries/:id/${sideQueryOp[1]}` };
  }
  if (
    method === 'POST' &&
    path === '/internal/hosted-harness/v1/instance:drain'
  ) {
    return { route: 'POST /internal/hosted-harness/v1/instance:drain' };
  }
  const managedPkgAction = path.match(
    /^\/internal\/hosted-harness\/v1\/managed-packages\/(prepare|inspect|preview)$/,
  );
  if (method === 'POST' && managedPkgAction?.[1]) {
    return {
      route: `POST /internal/hosted-harness/v1/managed-packages/${managedPkgAction[1]}`,
    };
  }
  const linkedPkgAction = path.match(
    /^\/internal\/hosted-harness\/v1\/managed-packages\/linked\/(prepare|inspect|preview)$/,
  );
  if (method === 'POST' && linkedPkgAction?.[1]) {
    return {
      route: `POST /internal/hosted-harness/v1/managed-packages/linked/${linkedPkgAction[1]}`,
    };
  }
  if (
    method === 'GET' &&
    /^\/internal\/hosted-harness\/v1\/managed-packages\/[^/]+\/archive$/.test(
      path,
    )
  ) {
    return {
      route: 'GET /internal/hosted-harness/v1/managed-packages/:id/archive',
    };
  }
  if (
    method === 'DELETE' &&
    /^\/internal\/hosted-harness\/v1\/managed-packages\/[^/]+$/.test(path)
  ) {
    return { route: 'DELETE /internal/hosted-harness/v1/managed-packages/:id' };
  }
  if (
    method === 'POST' &&
    /^\/workspaces\/[^/]+\/managed-packages\/prepare$/.test(path)
  ) {
    return { route: 'POST /workspaces/:workspace/managed-packages/prepare' };
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/managed-packages\/[^/]+\/archive$/.test(path)
  ) {
    return {
      route: 'GET /workspaces/:workspace/managed-packages/:id/archive',
    };
  }
  if (method === 'GET' && path === '/daemon/status') {
    return { route: 'GET /daemon/status' };
  }
  if (method === 'GET' && path === '/daemon/logs') {
    return { route: 'GET /daemon/logs' };
  }
  if (method === 'GET' && path === '/daemon/model-health') {
    return { route: 'GET /daemon/model-health' };
  }
  if (method === 'POST' && path === '/daemon/model-health/provider') {
    return { route: 'POST /daemon/model-health/provider' };
  }
  if ((method === 'GET' || method === 'POST') && path === '/daemon/cleanup') {
    return { route: `${method} /daemon/cleanup` };
  }
  if (method === 'GET' && path === '/daemon/storage/inventory') {
    return { route: 'GET /daemon/storage/inventory' };
  }
  if (method === 'GET' && path === '/events/multiplex') {
    // The physical stream is process-global and may carry subscriptions for
    // several workspaces, so it keeps request-derived attribution; only the
    // per-subscription routes resolve a single owning runtime.
    return { route: 'GET /events/multiplex' };
  }
  if (
    method === 'POST' &&
    /^\/events\/multiplex\/[^/]+\/subscriptions$/.test(path)
  ) {
    return {
      route: 'POST /events/multiplex/:streamId/subscriptions',
      attribution: 'handler_resolved',
    };
  }
  if (
    method === 'DELETE' &&
    /^\/events\/multiplex\/[^/]+\/subscriptions\/[^/]+$/.test(path)
  ) {
    return {
      route: 'DELETE /events/multiplex/:streamId/subscriptions/:subscriptionId',
      attribution: 'handler_resolved',
    };
  }
  if (method === 'GET' && /^\/workspace\/[^/]+\/sessions$/i.test(path)) {
    return { route: 'GET /workspace/:id/sessions' };
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/sessions$/i.test(path)) {
    return { route: 'GET /workspace/:id/sessions' };
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/sessions\/live-state$/i.test(path)
  ) {
    return { route: 'GET /workspaces/:workspace/sessions/live-state' };
  }
  if (method === 'GET' && /^\/workspace\/[^/]+\/session-info$/i.test(path)) {
    return { route: 'GET /workspace/:id/session-info' };
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/session-info$/i.test(path)) {
    return { route: 'GET /workspace/:id/session-info' };
  }
  const workspaceArtifactCollection = path.match(
    /^\/workspaces\/[^/]+\/artifact-library(?:\/(query|delete))?$/,
  );
  if (
    workspaceArtifactCollection &&
    ((method === 'GET' && !workspaceArtifactCollection[1]) ||
      (method === 'POST' && workspaceArtifactCollection[1]))
  ) {
    return {
      route:
        `${method} /workspaces/:workspace/artifact-library` +
        (workspaceArtifactCollection[1]
          ? `/${workspaceArtifactCollection[1]}`
          : ''),
    };
  }
  const workspaceArtifactLibrary = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/artifact-library(\/[^/]+)?$/,
  );
  if (
    workspaceArtifactLibrary?.[1] &&
    ((method === 'GET' && !workspaceArtifactLibrary[2]) ||
      (method === 'DELETE' && workspaceArtifactLibrary[2]))
  ) {
    return {
      route:
        `${method} /workspaces/:workspace/session/:id/artifact-library` +
        (method === 'DELETE' ? '/:artifactId' : ''),
      sessionId: decodePathSegment(workspaceArtifactLibrary[1]),
    };
  }
  const workspaceSessionRead = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/(transcript|context|goal|attachments)$/,
  );
  if (workspaceSessionRead?.[1] && method === 'GET') {
    return {
      route: `GET /workspaces/:workspace/session/:id/${workspaceSessionRead[2]}`,
      sessionId: decodePathSegment(workspaceSessionRead[1]),
    };
  }
  const workspaceSessionAttachment = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/attachments\/[^/]+$/,
  );
  if (workspaceSessionAttachment?.[1] && method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/attachments/:attachmentId',
      sessionId: decodePathSegment(workspaceSessionAttachment[1]),
    };
  }
  const workspaceTitleSuggest = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/title\/suggest$/,
  );
  if (workspaceTitleSuggest?.[1] && method === 'POST') {
    return {
      route: 'POST /workspaces/:workspace/session/:id/title/suggest',
      sessionId: decodePathSegment(workspaceTitleSuggest[1]),
    };
  }
  const workspaceTurnIndex = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/turn-index$/,
  );
  if (workspaceTurnIndex?.[1] && method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/turn-index',
      sessionId: decodePathSegment(workspaceTurnIndex[1]),
    };
  }
  const workspaceTurnBookmarks = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/bookmarks\/[^/]+$/,
  );
  if (
    workspaceTurnBookmarks?.[1] &&
    (method === 'PUT' || method === 'DELETE')
  ) {
    return {
      route: `${method} /workspaces/:workspace/session/:id/bookmarks/:turnId`,
      sessionId: decodePathSegment(workspaceTurnBookmarks[1]),
    };
  }
  const workspaceTurnHooks = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/turns\/[^/]+\/hooks$/,
  );
  if (workspaceTurnHooks?.[1] && method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/turns/:promptId/hooks',
      sessionId: decodePathSegment(workspaceTurnHooks[1]),
    };
  }
  const workspaceToolCalls = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/tool-calls$/,
  );
  if (workspaceToolCalls?.[1] && method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/tool-calls',
      sessionId: decodePathSegment(workspaceToolCalls[1]),
    };
  }
  const workspaceExport = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/export$/,
  );
  if (workspaceExport?.[1] && method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/export',
      sessionId: decodePathSegment(workspaceExport[1]),
    };
  }
  const workspaceArchivedExport = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/archive\/export$/,
  );
  if (workspaceArchivedExport?.[1] && method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/archive/export',
      sessionId: decodePathSegment(workspaceArchivedExport[1]),
    };
  }
  const workspaceSessionMcp = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/mcp\/servers(\/[^/]+)?$/,
  );
  if (workspaceSessionMcp?.[1]) {
    if (!workspaceSessionMcp[2] && method === 'POST') {
      return {
        route: 'POST /workspaces/:workspace/session/:id/mcp/servers',
        sessionId: decodePathSegment(workspaceSessionMcp[1]),
      };
    }
    if (workspaceSessionMcp[2] && method === 'DELETE') {
      return {
        route: 'DELETE /workspaces/:workspace/session/:id/mcp/servers/:name',
        sessionId: decodePathSegment(workspaceSessionMcp[1]),
      };
    }
  }
  const workspaceSessionPrepare = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/sub-session-prepare(\/[^/]+)?$/,
  );
  if (workspaceSessionPrepare?.[1]) {
    if (!workspaceSessionPrepare[2] && method === 'POST') {
      return {
        route: 'POST /workspaces/:workspace/session/:id/sub-session-prepare',
        sessionId: decodePathSegment(workspaceSessionPrepare[1]),
      };
    }
    if (!workspaceSessionPrepare[2] && method === 'DELETE') {
      return {
        route: 'DELETE /workspaces/:workspace/session/:id/sub-session-prepare',
        sessionId: decodePathSegment(workspaceSessionPrepare[1]),
      };
    }
    if (workspaceSessionPrepare[2] && method === 'POST') {
      return {
        route:
          'POST /workspaces/:workspace/session/:id/sub-session-prepare/:requestId',
        sessionId: decodePathSegment(workspaceSessionPrepare[1]),
      };
    }
  }
  if (
    method === 'GET' &&
    (path === '/autofix-pr/watches' ||
      /^\/workspaces\/[^/]+\/autofix-pr\/watches$/.test(path))
  ) {
    return { route: 'GET /workspaces/:workspace/autofix-pr/watches' };
  }
  if (method === 'POST' && /^\/autofix-pr\/watches$/i.test(path)) {
    return { route: 'POST /autofix-pr/watches' };
  }
  if (method === 'GET' && /^\/autofix-pr\/fleet$/i.test(path)) {
    return { route: 'GET /autofix-pr/fleet' };
  }
  if (method === 'GET' && /^\/autofix-pr\/watch-diagnostics$/i.test(path)) {
    return { route: 'GET /autofix-pr/watch-diagnostics' };
  }
  if (method === 'POST' && /^\/autofix-pr\/fleet\/pause$/i.test(path)) {
    return { route: 'POST /autofix-pr/fleet/pause' };
  }
  if (method === 'POST' && /^\/autofix-pr\/fleet\/resume$/i.test(path)) {
    return { route: 'POST /autofix-pr/fleet/resume' };
  }
  if (method === 'POST' && /^\/autofix-pr\/fleet\/audit$/i.test(path)) {
    return { route: 'POST /autofix-pr/fleet/audit' };
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/generated-ui\/events$/i.test(path)
  ) {
    return { route: 'GET /workspaces/:workspace/generated-ui/events' };
  }
  const pluralWorkspacePrefix = /^\/workspaces\/[^/]+/i;
  const normalized = path.replace(pluralWorkspacePrefix, '/workspace');
  if (method === 'PATCH' && normalized === '/workspace/hooks/state') {
    return { route: 'PATCH /workspace/hooks/state' };
  }
  if (method === 'DELETE' && normalized === '/workspace/hooks') {
    return { route: 'DELETE /workspace/hooks' };
  }
  if (pluralWorkspacePrefix.test(path)) {
    const suffix = normalized;
    if (
      (method === 'GET' || method === 'HEAD') &&
      /^\/workspace\/generated-ui\/runtime$/i.test(suffix)
    ) {
      return { route: `${method} /workspaces/:workspace/generated-ui/runtime` };
    }
    if (
      method === 'POST' &&
      /^\/workspace\/generated-ui\/usage$/i.test(suffix)
    ) {
      return { route: 'POST /workspaces/:workspace/generated-ui/usage' };
    }
    if (method === 'POST' && suffix === '/workspace/language') {
      return { route: 'POST /workspaces/:workspace/language' };
    }
    if (method === 'GET') {
      if (
        suffix === '/workspace/mcp' ||
        suffix === '/workspace/skills' ||
        suffix === '/workspace/tools' ||
        suffix === '/workspace/providers' ||
        suffix === '/workspace/env' ||
        suffix === '/workspace/preflight' ||
        suffix === '/workspace/hooks' ||
        suffix === '/workspace/settings' ||
        suffix === '/workspace/voice' ||
        suffix === '/workspace/permissions' ||
        suffix === '/workspace/trust' ||
        suffix === '/workspace/memory' ||
        suffix === '/workspace/agents'
      ) {
        return { route: `GET ${suffix}` };
      }
      if (/^\/workspace\/agents\/[^/]+$/.test(suffix)) {
        return { route: 'GET /workspace/agents/:agentType' };
      }
      if (suffix === '/workspace/file') return { route: 'GET /file' };
      if (suffix === '/workspace/file/bytes') {
        return { route: 'GET /file/bytes' };
      }
      if (suffix === '/workspace/stat') return { route: 'GET /stat' };
      if (suffix === '/workspace/list') return { route: 'GET /list' };
      if (suffix === '/workspace/glob') return { route: 'GET /glob' };
      if (/^\/workspace\/mcp\/[^/]+\/tools$/.test(suffix)) {
        return { route: 'GET /workspace/mcp/:server/tools' };
      }
      if (/^\/workspace\/mcp\/[^/]+\/resources$/.test(suffix)) {
        return { route: 'GET /workspace/mcp/:server/resources' };
      }
    }
    if (method === 'POST') {
      if (
        suffix === '/workspace/settings' ||
        suffix === '/workspace/settings/vision-bridge' ||
        suffix === '/workspace/voice' ||
        suffix === '/workspace/voice/transcribe' ||
        suffix === '/workspace/permissions' ||
        suffix === '/workspace/trust/request' ||
        suffix === '/workspace/trust/grant' ||
        suffix === '/workspace/init' ||
        suffix === '/workspace/reload' ||
        suffix === '/workspace/file/write' ||
        suffix === '/workspace/file/edit' ||
        suffix === '/workspace/file/upload' ||
        suffix === '/workspace/file/delete' ||
        suffix === '/workspace/mcp/servers' ||
        suffix === '/workspace/memory' ||
        suffix === '/workspace/agents' ||
        suffix === '/workspace/sessions/delete' ||
        suffix === '/workspace/sessions/archive' ||
        suffix === '/workspace/sessions/unarchive' ||
        suffix === '/workspace/session-groups'
      ) {
        return { route: `POST ${suffix}` };
      }
      if (/^\/workspace\/tools\/[^/]+\/enable$/.test(suffix)) {
        return { route: 'POST /workspace/tools/:name/enable' };
      }
      if (/^\/workspace\/mcp\/[^/]+\/restart$/.test(suffix)) {
        return { route: 'POST /workspace/mcp/:server/restart' };
      }
      if (/^\/workspace\/agents\/[^/]+$/.test(suffix)) {
        return { route: 'POST /workspace/agents/:agentType' };
      }
      if (
        /^\/workspace\/mcp\/[^/]+\/(approve|enable|disable|authenticate|clear-auth)$/.test(
          suffix,
        )
      ) {
        return {
          route: `POST /workspace/mcp/:server/${suffix.split('/').at(-1)}`,
        };
      }
    }
    if (method === 'DELETE' && suffix === '/workspace/settings') {
      return { route: 'DELETE /workspace/settings' };
    }
    if (
      method === 'DELETE' &&
      /^\/workspace\/mcp\/servers\/[^/]+$/.test(suffix)
    ) {
      return { route: 'DELETE /workspace/mcp/servers/:name' };
    }
    if (method === 'DELETE' && /^\/workspace\/agents\/[^/]+$/.test(suffix)) {
      return { route: 'DELETE /workspace/agents/:agentType' };
    }
    if (suffix === '/workspace/session-groups' && method === 'GET') {
      return { route: 'GET /workspace/session-groups' };
    }
    if (
      /^\/workspace\/session-groups\/[^/]+$/.test(suffix) &&
      method === 'PATCH'
    ) {
      return { route: 'PATCH /workspace/session-groups/:groupId' };
    }
    if (
      /^\/workspace\/session-groups\/[^/]+$/.test(suffix) &&
      method === 'DELETE'
    ) {
      return { route: 'DELETE /workspace/session-groups/:groupId' };
    }
  }
  if (method === 'POST' && path === '/workspace/init') {
    return { route: 'POST /workspace/init' };
  }
  if (method === 'POST' && path === '/workspace/setup-github') {
    return { route: 'POST /workspace/setup-github' };
  }
  if (method === 'POST' && path === '/workspace/reload') {
    return { route: 'POST /workspace/reload' };
  }
  if (method === 'POST' && path === '/language') {
    return { route: 'POST /language' };
  }
  const mcpRestart = path.match(/^\/workspace\/mcp\/([^/]+)\/restart$/);
  if (mcpRestart?.[1] && method === 'POST') {
    return { route: 'POST /workspace/mcp/:server/restart' };
  }
  if (method === 'POST' && path === '/workspace/mcp/servers') {
    return { route: 'POST /workspace/mcp/servers' };
  }
  const mcpDelete = path.match(/^\/workspace\/mcp\/servers\/([^/]+)$/);
  if (mcpDelete?.[1] && method === 'DELETE') {
    return { route: 'DELETE /workspace/mcp/servers/:name' };
  }
  if (method === 'POST' && path === '/workspace/auth/device-flow') {
    return { route: 'POST /workspace/auth/device-flow' };
  }
  const deviceFlowDelete = path.match(
    /^\/workspace\/auth\/device-flow\/([^/]+)$/,
  );
  if (deviceFlowDelete?.[1] && method === 'DELETE') {
    return { route: 'DELETE /workspace/auth/device-flow/:id' };
  }
  const toolEnable = path.match(/^\/workspace\/tools\/([^/]+)\/enable$/);
  if (toolEnable?.[1] && method === 'POST') {
    return { route: 'POST /workspace/tools/:name/enable' };
  }
  if (path === '/workspace/settings') {
    if (method === 'GET') return { route: 'GET /workspace/settings' };
    if (method === 'POST') return { route: 'POST /workspace/settings' };
    if (method === 'DELETE') return { route: 'DELETE /workspace/settings' };
  }
  if (path === '/workspace/permissions') {
    if (method === 'GET') return { route: 'GET /workspace/permissions' };
    if (method === 'POST') return { route: 'POST /workspace/permissions' };
  }
  if (path === '/workspace/trust') {
    if (method === 'GET') return { route: 'GET /workspace/trust' };
  }
  if (method === 'POST' && path === '/workspace/trust/request') {
    return { route: 'POST /workspace/trust/request' };
  }
  if (method === 'POST' && path === '/workspace/trust/grant') {
    return { route: 'POST /workspace/trust/grant' };
  }
  if (path === '/workspace/voice') {
    if (method === 'GET') return { route: 'GET /workspace/voice' };
    if (method === 'POST') return { route: 'POST /workspace/voice' };
  }
  if (method === 'POST' && path === '/workspace/voice/transcribe') {
    return { route: 'POST /workspace/voice/transcribe' };
  }
  return undefined;
}

// The rejected-traceparent breadcrumb is rate-limited like the access
// log: an attacker (or a broken client) can send invalid traceparent headers
// on every request, and an unbounded DEBUG emit per request would let
// crafted traffic flood the daemon log.
const TRACEPARENT_BREADCRUMB_BURST = 60;
const TRACEPARENT_BREADCRUMB_REFILL_PER_SECOND = 2;

/**
 * Capture the caller trace id from a valid inbound `traceparent` header in
 * both telemetry modes. Mounted before auth, rate limiting, and body
 * parsing so the access log line of a request short-circuited at those
 * layers (401/429/400) — or one matching no route (404) — still joins the
 * caller's trace. The id is stored under its own symbol (see
 * telemetry-context.ts): creating the telemetry response context would
 * flip the handler-resolved workspace attribution gate.
 */
export function daemonInboundTraceIdCaptureMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  try {
    const inboundTraceId = extractInboundTraceId(req.headers);
    if (inboundTraceId !== undefined) {
      (res as InboundTraceIdResponse)[daemonInboundTraceIdContext] =
        inboundTraceId;
    }
  } catch {
    // Telemetry must not affect request handling.
  }
  next();
}

export function daemonTelemetryMiddleware(
  resolveWorkspaceCwd: (req: Request) => string | undefined,
  // Optional in-process sink for the Daemon Status dashboard's time-series
  // charts. Fed the same (durationMs, statusCode) already computed for OTel,
  // so it adds no extra measurement — just a second consumer. Only known
  // routes (those `resolveDaemonTelemetryRoute` matches) are counted, matching
  // the OTel counter's scope, so the "requests" line reflects daemon API
  // traffic rather than static-asset or unrouted noise.
  recordRequest?: (
    durationMs: number,
    statusCode: number,
    route?: string,
  ) => void,
): (req: Request, res: Response, next: NextFunction) => void {
  const workspaceHashByCwd = new Map<string, string>();
  // The rejected-traceparent breadcrumb is rate-limited per middleware
  // instance like the access log: an attacker (or a broken client) can send
  // invalid traceparent headers on every request, and an unbounded DEBUG
  // emit per request would let crafted traffic flood the daemon log.
  let breadcrumbTokens = TRACEPARENT_BREADCRUMB_BURST;
  let breadcrumbRefillBaseline = performance.now();
  const acquireBreadcrumbToken = (): boolean => {
    const now = Math.max(performance.now(), breadcrumbRefillBaseline);
    breadcrumbTokens = Math.min(
      TRACEPARENT_BREADCRUMB_BURST,
      breadcrumbTokens +
        ((now - breadcrumbRefillBaseline) / 1_000) *
          TRACEPARENT_BREADCRUMB_REFILL_PER_SECOND,
    );
    breadcrumbRefillBaseline = now;
    if (breadcrumbTokens < 1) return false;
    breadcrumbTokens -= 1;
    return true;
  };
  const resolveWorkspaceHash = (workspaceCwd: string): string => {
    const existing = workspaceHashByCwd.get(workspaceCwd);
    if (existing !== undefined) return existing;
    const workspaceHash = hashDaemonWorkspace(workspaceCwd);
    workspaceHashByCwd.set(workspaceCwd, workspaceHash);
    return workspaceHash;
  };

  return (req, res, next) => {
    const route = resolveDaemonTelemetryRoute(req);
    if (!route) {
      next();
      return;
    }
    const sessionId = route.sessionId;
    let workspaceHash: string | undefined;
    if (route.attribution !== 'handler_resolved') {
      try {
        const workspaceCwd = resolveWorkspaceCwd(req);
        if (workspaceCwd !== undefined) {
          workspaceHash = resolveWorkspaceHash(workspaceCwd);
        }
      } catch {
        // Telemetry must not affect request handling.
      }
    }
    const rawClientId = req.get(CLIENT_ID_HEADER);
    const clientId =
      rawClientId !== undefined &&
      rawClientId !== '' &&
      rawClientId.length <= MAX_CLIENT_ID_LENGTH &&
      CLIENT_ID_RE.test(rawClientId)
        ? rawClientId
        : undefined;
    const deferredRuntime = getDeferredRuntimeRequestTiming(req);
    const startMs = deferredRuntime?.startedAt.getTime() ?? Date.now();
    // With telemetry on, extract the full W3C context (span parent + forced
    // sampling). The camelCase `traceId` access-log field is captured by
    // daemonInboundTraceIdCaptureMiddleware (mounted pre-auth) in both
    // modes, so one log query shape works for every deployment; with
    // telemetry on the span-derived snake_case prefix carries the same id
    // redundantly, while telemetry-off logs have it as their only carrier —
    // no telemetry config, no trace backend needed.
    let parentContext: ReturnType<typeof extractDaemonHttpTraceContext>;
    if (isTelemetrySdkInitialized()) {
      try {
        parentContext = extractDaemonHttpTraceContext(req.headers);
      } catch {
        // Telemetry must not affect request handling.
        parentContext = undefined;
      }
      try {
        const inboundTraceparent = req.headers?.['traceparent'];
        if (
          !parentContext &&
          typeof inboundTraceparent === 'string' &&
          inboundTraceparent.length > 0 &&
          acquireBreadcrumbToken()
        ) {
          // Leave a breadcrumb when a present-but-invalid header is rejected,
          // so a broken cross-service join is diagnosable from daemon logs
          // alone instead of requiring a request replay. Traceparent carries
          // only trace-id/span-id/flags — no user content — so recording the
          // rejected value is privacy-safe and shows *why* the join failed.
          // sanitizeLogText truncates and also neutralizes control characters
          // so a crafted header cannot forge log structure.
          emitDaemonLog(
            'Rejected invalid inbound traceparent header.',
            {
              'http.route': route.route,
              'http.request.header.traceparent': sanitizeLogText(
                inboundTraceparent,
                128,
              ),
            },
            {
              eventName: 'qwen-code.daemon.traceparent.invalid',
              severityNumber: 5, // SeverityNumber.DEBUG
            },
          );
        }
      } catch {
        // Telemetry must not affect request handling (covers the log emit
        // AND the header sanitization above it).
      }
    }
    const telemetryRes = res as TelemetryResponse;
    if (route.attribution === 'handler_resolved') {
      try {
        telemetryRes[daemonTelemetryResponseContext] ??= {};
      } catch {
        // Telemetry must not affect request handling.
      }
    }
    void withDaemonRequestSpan(
      {
        method: req.method,
        route: route.route,
        ...(workspaceHash !== undefined ? { workspaceHash } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(route.permissionRequestId
          ? { permissionRequestId: route.permissionRequestId }
          : {}),
        ...(clientId ? { clientId } : {}),
        ...(parentContext ? { parentContext } : {}),
        ...(deferredRuntime?.waitMs !== undefined
          ? {
              startTime: deferredRuntime.startedAt,
              deferredRuntimeWaitMs: deferredRuntime.waitMs,
              deferredRuntimePath: deferredRuntime.path,
            }
          : {}),
      },
      async (span) =>
        await new Promise<void>((resolve, reject) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            try {
              const context = telemetryRes[daemonTelemetryResponseContext];
              delete telemetryRes[daemonTelemetryResponseContext];
              if (context?.workspaceCwd !== undefined) {
                span?.setAttribute(
                  'qwen-code.workspace.hash',
                  resolveWorkspaceHash(context.workspaceCwd),
                );
              }
            } catch {
              // Telemetry must not affect response or metrics settlement.
            }
            recordDaemonHttpResponse(span, res.statusCode);
            const durationMs = Date.now() - startMs;
            // Exclude only genuinely long-lived subscription SSE streams by
            // normalized route label (NOT by `text/event-stream` content-type,
            // which would silently drop bounded request-scoped GET SSE routes
            // such as `GET /workspaces/:workspace/artifact-library` from the
            // request chart and slow-route hotspots).
            const successfulLongLivedSse =
              (route.route === 'GET /session/:id/events' ||
                route.route === 'GET /session/:id/swarm/events' ||
                route.route === 'GET /events/multiplex') &&
              res.statusCode === 200 &&
              res.headersSent;
            if (!successfulLongLivedSse) {
              recordDaemonHttpRequest(
                durationMs,
                route.route,
                res.statusCode,
                deferredRuntime?.path,
              );
            }
            // Exclude the dashboard's own status poll and long-lived session
            // event subscriptions from the metrics-ring request rate/latency.
            if (
              !successfulLongLivedSse &&
              route.route !== 'GET /daemon/status' &&
              route.route !== 'POST /session/:id/heartbeat'
            ) {
              recordRequest?.(durationMs, res.statusCode, route.route);
            }
            resolve();
          };
          res.once('finish', finish);
          res.once('close', finish);
          try {
            next();
          } catch (error) {
            recordDaemonError(span, error);
            reject(error);
          }
        }),
    ).catch(next);
  };
}
