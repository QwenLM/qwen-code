/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal standalone types for reading Legacy Qwen Code (`packages/core`)
 * JSONL transcripts and emitting Harness (`packages/harness`) JSONL entries.
 *
 * Intentionally decoupled from both `@qwen-code/core` and `packages/harness`
 * internals so product-layer migration stays self-contained.
 */

export interface LegacyPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  functionCall?: {
    id?: string;
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name?: string;
    response?: Record<string, unknown>;
  };
}

export interface LegacyContent {
  role?: string;
  parts?: LegacyPart[];
}

export interface LegacyUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

export interface LegacyFileHistoryBackup {
  backupFileName: string | null;
  version: number;
  backupTime: string;
  failed?: boolean;
}

export interface LegacyFileHistorySnapshot {
  promptId: string;
  trackedFileBackups: Record<string, LegacyFileHistoryBackup>;
  diffAfterBackups?: Record<string, LegacyFileHistoryBackup>;
  timestamp: string;
}

export interface LegacyChatRecord {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  timestamp?: string;
  type: 'user' | 'assistant' | 'tool_result' | 'system' | string;
  subtype?: string;
  cwd?: string;
  version?: string;
  gitBranch?: string;
  promptId?: string;
  model?: string;
  sessionModelId?: string;
  contextWindowSize?: number;
  deliveredTurn?: boolean;
  isSidechain?: boolean;
  agentId?: string;
  agentName?: string;
  agentColor?: string;
  forkedFrom?: {
    sessionId: string;
    messageUuid: string;
  };
  executionContext?: {
    modelId?: string;
    authType?: string;
    approvalMode?: string;
  };
  message?: LegacyContent;
  usageMetadata?: LegacyUsageMetadata;
  toolCallResult?: Record<string, unknown>;
  systemPayload?: Record<string, unknown>;
}

export interface LegacyTitleSidecar {
  version?: number;
  displayName?: string;
  source?: 'manual' | 'auto' | 'prompt';
  updatedAt?: string;
}

/**
 * Matches legacy `WorktreeSession` (`packages/core/src/services/worktreeSessionService.ts`)
 * where the worktree name is persisted as `slug`, while also accepting
 * `worktreeName` for forward compatibility.
 */
export interface LegacyWorktreeSidecar {
  slug?: string;
  worktreeName?: string;
  originalCwd?: string;
  preEnterOriginalCwd?: string;
  worktreePath?: string;
  worktreeCwd?: string;
  sessionId?: string;
  worktreeBranch?: string;
  originalBranch?: string;
  originalHeadCommit?: string;
  lifecycle?: 'owner' | 'attached';
  hookBased?: boolean;
  enteredExisting?: boolean;
}

/** The approval mode a session was left in, by its 0.x name. */
export interface LegacyApprovalMode {
  readonly mode: string;
  /** What `plan` returns to. */
  readonly planExecutionMode?: string;
}

export interface ParsedLegacySession {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly activeChain: readonly LegacyChatRecord[];
  readonly endedAtRewind: boolean;
  readonly rewindTimestampMs?: number;
  readonly title?: {
    readonly text: string;
    readonly source: 'manual' | 'auto';
  };
  readonly model?: {
    readonly modelId?: string;
    readonly authType?: string;
    readonly baseUrl?: string;
    readonly inferredProtocol?: string;
    readonly contextWindow?: number;
    readonly timestampMs: number;
  };
  readonly approvalMode?: LegacyApprovalMode;
  readonly workflowMode?: 'coordinator' | 'normal';
  readonly worktree?: LegacyWorktreeSidecar;
  readonly fileHistorySnapshots: readonly LegacyFileHistorySnapshot[];
}

export interface HarnessUsage {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
  server_tool_use: {
    web_search_requests: number;
    web_fetch_requests: number;
  };
  service_tier: 'standard';
  cache_creation: {
    ephemeral_1h_input_tokens: number;
    ephemeral_5m_input_tokens: number;
  };
  inference_geo: string;
  iterations: unknown[];
  speed: 'standard';
}

export type HarnessContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: { type: 'base64'; media_type: string; data: string };
    }
  | {
      type: 'thinking';
      thinking: string;
      signature: string;
    }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: 'tool_result';
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    };

export interface HarnessEntryBase {
  uuid: string;
  parentUuid: string | null;
  isSidechain: boolean;
  userType: 'external';
  cwd: string;
  sessionId: string;
  version: string;
  timestamp: string;
  gitBranch?: string;
  promptId?: string;
  agentId?: string;
  agentName?: string;
  agentColor?: string;
  forkedFrom?: { sessionId: string; messageUuid: string };
  isMeta?: boolean;
  isCompactSummary?: boolean;
  logicalParentUuid?: string | null;
}

export type HarnessTranscriptEntry =
  | (HarnessEntryBase & {
      type: 'user';
      sourceToolAssistantUUID?: string;
      toolUseResult?: unknown;
      message: {
        role: 'user';
        content: string | HarnessContentBlock[];
      };
    })
  | (HarnessEntryBase & {
      type: 'assistant';
      message: {
        id: string;
        type: 'message';
        role: 'assistant';
        model: string;
        stop_reason: 'end_turn' | 'tool_use' | null;
        stop_sequence: null;
        content: HarnessContentBlock[];
        usage?: HarnessUsage;
        container: null;
        context_management: null;
      };
    })
  | (HarnessEntryBase & {
      type: 'system';
      subtype: string;
      content: string;
      level: 'info' | 'error';
      compactMetadata?: {
        trigger: 'manual' | 'auto';
        preTokens: number;
        postTokens?: number;
      };
    })
  | (HarnessEntryBase & {
      type: 'attachment';
      attachment: {
        type: string;
        [key: string]: unknown;
      };
    })
  | {
      type: 'custom-title';
      sessionId: string;
      customTitle: string;
    }
  | {
      type: 'ai-title';
      sessionId: string;
      aiTitle: string;
    }
  | {
      type: 'last-prompt';
      sessionId: string;
      lastPrompt: string;
    }
  | {
      type: 'runtime-config';
      sessionId: string;
      model?: string;
      contextWindow?: number;
      timestamp: number;
    }
  | {
      type: 'mode';
      sessionId: string;
      mode: 'coordinator' | 'normal';
    }
  | {
      type: 'worktree-state';
      sessionId: string;
      worktreeSession: Record<string, unknown> | null;
    }
  | {
      type: 'file-history-snapshot';
      messageId: string;
      snapshot: {
        messageId: string;
        trackedFileBackups: Record<
          string,
          {
            backupFileName: string | null;
            captureFailed?: true;
            version: number;
            backupTime: string;
          }
        >;
        timestamp: string;
        cwd?: string;
      };
      isSnapshotUpdate: boolean;
    }
  | {
      type: 'active-leaf';
      sessionId: string;
      leafUuid: string | null;
      explicit: boolean;
      rewound?: boolean;
      timestamp: number;
    };
