import { randomUUID } from '../../utils/random-uuid.js';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type { ChatEditor } from '../ChatEditor';
import type { WebShellAtProvider } from '../../customization';
import type { useI18n } from '../../i18n';
import { createThreadsHttpApi } from './threads-api';
import { programLabel } from './agents-view-logic';
import {
  createSessionAgentsHttpApi,
  sessionAgentErrorMessage,
  type SessionAgentsApi,
} from './session-agents-api';
import type { WorkspaceAgentSummaryView } from './ThreadsPage';
import {
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
  type DaemonTranscriptBlock,
  type SessionSquadView,
} from '@qwen-code/sdk/daemon';

type Submit = ComponentProps<typeof ChatEditor>['onSubmit'];

/** The mention picker reuses one roster read for this long. */
const ROSTER_TTL_MS = 5_000;

/** Client mirror of core's `MENTION_PATTERN` (the web bundle cannot import core). */
const MENTION_PATTERN =
  /@session:(?:\\(?:\s@?|[\s\S])|[^\\@,\s;!?()[\]{}])+|(?<![A-Za-z0-9_.])@([\p{L}\p{N}][\p{L}\p{N}_-]{0,47})/gu;

/**
 * The @tokens of a message, lowercased. Same rules as core's parseMentions: no
 * ASCII word character before `@`, so "请@迁移助手" counts and "a@b.dev" does
 * not; a token followed by `/` is a path, not a mention.
 */
export function mentionTokens(text: string): string[] {
  return [...text.matchAll(MENTION_PATTERN)]
    .filter((match) => text[(match.index ?? 0) + match[0].length] !== '/')
    .flatMap((match) => (match[1] ? [match[1].toLowerCase()] : []));
}

/**
 * The agents a message addresses, in mention order. A name may run into the
 * next word in scripts without spaces ("@迁移助手看一下"); the longest name the
 * token starts with wins. Same addressability predicate as the picker: an
 * agent the server would skip must not divert the message.
 */
export function resolveMentionedAgents(
  tokens: readonly string[],
  agents: readonly WorkspaceAgentSummaryView[],
): WorkspaceAgentSummaryView[] {
  const resolved: WorkspaceAgentSummaryView[] = [];
  for (const token of tokens) {
    const agent = agents
      .filter((candidate) => {
        const lowerName = candidate.name.toLowerCase();
        const rest = token.slice(lowerName.length);
        return (
          candidate.enabled &&
          !candidate.retiredAt &&
          token.startsWith(lowerName) &&
          !/^[a-z0-9_-]/.test(rest) &&
          // Core's `agentForToken` refuses a longer Latin word too: "@maría"
          // is not "mar", "@alice２" is not "alice". A Han or kana
          // continuation is still its own word, so it keeps resolving.
          !/^[\p{Script=Latin}\p{Nd}]/u.test(rest)
        );
      })
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (agent && !resolved.includes(agent)) resolved.push(agent);
  }
  return resolved;
}

const CODEX_NAME_LENGTH = 'codex'.length;
const RECIPIENT_SEPARATOR_ONLY = /^[\s\p{P}\p{S}]*$/u;
const QUOTED_OR_GROUPED = /["'`\p{Ps}\p{Pe}\p{Pi}\p{Pf}]/u;

function isLeadingRecipientSeparator(text: string): boolean {
  return RECIPIENT_SEPARATOR_ONLY.test(text) && !QUOTED_OR_GROUPED.test(text);
}

function codexRequestParts(text: string, codexOffset?: number) {
  let selected: number | undefined;
  const otherRecipients: string[] = [];
  let recipientEnd = 0;
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const [token, name] = match;
    const start = match.index;
    const end = start + token.length;
    if (!name || text[end] === '/') continue;
    const codex =
      name.toLowerCase().startsWith('codex') &&
      !/^[\p{Script=Latin}\p{Nd}_-]/u.test(name.slice(CODEX_NAME_LENGTH));
    if (
      codex &&
      selected === undefined &&
      (codexOffset === undefined || start === codexOffset)
    ) {
      selected = start;
    }
    // Only the leading list names recipients. Keep "@bob" in request text
    // such as "@codex review @bob", quoted examples and package paths.
    if (
      recipientEnd >= 0 &&
      isLeadingRecipientSeparator(text.slice(recipientEnd, start))
    ) {
      recipientEnd = codex ? start + 1 + CODEX_NAME_LENGTH : end;
      if (!codex) otherRecipients.push(name.toLowerCase());
    } else {
      recipientEnd = -1;
      if (selected !== undefined) break;
    }
  }
  return {
    selected,
    otherRecipients,
    hasBody:
      selected !== undefined &&
      Boolean(
        text.slice(0, selected).trim() ||
          text.slice(selected + 1 + CODEX_NAME_LENGTH).trim(),
      ),
  };
}

/** Whether the text addresses Codex and carries a non-empty request. */
export function codexOtherRecipientTokens(
  text: string,
  codexOffset?: number,
): string[] {
  return codexRequestParts(text, codexOffset).otherRecipients;
}

export function hasCodexRequestBody(
  text: string,
  codexOffset?: number,
  isOtherRecipient: (token: string) => boolean = () => true,
): boolean {
  const parts = codexRequestParts(text, codexOffset);
  return (
    parts.selected !== undefined &&
    parts.hasBody &&
    !parts.otherRecipients.some(isOtherRecipient)
  );
}

/** A 32px "people" mask: squads get an icon in the picker, agents none. */
export const SQUAD_PICKER_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAVklEQVR42u2TMQ4AIAgD+f+ncXXRgKFWTC/pai8CZkKIJvgi1PKdRKlgRgDyU20ETkb1lwD0WqIPU88VdoaCOlsPhlo+S5QJOijU8rAEXeDGrggh3mEAQPbbJbEAqj0AAAAASUVORK5CYII=';

/** Squads that can take a mention: not retired, leader able to run. */
function engageableSquads(
  squads: readonly SessionSquadView[],
): SessionSquadView[] {
  return squads.filter((squad) => !squad.retiredAt && !squad.leaderIssue);
}

/**
 * The squads a message addresses, by the same token rules as
 * {@link resolveMentionedAgents}. A token that names an agent exactly is the
 * agent's, as on the daemon.
 */
export function resolveMentionedSquads(
  tokens: readonly string[],
  squads: readonly SessionSquadView[],
): SessionSquadView[] {
  const resolved: SessionSquadView[] = [];
  for (const token of tokens) {
    const squad = engageableSquads(squads)
      .filter((candidate) => {
        const lowerName = candidate.name.toLowerCase();
        const rest = token.slice(lowerName.length);
        return (
          token.startsWith(lowerName) &&
          !/^[a-z0-9_-]/.test(rest) &&
          !/^[\p{Script=Latin}\p{Nd}]/u.test(rest)
        );
      })
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (squad && !resolved.includes(squad)) resolved.push(squad);
  }
  return resolved;
}

/** The chat session an @-mention goes to, and the workspace it lives in. */
export interface AgentMentionSession {
  sessionId: string;
  /** Unset: the hook's own `cwd`. */
  workspaceCwd?: string;
  /**
   * Releases a detached session client. The daemon closes an idle session
   * when its last client detaches, so this must run only after the mention
   * posts — the hook calls it in its finally.
   */
  release?: () => void;
}

/**
 * An @-mention the daemon accepted but deferred behind a running main-model
 * turn (`deferred: true`): its record, and so the user's message, only lands
 * once that turn settles. Shown as the user's message until then.
 */
export interface PendingAgentMention {
  /** The post's `clientMessageId`. */
  id: string;
  sessionId: string;
  text: string;
  /**
   * Recorded mentions with this text the session already had, plus earlier
   * pending ones, when it was posted: the record that settles this one is
   * the next.
   */
  recordedBefore: number;
}

/**
 * The text of each recorded @-mention (`agent_mention` user message) in the
 * transcript, in order. Compare with {@link isPendingMentionRecorded}.
 */
export function recordedAgentMentionTexts(
  blocks: readonly DaemonTranscriptBlock[],
): string[] {
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.kind !== 'user') continue;
    const meta = (block as { meta?: Record<string, unknown> }).meta;
    const value = meta?.[QWEN_AGENT_MESSAGE_META_KEY];
    if (value === undefined) continue;
    if (parseQwenAgentMessageMeta(value)?.kind === 'agent_mention') {
      texts.push((block as { text: string }).text);
    }
  }
  return texts;
}

/**
 * Cached mention-text key for a raw transcript-store subscription. Mentions
 * live on user blocks, so a streamed assistant delta (which clones only that
 * assistant block) reuses the previous key instead of re-parsing every meta.
 */
export function createRecordedMentionTextsKeySelector(): (
  blocks: readonly DaemonTranscriptBlock[],
) => string {
  let cachedUsers: readonly DaemonTranscriptBlock[] = [];
  let cachedKey = '[]';
  return (blocks) => {
    const users = blocks.filter((block) => block.kind === 'user');
    if (
      users.length === cachedUsers.length &&
      users.every((block, index) => block === cachedUsers[index])
    ) {
      return cachedKey;
    }
    cachedUsers = users;
    cachedKey = JSON.stringify(recordedAgentMentionTexts(users));
    return cachedKey;
  };
}

function countMentionText(texts: readonly string[], text: string): number {
  const wanted = text.trim();
  return texts.reduce(
    (count, entry) => count + Number(entry.trim() === wanted),
    0,
  );
}

/** True once the record of `mention` is among the recorded mention texts. */
export function isPendingMentionRecorded(
  mention: PendingAgentMention,
  recordedTexts: readonly string[],
): boolean {
  return countMentionText(recordedTexts, mention.text) > mention.recordedBefore;
}

const NO_MENTION_TEXTS: readonly string[] = [];

/** Idempotency key for one @-mention post (`[A-Za-z0-9_.:-]{1,128}`). */
function newClientMessageId(): string {
  return `mention:${randomUUID()}`;
}

export function useAgentChatEntry({
  enabled,
  cwd,
  baseUrl,
  token,
  client,
  sessionApi,
  sessionApiFor,
  ensureSession,
  onSubmit,
  onMentionAccepted,
  onError,
  onCreateAgent,
  sessionId,
  recordedMentionTexts = NO_MENTION_TEXTS,
  localCodexAvailable = false,
  t,
}: {
  enabled: boolean;
  cwd?: string;
  baseUrl: string;
  token?: string;
  client?: DaemonClient;
  /** The session routes of the same workspace (`cwd`). */
  sessionApi?: SessionAgentsApi;
  /**
   * The session routes of another workspace, for a session that lives
   * elsewhere. Defaults to the HTTP routes of that workspace.
   */
  sessionApiFor?: (workspaceCwd: string) => SessionAgentsApi;
  /**
   * The current chat session, creating it first when this is a new chat (the
   * same lazy creation an ordinary first prompt goes through), with the
   * workspace it was created in.
   */
  ensureSession: () => Promise<
    AgentMentionSession | string | { paused: true } | undefined
  >;
  onSubmit: Submit;
  onMentionAccepted?: (sessionId: string) => void;
  onError: (message: string) => void;
  /** Offered as the picker's last item: open the New agent page. */
  onCreateAgent?: () => void;
  /** The session the chat shows; only its pending @-mentions are returned. */
  sessionId?: string;
  /**
   * {@link recordedAgentMentionTexts} of that session's transcript, memoized:
   * a pending @-mention is dropped once its record shows up here.
   */
  recordedMentionTexts?: readonly string[];
  /** Whether the daemon advertises the local Codex session routes. */
  localCodexAvailable?: boolean;
  /**
   * The caller's translator. App calls this hook above its I18nProvider, where
   * useI18n() would hand back the default that echoes keys.
   */
  t: ReturnType<typeof useI18n>['t'];
}) {
  // Read through a ref so a new handler each render keeps `providers` stable.
  const createAgentRef = useRef(onCreateAgent);
  createAgentRef.current = onCreateAgent;
  const canCreateAgent = onCreateAgent !== undefined;
  const roster = useRef<
    | { api: unknown; at: number; agents: Promise<WorkspaceAgentSummaryView[]> }
    | undefined
  >(undefined);
  const squadRoster = useRef<
    | { api: unknown; at: number; squads: Promise<SessionSquadView[]> }
    | undefined
  >(undefined);
  const api = useMemo(
    () =>
      enabled && cwd
        ? createThreadsHttpApi(baseUrl, token, cwd, client)
        : undefined,
    [enabled, cwd, baseUrl, token, client],
  );
  const activeApi = useRef(api);
  activeApi.current = api;
  // Names known so far, so a typed @query can be claimed without waiting.
  const agentNames = useRef<string[]>([]);
  const squadNames = useRef<string[]>([]);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const submission = useRef(0);
  const [pendingMentions, setPendingMentions] = useState<PendingAgentMention[]>(
    [],
  );
  const pendingMentionsRef = useRef(pendingMentions);
  pendingMentionsRef.current = pendingMentions;
  const recordedMentions = useRef({ sessionId, texts: recordedMentionTexts });
  recordedMentions.current = { sessionId, texts: recordedMentionTexts };
  // A record landed: its echo goes, so the message is never shown twice.
  useEffect(() => {
    setPendingMentions((current) => {
      const next = current.filter(
        (mention) =>
          mention.sessionId !== sessionId ||
          !isPendingMentionRecorded(mention, recordedMentionTexts),
      );
      return next.length === current.length ? current : next;
    });
  }, [sessionId, recordedMentionTexts]);
  const visiblePendingMentions = useMemo(
    () =>
      pendingMentions.filter(
        (mention) =>
          mention.sessionId === sessionId &&
          !isPendingMentionRecorded(mention, recordedMentionTexts),
      ),
    [pendingMentions, sessionId, recordedMentionTexts],
  );
  // The composer receives these straight as props, so both identities have to
  // survive re-renders: `atProviders` feeds a memoized ChatEditor comparison
  // and `submit` a memoized onSubmit prop.
  const listAgents = useCallback(() => {
    if (!api) return Promise.resolve([]);
    const cached = roster.current;
    if (cached?.api === api && Date.now() - cached.at < ROSTER_TTL_MS)
      return cached.agents;
    const agents = api.listAgents().then((result) => result.agents);
    roster.current = { api, at: Date.now(), agents };
    void agents.then(
      (list) => {
        if (roster.current?.agents !== agents) return;
        agentNames.current = list
          .filter((agent) => agent.enabled && !agent.retiredAt)
          .map((agent) => agent.name.toLowerCase());
      },
      () => {},
    );
    agents.catch(() => {
      if (roster.current?.agents === agents) roster.current = undefined;
    });
    return agents;
  }, [api]);
  // Squads, cached like the roster. A daemon without squad routes has none.
  const listSquads = useCallback((): Promise<SessionSquadView[]> => {
    if (!api?.listSquads) return Promise.resolve([]);
    const cached = squadRoster.current;
    if (cached?.api === api && Date.now() - cached.at < ROSTER_TTL_MS)
      return cached.squads;
    const squads = api.listSquads().then(
      (result) => result.squads,
      (): SessionSquadView[] => [],
    );
    squadRoster.current = { api, at: Date.now(), squads };
    void squads.then((list) => {
      if (squadRoster.current?.squads !== squads) return;
      squadNames.current = engageableSquads(list).map((squad) =>
        squad.name.toLowerCase(),
      );
    });
    return squads;
  }, [api]);
  // Load the roster up front so the first typed @name already resolves.
  useEffect(() => {
    submission.current += 1;
    busy.current = false;
    setPending(false);
    agentNames.current = [];
    squadNames.current = [];
    listAgents().catch(() => {});
    void listSquads();
  }, [listAgents, listSquads]);
  const codexProvider = useMemo<WebShellAtProvider[]>(() => {
    if (
      !localCodexAvailable ||
      !sessionApi?.codexAvailable ||
      !sessionId ||
      !cwd
    ) {
      return [];
    }
    return [
      {
        id: 'builtin-codex',
        label: 'Codex',
        claimsTypedQuery: (query) => query.toLowerCase() === 'codex',
        search: async ({ query }) => {
          if (!'codex'.includes(query.toLowerCase())) return [];
          const available = await sessionApi
            .codexAvailable?.(sessionId)
            .catch(() => undefined);
          if (!available) return [];
          const scope = t('collab.codex.scope');
          return [
            {
              id: 'builtin:codex',
              label: '@codex',
              description: available.available
                ? scope
                : t('collab.codex.unavailable'),
              ...(!available.available
                ? {
                    onSelect: () =>
                      onErrorRef.current(t('collab.codex.unavailable')),
                  }
                : {}),
              insertText: '@codex ',
              composerTag: {
                id: 'builtin:codex',
                label: '@codex',
                value: scope,
                metadata: { sessionId, cwd },
                serialized: '@codex',
              },
            },
          ];
        },
      },
    ];
  }, [localCodexAvailable, sessionApi, sessionId, cwd, t]);
  const providers = useMemo<WebShellAtProvider[]>(
    () =>
      api
        ? [
            {
              id: 'workspace-collaborators',
              label: t('collab.mention.provider'),
              claimsTypedQuery: (query) => {
                const lower = query.toLowerCase();
                return [...agentNames.current, ...squadNames.current].some(
                  (name) => name.startsWith(lower),
                );
              },
              search: async ({ query }) => [
                ...(await listAgents())
                  .filter(
                    (agent) =>
                      agent.enabled &&
                      !agent.retiredAt &&
                      agent.name.toLowerCase().includes(query.toLowerCase()),
                  )
                  .map((agent) => ({
                    id: agent.id,
                    label: agent.name,
                    // "Program · Runtime", as on the Agents page.
                    // A local agent can run Claude Code or Codex too.
                    subtitle: `${programLabel(agent.execution?.provider)} · ${
                      // An older daemon sends no runtime: it runs here.
                      !agent.runtime || agent.runtime.kind === 'local'
                        ? t('collab.agent.thisComputer')
                        : agent.runtime.label
                    }`,
                    description: t(`collab.agentStatus.${agent.status}`),
                    ...(agent.color ? { iconColor: agent.color } : {}),
                    insertText: `@${agent.name} `,
                  })),
                ...engageableSquads(await listSquads())
                  .filter((squad) =>
                    squad.name.toLowerCase().includes(query.toLowerCase()),
                  )
                  .map((squad) => ({
                    id: `squad:${squad.id}`,
                    label: squad.name,
                    // "Leader alice · 2 member(s)".
                    subtitle: t('collab.squad.summary', {
                      leader: squad.leaderName ?? '—',
                      count: squad.members.length,
                    }),
                    description: t('collab.mention.squad'),
                    icon: SQUAD_PICKER_ICON,
                    iconMode: 'mask' as const,
                    insertText: `@${squad.name} `,
                  })),
                ...(canCreateAgent
                  ? [
                      {
                        id: 'collab:new-agent',
                        label: t('collab.mention.newAgent'),
                        onSelect: () => createAgentRef.current?.(),
                      },
                    ]
                  : []),
              ],
            },
          ]
        : [],
    [api, listAgents, listSquads, canCreateAgent, t],
  );
  // Read through refs so a new callback each render keeps `submit` stable.
  const ensureSessionRef = useRef(ensureSession);
  ensureSessionRef.current = ensureSession;
  const sessionApiForRef = useRef(sessionApiFor);
  sessionApiForRef.current = sessionApiFor;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  // The last post whose outcome is unknown (it threw). A retry of the same
  // text in the same session reuses its clientMessageId, so the daemon
  // replays the record instead of writing and running it twice.
  const unsettledMention = useRef<
    | {
        sessionId: string;
        text: string;
        clientMessageId: string;
        codex: boolean;
        codexOffset?: number;
      }
    | undefined
  >(undefined);
  const submit = useCallback<Submit>(
    (text, images, files, commit, metadata) => {
      const tokens = mentionTokens(text);
      const chip = metadata?.codexTags?.find(
        (tag) => tag.id === 'builtin:codex',
      );
      if (!chip && (!api || !sessionApi || !cwd || tokens.length === 0))
        return onSubmit(text, images, files, commit, metadata);
      const codexOffset = chip
        ? metadata?.inputAnnotations?.find(
            (annotation) => annotation.reference?.id === chip.id,
          )?.start
        : undefined;
      const selected = chip?.metadata as
        | { sessionId?: string; cwd?: string }
        | undefined;
      if (
        !sessionApi ||
        !cwd ||
        (chip &&
          (!localCodexAvailable ||
            !sessionApi.mentionCodex ||
            !sessionId ||
            selected?.sessionId !== sessionId ||
            selected.cwd !== cwd ||
            metadata?.codexTags?.length !== 1 ||
            metadata.draftReplyQuotes?.length ||
            metadata.inputAnnotations?.some(
              ({ reference }) => reference.id !== chip.id,
            ) ||
            metadata.assetReference ||
            metadata.shellMode ||
            !hasCodexRequestBody(text, codexOffset, () => false)))
      ) {
        onErrorRef.current(t('collab.codex.invalid'));
        return false;
      }
      if (busy.current) return false;
      busy.current = true;
      setPending(true);
      const submissionId = ++submission.current;
      void (async () => {
        let releaseDetachedSession: (() => void) | undefined;
        try {
          const otherRecipients = chip
            ? codexOtherRecipientTokens(text, codexOffset)
            : [];
          let agents: WorkspaceAgentSummaryView[] = [];
          let squads: SessionSquadView[] = [];
          let rosterFailed = false;
          if (!chip) {
            // No roster (collaboration off here, or the daemon unreachable)
            // means no agent can be addressed: send it as an ordinary message.
            [agents, squads] = await Promise.all([
              listAgents().catch((): WorkspaceAgentSummaryView[] => []),
              listSquads(),
            ]);
          } else if (otherRecipients.length > 0 && api) {
            // Resolve Codex co-recipients against a fresh roster: a cached
            // snapshot can predate a new agent, and a failed read must not
            // look like an empty roster that silently drops the other name.
            try {
              const [agentResult, squadResult] = await Promise.all([
                api.listAgents(),
                api.listSquads
                  ? api.listSquads()
                  : Promise.resolve({ squads: [] as SessionSquadView[] }),
              ]);
              agents = agentResult.agents;
              squads = squadResult.squads;
            } catch {
              rosterFailed = true;
            }
          }
          if (activeApi.current !== api || submission.current !== submissionId)
            return;
          if (rosterFailed) {
            throw new Error(t('collab.mention.rosterUnavailable'));
          }
          if (
            chip &&
            !hasCodexRequestBody(
              text,
              codexOffset,
              (token) =>
                resolveMentionedAgents([token], agents).length > 0 ||
                resolveMentionedSquads([token], squads).length > 0,
            )
          ) {
            onErrorRef.current(t('collab.codex.invalid'));
            return;
          }
          if (
            !chip &&
            resolveMentionedAgents(tokens, agents).length === 0 &&
            resolveMentionedSquads(tokens, squads).length === 0
          ) {
            let committed = false;
            const accepted = onSubmit(
              text,
              images,
              files,
              () => {
                committed = true;
                commit?.();
              },
              metadata,
            );
            if (accepted !== false && !committed) commit?.();
            return;
          }
          // TODO(multi-agent): the mention route carries text only (plan
          // §8-6); attachments on an @-mention are refused until it does.
          if (images?.length || files?.length)
            throw new Error(t('collab.mention.noAttachments'));
          // The agents answer inside this chat session, so a new chat gets
          // its session first, exactly as its first prompt would.
          // Creating the session can re-key this hook (the composer's
          // workspace settles on the new session's), so no staleness check
          // from here on: the message belongs to the session just created.
          const ensured = await ensureSessionRef.current();
          if (
            ensured &&
            typeof ensured === 'object' &&
            'paused' in ensured &&
            ensured.paused
          ) {
            // Overload pause was already surfaced by ensureSession; keep the
            // draft without throwing a contradictory collab.mention.noSession.
            return;
          }
          const target: AgentMentionSession | undefined =
            typeof ensured === 'string'
              ? { sessionId: ensured }
              : ensured && 'paused' in ensured
                ? undefined
                : ensured;
          releaseDetachedSession = target?.release;
          if (!target?.sessionId)
            throw new Error(t('collab.mention.noSession'));
          // A new chat whose workspace picker pointed elsewhere created its
          // session in that workspace: its routes are the ones that know it.
          // The server re-resolves the names against that workspace's roster
          // and refuses a message that names none of its agents.
          const otherWorkspace =
            target.workspaceCwd && target.workspaceCwd !== cwd
              ? target.workspaceCwd
              : undefined;
          const routes = otherWorkspace
            ? (sessionApiForRef.current?.(otherWorkspace) ??
              createSessionAgentsHttpApi(
                baseUrl,
                token,
                otherWorkspace,
                client,
              ))
            : sessionApi;
          const targetSessionId = target.sessionId;
          // Counted before posting, so a record that lands quickly is still
          // the one that settles this message.
          const shown = recordedMentions.current;
          const recordedBefore =
            (shown.sessionId === targetSessionId
              ? countMentionText(shown.texts, text)
              : 0) +
            pendingMentionsRef.current.filter(
              (mention) =>
                mention.sessionId === targetSessionId &&
                mention.text.trim() === text.trim(),
            ).length;
          const retry = unsettledMention.current;
          const clientMessageId =
            retry?.sessionId === targetSessionId &&
            retry.text === text &&
            retry.codex === Boolean(chip) &&
            retry.codexOffset === codexOffset
              ? retry.clientMessageId
              : newClientMessageId();
          unsettledMention.current = {
            codex: Boolean(chip),
            codexOffset,
            sessionId: targetSessionId,
            text,
            clientMessageId,
          };
          // The daemon records the @-mention and streams it back as a user
          // message, live and on replay alike, so there is no local echo...
          if (
            chip &&
            (otherWorkspace ||
              targetSessionId !== sessionId ||
              metadata?.isCurrentDraft?.() === false)
          )
            throw new Error(t('collab.codex.invalid'));
          const result = chip
            ? await sessionApi.mentionCodex!(targetSessionId, {
                text,
                clientMessageId,
                ...(codexOffset !== undefined ? { codexOffset } : {}),
              })
            : await routes.mention(targetSessionId, {
                text,
                clientMessageId,
              });
          unsettledMention.current = undefined;
          onMentionAccepted?.(targetSessionId);
          commit?.();
          // ...unless a main-model turn is running: the record waits for it
          // to settle, and the message is shown as pending until it lands.
          // TODO(multi-agent): matched by text; the live record does not
          // carry the post's clientMessageId to match on.
          if (result?.deferred) {
            setPendingMentions((current) => [
              ...current,
              {
                id: clientMessageId,
                sessionId: targetSessionId,
                text,
                recordedBefore,
              },
            ]);
          }
          // Posted, but a squad in it could not start (its leader cannot run).
          if (result?.squadError) onErrorRef.current(result.squadError);
        } catch (error) {
          onErrorRef.current(
            sessionAgentErrorMessage(error, t('collab.codex.unavailable')),
          );
        } finally {
          // After the mention settles (or fails): releasing earlier would
          // let the daemon close the idle session before the post lands.
          releaseDetachedSession?.();
          if (submission.current === submissionId) {
            busy.current = false;
            setPending(false);
          }
        }
      })();
      return false;
    },
    [
      api,
      sessionApi,
      localCodexAvailable,
      sessionId,
      cwd,
      baseUrl,
      token,
      client,
      onSubmit,
      onMentionAccepted,
      listAgents,
      listSquads,
      t,
    ],
  );
  const allProviders = useMemo(
    () => (codexProvider.length ? [...codexProvider, ...providers] : providers),
    [codexProvider, providers],
  );
  return {
    providers: allProviders,
    submit,
    pending,
    pendingMentions: visiblePendingMentions,
  };
}
