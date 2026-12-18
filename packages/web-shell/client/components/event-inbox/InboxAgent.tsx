/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { ArrowLeftIcon } from 'lucide-react';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonClient,
  type DaemonInboxAgentState,
  type DaemonInboxAnalysis,
  type DaemonInboxEvent,
  type DaemonTranscriptBlock,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useTheme } from '../../themeContext';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { WebShellTranscript } from '../WebShellTranscript';

export function useInboxAgent(client: DaemonClient, scope: string | undefined) {
  const [state, setState] = useState<{
    scope: string | undefined;
    client: DaemonClient;
    data: DaemonInboxAgentState;
  }>();
  useEffect(() => {
    const controller = new AbortController();
    void client
      .getInboxAgent?.(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted && data.models.length)
          setState({ scope, client, data });
      })
      .catch(() => {
        // Older daemons do not expose the assistant.
      });
    return () => controller.abort();
  }, [client, scope]);
  if (!state || state.client !== client || state.scope !== scope)
    return undefined;
  return {
    ...state.data,
    append(messages: DaemonInboxAgentState['messages']) {
      setState({
        scope,
        client,
        data: {
          ...state.data,
          messages: [...state.data.messages.slice(-10), ...messages],
        },
      });
    },
    replace(messages: DaemonInboxAgentState['messages']) {
      setState({
        scope,
        client,
        data: { ...state.data, messages: messages.slice(-12) },
      });
    },
  };
}

export function InboxAgent({
  client,
  initial,
  workspaces,
  narrow,
  onClose,
}: {
  client: DaemonClient;
  initial: NonNullable<ReturnType<typeof useInboxAgent>>;
  workspaces?: readonly DaemonWorkspaceCapability[];
  narrow: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [model, setModel] = useState('');
  const [question, setQuestion] = useState('');
  const { messages } = initial;
  const [result, setResult] = useState<DaemonInboxAnalysis>();
  const [source, setSource] = useState<DaemonInboxEvent>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!source) backButton.current?.focus();
  }, [source]);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (list.current) {
      list.current.scrollTop = list.current.scrollHeight;
      list.current.parentElement?.scrollTo?.(0, 0);
    }
  }, [messages]);

  async function submit() {
    if (!model || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setFailed(false);
    const text = question.trim();
    try {
      const reply = await client.analyzeInbox(
        { modelServiceId: model, ...(text ? { question: text } : {}) },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const turn = [
        { role: 'user' as const, text: text || t('eventInbox.agent.analyze') },
        { role: 'assistant' as const, text: reply.answer },
      ];
      if (reply.reset) initial.replace(turn);
      else initial.append(turn);
      setQuestion('');
      setSource(undefined);
      setResult(reply);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const events = new Map(result?.events.map((event) => [event.id, event]));
  const trusted = new Set(
    workspaces?.filter((w) => w.trusted).map((w) => w.id),
  );
  const canInspect = (event: DaemonInboxEvent) =>
    Boolean(
      event.workspaceId &&
        trusted.has(event.workspaceId) &&
        event.sessionId &&
        !['.', '..'].includes(event.sessionId),
    );
  const inspecting = source && canInspect(source);
  useEffect(() => {
    if (source && !inspecting) setSource(undefined);
  }, [inspecting, source]);
  function back() {
    if (source && inspecting) {
      setSource(undefined);
      return;
    }
    setSource(undefined);
    onClose();
  }
  return (
    <section
      className="absolute inset-0 z-30 flex bg-background text-sm"
      aria-label={t('eventInbox.agent.title')}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          event.preventDefault();
          back();
        }
      }}
    >
      <div
        className={`${narrow && inspecting ? 'hidden' : 'flex'} min-h-0 min-w-0 flex-1 flex-col gap-3 p-3`}
      >
        <header className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('common.back')}
            ref={backButton}
            onClick={back}
          >
            <ArrowLeftIcon size={16} />
          </Button>
          <strong>{t('eventInbox.agent.title')}</strong>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]">
          <div
            ref={list}
            className="max-h-64 space-y-2 overflow-y-auto"
            role="log"
          >
            {messages.map((message, i) => (
              <p
                key={i}
                className={`whitespace-pre-wrap rounded-md p-2 ${message.role === 'user' ? 'bg-muted' : ''}`}
              >
                <strong>
                  {message.role === 'user'
                    ? t('eventInbox.agent.you')
                    : t('eventInbox.agent.title')}
                </strong>{' '}
                · {message.text}
              </p>
            ))}
          </div>
          {(['human', 'watch', 'info'] as const).map((disposition) => {
            const groups = result?.groups.filter(
              (g) => g.disposition === disposition,
            );
            if (!groups?.length) return null;
            return (
              <section key={disposition} className="mt-4 border-t pt-2">
                <h3 className="font-semibold">
                  {t(`eventInbox.agent.${disposition}`)}
                </h3>
                {groups.map((group, i) => (
                  <div key={i} className="mt-2 rounded-md bg-muted p-3">
                    <strong>{group.title}</strong>
                    <p className="text-muted-foreground">{group.reason}</p>
                    {[...new Set(group.eventIds)].map((id) => {
                      const event = events.get(id);
                      if (!event) return null;
                      return (
                        <Button
                          key={id}
                          variant="outline"
                          className="mt-2 h-auto w-full justify-start whitespace-normal py-2 text-start"
                          disabled={!canInspect(event)}
                          onClick={() => setSource(event)}
                        >
                          <span className="min-w-0">
                            {event.summary} ·{' '}
                            {new Date(event.occurredAt).toLocaleString()}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                ))}
              </section>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          {t('eventInbox.agent.notice')}
        </p>
        {failed && <p role="alert">{t('eventInbox.agent.failed')}</p>}
        <select
          className="h-9 w-full rounded-md border bg-background px-2 text-foreground"
          aria-label={t('eventInbox.agent.model')}
          value={model}
          disabled={busy}
          onChange={(event) => {
            setResult(undefined);
            setSource(undefined);
            setFailed(false);
            setModel(event.target.value);
          }}
        >
          <option value="" disabled>
            {t('eventInbox.agent.model')}
          </option>
          {initial.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Input
            className="min-w-0"
            placeholder={t('eventInbox.agent.question')}
            aria-label={t('eventInbox.agent.question')}
            disabled={busy}
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
          />
          <Button type="submit" disabled={!model || busy}>
            {busy
              ? t('common.loading')
              : question.trim()
                ? t('eventInbox.agent.ask')
                : t('eventInbox.agent.analyze')}
          </Button>
        </form>
      </div>
      {inspecting && (
        <SourcePreview
          key={source.id}
          client={client}
          source={source}
          onBack={back}
        />
      )}
    </section>
  );
}

function SourcePreview({
  client,
  source,
  onBack,
}: {
  client: DaemonClient;
  source: DaemonInboxEvent;
  onBack: () => void;
}) {
  const { language, t } = useI18n();
  const theme = useTheme();
  const [blocks, setBlocks] = useState<
    readonly DaemonTranscriptBlock[] | null
  >();
  useEffect(() => {
    let active = true;
    void client
      .workspaceById(source.workspaceId!)
      .getSessionTranscriptPage(source.sessionId!, {
        direction: 'backward',
        limit: 250,
      })
      .then((page) => {
        if (!active) return;
        if (page.partial || page.replayError) {
          setBlocks(null);
          return;
        }
        setBlocks(
          reduceDaemonTranscriptEvents(
            createDaemonTranscriptState(),
            page.events.flatMap((event) => normalizeDaemonEvent(event)),
          ).blocks,
        );
      })
      .catch(() => {
        if (active) setBlocks(null);
      });
    return () => {
      active = false;
    };
  }, [client, source]);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col border-s">
      <header className="flex items-center gap-2 border-b p-3">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('common.back')}
          autoFocus
          onClick={onBack}
          data-testid="inbox-source-back"
        >
          <ArrowLeftIcon size={16} />
        </Button>
        <strong className="truncate">{source.summary}</strong>
      </header>
      {blocks?.length ? (
        <WebShellTranscript
          blocks={blocks}
          language={language}
          theme={theme}
          renderMode="readonly"
        />
      ) : (
        <p role="status" className="p-3">
          {blocks === undefined
            ? t('common.loading')
            : t('eventInbox.agent.unavailable')}
        </p>
      )}
    </div>
  );
}
