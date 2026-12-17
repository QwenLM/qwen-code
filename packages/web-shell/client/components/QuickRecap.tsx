import { BookOpenTextIcon } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import type { ACPToolCall, AssistantMessage, Message } from '../adapters/types';
import { ORDINARY_RECAP_SOURCES } from '../constants/sessions';
import { useI18n } from '../i18n';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';

interface QuickRecapProps {
  className: string;
  subscribe: (listener: () => void) => () => void;
  getMessages: () => readonly Message[];
  running: boolean;
  stopped: boolean;
  approval: boolean;
  question: boolean;
  replyOnReturn?: string;
}

const EXCERPT_CHARS = 280;
// Two UTF-16 units per astral code point, plus one more to detect truncation.
const EXCERPT_SCAN_UNITS = EXCERPT_CHARS * 2 + 2;

function excerpt(text: string) {
  const clean = text.trim();
  const chars = Array.from(clean.slice(0, EXCERPT_SCAN_UNITS));
  return chars.length <= EXCERPT_CHARS
    ? clean
    : `${chars.slice(0, EXCERPT_CHARS).join('')}…`;
}

export function quickRecap(
  messages: readonly Message[],
  formatAttachments?: (count: number) => string,
) {
  let request: string | undefined;
  let reply: AssistantMessage | undefined;
  let tool: ACPToolCall | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row.backgroundTurn || row.localCommandId) continue;
    if (row.role === 'tool_group' && !tool) {
      for (let j = row.tools.length - 1; j >= 0 && !tool; j--) {
        if (!row.tools[j].parentToolCallId) tool = row.tools[j];
      }
    }
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const localMention =
      row.role === 'user' &&
      row.agentMessage?.kind === 'agent_mention' &&
      !row.agentMessage.sentTo &&
      !row.agentMessage.remoteTarget &&
      !row.author;
    if (
      row.source &&
      !ORDINARY_RECAP_SOURCES.has(row.source) &&
      !(localMention && row.source === 'agent_mention')
    ) {
      continue;
    }
    if (row.author) continue;
    if (row.agentMessage && !localMention) continue;
    if (row.role === 'user') {
      const text = excerpt(row.content);
      if (text) {
        request = text;
      } else {
        const attachments =
          (row.images?.length ?? 0) + (row.files?.length ?? 0);
        if (!attachments) continue;
        request = formatAttachments?.(attachments) ?? '';
      }
      break;
    }
    if (!row.content.trim()) continue;
    if (!row.isStreaming && !row.parentToolCallId) {
      reply ??= row;
    }
  }
  return { request, reply, tool };
}

function RecapBody(props: QuickRecapProps) {
  const { t } = useI18n();
  const messages = useSyncExternalStore(props.subscribe, props.getMessages);
  const { request, reply, tool } = quickRecap(messages, (count) =>
    t('composerMobile.attachments', { count }),
  );
  const away =
    props.replyOnReturn &&
    reply?.sourceRecordIds?.length === 1 &&
    reply.sourceRecordIds[0] === props.replyOnReturn;
  const toolStates = {
    completed: 'turnCalls.completed',
    failed: 'tasks.failed',
    pending: 'turnCalls.pending',
    in_progress: 'turnCalls.running',
  } as const;
  const state = props.stopped
    ? t('agentMessage.step.stopped')
    : props.question
      ? t('capacityChoice.waiting')
      : props.approval
        ? t('sidebar.waitingForApproval')
        : props.running
          ? t('sidebar.running')
          : t('daemon.connection.status.idle');
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{t('quickRecap.title')}</strong>
        <span className="rounded-md bg-muted px-2 py-1 text-xs">{state}</span>
      </div>
      {request && (
        <div>
          <div className="text-xs text-muted-foreground">
            {t('quickRecap.request')}
          </div>
          <p dir="auto" className="line-clamp-3">
            {request}
          </p>
        </div>
      )}
      {reply && (
        <div>
          <div className="text-xs text-muted-foreground">
            {away ? t('quickRecap.away') : t('quickRecap.reply')}
          </div>
          <p dir="auto" className="line-clamp-3">
            {excerpt(reply.content)}
          </p>
        </div>
      )}
      {tool && (
        <div className="border-t pt-2">
          <div className="text-xs text-muted-foreground">
            {t('quickRecap.recent')}
          </div>
          <bdi>{excerpt(tool.toolName)}</bdi> ·{' '}
          {tool.wasCancelled
            ? t('turnCalls.cancelled')
            : t(toolStates[tool.status] ?? 'turnCalls.unknown')}
        </div>
      )}
    </>
  );
}

export function QuickRecap(props: QuickRecapProps) {
  const { t } = useI18n();
  const label = t('quickRecap.title');
  return (
    <Popover>
      <PopoverTrigger
        className={`${props.className} pointer-coarse:min-w-11`}
        aria-label={label}
        title={label}
      >
        <BookOpenTextIcon aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        align="end"
        collisionPadding={12}
        className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere]"
      >
        <RecapBody {...props} />
      </PopoverContent>
    </Popover>
  );
}
