/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CHILD_NOTIFICATIONS,
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  PERMISSIONS_SET_RULES_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../methods.js';
import type {
  STATUS_SCHEMA_VERSION,
  ServeStatusCell,
} from './context-status.js';

/** What the daemon asks of the child. */
export interface ModeModelRequests {
  /**
   * Refused with `-32003` and `data.errorKind` `trust_gate` when the folder is
   * not trusted enough for the mode.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionApprovalMode]: {
    params: SessionApprovalModeParams;
    result: SessionApprovalModeResult;
  };
  /** Also becomes the user's default. */
  [SERVE_CONTROL_EXT_METHODS.sessionLanguage]: {
    params: SessionLanguageParams;
    result: SessionLanguageResult;
  };
  /** The daemon has already saved the language, so the child only reads it. */
  [SERVE_CONTROL_EXT_METHODS.userLanguage]: {
    params: UserLanguageParams;
    result: UserLanguageResult;
  };
  /** Adds a model call that the daemon made to the session's usage. */
  [SERVE_CONTROL_EXT_METHODS.sessionModelUsage]: {
    params: { sessionId: string } & SessionModelUsage;
    result: { sessionId: string };
  };
  /** Saves the rules and applies them to the live sessions. */
  [PERMISSIONS_SET_RULES_METHOD]: {
    params: PermissionRulesParams;
    result: QwenPermissionSettings;
  };
  [SERVE_STATUS_EXT_METHODS.workspaceProviders]: {
    params: {
      cwd: string;
      /** Whether to apply the model preferences saved in the settings. */
      workspaceModelPreferences?: boolean;
    };
    result: WorkspaceProvidersResult;
  };
  /** Reads the providers in the settings again, for all live sessions. */
  [SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload]: {
    params: ModelProvidersReloadParams;
    result: ModelProvidersReloadResult;
  };
}

/** What the child asks of the daemon. */
export interface ModeModelRequestsToDaemon {
  /**
   * What the user can allow for the rest of the session when a tool call is
   * about a path outside the workspace.
   */
  [SERVE_CONTROL_EXT_METHODS.resolveSessionAccess]: {
    params: {
      callerSessionId: string;
      /** The absolute path itself, or the directory of the file. */
      directory: string;
    };
    result: SessionAccessResult;
  };
}

export interface ModeModelNotifications {
  /** Nobody has to answer this permission request any more. */
  [CHILD_NOTIFICATIONS.permissionCancelled]: { params: PermissionCancelled };
  /** Only sent when the handshake asks with `MODEL_ROUTE_HEALTH_META_KEY`. */
  [MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD]: { params: ModelRouteHealthEvent };
  [CHILD_NOTIFICATIONS.modeUpdate]: { params: SessionModeUpdate };
  [CHILD_NOTIFICATIONS.modelUpdate]: { params: SessionModelUpdate };
}

export type ApprovalModeValue =
  | 'plan'
  | 'default'
  | 'auto-edit'
  | 'auto'
  | 'yolo';

export type SessionApprovalModeParams = {
  sessionId: string;
  mode: ApprovalModeValue;
  /** Whether to plan first and then go on in `mode`, which is not `plan`. */
  planMode?: boolean;
};

export interface SessionApprovalModeResult {
  previous: ApprovalModeValue;
  current: ApprovalModeValue;
  /** The mode after the plan is approved, never `plan`. */
  planExecutionMode?: ApprovalModeValue;
}

export type PermissionCancelled = {
  sessionId: string;
  /** From the request's `_meta`: `META_KEYS.childPermissionRequestId`. */
  childRequestId: string;
};

export type SessionAccessResult = {
  /**
   * The directory, or the workspace that it is in. Without one the user can
   * only allow the call.
   */
  root?: string;
  /**
   * Only for a workspace. It changes when the daemon opens the workspace
   * again, and the user is then asked again.
   */
  generation?: string;
};

export type SessionLanguageParams = {
  sessionId: string;
  /** A language code or `auto`, like the user's language. */
  language: string;
  /** Whether the model should answer in it too. */
  syncOutputLanguage: boolean;
};

export interface SessionLanguageResult {
  /** The code in use, never `auto`. */
  language: string;
  /** Null when the output language did not change. */
  outputLanguage: string | null;
  /** Whether every live session has the new output language. */
  refreshed: boolean;
}

export type UserLanguageParams = {
  language: string;
  syncOutputLanguage: boolean;
  /** The language was saved in the workspace's settings. */
  scope?: 'workspace';
  /** Leaves the language of the interface alone. Needs `scope`. */
  outputOnly?: boolean;
};

export interface UserLanguageResult {
  language: string;
  /** The live sessions that were told; 0 without `syncOutputLanguage`. */
  sessions: number;
  /** How many of them did not take it. */
  failed: number;
}

/**
 * One model call the daemon made on a session's behalf (Live realtime reply,
 * voice dictation), recorded in the session's usage like an agent API call.
 */
export type SessionModelUsage = {
  model: string;
  source: 'live' | 'voice';
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  durationMs: number;
};

export type PermissionRuleType = 'allow' | 'ask' | 'deny';
export type PermissionSettingsScope = 'user' | 'workspace';

export type PermissionRulesParams = {
  cwd: string;
  scope: PermissionSettingsScope;
  ruleType: PermissionRuleType;
  /** Replaces the rules of this type in this scope. */
  rules: string[];
};

export interface PermissionRuleSet {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface PermissionSettingsScopeState {
  path: string;
  rules: PermissionRuleSet;
}

export interface QwenPermissionSettings {
  v: 1;
  user: PermissionSettingsScopeState;
  workspace: PermissionSettingsScopeState;
  merged: PermissionRuleSet;
  isTrusted: boolean;
}

export interface ServeWorkspaceProviderCurrent {
  authType?: string;
  modelId?: string;
  baseUrl?: string;
  fastModelId?: string;
  visionModelId?: string;
}

export interface ServeWorkspaceProviderModel {
  channelKey?: string;
  configurationKey?: string;
  /** Registry-effective purpose of this route (first registration wins). */
  purpose?: 'chat' | 'fast' | 'vision' | 'image' | 'voice' | 'realtime';
  /** Key of this route in the workspace model-preferences catalog. */
  preferenceKey?: string;
  /** Model route identity using the registered endpoint. */
  registryRouteKey?: string;
  /** Effective endpoint host, including any inherited endpoint setting. */
  endpointHost?: string;
  modelId: string;
  baseModelId: string;
  name: string;
  description?: string | null;
  contextLimit?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isCurrent: boolean;
  isRuntime: boolean;
  configOptions?: unknown[];
}

export interface ServeWorkspaceProviderStatus extends ServeStatusCell {
  kind: 'model_provider';
  authType: string;
  current: boolean;
  models: ServeWorkspaceProviderModel[];
}

export interface WorkspaceProvidersResult {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  current?: ServeWorkspaceProviderCurrent;
  providers: ServeWorkspaceProviderStatus[];
  errors?: ServeStatusCell[];
}

export type ModelProvidersReloadParams = {
  cwd: string;
  /** Whether to fetch the subscription's list of models. */
  refreshModels?: boolean;
  /** Stops what the subscription's models are doing. */
  subscriptionSignedOut?: boolean;
};

export interface ModelProvidersReloadResult {
  configsRefreshed: number;
  configsFailed: number;
  /** For the user, when the list of models could not be fetched. */
  modelCatalogWarning?: string;
}

export type SessionModeUpdate = {
  v: 1;
  sessionId: string;
  currentModeId: ApprovalModeValue;
  /** Only with `plan`: the mode after the plan is approved. */
  planExecutionMode?: ApprovalModeValue;
  /**
   * The child has already sent the standard `current_mode_update`, so the
   * daemon does not make one.
   */
  legacyFrameSent?: boolean;
};

export type SessionModelUpdate = {
  v: 1;
  sessionId: string;
  currentModelId: string;
  /** The session lost its model because the user signed out. */
  subscriptionSignedOut?: boolean;
};

export type ModelFailureReason =
  | 'cancelled'
  | 'authentication_failed'
  | 'permission_denied'
  | 'payment_required'
  | 'quota_exceeded'
  | 'rate_limited'
  | 'context_length_exceeded'
  | 'content_filtered'
  | 'not_found'
  | 'invalid_request'
  | 'timeout'
  | 'overloaded'
  | 'service_unavailable'
  | 'server_error'
  | 'network_error'
  | 'invalid_response'
  | 'unknown';

/**
 * One model request, for the health of its route. The daemon drops an event
 * when a required text is empty or too long, and an optional field that is not
 * as described. Times are in ms.
 */
export type ModelRouteHealthEvent = {
  kind: 'success' | 'error';
  /** At most 512 characters. */
  routeKey: string;
  /** At most 128 characters. */
  authType: string;
  /** At most 256 characters, like `endpointHost` and `sessionId`. */
  modelId: string;
  endpointHost?: string;
  sessionId?: string;
  timestamp: number;
  durationMs: number;
  /** Time to the first token. */
  ttftMs?: number;
  generationMs?: number;
  outputTokens?: number;
  promptTokens?: number;
  cachedTokens?: number;
  /** An HTTP status. */
  statusCode?: number;
  failureReason?: ModelFailureReason;
  /** At most 80 characters. */
  errorType?: string;
  isRetry?: boolean;
};
