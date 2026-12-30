/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, expectTypeOf, it } from 'vitest';
import type {
  ChildToDaemonNotifications,
  ChildToDaemonRequests,
  DaemonToChildRequests,
  ParamsOf,
  ResultOf,
} from './contract.js';
import * as methods from './methods.js';

// The names on the wire, by sender and kind. They are spelled out here so that
// a changed or misplaced constant fails a test. The TYPED lists are the keys of
// the maps in `contract.ts`; a family that gets types moves its names there.
const TYPED_DAEMON_TO_CHILD_REQUESTS = [
  '_qwencode/skip_retry_delay',
  'craft/cancelPendingPrompt',
  'craft/midTurnSendNow',
  'qwen/control/compiled-index/reload',
  'qwen/control/session/approval_mode',
  'qwen/control/session/artifacts/persist',
  'qwen/control/session/background_notification',
  'qwen/control/session/branch',
  'qwen/control/session/btw',
  'qwen/control/session/cd',
  'qwen/control/session/chapter_title',
  'qwen/control/session/close',
  'qwen/control/session/continue',
  'qwen/control/session/external_record',
  'qwen/control/session/feedback',
  'qwen/control/session/fork_agent',
  'qwen/control/session/generation/cancel',
  'qwen/control/session/generation/start',
  'qwen/control/session/goal/clear',
  'qwen/control/session/goal/control',
  'qwen/control/session/goal/get',
  'qwen/control/session/language',
  'qwen/control/session/managed-conversation-binding/commit',
  'qwen/control/session/managed-conversation-binding/release',
  'qwen/control/session/mcp/runtime-add',
  'qwen/control/session/mcp/runtime-remove',
  'qwen/control/session/messages_delete',
  'qwen/control/session/model-usage',
  'qwen/control/session/parent',
  'qwen/control/session/recap',
  'qwen/control/session/restrictedTurn',
  'qwen/control/session/rewind',
  'qwen/control/session/shell_history',
  'qwen/control/session/side_task',
  'qwen/control/session/source',
  'qwen/control/session/task/cancel',
  'qwen/control/session/task/retry-download',
  'qwen/control/session/task/workflow-action',
  'qwen/control/session/title',
  'qwen/control/session/title/suggest',
  'qwen/control/session/title/suggest/cancel',
  'qwen/control/session/turnSkillLease',
  'qwen/control/session/turn_status',
  'qwen/control/session/user_message_accepted',
  'qwen/control/user/language',
  'qwen/control/workspace/agents/generate',
  'qwen/control/workspace/change',
  'qwen/control/workspace/directories',
  'qwen/control/workspace/extensions/refresh',
  'qwen/control/workspace/generation/cancel',
  'qwen/control/workspace/generation/start',
  'qwen/control/workspace/hooks/approve',
  'qwen/control/workspace/hooks/reload',
  'qwen/control/workspace/mcp/initialize',
  'qwen/control/workspace/mcp/manage',
  'qwen/control/workspace/mcp/reload',
  'qwen/control/workspace/mcp/restart',
  'qwen/control/workspace/mcp/runtime-add',
  'qwen/control/workspace/mcp/runtime-remove',
  'qwen/control/workspace/memory/dream',
  'qwen/control/workspace/memory/forget',
  'qwen/control/workspace/memory/import/plan',
  'qwen/control/workspace/memory/remember',
  'qwen/control/workspace/memory/remember/availability',
  'qwen/control/workspace/model-providers/reload',
  'qwen/control/workspace/reload',
  'qwen/control/workspace/session-workflow',
  'qwen/control/workspace/skills/refresh',
  'qwen/permissions/setRules',
  'qwen/session/loadUpdates',
  'qwen/session/mcp-app/call',
  'qwen/session/mcp-app/cancel',
  'qwen/session/sources/copy',
  'qwen/session/sources/list',
  'qwen/session/sources/remove',
  'qwen/session/sources/upsert',
  'qwen/status/channel/ping',
  'qwen/status/session/agent_trace',
  'qwen/status/session/agents',
  'qwen/status/session/auto_diagnostics',
  'qwen/status/session/context',
  'qwen/status/session/context_usage',
  'qwen/status/session/hooks',
  'qwen/status/session/lsp',
  'qwen/status/session/message_groups',
  'qwen/status/session/resources',
  'qwen/status/session/rewind_snapshots',
  'qwen/status/session/saved_workflow',
  'qwen/status/session/stats',
  'qwen/status/session/supported_commands',
  'qwen/status/session/task_runtime',
  'qwen/status/session/tasks',
  'qwen/status/session/team',
  'qwen/status/session/transcript',
  'qwen/status/session/turn_index',
  'qwen/status/workspace/extensions',
  'qwen/status/workspace/hooks',
  'qwen/status/workspace/mcp',
  'qwen/status/workspace/mcp/resources',
  'qwen/status/workspace/mcp/tools',
  'qwen/status/workspace/preflight',
  'qwen/status/workspace/providers',
  'qwen/status/workspace/resource',
  'qwen/status/workspace/skills',
  'qwen/status/workspace/tools',
] as const;

const TYPED_CHILD_TO_DAEMON_REQUESTS = [
  '_qwencode/publish_video_artifact',
  '_qwencode/start_turn',
  'craft/drainMidTurnQueue',
  'craft/waitForGoalHandoff',
  'qwen/control/autofix-watch/update',
  'qwen/control/cancel-sub-session-query',
  'qwen/control/client_mcp/message',
  'qwen/control/create-sub-session',
  'qwen/control/query-sub-sessions',
  'qwen/control/resolve-sub-session-workspace',
  'qwen/control/scheduled-task/create-current',
  'qwen/control/session-reference',
  'qwen/control/workflow/ancestor-trust',
] as const;

const TYPED_CHILD_TO_DAEMON_NOTIFICATIONS = [
  '_qwencode/end_turn',
  '_qwencode/start_turn',
  'qwen/notify/channel/active-work',
  'qwen/notify/daemon/model-route-health',
  'qwen/notify/session/artifact-event',
  'qwen/notify/session/generation/event',
  'qwen/notify/session/goal-changed',
  'qwen/notify/session/last-user-prompt',
  'qwen/notify/session/mcp-budget-event',
  'qwen/notify/session/mcp-changed',
  'qwen/notify/session/mode-update',
  'qwen/notify/session/model-update',
  'qwen/notify/session/prompt-suggestion',
  'qwen/notify/session/recency',
  'qwen/notify/session/recording-degraded',
  'qwen/notify/session/retry-status',
  'qwen/notify/session/sources-changed',
  'qwen/notify/session/terminal-sequence',
  'qwen/notify/session/title-update',
  'qwen/notify/workspace/generation/event',
] as const;

const DAEMON_TO_CHILD_REQUESTS = [
  ...TYPED_DAEMON_TO_CHILD_REQUESTS,
  'qwen/control/channel/prepare_shutdown',
  'qwen/control/session/live-conversation',
  'qwen/control/session/live-transcript',
  'qwen/control/session/mod_row',
  'qwen/control/session/recovered-shells-delivered',
  'qwen/session/generated-ui/state/get',
  'qwen/session/generated-ui/state/set',
] as const;

const CHILD_TO_DAEMON_REQUESTS = [
  ...TYPED_CHILD_TO_DAEMON_REQUESTS,
  'qwen/control/channel-delivery',
  'qwen/control/external_tool_guard/prepare',
  'qwen/control/live/capture-screen-context',
  'qwen/control/live/speak-to-user',
  'qwen/control/live/task-tool',
  'qwen/control/resolve-session-access',
] as const;

const CHILD_TO_DAEMON_NOTIFICATIONS = [
  ...TYPED_CHILD_TO_DAEMON_NOTIFICATIONS,
  'qwen/notify/session/llm-request-dispatched',
  'qwen/notify/session/mod-log',
  'qwen/notify/session/permission-cancelled',
  'qwen/notify/session/pr-binding',
] as const;

const defined = Object.values(methods).flatMap((value) =>
  typeof value === 'string' ? [value] : Object.values(value),
);

it('gives every method its own wire name', () => {
  expect(new Set(defined).size).toBe(defined.length);
});

it('defines exactly the names on the wire', () => {
  expect([...defined].sort()).toEqual(
    [
      ...new Set<string>([
        ...DAEMON_TO_CHILD_REQUESTS,
        ...CHILD_TO_DAEMON_REQUESTS,
        ...CHILD_TO_DAEMON_NOTIFICATIONS,
      ]),
    ].sort(),
  );
});

it('uses only start_turn in more than one way', () => {
  const uses = [
    ...DAEMON_TO_CHILD_REQUESTS,
    ...CHILD_TO_DAEMON_REQUESTS,
    ...CHILD_TO_DAEMON_NOTIFICATIONS,
  ];
  expect(uses.filter((name, index) => uses.indexOf(name) !== index)).toEqual([
    methods.START_TURN_METHOD,
  ]);
});

it('types exactly the methods listed as typed', () => {
  type Requests = (typeof TYPED_DAEMON_TO_CHILD_REQUESTS)[number];
  type RequestsToDaemon = (typeof TYPED_CHILD_TO_DAEMON_REQUESTS)[number];
  type Notifications = (typeof TYPED_CHILD_TO_DAEMON_NOTIFICATIONS)[number];
  expectTypeOf<keyof DaemonToChildRequests>().toEqualTypeOf<Requests>();
  expectTypeOf<keyof ChildToDaemonRequests>().toEqualTypeOf<RequestsToDaemon>();
  expectTypeOf<
    keyof ChildToDaemonNotifications
  >().toEqualTypeOf<Notifications>();

  // The comparison notices a method that one of the two lacks, and
  // `_qwencode/start_turn` in one map does not stand in for the other.
  expectTypeOf<
    Exclude<keyof DaemonToChildRequests, 'qwen/status/channel/ping'>
  >().not.toEqualTypeOf<Requests>();
  expectTypeOf<
    Exclude<keyof ChildToDaemonRequests, '_qwencode/start_turn'>
  >().not.toEqualTypeOf<RequestsToDaemon>();
  expectTypeOf<
    Exclude<keyof ChildToDaemonNotifications, '_qwencode/start_turn'>
  >().not.toEqualTypeOf<Notifications>();
});

it('keeps the two uses of start_turn apart', () => {
  type StartTurn = typeof methods.START_TURN_METHOD;
  type Request = ParamsOf<ChildToDaemonRequests, StartTurn>;
  type Notification = ParamsOf<ChildToDaemonNotifications, StartTurn>;
  expectTypeOf<Request['source']>().toEqualTypeOf<'background_notification'>();
  expectTypeOf<Notification['source']>().toEqualTypeOf<'goal'>();
  expectTypeOf<Request>().not.toExtend<Notification>();
  expectTypeOf<Notification>().not.toExtend<Request>();
  expectTypeOf<ResultOf<ChildToDaemonRequests, StartTurn>>().toEqualTypeOf<{
    accepted: boolean;
  }>();
});
