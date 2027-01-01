import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PromptFile } from '../../adapters/promptTypes';
import type {
  Message,
  TodoItem,
  ToolCallContent,
  ToolKind,
} from '../../adapters/types';
import { ChatSurface } from '../../chat-core/ChatSurface';
import { useI18n } from '../../i18n';
import type {
  ApprovalSelectionController,
  ChatCapabilities,
  ChatPhase,
  ComposerSubmit,
  ContextUsageController,
  IntentResult,
  ModelSelectionController,
  PendingApproval,
  PendingQuestion,
  QuestionAnswer,
  SessionChatController,
  SessionLifecycleAction,
  SessionOpsController,
} from '../../chat-core/contract';
import type { JavaManagedAgentClientOptions } from './java-managed-agent-client';
import {
  ManagedAcpClient,
  parseManagedAcpConfigState,
  type ManagedAcpCapabilities,
  type ManagedAcpModeOption,
  type ManagedAcpModelOption,
  type ManagedAcpNotify,
  type ManagedAcpPermission,
  type ManagedAcpPromptBlock,
  type ManagedAcpQuestionAnswer,
  type ManagedAcpTransportMode,
} from './managed-acp-client';
import { ManagedAcpLocalFilesControl } from './ManagedAcpLocalFilesControl';
import { turnTokenUsage } from './managed-session-messages';
import { managedRequestId } from './managed-session-storage';

export interface ManagedAcpConversationProps
  extends JavaManagedAgentClientOptions {
  cwd: string;
  sessionId?: string;
  hostSessionOnly?: boolean;
  transport?: ManagedAcpTransportMode;
  onSessionChange?: (sessionId: string) => void;
}

type Conversation = {
  client: ManagedAcpClient;
  generation: number;
  opening?: Promise<string>;
  sessionId?: string;
  activeSubmit?: symbol;
  prompting: boolean;
  closed: boolean;
  hasLiveCapabilities: boolean;
  probeAbort?: AbortController;
  permissions: Map<string, ManagedAcpPermission>;
  reconnectAttempts: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  stableTimer?: ReturnType<typeof setTimeout>;
};

const RECONNECT_DELAYS_MS = [200, 600, 1500] as const;
const RECONNECT_STABLE_WINDOW_MS = 10_000;

type ContextUsageState = {
  usageKnown: boolean;
  inputTokens?: number;
  contextWindowSize?: number;
};

const TOOL_KINDS = new Set<ToolKind>([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
]);

function recordObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asToolKind(value: unknown): ToolKind | undefined {
  return typeof value === 'string' && TOOL_KINDS.has(value as ToolKind)
    ? (value as ToolKind)
    : undefined;
}

function extractToolContent(raw: unknown): ToolCallContent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const blocks: ToolCallContent[] = [];
  for (const entry of raw) {
    const item = recordObject(entry);
    if (!item || item['type'] !== 'content') continue;
    const inner = recordObject(item['content']);
    if (inner?.['type'] === 'text' && typeof inner['text'] === 'string') {
      blocks.push({
        type: 'content',
        content: { type: 'text', text: inner['text'] },
      });
    }
  }
  return blocks.length > 0 ? blocks : undefined;
}

function extractPlanTodos(raw: unknown): TodoItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const todos: TodoItem[] = [];
  for (let index = 0; index < raw.length; index++) {
    const entry = recordObject(raw[index]);
    const content = entry?.['content'];
    if (!entry || typeof content !== 'string') continue;
    const status =
      entry['status'] === 'in_progress' || entry['status'] === 'completed'
        ? entry['status']
        : 'pending';
    const priority =
      entry['priority'] === 'high' ||
      entry['priority'] === 'medium' ||
      entry['priority'] === 'low'
        ? entry['priority']
        : undefined;
    const todoMeta = recordObject(recordObject(entry['_meta'])?.['qwenTodo']);
    const id =
      typeof todoMeta?.['id'] === 'string' && todoMeta['id'].length > 0
        ? todoMeta['id']
        : `todo-${index}`;
    todos.push({
      id,
      content,
      status,
      ...(priority ? { priority } : {}),
    });
  }
  return todos;
}

function toPermissionOptions(
  options: ManagedAcpPermission['options'],
): PendingApproval['request']['options'] {
  return options.map(({ optionId, name, kind }) => ({
    id: optionId,
    label: name,
    kind:
      kind === 'allow_once' ||
      kind === 'allow_always' ||
      kind === 'reject_once' ||
      kind === 'reject_always'
        ? kind
        : undefined,
  }));
}

function toManagedQuestionAnswers(
  answers: readonly QuestionAnswer[],
): ManagedAcpQuestionAnswer[] {
  return answers.map((answer) => {
    const hasOptionIds =
      Array.isArray(answer.optionIds) && answer.optionIds.length > 0;
    const hasText = typeof answer.text === 'string' && answer.text.length > 0;
    if (hasOptionIds || hasText) {
      return {
        questionId: answer.questionId,
        ...(hasOptionIds ? { optionIds: answer.optionIds } : {}),
        ...(hasText ? { text: answer.text } : {}),
      };
    }
    return {
      questionId: answer.questionId,
      text: answer.value,
    };
  });
}

function matchesResolvedPermission(
  key: string,
  permission: ManagedAcpPermission,
  requestId: string,
): boolean {
  return (
    permission.requestId === requestId ||
    key === requestId ||
    key === `permission-${requestId}`
  );
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array | undefined> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise<Uint8Array | undefined>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(
          reader.result instanceof ArrayBuffer
            ? new Uint8Array(reader.result)
            : undefined,
        );
      };
      reader.onerror = () => resolve(undefined);
      reader.readAsArrayBuffer(blob);
    });
  }
  return undefined;
}

async function readPromptFileText(
  file: PromptFile,
): Promise<string | undefined> {
  if (typeof file.text === 'string') return file.text;
  if (!file.data) return undefined;
  try {
    const bytes = await readBlobBytes(file.data);
    if (!bytes || bytes.includes(0)) return undefined;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function applyManagedAcpUpdate(
  messages: Message[],
  update: Record<string, unknown>,
): Message[] {
  const kind = update['sessionUpdate'];
  if (kind === 'notice' && typeof update['title'] === 'string') {
    return [
      ...messages,
      {
        id: `notice:${messages.length}`,
        role: 'system',
        variant: 'info',
        content: update['title'],
      },
    ];
  }
  if (kind === 'plan') {
    const todos = extractPlanTodos(update['entries']);
    if (!todos) return messages;
    let existingIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user') {
        break;
      }
      if (messages[i]?.role === 'plan') {
        existingIndex = i;
        break;
      }
    }
    if (existingIndex >= 0) {
      return messages.map((message, index) =>
        index === existingIndex && message.role === 'plan'
          ? { ...message, todos }
          : message,
      );
    }
    return [
      ...messages,
      { id: `plan:${messages.length}`, role: 'plan', todos },
    ];
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const callId = update['toolCallId'];
    const status = update['status'];
    if (
      typeof callId !== 'string' ||
      (status !== 'pending' &&
        status !== 'in_progress' &&
        status !== 'completed' &&
        status !== 'failed')
    )
      return messages;
    const toolMeta = recordObject(update['_meta']);
    const metaToolName =
      typeof toolMeta?.['toolName'] === 'string' &&
      toolMeta['toolName'].length > 0
        ? toolMeta['toolName']
        : undefined;
    const explicitTitle =
      typeof update['title'] === 'string' && update['title'].length > 0
        ? update['title']
        : undefined;
    const toolKind = asToolKind(update['kind']);
    const content = extractToolContent(update['content']);
    const index = messages.findIndex((message) => message.id === callId);
    if (index >= 0) {
      const previous = messages[index];
      if (previous.role !== 'tool_group') return messages;
      return messages.map((message, i) =>
        i === index
          ? {
              ...previous,
              tools: previous.tools.map((tool) => ({
                ...tool,
                status,
                ...(metaToolName ? { toolName: metaToolName } : {}),
                ...(explicitTitle ? { title: explicitTitle } : {}),
                ...(toolKind ? { kind: toolKind } : {}),
                ...(content ? { content } : {}),
              })),
            }
          : message,
      );
    }
    const title = explicitTitle ?? metaToolName ?? 'Tool';
    const toolName = metaToolName ?? title;
    return [
      ...messages,
      {
        id: callId,
        role: 'tool_group',
        tools: [
          {
            callId,
            toolName,
            title,
            status,
            ...(toolKind ? { kind: toolKind } : {}),
            ...(content ? { content } : {}),
          },
        ],
      },
    ];
  }
  const role =
    kind === 'agent_message_chunk'
      ? 'assistant'
      : kind === 'user_message_chunk'
        ? 'user'
        : kind === 'agent_thought_chunk'
          ? 'thinking'
          : undefined;
  const content = update['content'];
  if (
    !role ||
    !content ||
    typeof content !== 'object' ||
    !('text' in content) ||
    typeof content.text !== 'string'
  ) {
    return messages;
  }
  const text = content.text;
  const id = `${role}:${String(update['messageId'] ?? messages.length)}`;
  const meta = recordObject(update['_meta']);
  const usage =
    role === 'assistant' ? turnTokenUsage(meta?.['usage']) : undefined;
  const added = {
    // The summary row times a Turn by its last text, which a usage-only chunk is not.
    ...(text && typeof meta?.['timestamp'] === 'number'
      ? { timestamp: meta['timestamp'] }
      : {}),
    ...(usage ? { usage } : {}),
  };
  if (messages.some((message) => message.id === id)) {
    return messages.map((message) =>
      message.id === id && message.role === role
        ? { ...message, content: message.content + text, ...added }
        : message,
    );
  }
  return text ? [...messages, { id, role, content: text, ...added }] : messages;
}

export function ManagedAcpConversation(props: ManagedAcpConversationProps) {
  const { t } = useI18n();
  const callbacks = useRef(props);
  const active = useRef<Conversation | undefined>(undefined);
  const previousSelection = useRef<string | undefined>(undefined);
  const [activeClient, setActiveClient] = useState<ManagedAcpClient>();
  const [activeTransport, setActiveTransport] = useState<'http' | 'ws'>();
  const [mcpConnectionSeq, setMcpConnectionSeq] = useState(0);
  const [messages, setMessages] = useState<Message[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [questions, setQuestions] = useState<PendingQuestion[]>([]);
  const [acpCapabilities, setAcpCapabilities] =
    useState<ManagedAcpCapabilities>();
  const [models, setModels] = useState<readonly ManagedAcpModelOption[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>();
  const [modeOptions, setModeOptions] = useState<
    readonly ManagedAcpModeOption[]
  >([]);
  const [currentMode, setCurrentMode] = useState<string>();
  const [contextUsageState, setContextUsageState] = useState<ContextUsageState>(
    { usageKnown: false },
  );
  const [closedReason, setClosedReason] = useState<string>();
  const [phase, setPhase] = useState<ChatPhase>('idle');
  const [loading, setLoading] = useState(false);
  const [opened, setOpened] = useState<string>();
  const [failure, setFailure] = useState<string>();

  useLayoutEffect(() => {
    callbacks.current = props;
  });

  function report(error: unknown) {
    setFailure(error instanceof Error ? error.message : String(error));
    setPhase('failed');
  }

  function resetInteractions(conversation: Conversation) {
    conversation.permissions.clear();
    setApprovals([]);
    setQuestions([]);
  }

  function resetSessionMeta() {
    setModels([]);
    setSelectedModelId(undefined);
    setModeOptions([]);
    setCurrentMode(undefined);
    setContextUsageState({ usageKnown: false });
    setClosedReason(undefined);
  }

  function clearReconnectTimers(conversation: Conversation) {
    if (conversation.reconnectTimer !== undefined) {
      clearTimeout(conversation.reconnectTimer);
      conversation.reconnectTimer = undefined;
    }
    if (conversation.stableTimer !== undefined) {
      clearTimeout(conversation.stableTimer);
      conversation.stableTimer = undefined;
    }
  }

  function open(
    conversation: Conversation,
    sessionId?: string,
    options?: { preserveReconnectAttempts?: boolean },
  ): Promise<string> {
    clearReconnectTimers(conversation);
    conversation.probeAbort?.abort();
    conversation.probeAbort = undefined;
    if (!options?.preserveReconnectAttempts) {
      conversation.reconnectAttempts = 0;
    }
    const generation = ++conversation.generation;
    conversation.sessionId = undefined;
    conversation.prompting = false;
    conversation.closed = false;
    setActiveTransport(undefined);
    setMcpConnectionSeq((seq) => seq + 1);
    setOpened(undefined);
    setLoading(true);
    setPhase('idle');
    setFailure(undefined);
    setMessages([]);
    resetInteractions(conversation);
    resetSessionMeta();
    const opening = conversation.client
      .open(callbacks.current.cwd, sessionId)
      .then((id) => {
        if (
          active.current === conversation &&
          conversation.generation === generation
        ) {
          conversation.sessionId = id;
          setOpened(id);
          if (conversation.reconnectAttempts > 0) {
            conversation.stableTimer = setTimeout(() => {
              conversation.stableTimer = undefined;
              if (
                active.current === conversation &&
                conversation.generation === generation
              ) {
                conversation.reconnectAttempts = 0;
              }
            }, RECONNECT_STABLE_WINDOW_MS);
          }
        }
        return id;
      })
      .finally(() => {
        if (
          active.current === conversation &&
          conversation.generation === generation
        ) {
          conversation.opening = undefined;
          setLoading(false);
        }
      });
    conversation.opening = opening;
    return opening;
  }

  useEffect(() => {
    const client = new ManagedAcpClient({
      baseUrl: props.baseUrl,
      credentials: props.credentials,
      transport: props.transport,
      fetch: (...args) =>
        (callbacks.current.fetch ?? globalThis.fetch)(...args),
      getHeaders: () => callbacks.current.getHeaders?.() ?? {},
      onCapabilities: (nextCapabilities) => {
        if (active.current !== conversation) return;
        conversation.hasLiveCapabilities = true;
        setAcpCapabilities(nextCapabilities);
      },
      onSessionState: (state) => {
        if (active.current !== conversation) return;
        setActiveTransport(conversation.client.getActiveTransport());
        setMcpConnectionSeq((seq) => seq + 1);
        setModels(state.models);
        setSelectedModelId(state.currentModelId);
        setModeOptions(state.modeOptions);
        setCurrentMode(state.currentModeId);
      },
      onUpdate: (_id, update) => {
        if (active.current !== conversation) return;
        const kind = update['sessionUpdate'];
        if (kind === 'config_option_update') {
          const config = parseManagedAcpConfigState(update);
          if (config.models.length > 0 || config.currentModelId) {
            if (config.models.length > 0) {
              setModels(config.models);
            }
            if (config.currentModelId) {
              setSelectedModelId(config.currentModelId);
            }
          }
          if (config.modeOptions.length > 0 || config.currentModeId) {
            if (config.modeOptions.length > 0) {
              setModeOptions(config.modeOptions);
            }
            if (config.currentModeId) {
              setCurrentMode(config.currentModeId);
            }
          }
          return;
        }
        if (kind === 'current_mode_update') {
          const modeId = update['currentModeId'];
          if (typeof modeId === 'string' && modeId.length > 0) {
            setCurrentMode(modeId);
            setModeOptions((previous) =>
              previous.some((option) => option.modeId === modeId)
                ? previous
                : [...previous, { modeId, label: modeId }],
            );
          }
          return;
        }
        if (kind === 'usage_update') {
          const used = update['used'];
          const size = update['size'];
          if (typeof used === 'number' && typeof size === 'number') {
            setContextUsageState({
              usageKnown: true,
              inputTokens: used,
              contextWindowSize: size,
            });
          }
          return;
        }
        setMessages((previous) => applyManagedAcpUpdate(previous, update));
      },
      onPermission: (permission) => {
        if (active.current !== conversation) return;
        const id = String(permission.id);
        conversation.permissions.set(id, permission);
        const mappedOptions = toPermissionOptions(permission.options);
        if (
          permission.interactionKind === 'user_question' &&
          permission.questions &&
          permission.questions.length > 0
        ) {
          setQuestions((previous) => [
            ...previous.filter((item) => item.id !== id),
            {
              id,
              request: {
                id,
                sessionId: permission.sessionId ?? conversation.sessionId,
                toolCallId: permission.toolCallId,
                toolName: permission.toolName ?? 'ask_user_question',
                title: permission.title ?? 'ask_user_question',
                kind: 'other',
                content: [],
                rawInput: { questions: permission.questions },
                options: mappedOptions,
              },
            },
          ]);
          return;
        }
        setApprovals((previous) => [
          ...previous.filter((approval) => approval.id !== id),
          {
            id,
            status: 'pending',
            request: {
              id,
              sessionId: permission.sessionId ?? conversation.sessionId,
              toolCallId: permission.toolCallId,
              toolName: permission.toolName,
              toolKind: permission.toolKind,
              title: permission.title,
              content: permission.text
                ? [{ type: 'text', text: permission.text }]
                : [],
              options: mappedOptions,
            },
          },
        ]);
      },
      onNotify: (notify: ManagedAcpNotify) => {
        if (active.current !== conversation) return;
        if (notify.kind === 'permission_resolved') {
          const resolvedIds = new Set<string>();
          for (const [key, entry] of conversation.permissions.entries()) {
            if (matchesResolvedPermission(key, entry, notify.requestId)) {
              resolvedIds.add(key);
              conversation.permissions.delete(key);
            }
          }
          if (resolvedIds.size > 0) {
            setApprovals((previous) =>
              previous.filter((approval) => !resolvedIds.has(approval.id)),
            );
            setQuestions((previous) =>
              previous.filter((question) => !resolvedIds.has(question.id)),
            );
          }
          return;
        }
        if (notify.kind === 'state_resync_required') {
          if (
            conversation.sessionId === notify.sessionId &&
            !conversation.opening
          ) {
            const reopening = open(conversation, notify.sessionId);
            const generation = conversation.generation;
            void reopening.catch((error: unknown) => {
              if (
                active.current === conversation &&
                conversation.generation === generation
              ) {
                conversation.prompting = false;
                report(error);
              }
            });
          }
          return;
        }
        if (notify.kind === 'session_closed') {
          clearReconnectTimers(conversation);
          conversation.prompting = false;
          conversation.closed = true;
          resetInteractions(conversation);
          setActiveTransport(undefined);
          setMcpConnectionSeq((seq) => seq + 1);
          setLoading(false);
          setFailure(undefined);
          setClosedReason(notify.reason ?? 'closed');
          setPhase('idle');
          conversation.client.close();
          return;
        }
        if (notify.kind === 'stream_error') {
          setFailure(notify.error);
        }
      },
      onTurnState: (id, state) => {
        if (
          active.current !== conversation ||
          (conversation.sessionId && conversation.sessionId !== id)
        ) {
          return;
        }
        if (state === 'running') {
          conversation.prompting = true;
          setPhase('running');
        } else {
          conversation.prompting = false;
          resetInteractions(conversation);
          setPhase(state === 'failed' ? 'failed' : 'idle');
        }
      },
      onDisconnect: (id, error) => {
        if (
          active.current !== conversation ||
          !id ||
          conversation.sessionId !== id ||
          conversation.opening ||
          conversation.closed
        ) {
          return;
        }
        setActiveTransport(undefined);
        setMcpConnectionSeq((seq) => seq + 1);
        clearReconnectTimers(conversation);
        if (conversation.reconnectAttempts >= RECONNECT_DELAYS_MS.length) {
          conversation.prompting = false;
          report(error);
          return;
        }
        const delayMs = RECONNECT_DELAYS_MS[conversation.reconnectAttempts++]!;
        const scheduledGeneration = conversation.generation;
        setLoading(true);
        conversation.reconnectTimer = setTimeout(() => {
          conversation.reconnectTimer = undefined;
          if (
            active.current !== conversation ||
            conversation.generation !== scheduledGeneration ||
            conversation.closed ||
            conversation.opening ||
            conversation.sessionId !== id
          ) {
            return;
          }
          const reopening = open(conversation, id, {
            preserveReconnectAttempts: true,
          });
          const generation = conversation.generation;
          void reopening.catch((openError: unknown) => {
            if (
              active.current === conversation &&
              conversation.generation === generation
            ) {
              conversation.prompting = false;
              report(openError);
            }
          });
        }, delayMs);
      },
    });
    const conversation: Conversation = {
      client,
      generation: 0,
      prompting: false,
      closed: false,
      hasLiveCapabilities: false,
      permissions: new Map(),
      reconnectAttempts: 0,
    };
    active.current = conversation;
    setActiveClient(client);
    setActiveTransport(undefined);
    setAcpCapabilities(undefined);
    setMcpConnectionSeq((seq) => seq + 1);
    return () => {
      clearReconnectTimers(conversation);
      conversation.probeAbort?.abort();
      conversation.probeAbort = undefined;
      active.current = undefined;
      setActiveClient(undefined);
      setActiveTransport(undefined);
      client.close();
    };
    // Endpoint identity owns the client. Callback changes are read from the committed props ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.baseUrl, props.credentials, props.cwd, props.transport]);

  useEffect(() => {
    const conversation = active.current;
    if (!conversation) return;
    const previous = previousSelection.current;
    previousSelection.current = props.sessionId;
    if (!props.sessionId && (previous || !conversation.sessionId)) {
      clearReconnectTimers(conversation);
      conversation.reconnectAttempts = 0;
      conversation.client.close();
      conversation.generation += 1;
      conversation.sessionId = undefined;
      conversation.opening = undefined;
      conversation.activeSubmit = undefined;
      conversation.prompting = false;
      conversation.closed = false;
      setActiveTransport(undefined);
      setMcpConnectionSeq((seq) => seq + 1);
      setOpened(undefined);
      setMessages([]);
      setLoading(false);
      setPhase('idle');
      setFailure(undefined);
      resetInteractions(conversation);
      resetSessionMeta();
    }
    if (
      !props.sessionId &&
      !props.hostSessionOnly &&
      !conversation.hasLiveCapabilities &&
      !conversation.opening &&
      !conversation.probeAbort
    ) {
      const probeAbort = new AbortController();
      conversation.probeAbort = probeAbort;
      void conversation.client
        .probeCapabilities(probeAbort.signal)
        .then((probed) => {
          if (
            active.current === conversation &&
            !probeAbort.signal.aborted &&
            !conversation.hasLiveCapabilities
          ) {
            setAcpCapabilities(probed);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (conversation.probeAbort === probeAbort) {
            conversation.probeAbort = undefined;
          }
        });
    }
    if (props.sessionId && conversation.sessionId !== props.sessionId) {
      conversation.activeSubmit = undefined;
      const opening = open(conversation, props.sessionId);
      const generation = conversation.generation;
      void opening.catch((error: unknown) => {
        if (
          active.current === conversation &&
          conversation.generation === generation
        ) {
          conversation.prompting = false;
          report(error);
        }
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.baseUrl,
    props.credentials,
    props.cwd,
    props.hostSessionOnly,
    props.sessionId,
    props.transport,
  ]);

  const target = (sessionId = opened ?? '') => ({ sessionId });

  async function submit(input: ComposerSubmit): Promise<IntentResult> {
    const conversation = active.current;
    const images = input.images ?? [];
    const files = input.files ?? [];
    const hasImages = images.length > 0;
    const hasFiles = files.length > 0;
    const hasText = input.text.trim().length > 0;
    const canSendImages = acpCapabilities?.imagePrompt === true;
    const canSendFiles = acpCapabilities?.embeddedContextPrompt === true;
    if (
      !conversation ||
      conversation.opening ||
      conversation.activeSubmit !== undefined ||
      conversation.prompting ||
      Boolean(closedReason) ||
      (!hasText && !hasImages && !hasFiles) ||
      (props.hostSessionOnly && !conversation.sessionId)
    ) {
      return { admission: 'rejected', target: target() };
    }
    if (hasImages && !canSendImages) {
      setFailure(t('managed.acp.attachments.imageUnsupported'));
      return { admission: 'rejected', target: target() };
    }
    if (hasFiles && !canSendFiles) {
      setFailure(t('managed.acp.attachments.fileUnsupported'));
      return { admission: 'rejected', target: target() };
    }
    const submitToken = Symbol('submit');
    conversation.activeSubmit = submitToken;
    let generation = conversation.generation;
    const resolvedFiles: Array<{
      name: string;
      mimeType: string;
      text: string;
    }> = [];
    let id = conversation.sessionId;
    let submitted = false;
    try {
      if (hasFiles) {
        for (const file of files) {
          const text = await readPromptFileText(file);
          if (
            active.current !== conversation ||
            conversation.generation !== generation ||
            conversation.opening ||
            conversation.prompting ||
            conversation.closed
          ) {
            return { admission: 'rejected', target: target() };
          }
          if (text === undefined) {
            setFailure(
              t('managed.acp.attachments.fileNotUtf8', { name: file.name }),
            );
            return { admission: 'rejected', target: target() };
          }
          resolvedFiles.push({
            name: file.name,
            mimeType: file.media_type || 'text/plain',
            text,
          });
        }
      }
      if (!id) {
        const opening = open(conversation);
        generation = conversation.generation;
        id = await opening;
        if (
          active.current !== conversation ||
          conversation.generation !== generation
        ) {
          return { admission: 'rejected', target: target(id) };
        }
        callbacks.current.onSessionChange?.(id);
      }
      let promptPayload: string | ManagedAcpPromptBlock[] = input.text;
      if (hasImages || resolvedFiles.length > 0) {
        const blocks: ManagedAcpPromptBlock[] = [];
        if (hasText) {
          blocks.push({ type: 'text', text: input.text });
        }
        for (const image of images) {
          blocks.push({
            type: 'image',
            data: image.data,
            mimeType: image.media_type,
          });
        }
        for (const file of resolvedFiles) {
          blocks.push({
            type: 'resource',
            resource: {
              uri: `file:///${encodeURIComponent(file.name)}`,
              mimeType: file.mimeType,
              text: file.text,
            },
          });
        }
        promptPayload = blocks;
      }
      conversation.prompting = true;
      setFailure(undefined);
      setPhase('running');
      setMessages((previous) => [
        ...previous,
        {
          id: managedRequestId(),
          role: 'user',
          content: input.text,
          timestamp: Date.now(),
          ...(hasImages
            ? {
                images: images.map((image) => ({
                  data: image.data,
                  mimeType: image.media_type,
                })),
              }
            : {}),
          ...(resolvedFiles.length > 0
            ? {
                files: resolvedFiles.map((file) => ({
                  name: file.name,
                  mimeType: file.mimeType,
                  text: file.text,
                })),
              }
            : {}),
        },
      ]);
      submitted = true;
      await conversation.client.prompt(promptPayload);
      return {
        admission: 'accepted',
        outcome: 'established',
        target: target(id),
      };
    } catch (error) {
      if (
        active.current === conversation &&
        conversation.generation === generation &&
        !conversation.closed
      )
        report(error);
      return submitted
        ? { admission: 'unknown', outcome: 'unsettled', target: target(id) }
        : { admission: 'rejected', target: target(id) };
    } finally {
      if (conversation.activeSubmit === submitToken) {
        conversation.activeSubmit = undefined;
      }
      if (
        active.current === conversation &&
        conversation.generation === generation
      ) {
        conversation.prompting = false;
        resetInteractions(conversation);
        setPhase((current) => (current === 'failed' ? current : 'idle'));
      }
    }
  }

  async function cancel(): Promise<IntentResult> {
    const conversation = active.current;
    if (!conversation?.prompting)
      return { admission: 'rejected', target: target() };
    setPhase('cancelling');
    try {
      const pending = [...conversation.permissions.values()];
      await conversation.client.cancel();
      await Promise.all(
        pending.map((permission) => conversation.client.respond(permission.id)),
      );
      return { admission: 'accepted', outcome: 'unsettled', target: target() };
    } catch (error) {
      if (active.current === conversation && conversation.prompting)
        report(error);
      return { admission: 'unknown', outcome: 'unsettled', target: target() };
    }
  }

  async function respondApproval(
    id: string,
    optionId: string,
  ): Promise<IntentResult> {
    const conversation = active.current;
    const permission = conversation?.permissions.get(id);
    if (!conversation || !permission)
      return { admission: 'rejected', target: target() };
    try {
      await conversation.client.respond(permission.id, optionId);
      conversation.permissions.delete(id);
      if (active.current === conversation) {
        setApprovals((previous) => previous.filter((value) => value.id !== id));
        setQuestions((previous) => previous.filter((value) => value.id !== id));
      }
      return { admission: 'accepted', outcome: 'unsettled', target: target() };
    } catch (error) {
      if (active.current === conversation && conversation.prompting)
        setFailure(String(error));
      return { admission: 'unknown', outcome: 'unsettled', target: target() };
    }
  }

  async function respondQuestion(
    id: string,
    answers: readonly QuestionAnswer[],
  ): Promise<IntentResult> {
    const conversation = active.current;
    const permission = conversation?.permissions.get(id);
    if (!conversation || !permission || answers.length === 0)
      return { admission: 'rejected', target: target() };
    try {
      await conversation.client.respond(
        permission.id,
        'proceed_once',
        toManagedQuestionAnswers(answers),
      );
      conversation.permissions.delete(id);
      if (active.current === conversation) {
        setQuestions((previous) => previous.filter((value) => value.id !== id));
      }
      return { admission: 'accepted', outcome: 'unsettled', target: target() };
    } catch (error) {
      if (active.current === conversation && conversation.prompting)
        setFailure(String(error));
      return { admission: 'unknown', outcome: 'unsettled', target: target() };
    }
  }

  const qwenMethods = acpCapabilities?.qwenMethods ?? [];
  const modelSelection: ModelSelectionController | undefined =
    opened && models.length > 0
      ? {
          models,
          selectedModelId,
          select: async (modelId: string): Promise<IntentResult> => {
            const conversation = active.current;
            if (
              !conversation?.sessionId ||
              conversation.closed ||
              closedReason
            ) {
              return { admission: 'rejected', target: target() };
            }
            const generation = conversation.generation;
            try {
              await conversation.client.setModel(modelId);
              if (
                active.current === conversation &&
                conversation.generation === generation
              ) {
                setFailure(undefined);
                setSelectedModelId(modelId);
              }
              return {
                admission: 'accepted',
                outcome: 'established',
                target: target(conversation.sessionId),
              };
            } catch (error) {
              if (
                active.current === conversation &&
                conversation.generation === generation
              ) {
                setFailure(
                  error instanceof Error ? error.message : String(error),
                );
              }
              return {
                admission: 'unknown',
                outcome: 'unsettled',
                target: target(conversation.sessionId),
              };
            }
          },
        }
      : undefined;

  const availableModes = modeOptions.map((option) => option.modeId);
  const approvalSelection: ApprovalSelectionController | undefined =
    opened && availableModes.length > 0 && currentMode !== undefined
      ? {
          mode: currentMode,
          availableModes,
          select: async (mode: string): Promise<IntentResult> => {
            const conversation = active.current;
            if (
              !conversation?.sessionId ||
              conversation.closed ||
              closedReason
            ) {
              return { admission: 'rejected', target: target() };
            }
            const generation = conversation.generation;
            try {
              await conversation.client.setMode(mode);
              if (
                active.current === conversation &&
                conversation.generation === generation
              ) {
                setFailure(undefined);
                setCurrentMode(mode);
              }
              return {
                admission: 'accepted',
                outcome: 'established',
                target: target(conversation.sessionId),
              };
            } catch (error) {
              if (
                active.current === conversation &&
                conversation.generation === generation
              ) {
                setFailure(
                  error instanceof Error ? error.message : String(error),
                );
              }
              return {
                admission: 'unknown',
                outcome: 'unsettled',
                target: target(conversation.sessionId),
              };
            }
          },
        }
      : undefined;

  const contextUsage: ContextUsageController | undefined =
    opened &&
    (contextUsageState.usageKnown ||
      qwenMethods.includes('_qwen/session/context_usage'))
      ? {
          usageKnown: contextUsageState.usageKnown,
          inputTokens: contextUsageState.inputTokens,
          contextWindowSize: contextUsageState.contextWindowSize,
          compress: async () => ({ admission: 'rejected', target: target() }),
        }
      : undefined;

  const canRename = qwenMethods.includes('_qwen/session/update_metadata');
  const canArchive = qwenMethods.includes('_qwen/sessions/archive');
  const canUnarchive = qwenMethods.includes('_qwen/sessions/unarchive');
  const canDelete = qwenMethods.includes('_qwen/sessions/delete');
  const canLifecycle = canArchive || canUnarchive || canDelete;
  const sessionOps: SessionOpsController | undefined =
    opened && (canRename || canLifecycle)
      ? {
          rename: async (title: string): Promise<IntentResult> => {
            const conversation = active.current;
            if (
              !conversation?.sessionId ||
              !canRename ||
              conversation.closed ||
              closedReason
            ) {
              return { admission: 'rejected', target: target() };
            }
            const generation = conversation.generation;
            try {
              await conversation.client.renameSession(title);
              if (
                active.current === conversation &&
                conversation.generation === generation
              ) {
                setFailure(undefined);
              }
              return {
                admission: 'accepted',
                outcome: 'established',
                target: target(conversation.sessionId),
              };
            } catch (error) {
              if (
                active.current === conversation &&
                conversation.generation === generation
              ) {
                setFailure(
                  error instanceof Error ? error.message : String(error),
                );
              }
              return {
                admission: 'unknown',
                outcome: 'unsettled',
                target: target(conversation.sessionId),
              };
            }
          },
          ...(canLifecycle
            ? {
                lifecycle: async (
                  action: SessionLifecycleAction,
                ): Promise<IntentResult> => {
                  const conversation = active.current;
                  const actionSupported =
                    action === 'close' ||
                    (action === 'archive' && canArchive) ||
                    (action === 'unarchive' && canUnarchive) ||
                    (action === 'delete' && canDelete);
                  if (
                    !conversation?.sessionId ||
                    !actionSupported ||
                    conversation.closed ||
                    closedReason
                  ) {
                    return { admission: 'rejected', target: target() };
                  }
                  const generation = conversation.generation;
                  try {
                    await conversation.client.sessionLifecycle(action);
                    if (
                      active.current === conversation &&
                      conversation.generation === generation
                    ) {
                      setFailure(undefined);
                    }
                    return {
                      admission: 'accepted',
                      outcome: 'established',
                      target: target(conversation.sessionId),
                    };
                  } catch (error) {
                    if (
                      active.current === conversation &&
                      conversation.generation === generation
                    ) {
                      setFailure(
                        error instanceof Error ? error.message : String(error),
                      );
                    }
                    return {
                      admission: 'unknown',
                      outcome: 'unsettled',
                      target: target(conversation.sessionId),
                    };
                  }
                },
              }
            : {}),
        }
      : undefined;

  const capabilities: ChatCapabilities = {
    contextUsage: Boolean(contextUsage),
    contextUsageContent: false,
    contextUsageMessages: false,
    usageStats: Boolean(contextUsage),
    modelSelection: Boolean(modelSelection),
    approvalSelection: Boolean(approvalSelection),
    sessionOps: Boolean(sessionOps),
    conversationSearch: false,
    goalDisplay: false,
    terminal: false,
    tasks: false,
    diagnostics: false,
    artifacts: false,
  };

  const controller: SessionChatController = {
    kind: 'managed',
    sessionId: opened ?? '',
    storageKey: `${props.baseUrl}:acp:${props.cwd}`,
    operations: [],
    messages,
    transcriptState: loading ? 'loading' : 'ready',
    phase,
    submit,
    cancel,
    pendingApprovals: approvals,
    pendingQuestions: questions,
    respondApproval,
    respondQuestion,
    ...(modelSelection ? { modelSelection } : {}),
    ...(approvalSelection ? { approvalSelection } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(sessionOps ? { sessionOps } : {}),
    statusFacts: { queueLength: 0, goalActive: false },
    capabilities,
  };

  const textAttachmentsEnabled =
    acpCapabilities?.embeddedContextPrompt === true;
  const attachmentsEnabled =
    acpCapabilities?.imagePrompt === true || textAttachmentsEnabled;

  const clientMcpOverWsReady =
    activeTransport === 'ws' &&
    acpCapabilities?.clientMcpOverWs === true &&
    Boolean(activeClient) &&
    Boolean(opened) &&
    !closedReason;

  const composerFooter =
    modelSelection ||
    approvalSelection ||
    contextUsage?.usageKnown ||
    clientMcpOverWsReady ? (
      <div
        className="flex flex-wrap items-center gap-2 px-2 py-1 text-xs text-muted-foreground"
        data-testid="managed-acp-controls"
      >
        {modelSelection && (
          <select
            aria-label="Model"
            value={
              modelSelection.selectedModelId ??
              modelSelection.models[0]?.modelId ??
              ''
            }
            disabled={loading || phase === 'running' || Boolean(closedReason)}
            onChange={(event) => {
              void modelSelection.select(event.target.value);
            }}
          >
            {modelSelection.models.map((option) => (
              <option key={option.modelId} value={option.modelId}>
                {option.label}
              </option>
            ))}
          </select>
        )}
        {approvalSelection && (
          <select
            aria-label="Approval mode"
            value={approvalSelection.mode}
            disabled={loading || Boolean(closedReason)}
            onChange={(event) => {
              void approvalSelection.select(event.target.value);
            }}
          >
            {modeOptions.map((option) => (
              <option key={option.modeId} value={option.modeId}>
                {option.label}
              </option>
            ))}
          </select>
        )}
        {contextUsage?.usageKnown && (
          <span data-testid="managed-acp-usage">
            {contextUsage.inputTokens ?? 0} /{' '}
            {contextUsage.contextWindowSize ?? 0} tokens
          </span>
        )}
        {clientMcpOverWsReady && activeClient && opened && (
          <ManagedAcpLocalFilesControl
            channel={activeClient}
            baseUrl={props.baseUrl}
            sessionId={opened}
            connectionKey={mcpConnectionSeq}
          />
        )}
      </div>
    ) : undefined;

  return (
    <ChatSurface
      controller={controller}
      composerProps={{
        attachmentsEnabled,
        textAttachmentsEnabled,
        onImageIngestionNotice: (_, message) => setFailure(message),
        shellModeEnabled: false,
      }}
      composerFooter={composerFooter}
      onComposerSubmit={(text, images, files, commit) => {
        // A history reload can recover a lost reply. Keep the submitted draft from being sent again.
        void submit({ text, images, files }).then((result) => {
          if (result.admission !== 'rejected') commit?.();
        });
        return false;
      }}
      hideComposerWhenCardActive={false}
      composerSubmitBlocked={
        loading ||
        phase === 'running' ||
        phase === 'cancelling' ||
        Boolean(closedReason) ||
        Boolean(props.hostSessionOnly && !opened)
      }
      header={
        failure || closedReason ? (
          <p role="alert" className="p-2 text-destructive">
            {failure ?? `Session ${closedReason}.`}
          </p>
        ) : undefined
      }
    />
  );
}
