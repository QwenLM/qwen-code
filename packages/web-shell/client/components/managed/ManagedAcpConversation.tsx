import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Message } from '../../adapters/types';
import { ChatSurface } from '../../chat-core/ChatSurface';
import type {
  ChatPhase,
  ComposerSubmit,
  IntentResult,
  PendingApproval,
  SessionChatController,
} from '../../chat-core/contract';
import type { JavaManagedAgentClientOptions } from './java-managed-agent-client';
import {
  ManagedAcpClient,
  type ManagedAcpPermission,
} from './managed-acp-client';
import { managedRequestId } from './managed-session-storage';

export interface ManagedAcpConversationProps
  extends JavaManagedAgentClientOptions {
  cwd: string;
  sessionId?: string;
  hostSessionOnly?: boolean;
  onSessionChange?: (sessionId: string) => void;
}

type Conversation = {
  client: ManagedAcpClient;
  generation: number;
  opening?: Promise<string>;
  sessionId?: string;
  prompting: boolean;
  permissions: Map<string, ManagedAcpPermission>;
};

const capabilities = {
  contextUsage: false,
  usageStats: false,
  modelSelection: false,
  approvalSelection: false,
  sessionOps: false,
  conversationSearch: false,
  goalDisplay: false,
  terminal: false,
  tasks: false,
  diagnostics: false,
  artifacts: false,
};

function applyUpdate(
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
    const index = messages.findIndex((message) => message.id === callId);
    if (index >= 0) {
      const previous = messages[index];
      if (previous.role !== 'tool_group') return messages;
      return messages.map((message, i) =>
        i === index
          ? {
              ...previous,
              tools: previous.tools.map((tool) => ({ ...tool, status })),
            }
          : message,
      );
    }
    const title = String(update['title'] ?? 'Tool');
    return [
      ...messages,
      {
        id: callId,
        role: 'tool_group',
        tools: [{ callId, toolName: title, title, status }],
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
  if (messages.some((message) => message.id === id)) {
    return messages.map((message) =>
      message.id === id && message.role === role
        ? { ...message, content: message.content + text }
        : message,
    );
  }
  return [...messages, { id, role, content: text }];
}

export function ManagedAcpConversation(props: ManagedAcpConversationProps) {
  const callbacks = useRef(props);
  const active = useRef<Conversation | undefined>(undefined);
  const previousSelection = useRef<string | undefined>(undefined);
  const [messages, setMessages] = useState<Message[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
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

  function resetApprovals(conversation: Conversation) {
    conversation.permissions.clear();
    setApprovals([]);
  }

  function open(
    conversation: Conversation,
    sessionId?: string,
  ): Promise<string> {
    const generation = ++conversation.generation;
    conversation.sessionId = undefined;
    conversation.prompting = false;
    setOpened(undefined);
    setLoading(true);
    setPhase('idle');
    setFailure(undefined);
    setMessages([]);
    resetApprovals(conversation);
    const opening = conversation.client
      .open(callbacks.current.cwd, sessionId)
      .then((id) => {
        if (
          active.current === conversation &&
          conversation.generation === generation
        ) {
          conversation.sessionId = id;
          setOpened(id);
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
      fetch: (...args) =>
        (callbacks.current.fetch ?? globalThis.fetch)(...args),
      getHeaders: () => callbacks.current.getHeaders?.() ?? {},
      onUpdate: (_id, update) =>
        setMessages((previous) => applyUpdate(previous, update)),
      onPermission: (permission) => {
        const id = String(permission.id);
        conversation.permissions.set(id, permission);
        setApprovals((previous) => [
          ...previous.filter((approval) => approval.id !== id),
          {
            id,
            status: 'pending',
            request: {
              id,
              sessionId: permission.sessionId ?? conversation.sessionId,
              toolCallId: permission.toolCallId,
              title: permission.title,
              content: permission.text
                ? [{ type: 'text', text: permission.text }]
                : [],
              options: permission.options.map(({ optionId, name, kind }) => ({
                id: optionId,
                label: name,
                kind:
                  kind === 'allow_once' ||
                  kind === 'allow_always' ||
                  kind === 'reject_once' ||
                  kind === 'reject_always'
                    ? kind
                    : undefined,
              })),
            },
          },
        ]);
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
          resetApprovals(conversation);
          setPhase(state === 'failed' ? 'failed' : 'idle');
        }
      },
      onDisconnect: (id) => {
        if (
          active.current === conversation &&
          id &&
          conversation.sessionId === id &&
          !conversation.opening
        ) {
          const reopening = open(conversation, id);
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
      },
    });
    const conversation: Conversation = {
      client,
      generation: 0,
      prompting: false,
      permissions: new Map(),
    };
    active.current = conversation;
    return () => {
      active.current = undefined;
      client.close();
    };
    // Endpoint identity owns the client. Callback changes are read from the committed props ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.baseUrl, props.credentials, props.cwd]);

  useEffect(() => {
    const conversation = active.current;
    if (!conversation) return;
    const previous = previousSelection.current;
    previousSelection.current = props.sessionId;
    if (!props.sessionId && (previous || !conversation.sessionId)) {
      conversation.client.close();
      conversation.generation += 1;
      conversation.sessionId = undefined;
      conversation.opening = undefined;
      conversation.prompting = false;
      setOpened(undefined);
      setMessages([]);
      setLoading(false);
      setPhase('idle');
      setFailure(undefined);
      resetApprovals(conversation);
    }
    if (props.sessionId && conversation.sessionId !== props.sessionId) {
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
  }, [props.baseUrl, props.credentials, props.cwd, props.sessionId]);

  const target = (sessionId = opened ?? '') => ({ sessionId });

  async function submit(input: ComposerSubmit): Promise<IntentResult> {
    const conversation = active.current;
    if (
      !conversation ||
      conversation.opening ||
      conversation.prompting ||
      !input.text.trim() ||
      input.images?.length ||
      input.files?.length ||
      (props.hostSessionOnly && !conversation.sessionId)
    ) {
      return { admission: 'rejected', target: target() };
    }
    let generation = conversation.generation;
    let id = conversation.sessionId;
    let submitted = false;
    try {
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
      conversation.prompting = true;
      setFailure(undefined);
      setPhase('running');
      setMessages((previous) => [
        ...previous,
        { id: managedRequestId(), role: 'user', content: input.text },
      ]);
      submitted = true;
      await conversation.client.prompt(input.text);
      return {
        admission: 'accepted',
        outcome: 'established',
        target: target(id),
      };
    } catch (error) {
      if (
        active.current === conversation &&
        conversation.generation === generation
      )
        report(error);
      return submitted
        ? { admission: 'unknown', outcome: 'unsettled', target: target(id) }
        : { admission: 'rejected', target: target(id) };
    } finally {
      if (
        active.current === conversation &&
        conversation.generation === generation
      ) {
        conversation.prompting = false;
        resetApprovals(conversation);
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
      if (active.current === conversation)
        setApprovals((previous) => previous.filter((value) => value.id !== id));
      return { admission: 'accepted', outcome: 'unsettled', target: target() };
    } catch (error) {
      if (active.current === conversation && conversation.prompting)
        setFailure(String(error));
      return { admission: 'unknown', outcome: 'unsettled', target: target() };
    }
  }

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
    pendingQuestions: [],
    respondApproval,
    respondQuestion: async () => ({ admission: 'rejected', target: target() }),
    statusFacts: { queueLength: 0, goalActive: false },
    capabilities,
  };
  return (
    <ChatSurface
      controller={controller}
      composerProps={{ attachmentsEnabled: false }}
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
        Boolean(props.hostSessionOnly && !opened)
      }
      header={
        failure ? (
          <p role="alert" className="p-2 text-destructive">
            {failure}
          </p>
        ) : undefined
      }
    />
  );
}
