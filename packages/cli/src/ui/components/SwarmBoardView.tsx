/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as fs from 'node:fs/promises';
import { Box, Text } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  SwarmBoardMessage,
  SwarmMemberRecord,
  SwarmMemberState,
  SwarmSnapshotResponse,
} from '@qwen-code/qwen-code-core/agents/swarm/types.js';
import type { SwarmManager } from '@qwen-code/qwen-code-core/agents/swarm/swarm-manager.js';
import { readSwarmSnapshot } from '@qwen-code/qwen-code-core/agents/swarm/swarm-store.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { sanitizeTerminalText } from '../utils/textUtils.js';

const MAX_TRANSCRIPT_PART_LINES = 20;
const MAX_TRANSCRIPT_PART_CHARS = 1200;

function canDirectMessageMember(
  member: SwarmMemberRecord | null | undefined,
): member is SwarmMemberRecord {
  return Boolean(
    member && member.name !== 'coordinator' && member.state !== 'killed',
  );
}

export type SwarmBoardPane = 'roster' | 'posts' | 'message';
export type SwarmMessageMode = 'board' | 'direct';

export interface TranscriptEntry {
  role: string;
  text: string;
  ts?: number;
}

export interface SwarmBoardData {
  swarmId: string;
  title: string;
  head: number;
  members: SwarmMemberRecord[];
  posts: SwarmBoardMessage[];
}

const STATE_ORDER: Record<SwarmMemberState, number> = {
  working: 1,
  waiting: 2,
  stopped: 3,
  killed: 4,
};

export function sortRosterMembers(
  members: readonly SwarmMemberRecord[],
): SwarmMemberRecord[] {
  return [...members].sort((a, b) => {
    if (a.name === 'coordinator' && b.name !== 'coordinator') return -1;
    if (b.name === 'coordinator' && a.name !== 'coordinator') return 1;
    const aApproval = a.awaitingApproval ? 0 : 1;
    const bApproval = b.awaitingApproval ? 0 : 1;
    if (aApproval !== bApproval) return aApproval - bApproval;
    const stateDiff = STATE_ORDER[a.state] - STATE_ORDER[b.state];
    if (stateDiff !== 0) return stateDiff;
    return a.name.localeCompare(b.name);
  });
}

export function filterBoardPosts(
  posts: readonly SwarmBoardMessage[],
  options: { memberFilter?: string | null; query?: string },
): SwarmBoardMessage[] {
  const member = options.memberFilter?.trim().toLowerCase() || '';
  const query = options.query?.trim().toLowerCase() || '';
  return posts.filter((post) => {
    if (member) {
      const fromMatch = post.agent.toLowerCase() === member;
      const mentionMatch =
        post.all || post.mentions.some((m) => m.toLowerCase() === member);
      if (!fromMatch && !mentionMatch) return false;
    }
    if (query) {
      const haystack = `${post.seq} ${post.agent} ${post.text}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

function extractPartsText(parts: readonly unknown[]): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (typeof part !== 'object' || part === null) continue;
    const obj = part as Record<string, unknown>;
    if (typeof obj['text'] === 'string' && obj['text'].trim()) {
      chunks.push(obj['text'].trim());
    } else if (
      typeof obj['functionCall'] === 'object' &&
      obj['functionCall'] !== null
    ) {
      const fc = obj['functionCall'] as Record<string, unknown>;
      const name = typeof fc['name'] === 'string' ? fc['name'] : 'tool';
      chunks.push(`[tool_call: ${name}]`);
    } else if (
      typeof obj['functionResponse'] === 'object' &&
      obj['functionResponse'] !== null
    ) {
      const fr = obj['functionResponse'] as Record<string, unknown>;
      const name = typeof fr['name'] === 'string' ? fr['name'] : 'tool';
      const response = fr['response'] as Record<string, unknown> | undefined;
      const out =
        typeof response?.['output'] === 'string'
          ? response['output'].trim()
          : '';
      chunks.push(
        out ? `[tool_result: ${name}] ${out}` : `[tool_result: ${name}]`,
      );
    }
  }
  const joined = chunks.join('\n');
  const lines = joined.split('\n');
  let capped =
    lines.length > MAX_TRANSCRIPT_PART_LINES
      ? `${lines.slice(0, MAX_TRANSCRIPT_PART_LINES).join('\n')}\n[... truncated]`
      : joined;
  if (capped.length > MAX_TRANSCRIPT_PART_CHARS) {
    capped = `${capped.slice(0, MAX_TRANSCRIPT_PART_CHARS)}\n[... truncated]`;
  }
  return capped;
}

function parseTimestampMs(raw: Record<string, unknown>): number | undefined {
  if (typeof raw['ts'] === 'number' && Number.isFinite(raw['ts'])) {
    return raw['ts'];
  }
  if (
    typeof raw['timestamp'] === 'number' &&
    Number.isFinite(raw['timestamp'])
  ) {
    return raw['timestamp'];
  }
  if (typeof raw['timestamp'] === 'string' && raw['timestamp'].trim()) {
    const parsed = Date.parse(raw['timestamp']);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

export function parseTranscriptLines(raw: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const msgObj =
        typeof parsed['message'] === 'object' &&
        parsed['message'] !== null &&
        !Array.isArray(parsed['message'])
          ? (parsed['message'] as Record<string, unknown>)
          : null;
      const role =
        typeof parsed['role'] === 'string'
          ? parsed['role']
          : typeof parsed['type'] === 'string'
            ? parsed['type']
            : typeof msgObj?.['role'] === 'string'
              ? msgObj['role']
              : 'event';
      const ts = parseTimestampMs(parsed);
      let text = '';
      if (msgObj && Array.isArray(msgObj['parts'])) {
        text = extractPartsText(msgObj['parts']);
      } else if (typeof parsed['text'] === 'string') {
        text = parsed['text'];
      } else if (typeof parsed['content'] === 'string') {
        text = parsed['content'];
      } else if (Array.isArray(parsed['parts'])) {
        text = extractPartsText(parsed['parts']);
      } else if (typeof parsed['message'] === 'string') {
        text = parsed['message'];
      }
      if (text.trim()) {
        entries.push({ role, text: text.trim(), ts });
      }
    } catch {
      // Skip malformed/partial trailing JSONL line
    }
  }
  return entries;
}

function extractBoardData(
  snapshot: SwarmSnapshotResponse | null | undefined,
): SwarmBoardData | null {
  if (
    !snapshot ||
    snapshot.state === 'not_found' ||
    snapshot.unchanged ||
    !snapshot.swarm
  ) {
    return null;
  }
  return {
    swarmId: snapshot.swarm.swarmId,
    title: snapshot.swarm.title || snapshot.swarm.swarmId,
    head: snapshot.head,
    members: snapshot.members,
    posts: snapshot.posts,
  };
}

function formatTime(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function memberStateBadge(member: SwarmMemberRecord): {
  symbol: string;
  color: string;
  label: string;
} {
  if (member.awaitingApproval) {
    return { symbol: '!', color: theme.status.warning, label: 'approval' };
  }
  switch (member.state) {
    case 'working':
      return { symbol: '●', color: theme.status.success, label: 'working' };
    case 'waiting':
      return { symbol: '○', color: theme.text.accent, label: 'waiting' };
    case 'stopped':
      return { symbol: '◌', color: theme.text.secondary, label: 'stopped' };
    case 'killed':
      return { symbol: '✕', color: theme.status.error, label: 'retired' };
    default:
      return { symbol: '·', color: theme.text.secondary, label: member.state };
  }
}

export interface SwarmBoardViewProps {
  config: Config;
  width: number;
  height?: number;
  onClose: () => void;
  /** Optional initial snapshot data for tests or preloaded views. */
  initialData?: SwarmBoardData | null;
  /** Optional custom post handler override for tests. */
  onSendBoardPost?: (text: string) => Promise<void>;
  /** Optional custom direct message handler override for tests. */
  onSendDirectMessage?: (memberName: string, text: string) => Promise<void>;
  /** Optional transcript loader override for tests. */
  loadTranscript?: (member: SwarmMemberRecord) => Promise<TranscriptEntry[]>;
}

export const SwarmBoardView: React.FC<SwarmBoardViewProps> = ({
  config,
  width,
  height = 24,
  onClose,
  initialData,
  onSendBoardPost,
  onSendDirectMessage,
  loadTranscript,
}) => {
  const [data, setData] = useState<SwarmBoardData | null>(initialData ?? null);
  const [activePane, setActivePane] = useState<SwarmBoardPane>('posts');
  const [selectedMemberName, setSelectedMemberName] = useState<string | null>(
    null,
  );
  const [memberFilter, setMemberFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchEditing, setSearchEditing] = useState(false);
  const [followLatest, setFollowLatest] = useState(true);
  const [postScrollOffset, setPostScrollOffset] = useState(0);
  const [messageMode, setMessageMode] = useState<SwarmMessageMode>('board');
  const [draftText, setDraftText] = useState('');
  const draftRef = useRef('');
  const submittingRef = useRef(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [transcriptMember, setTranscriptMember] =
    useState<SwarmMemberRecord | null>(null);
  const [transcriptEntries, setTranscriptEntries] = useState<TranscriptEntry[]>(
    [],
  );
  const [transcriptScrollOffset, setTranscriptScrollOffset] = useState(0);

  const updateDraft = useCallback((updater: (prev: string) => string) => {
    const next = updater(draftRef.current);
    draftRef.current = next;
    setDraftText(next);
  }, []);

  const getManager = useCallback((): SwarmManager | null => {
    const getter = (config as { getSwarmManager?: () => SwarmManager | null })
      .getSwarmManager;
    return typeof getter === 'function' ? (getter.call(config) ?? null) : null;
  }, [config]);

  const refreshSnapshot = useCallback(async () => {
    const manager = getManager();
    if (manager) {
      try {
        const snap = await manager.getSnapshot();
        const extracted = extractBoardData(snap);
        if (extracted) setData(extracted);
      } catch {
        // Keep existing board snapshot on transient live-manager errors
      }
      return;
    }
    try {
      const snap = await readSwarmSnapshot(config.getSessionId());
      const extracted = extractBoardData(snap);
      if (extracted) setData(extracted);
    } catch {
      // No persisted swarm available
    }
  }, [config, getManager]);

  useEffect(() => {
    if (initialData !== undefined) return;
    void refreshSnapshot();
    const manager = getManager();
    if (!manager) return;
    const onUpdated = () => {
      void refreshSnapshot();
    };
    const emitter = manager as {
      on?: (event: string, listener: () => void) => unknown;
      off?: (event: string, listener: () => void) => unknown;
      events?: {
        on: (event: string, listener: () => void) => unknown;
        off: (event: string, listener: () => void) => unknown;
      };
    };
    if (typeof emitter.on === 'function' && typeof emitter.off === 'function') {
      emitter.on('swarm_updated', onUpdated);
      return () => {
        emitter.off?.('swarm_updated', onUpdated);
      };
    }
    if (emitter.events) {
      emitter.events.on('swarm_updated', onUpdated);
      return () => {
        emitter.events?.off('swarm_updated', onUpdated);
      };
    }
    return undefined;
  }, [getManager, initialData, refreshSnapshot]);

  const sortedMembers = useMemo(
    () => sortRosterMembers(data?.members ?? []),
    [data?.members],
  );
  const clampedMemberIdx = useMemo(() => {
    if (sortedMembers.length === 0) return 0;
    if (selectedMemberName) {
      const idx = sortedMembers.findIndex((m) => m.name === selectedMemberName);
      if (idx !== -1) return idx;
    }
    return 0;
  }, [selectedMemberName, sortedMembers]);
  const selectedMember = sortedMembers[clampedMemberIdx] ?? null;

  const filteredPosts = useMemo(
    () =>
      filterBoardPosts(data?.posts ?? [], {
        memberFilter,
        query: searchQuery,
      }),
    [data?.posts, memberFilter, searchQuery],
  );

  const visiblePostRows = Math.max(1, Math.floor((height - 13) / 2));
  const maxPostScroll = Math.max(0, filteredPosts.length - visiblePostRows);
  const effectivePostScroll = followLatest
    ? maxPostScroll
    : Math.min(postScrollOffset, maxPostScroll);

  const openMemberConversation = useCallback(
    async (member: SwarmMemberRecord) => {
      setTranscriptMember(member);
      setTranscriptScrollOffset(0);
      if (canDirectMessageMember(member)) {
        setMessageMode('direct');
      }
      if (loadTranscript) {
        const entries = await loadTranscript(member);
        setTranscriptEntries(entries);
        return;
      }
      if (member.transcriptPath) {
        try {
          const raw = await fs.readFile(member.transcriptPath, 'utf8');
          setTranscriptEntries(parseTranscriptLines(raw));
          return;
        } catch {
          // Fall back to empty state below
        }
      }
      setTranscriptEntries([]);
    },
    [loadTranscript],
  );

  const submitMessage = useCallback(async () => {
    if (submittingRef.current) return;
    const trimmed = draftRef.current.trim();
    if (!trimmed) return;

    const liveTranscriptMember = transcriptMember
      ? (sortedMembers.find((m) => m.name === transcriptMember.name) ??
        transcriptMember)
      : null;
    const directTarget = canDirectMessageMember(liveTranscriptMember)
      ? liveTranscriptMember
      : messageMode === 'direct' && canDirectMessageMember(selectedMember)
        ? selectedMember
        : null;

    if (directTarget) {
      if (!onSendDirectMessage && !getManager()) {
        setStatusNotice('No active live swarm manager for direct chat.');
        return;
      }
    } else if (!onSendBoardPost && !getManager()) {
      setStatusNotice('No active live swarm manager to post to board.');
      return;
    }

    submittingRef.current = true;
    try {
      if (directTarget) {
        if (onSendDirectMessage) {
          await onSendDirectMessage(directTarget.name, trimmed);
        } else {
          await getManager()!.sendDirectMessage(directTarget.name, trimmed);
        }
        updateDraft(() => '');
        setTranscriptEntries((prev) => [
          ...prev,
          { role: 'user', text: trimmed, ts: Date.now() },
        ]);
        setStatusNotice(
          `Sent direct message to @${sanitizeTerminalText(directTarget.name)} (private, not posted to board).`,
        );
      } else {
        if (onSendBoardPost) {
          await onSendBoardPost(trimmed);
        } else {
          await getManager()!.postMessage('coordinator', { text: trimmed });
        }
        updateDraft(() => '');
        setStatusNotice('Posted message to public board.');
        setFollowLatest(true);
        await refreshSnapshot();
      }
    } catch (error) {
      setStatusNotice(
        sanitizeTerminalText(
          error instanceof Error ? error.message : String(error),
        ),
      );
    } finally {
      submittingRef.current = false;
    }
  }, [
    getManager,
    messageMode,
    onSendBoardPost,
    onSendDirectMessage,
    refreshSnapshot,
    selectedMember,
    sortedMembers,
    transcriptMember,
    updateDraft,
  ]);

  const handleKeypress = useCallback(
    (key: Key) => {
      if (searchEditing) {
        if (key.name === 'escape' || key.name === 'return') {
          setSearchEditing(false);
          return;
        }
        if (key.name === 'backspace' || key.name === 'delete') {
          setSearchQuery((prev) => prev.slice(0, -1));
          return;
        }
        if (
          key.sequence &&
          !key.ctrl &&
          !key.meta &&
          key.sequence.length === 1
        ) {
          setSearchQuery((prev) => prev + key.sequence);
        }
        return;
      }

      if (key.name === 'escape') {
        if (transcriptMember) {
          setTranscriptMember(null);
          return;
        }
        onClose();
        return;
      }

      if (key.name === 'tab') {
        const order: SwarmBoardPane[] = ['roster', 'posts', 'message'];
        const idx = order.indexOf(activePane);
        const nextIdx = key.shift
          ? (idx + order.length - 1) % order.length
          : (idx + 1) % order.length;
        setActivePane(order[nextIdx]!);
        return;
      }

      if (activePane === 'message') {
        if (key.name === 'return') {
          void submitMessage();
          return;
        }
        if (key.name === 'backspace' || key.name === 'delete') {
          updateDraft((prev) => prev.slice(0, -1));
          return;
        }
        if (key.ctrl && key.name === 't') {
          setMessageMode((prev) => (prev === 'board' ? 'direct' : 'board'));
          return;
        }
        if (
          key.sequence &&
          !key.ctrl &&
          !key.meta &&
          key.sequence.length === 1
        ) {
          updateDraft((prev) => prev + key.sequence);
        }
        return;
      }

      if (key.sequence === 'q') {
        if (transcriptMember) {
          setTranscriptMember(null);
        } else {
          onClose();
        }
        return;
      }

      if (key.sequence === '/') {
        setSearchEditing(true);
        return;
      }

      if (key.sequence === 'r') {
        void refreshSnapshot();
        return;
      }

      if (key.sequence === 'F') {
        setFollowLatest((prev) => !prev);
        return;
      }

      if (key.sequence === 'd') {
        setMessageMode((prev) => (prev === 'board' ? 'direct' : 'board'));
        return;
      }

      if (key.sequence === 'f' && selectedMember) {
        setMemberFilter((prev) =>
          prev === selectedMember.name ? null : selectedMember.name,
        );
        return;
      }

      if (key.sequence === 'a') {
        setMemberFilter(null);
        setSearchQuery('');
        return;
      }

      if (transcriptMember) {
        if (key.name === 'up' || key.sequence === 'k') {
          setTranscriptScrollOffset((prev) => Math.max(0, prev - 1));
        } else if (key.name === 'down' || key.sequence === 'j') {
          setTranscriptScrollOffset((prev) =>
            Math.min(
              Math.max(0, transcriptEntries.length - visiblePostRows),
              prev + 1,
            ),
          );
        }
        return;
      }

      if (activePane === 'roster') {
        if (key.name === 'up' || key.sequence === 'k') {
          const nextIdx = Math.max(0, clampedMemberIdx - 1);
          setSelectedMemberName(sortedMembers[nextIdx]?.name ?? null);
        } else if (key.name === 'down' || key.sequence === 'j') {
          const nextIdx = Math.min(
            Math.max(0, sortedMembers.length - 1),
            clampedMemberIdx + 1,
          );
          setSelectedMemberName(sortedMembers[nextIdx]?.name ?? null);
        } else if (key.name === 'return' && selectedMember) {
          void openMemberConversation(selectedMember);
        }
        return;
      }

      if (activePane === 'posts') {
        if (key.name === 'up' || key.sequence === 'k') {
          setFollowLatest(false);
          setPostScrollOffset(Math.max(0, effectivePostScroll - 1));
        } else if (key.name === 'down' || key.sequence === 'j') {
          const next = Math.min(maxPostScroll, effectivePostScroll + 1);
          setPostScrollOffset(next);
          if (next >= maxPostScroll) setFollowLatest(true);
        }
      }
    },
    [
      activePane,
      clampedMemberIdx,
      effectivePostScroll,
      maxPostScroll,
      onClose,
      openMemberConversation,
      refreshSnapshot,
      searchEditing,
      selectedMember,
      sortedMembers,
      submitMessage,
      transcriptEntries.length,
      transcriptMember,
      updateDraft,
      visiblePostRows,
    ],
  );

  useKeypress(handleKeypress, { isActive: true });

  const innerWidth = Math.max(40, width - 4);
  const rosterWidth = Math.max(24, Math.min(44, Math.floor(innerWidth * 0.38)));
  const postsWidth = Math.max(20, innerWidth - rosterWidth - 1);
  const visiblePosts = filteredPosts.slice(
    effectivePostScroll,
    effectivePostScroll + visiblePostRows,
  );
  const visibleTranscript = transcriptEntries.slice(
    transcriptScrollOffset,
    transcriptScrollOffset + visiblePostRows,
  );

  const liveTranscriptMember = transcriptMember
    ? (sortedMembers.find((m) => m.name === transcriptMember.name) ??
      transcriptMember)
    : null;
  const directRecipient = canDirectMessageMember(liveTranscriptMember)
    ? liveTranscriptMember.name
    : messageMode === 'direct' && canDirectMessageMember(selectedMember)
      ? selectedMember.name
      : null;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.focused}
      width={width}
      paddingX={1}
    >
      {/* Header */}
      <Box justifyContent="space-between" width="100%" gap={1}>
        <Box flexShrink={1} minWidth={0}>
          <Text bold color={theme.text.accent} wrap="truncate-end">
            {ICON.DIAMOND} Swarm Board:{' '}
            {data ? sanitizeTerminalText(data.title) : 'No active swarm'} (
            {data ? `#${data.head} posts` : 'idle'})
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text color={theme.text.secondary} wrap="truncate-end">
            {followLatest ? 'Follow: ON' : 'Follow: OFF'}
            {memberFilter ? ` · Filter: @${memberFilter}` : ''}
            {searchQuery ? ` · Search: "${searchQuery}"` : ''}
          </Text>
        </Box>
      </Box>

      {/* Main 2-column split: Roster (left) + Posts or Member Transcript (right) */}
      <Box flexDirection="row" width="100%" marginTop={1} gap={1}>
        {/* Pane 1: Roster */}
        <Box
          flexDirection="column"
          width={rosterWidth}
          borderStyle="single"
          borderColor={
            activePane === 'roster' ? theme.text.accent : theme.border.default
          }
          paddingX={1}
        >
          <Text bold color={theme.text.primary}>
            Roster ({sortedMembers.length})
          </Text>
          {sortedMembers.length === 0 ? (
            <Text color={theme.text.secondary}>No members yet</Text>
          ) : (
            sortedMembers.map((member, idx) => {
              const badge = memberStateBadge(member);
              const isSelected = idx === clampedMemberIdx;
              const isFiltered = memberFilter === member.name;
              return (
                <Box key={member.name} justifyContent="space-between" gap={1}>
                  <Box flexShrink={1} minWidth={0}>
                    <Text
                      color={
                        isSelected ? theme.text.accent : theme.text.primary
                      }
                      bold={isSelected}
                      wrap="truncate-end"
                    >
                      {isSelected ? '› ' : '  '}
                      <Text color={badge.color}>{badge.symbol}</Text>{' '}
                      {member.name}
                      {isFiltered ? ' *' : ''}
                    </Text>
                  </Box>
                  <Box flexShrink={0}>
                    <Text color={theme.text.secondary}>
                      {badge.label} ({member.postsCount})
                    </Text>
                  </Box>
                </Box>
              );
            })
          )}
        </Box>

        {/* Pane 2: Posts or Member Conversation Transcript */}
        <Box
          flexDirection="column"
          width={postsWidth}
          flexShrink={1}
          borderStyle="single"
          borderColor={
            activePane === 'posts' ? theme.text.accent : theme.border.default
          }
          paddingX={1}
          flexGrow={1}
        >
          {transcriptMember ? (
            <>
              <Box justifyContent="space-between">
                <Text bold color={theme.text.accent}>
                  Conversation: @{sanitizeTerminalText(transcriptMember.name)} (
                  {transcriptMember.state}
                  {transcriptMember.model
                    ? ` · ${sanitizeTerminalText(transcriptMember.model)}`
                    : ''}
                  )
                </Text>
                <Text color={theme.text.secondary}>[Esc back to board]</Text>
              </Box>
              {visibleTranscript.length === 0 ? (
                <Text color={theme.text.secondary}>
                  No persisted transcript entries yet.
                </Text>
              ) : (
                visibleTranscript.map((entry, idx) => (
                  <Box key={`${idx}-${entry.ts ?? 0}`} flexDirection="column">
                    <Text color={theme.text.accent} bold>
                      [{sanitizeTerminalText(entry.role)}]{' '}
                      {formatTime(entry.ts)}
                    </Text>
                    <Text color={theme.text.primary} wrap="wrap">
                      {sanitizeTerminalText(entry.text)}
                    </Text>
                  </Box>
                ))
              )}
            </>
          ) : (
            <>
              <Box justifyContent="space-between">
                <Text bold color={theme.text.primary}>
                  Posts ({filteredPosts.length}/{data?.head ?? 0})
                </Text>
                {searchEditing && (
                  <Text color={theme.text.accent}>Search: {searchQuery}█</Text>
                )}
              </Box>
              {visiblePosts.length === 0 ? (
                <Text color={theme.text.secondary}>
                  No matching board posts.
                </Text>
              ) : (
                visiblePosts.map((post) => {
                  const targets = post.all
                    ? '@all'
                    : post.mentions.length > 0
                      ? post.mentions.map((m) => `@${m}`).join(' ')
                      : '';
                  return (
                    <Box key={post.seq} flexDirection="column">
                      <Text>
                        <Text color={theme.text.secondary}>#{post.seq} </Text>
                        <Text color={theme.text.accent} bold>
                          @{sanitizeTerminalText(post.agent)}
                        </Text>
                        {targets ? (
                          <Text color={theme.text.link}>
                            {' '}
                            → {sanitizeTerminalText(targets)}
                          </Text>
                        ) : null}
                        <Text color={theme.text.secondary}>
                          {' '}
                          {formatTime(post.ts)}
                        </Text>
                      </Text>
                      <Text color={theme.text.primary} wrap="wrap">
                        {sanitizeTerminalText(post.text)}
                      </Text>
                    </Box>
                  );
                })
              )}
            </>
          )}
        </Box>
      </Box>

      {/* Pane 3: Message input */}
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={
          activePane === 'message' ? theme.text.accent : theme.border.default
        }
        paddingX={1}
        marginTop={1}
        width="100%"
      >
        <Box justifyContent="space-between" gap={1}>
          <Box flexShrink={1} minWidth={0}>
            <Text
              bold
              color={directRecipient ? theme.status.warning : theme.text.accent}
              wrap="truncate-end"
            >
              {directRecipient
                ? `Direct chat → @${directRecipient} (local, not posted to public board)`
                : 'Public board post (as @coordinator)'}
            </Text>
          </Box>
          <Box flexShrink={1} minWidth={0}>
            <Text color={theme.text.secondary} wrap="truncate-end">
              {activePane === 'message'
                ? 'Enter send · Ctrl+T direct/board · Tab pane'
                : 'Tab focus · d direct/board'}
            </Text>
          </Box>
        </Box>
        <Text color={theme.text.primary}>
          {'> '}
          {draftText}
          {activePane === 'message' ? '█' : ''}
        </Text>
      </Box>

      {/* Footer hints */}
      <Box justifyContent="space-between" width="100%">
        <Text color={theme.text.secondary}>
          Tab panes · ↑/↓ navigate · Enter open member · f filter · / search · F
          follow · d direct · r refresh · Esc close
        </Text>
        {statusNotice ? (
          <Text color={theme.status.success}>{statusNotice}</Text>
        ) : null}
      </Box>
    </Box>
  );
};
