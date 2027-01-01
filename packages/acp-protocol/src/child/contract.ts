/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentsRequests } from './families/agents.js';
import type {
  ArtifactsNotifications,
  ArtifactsRequests,
} from './families/artifacts.js';
import type { ChannelRequestsToDaemon } from './families/channel.js';
import type { ContextStatusRequests } from './families/context-status.js';
import type { ExtensionsRequests } from './families/extensions.js';
import type {
  GenerationNotifications,
  GenerationRequests,
} from './families/generation.js';
import type { GoalNotifications, GoalRequests } from './families/goal.js';
import type {
  HistoryNotifications,
  HistoryRequests,
} from './families/history.js';
import type { HooksRequests } from './families/hooks.js';
import type {
  LifecycleNotifications,
  LifecycleRequests,
} from './families/lifecycle.js';
import type { LiveRequests, LiveRequestsToDaemon } from './families/live.js';
import type {
  McpNotifications,
  McpRequests,
  McpRequestsToDaemon,
} from './families/mcp.js';
import type { MemoryRequests } from './families/memory.js';
import type {
  ModeModelNotifications,
  ModeModelRequests,
  ModeModelRequestsToDaemon,
} from './families/mode-model.js';
import type { SessionRecordsRequests } from './families/session-records.js';
import type { SkillsRequests } from './families/skills.js';
import type {
  SourcesNotifications,
  SourcesRequests,
} from './families/sources.js';
import type { SubSessionsRequestsToDaemon } from './families/sub-sessions.js';
import type { TasksRequests, TasksRequestsToDaemon } from './families/tasks.js';
import type { ToolGuardRequestsToDaemon } from './families/tool-guard.js';
import type {
  TurnControlNotifications,
  TurnControlRequests,
  TurnControlRequestsToDaemon,
} from './families/turn-control.js';
import type { UiNotifications, UiRequests } from './families/ui.js';
import type * as methods from './methods.js';

type Names<T> = T extends string ? T : T[keyof T];

/** Every private method and notification name of the protocol. */
export type MethodName = Names<(typeof methods)[keyof typeof methods]>;

export interface DaemonToChildRequests
  extends LifecycleRequests,
    TurnControlRequests,
    ContextStatusRequests,
    ModeModelRequests,
    HistoryRequests,
    McpRequests,
    GenerationRequests,
    TasksRequests,
    GoalRequests,
    AgentsRequests,
    SourcesRequests,
    ArtifactsRequests,
    SessionRecordsRequests,
    SkillsRequests,
    ExtensionsRequests,
    HooksRequests,
    MemoryRequests,
    UiRequests,
    LiveRequests {}
export interface ChildToDaemonRequests
  extends TurnControlRequestsToDaemon,
    ModeModelRequestsToDaemon,
    McpRequestsToDaemon,
    TasksRequestsToDaemon,
    SubSessionsRequestsToDaemon,
    LiveRequestsToDaemon,
    ChannelRequestsToDaemon,
    ToolGuardRequestsToDaemon {}
export interface ChildToDaemonNotifications
  extends LifecycleNotifications,
    TurnControlNotifications,
    ModeModelNotifications,
    HistoryNotifications,
    McpNotifications,
    GenerationNotifications,
    GoalNotifications,
    SourcesNotifications,
    ArtifactsNotifications,
    UiNotifications {}

export type ParamsOf<Map, M extends keyof Map> = Map[M] extends {
  params: infer P;
}
  ? P
  : never;

export type ResultOf<Map, M extends keyof Map> = Map[M] extends {
  result: infer R;
}
  ? R
  : never;

/** What a child implements; one that lacks a method leaves its key out. */
export type ChildRequestHandlers = {
  [M in keyof DaemonToChildRequests]: (
    params: ParamsOf<DaemonToChildRequests, M>,
  ) => Promise<ResultOf<DaemonToChildRequests, M>>;
};
