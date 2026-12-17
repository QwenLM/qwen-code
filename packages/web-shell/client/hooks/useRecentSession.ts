/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
} from 'react';
import {
  parseDaemonBackgroundTurn,
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '@qwen-code/sdk-protocol';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { DaemonTranscriptHistory } from '@qwen-code/web-shell/daemon-react-sdk';
import type { Message } from '../adapters/types';
import { assistantBlockRendersAsSystemNotice } from '../adapters/transcriptToMessages';
import { transcriptBlocksToLocalizedMessages } from '../adapters/localizedMessages';
import {
  ORDINARY_RECAP_SOURCES,
  WEB_SHELL_HISTORICAL_MAX_PAGES,
} from '../constants/sessions';
import { useI18n } from '../i18n';
import { filterModelSwitchMessages } from '../utils/modelSwitchMessages';
import type { DaemonConnectionState } from '../daemon/session/types';
import type {
  SessionReading,
  SessionSnapshot,
} from '../components/session-reading';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

function estimateBytes(value: unknown, depth = 0): number {
  if (depth > 32) return MAX_SNAPSHOT_BYTES + 1;
  if (typeof value === 'string') return value.length * 2;
  if (!value || typeof value !== 'object') return 16;
  if (value instanceof Blob) return value.size;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    return value.byteLength;
  let bytes = 64;
  for (const key in value) {
    bytes +=
      key.length * 2 +
      estimateBytes((value as Record<string, unknown>)[key], depth + 1);
    if (bytes > MAX_SNAPSHOT_BYTES) break;
  }
  return bytes;
}

export class RecentSessions {
  private entries = new Map<
    string,
    { context: string; snapshot: SessionSnapshot; bytes: number }
  >();

  constructor(readonly scopeId: string | undefined) {}

  get(id: string, context: string) {
    const entry = this.entries.get(id);
    return entry?.context === context ? entry.snapshot : undefined;
  }

  forget(id?: string) {
    if (id === undefined) this.entries.clear();
    else this.entries.delete(id);
  }

  save(id: string, context: string, snapshot: SessionSnapshot) {
    this.entries.delete(id);
    const bytes =
      estimateBytes(snapshot.messages) +
      estimateBytes([...snapshot.position.folds]);
    if (bytes > MAX_SNAPSHOT_BYTES) return;
    this.entries.set(id, { context, snapshot, bytes });
    let total = 0;
    for (const entry of this.entries.values()) total += entry.bytes;
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= 5 && total <= MAX_TOTAL_BYTES) break;
      this.entries.delete(key);
      total -= entry.bytes;
    }
  }
}

function backgroundPromptIds(blocks: readonly DaemonTranscriptBlock[]) {
  const ids = new Set<string>();
  for (const block of blocks) {
    const meta =
      block.kind === 'user' ||
      block.kind === 'assistant' ||
      block.kind === 'thought'
        ? block.meta
        : undefined;
    const turn =
      block.backgroundTurn ??
      parseDaemonBackgroundTurn(meta?.['backgroundTurn']);
    if (!turn) continue;
    ids.add(turn.turnId);
    if (block.promptId) ids.add(block.promptId);
  }
  return ids;
}

function ordinaryAssistantRecord(
  block: DaemonTranscriptBlock,
  backgroundPrompts: ReadonlySet<string>,
): string | undefined {
  if (block.kind !== 'assistant') return undefined;
  const ids = block.sourceRecordIds;
  const meta = block.meta;
  const backgroundTurn =
    block.backgroundTurn ?? parseDaemonBackgroundTurn(meta?.['backgroundTurn']);
  // Replay can expose the away reply with `streaming` still set until
  // replay_complete; the recap panel itself only quotes settled replies.
  if (
    block.parentToolCallId ||
    backgroundTurn ||
    (block.promptId !== undefined && backgroundPrompts.has(block.promptId)) ||
    ids?.length !== 1 ||
    assistantBlockRendersAsSystemNotice(block) ||
    !block.text.trim()
  )
    return undefined;
  const source = meta?.['source'];
  if (
    typeof source === 'string' &&
    source.length > 0 &&
    !ORDINARY_RECAP_SOURCES.has(source)
  )
    return undefined;
  if (parseQwenAgentMessageMeta(meta?.[QWEN_AGENT_MESSAGE_META_KEY]))
    return undefined;
  const author = (block as DaemonTranscriptBlock & { author?: unknown }).author;
  if (
    author &&
    typeof author === 'object' &&
    typeof (author as Record<string, unknown>)['name'] === 'string' &&
    (author as { name: string }).name.trim()
  )
    return undefined;
  const local = meta?.['localCommandId'];
  if (
    (typeof local === 'string' && local.length > 0) ||
    block.promptId?.startsWith('local-command:')
  )
    return undefined;
  return ids[0];
}

const SUFFIX_TAIL_LIMIT = 6;

function sameSuffixMessage(expected: Message, actual: Message): boolean {
  if (expected.role !== actual.role) return false;
  switch (expected.role) {
    case 'tool_group':
      return (
        actual.role === 'tool_group' &&
        expected.tools.length === actual.tools.length &&
        expected.tools.every(
          (tool, index) => tool.callId === actual.tools[index]?.callId,
        )
      );
    case 'user_shell':
      return (
        actual.role === 'user_shell' && expected.command === actual.command
      );
    case 'plan':
      return (
        actual.role === 'plan' &&
        JSON.stringify(expected.todos) === JSON.stringify(actual.todos)
      );
    case 'btw':
      return (
        actual.role === 'btw' &&
        expected.question === actual.question &&
        expected.answer === actual.answer
      );
    case 'insight_progress':
      return (
        actual.role === 'insight_progress' &&
        expected.stage === actual.stage &&
        expected.progress === actual.progress
      );
    case 'insight_ready':
      return actual.role === 'insight_ready' && expected.path === actual.path;
    case 'insight_error':
      return actual.role === 'insight_error' && expected.error === actual.error;
    default:
      return (
        'content' in expected &&
        'content' in actual &&
        expected.content === actual.content
      );
  }
}

/**
 * Live daemon events do not carry persisted record ids, so a snapshot taken
 * after live input has no `tailRecordId`. Replay restores record ids; match
 * the snapshot's trailing messages against the replay to recover the boundary.
 */
function suffixTailRecord(
  blocks: readonly DaemonTranscriptBlock[],
  snapshotMessages: readonly Message[],
  t: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (!blocks.length || !snapshotMessages.length) return undefined;
  const projected = filterModelSwitchMessages(
    transcriptBlocksToLocalizedMessages(blocks, t),
  );
  const snapshot = [...snapshotMessages];
  while (snapshot.length) {
    const last = snapshot[snapshot.length - 1]!;
    if (
      ((last.role === 'assistant' || last.role === 'thinking') &&
        last.isStreaming) ||
      (last.role === 'system' && last.source === 'recap')
    ) {
      snapshot.pop();
    } else {
      break;
    }
  }
  const max = Math.min(snapshot.length, SUFFIX_TAIL_LIMIT);
  for (let len = max; len >= 1; len--) {
    const suffix = snapshot.slice(-len);
    const matches: number[] = [];
    for (let end = len - 1; end < projected.length; end++) {
      let same = true;
      for (let index = 0; index < len; index++) {
        if (
          !sameSuffixMessage(suffix[index]!, projected[end - len + 1 + index]!)
        ) {
          same = false;
          break;
        }
      }
      if (same) matches.push(end);
    }
    if (matches.length === 0) continue;
    if (matches.length > 1) return undefined;
    return projected[matches[0]!]?.sourceRecordIds?.at(-1);
  }
  return undefined;
}

export function returnedReplyRecord(
  blocks: readonly DaemonTranscriptBlock[],
  tail: string | undefined,
) {
  if (!tail) return undefined;
  const backgroundPrompts = backgroundPromptIds(blocks);
  let found = false;
  let leftBoundary = false;
  let reply: string | undefined;
  for (const block of blocks) {
    const ids = block.sourceRecordIds;
    if (ids?.includes(tail)) {
      if (leftBoundary) return undefined;
      found = true;
    } else if (found) {
      leftBoundary = true;
      const record = ordinaryAssistantRecord(block, backgroundPrompts);
      if (record) reply = record;
    }
  }
  return reply;
}

export function useRecentSession(
  connection: DaemonConnectionState,
  blocks: readonly DaemonTranscriptBlock[],
  history: DaemonTranscriptHistory,
) {
  const { t } = useI18n();
  // The provider scopes this identity to the daemon URL, credential and workspace.
  const owner = useContext(McpAppGeneratedUiOwnerContext);
  const scopeId = owner?.scopeId;
  const subscribe = owner?.subscribeInvalidation;
  const cache = useMemo(() => new RecentSessions(scopeId), [scopeId]);
  const { sessionId, workspaceCwd, sessionContext, status, loadingTranscript } =
    connection;
  const context = JSON.stringify([sessionContext?.kind, workspaceCwd]);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const visit = useMemo(() => {
    if (!cache.scopeId || !sessionId) return undefined;
    const preview = cache.get(sessionId, context);
    const reading: SessionReading = {
      initial: preview?.position,
      save: (snapshot) => cache.save(sessionId, context, snapshot),
    };
    return {
      reading,
      preview,
      pages: 0,
      replyOnReturn: undefined as string | undefined,
    };
  }, [cache, context, sessionId]);

  useLayoutEffect(
    () =>
      subscribe?.((event) => {
        // New session clears the attachment but keeps its persisted history.
        // A same-scope re-registration only changes Generated UI ownership;
        // transcript snapshots stay scoped by scopeId and context.
        if (
          event.scopeId !== cache.scopeId ||
          event.reason === 'cleared' ||
          event.reason === 'policy' ||
          event.reason === 'scope-changed'
        ) {
          return;
        }
        cache.forget(event.sessionId);
        if (visit && (!event.sessionId || event.sessionId === sessionId)) {
          // A terminal event can arrive before React unmounts the outgoing list.
          visit.replyOnReturn = undefined;
          visit.reading.save = undefined;
          visit.preview = undefined;
          refresh();
        }
      }),
    [cache, visit, sessionId, subscribe],
  );

  const ready = status === 'connected' && !loadingTranscript;
  const record = visit?.preview?.position.anchor?.recordId;
  const needsHistory =
    ready &&
    record &&
    history.hasMore &&
    !history.capacityReached &&
    !history.paginationError &&
    blocks.length > 0 &&
    !blocks.some((block) => block.sourceRecordIds?.includes(record)) &&
    (history.loading || visit.pages < WEB_SHELL_HISTORICAL_MAX_PAGES);
  useEffect(() => {
    if (!needsHistory || history.loading || !visit) return;
    visit.pages++;
    void history.loadMore({ restorePosition: true }).catch(() => undefined);
  }, [history, needsHistory, visit]);

  const showPreview = !ready || needsHistory;
  let replyOnReturn = visit?.replyOnReturn;
  if (visit?.preview && !showPreview) {
    const tail =
      visit.preview.tailRecordId ??
      (visit.preview.atTail
        ? suffixTailRecord(blocks, visit.preview.messages, t)
        : undefined);
    replyOnReturn = returnedReplyRecord(blocks, tail);
  }
  useLayoutEffect(() => {
    if (!visit?.preview || !sessionId) return;
    if (showPreview) {
      cache.save(sessionId, context, visit.preview);
    } else {
      cache.forget(sessionId);
      visit.replyOnReturn = replyOnReturn;
      visit.preview = undefined;
      visit.reading.initial = undefined;
    }
  }, [cache, context, sessionId, showPreview, visit, replyOnReturn]);

  return {
    replyOnReturn,
    reading: ready && blocks.length ? visit?.reading : undefined,
    preview: showPreview ? visit?.preview : undefined,
  };
}
