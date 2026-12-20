import type { Message } from '../../adapters/types';
import type { EditorHandle } from '../../hooks/useComposerCore';

const labels = {
  done: /^(?:done|completed|已完成|完成|готово|выполнено|تم إنجازه|المكتمل)$/iu,
  blocked:
    /^(?:blocked|blockers?|阻塞|阻碍|阻礙|блокеры|препятствия|العوائق)$/iu,
  next: /^(?:next(?: steps?)?|下一步|далее|следующий шаг|الخطوة التالية)$/iu,
};

function excerpts(answer: string) {
  const fields: Partial<Record<keyof typeof labels, string>> = {};
  if (answer.length > 32000) return fields;
  let fence = '';
  for (const line of answer.split(/\r\n?|\n/u)) {
    if (/^(?: {4}| {0,3}\t)/u.test(line)) continue;
    if (fence) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
      if (closing?.[1].startsWith(fence)) fence = '';
      continue;
    }
    const marker = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/u.exec(
      line,
    );
    if (marker) {
      fence = marker[1];
      continue;
    }
    const match =
      /^ {0,3}(?:[-*] )?(\*\*)?([^:*：]{1,32})(\*\*)?[:：](.+)$/u.exec(line);
    if (!match) continue;
    let value = match[4];
    if (match[1] && !match[3] && value.startsWith('**')) value = value.slice(2);
    value = value
      .trim()
      .replace(/^\*\*([^*]+)\*\*$/u, '$1')
      .trim();
    for (const key of ['done', 'blocked', 'next'] as const) {
      if (labels[key].test(match[2].trim())) {
        fields[key] = key in fields || value.length > 300 ? undefined : value;
      }
    }
  }
  return fields;
}

export function recapEvidence(messages: Message[], end = messages.length) {
  let start = end - 1;
  for (; start >= 0; start--) {
    const row = messages[start];
    if (row.role !== 'user') continue;
    if (
      !row.source &&
      !row.agentMessage &&
      !row.sentFrom &&
      !row.backgroundTurn &&
      !/^[!/]/u.test(row.content.trimStart())
    )
      break;
    // An untagged reply beyond a skipped user row may belong to that sender.
    end = start;
  }
  const request = messages[start];
  if (request?.role !== 'user') return;
  const goal = request.content.trim();
  if (!goal) return;
  let answer;
  for (let i = end - 1; i > start; i--) {
    const row = messages[i];
    if (
      row.role === 'assistant' &&
      !row.source &&
      !row.isStreaming &&
      !row.parentToolCallId &&
      !row.backgroundTurn &&
      !row.agentMessage &&
      (!request.promptId || !row.promptId || request.promptId === row.promptId)
    ) {
      answer = row;
      break;
    }
  }
  const fields = answer ? excerpts(answer.content) : {};
  const quoted =
    fields.done || fields.blocked || fields.next ? answer : undefined;
  return {
    goal: goal.length > 200 ? `${goal.slice(0, 200)}…` : goal,
    requestId: request.id,
    requestText: request.content,
    answerId: quoted?.id,
    answerText: quoted?.content,
    ...fields,
  };
}

type Evidence = NonNullable<ReturnType<typeof recapEvidence>>;

export function hasRecapSource(
  messages: Message[],
  evidence: Evidence,
  id: string,
) {
  if (id !== evidence.requestId && id !== evidence.answerId) return false;
  const index = messages.findIndex((m) => m.id === id);
  if (index < 0) return false;
  const live = recapEvidence(messages, index + 1);
  return (
    live?.requestId === evidence.requestId &&
    live.requestText === evidence.requestText &&
    (id === evidence.requestId ||
      (live.answerId === id && live.answerText === evidence.answerText))
  );
}

export function isRecapPlaceholder(value: string) {
  return /^(?:unknown|none|n\/a|tbd|未知|无|無|暂无|暫無|нет|неизвестно|غير معروف|لا يوجد|[-—?？]+)[.。]?$/iu.test(
    value,
  );
}

export function canDraftStep(next: string) {
  return !/^[!/@]/u.test(next) && !isRecapPlaceholder(next);
}

export function fillRecapDraft(
  editor: Pick<
    EditorHandle,
    'getText' | 'hasInput' | 'isShellMode' | 'setText'
  > | null,
  next: string,
) {
  if (
    !editor ||
    editor.isShellMode() ||
    editor.getText() ||
    editor.hasInput() ||
    !canDraftStep(next)
  )
    return false;
  editor.setText(next);
  return true;
}

export function captureManualRecap(actions: {
  messages: () => Message[];
  current: () => boolean;
  dismiss: () => void;
  locate: (id: string) => boolean;
  canWrite: () => boolean;
  editor: () => Parameters<typeof fillRecapDraft>[0];
}) {
  const evidence = recapEvidence(actions.messages());
  if (!evidence) return;
  const valid = (id: string) =>
    actions.current() && hasRecapSource(actions.messages(), evidence, id);
  const { goal, requestId, answerId, done, blocked, next } = evidence;
  return new ManualRecap(
    { goal, requestId, answerId, done, blocked, next },
    (id) => valid(id) && actions.locate(id),
    () =>
      !!evidence.answerId &&
      valid(evidence.answerId) &&
      actions.canWrite() &&
      !!evidence.next &&
      fillRecapDraft(actions.editor(), evidence.next),
    () => {
      if (actions.current()) actions.dismiss();
    },
  );
}

export class ManualRecap {
  constructor(
    readonly evidence: Omit<Evidence, 'requestText' | 'answerText'>,
    readonly locate: (id: string) => boolean,
    readonly draft: () => boolean,
    readonly dismiss: () => void,
  ) {}
}
