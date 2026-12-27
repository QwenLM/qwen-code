import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useToolRevealStore } from '../../toolRevealContext';
import type { ACPToolCall, Message } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import type { MessageListHandle } from '../MessageList';
import { requestToast } from '../ToastHost';
import { acpDataResult, resultValue } from './data-result';
import { ResultShelf } from './ResultShelf';
import { shelfMessages } from './result-shelf-messages';
import { ToolDetailsContext } from './tools/ToolDetailsContext';

export function AcpResultShelf({
  sessionId,
  messages,
  list,
}: {
  sessionId: string;
  messages: readonly Message[];
  list: { readonly current: MessageListHandle | null };
}) {
  const { language } = useI18n();
  const mode = useTranscriptRenderMode();
  const loader = useContext(ToolDetailsContext);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const reveal = useToolRevealStore();
  const [jump, setJump] = useState<{
    sessionId: string;
    id: string;
    value: string;
  }>();
  const [view, setView] = useState({ sessionId, history: true });
  const history = view.sessionId === sessionId ? view.history : true;
  const loaded = useMemo(
    () =>
      import.meta.env.MODE !== 'transcript' &&
      mode === 'interactive' &&
      !loader &&
      sessionId.trim()
        ? messages
        : [],
    [loader, messages, mode, sessionId],
  );

  // MessageList searches by call ID first, including nested tools.
  const entries = useMemo(() => {
    const seen = new Set<string>();
    const ambiguous = new Set<string>();
    function visit(tool: ACPToolCall) {
      if (seen.has(tool.callId)) ambiguous.add(tool.callId);
      seen.add(tool.callId);
      tool.subTools?.forEach(visit);
    }
    for (const message of loaded) {
      if (message.role === 'tool_group') message.tools.forEach(visit);
    }
    return loaded.flatMap((message) => {
      if (message.role !== 'tool_group' || !message.id?.trim()) return [];
      return message.tools.flatMap((tool) => {
        const { callId, toolName } = tool;
        if (!callId?.trim() || ambiguous.has(callId) || tool.parentToolCallId)
          return [];
        const result = acpDataResult(tool);
        return result
          ? [
              {
                id: JSON.stringify([message.id, callId]),
                sessionId,
                messageId: message.id,
                callId,
                toolName,
                result,
              },
            ]
          : [];
      });
    });
  }, [loaded, sessionId]);
  const callId = useMemo(
    () =>
      jump?.sessionId === sessionId
        ? entries.find(
            (entry) =>
              entry.id === jump.id && resultValue(entry.result) === jump.value,
          )?.callId
        : undefined,
    [entries, jump, sessionId],
  );
  if (jump && !callId) setJump(undefined);
  useLayoutEffect(() => {
    if (!callId || !reveal) return;
    let observer: ResizeObserver | undefined;
    reveal.request(callId, (target) => {
      const row = target.closest('[data-message-row-key]');
      if (!row) return;
      const calls = row.querySelectorAll<HTMLElement>(
        '[data-transcript-tool-call-id]',
      );
      const call = [...calls].find(
        (el) => el.dataset.transcriptToolCallId === callId,
      );
      if (!call) return;
      // Let the virtualizer measure the expanded group before scrolling into it.
      observer = new ResizeObserver(() => {
        observer?.disconnect();
        requestAnimationFrame(() => {
          if (reveal.getVersion() === version)
            call.scrollIntoView({ block: 'start' });
        });
      });
      observer.observe(call);
    });
    const version = reveal.getVersion();
    return () => {
      observer?.disconnect();
      if (reveal.getVersion() === version) reveal.cancel(callId);
    };
  }, [callId, reveal, jump]);
  if (!entries.length) {
    if (view.sessionId !== sessionId || !view.history) {
      setView({ sessionId, history: true });
    }
    return null;
  }
  const m = shelfMessages[language];
  return (
    <details
      ref={disclosure}
      key={sessionId}
      data-web-shell-result-shelf=""
      className="max-h-[40dvh] min-h-0 scroll-pt-9 overflow-auto border-t border-border bg-background text-foreground"
    >
      <summary className="sticky top-0 z-10 cursor-pointer bg-background px-4 py-2 text-sm font-medium">
        {history ? m.history : m.title} · {entries.length}
      </summary>
      <div className="px-4 pb-2">
        <ResultShelf
          initialHistory
          sessionId={sessionId}
          entries={entries}
          onHistoryChange={(next) => setView({ sessionId, history: next })}
          onJump={(id) => {
            const target = entries.find((entry) => entry.id === id);
            if (
              !target ||
              !list.current?.scrollToMessage(target.messageId, target.callId)
            ) {
              requestToast('error', m.unavailable, disclosure.current);
              return;
            }
            setJump({ sessionId, id, value: resultValue(target.result) });
            if (disclosure.current) {
              disclosure.current.open = false;
              disclosure.current
                .querySelector('summary')
                ?.focus({ preventScroll: true });
            }
          }}
        />
      </div>
    </details>
  );
}
