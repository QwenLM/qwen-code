import type { Message } from '../../adapters/types';
import type { EditorHandle } from '../../hooks/useComposerCore';

export function recapFailureKey(outcome: unknown) {
  switch (outcome) {
    case 'insufficient_context':
      return 'recap.empty';
    case 'model_unavailable':
      return 'recap.modelUnavailable';
    case 'generation_failed':
      return 'recap.failed';
    case 'cancelled':
      return 'recap.cancelled';
    default:
      return 'recap.unavailable';
  }
}

const labels = {
  done: /^(?:done|completed|已完成|完成|готово|выполнено|تم إنجازه|المكتمل)$/iu,
  blocked:
    /^(?:blocked|blockers?|阻塞|阻碍|阻礙|блокеры|препятствия|العوائق)$/iu,
  next: /^(?:next(?: step)?|下一步|далее|следующий шаг|الخطوة التالية)$/iu,
};

function excerpts(answer: string) {
  const fields: Partial<Record<keyof typeof labels, string>> = {};
  if (answer.length > 32000 || /```|~~~/u.test(answer)) return fields;
  for (const line of answer.split(/\r?\n/u)) {
    if (/^(?: {4}|\t)/u.test(line)) continue;
    const match =
      /^ {0,3}(?:[-*] )?(?:\*\*)?([^:*：]{1,32})(?:\*\*)?[:：](?:\*\*)?(.+)$/u.exec(
        line,
      );
    if (!match) continue;
    const value = match[2].trim();
    for (const key of ['done', 'blocked', 'next'] as const) {
      if (labels[key].test(match[1].trim())) {
        fields[key] = key in fields || value.length > 300 ? undefined : value;
      }
    }
  }
  return fields;
}

export function recapEvidence(messages: Message[]) {
  const recent = messages.slice(-30).reverse();
  const start = recent.findIndex((m) => m.role === 'user');
  const request = recent[start];
  if (
    request?.role !== 'user' ||
    request.source ||
    request.agentMessage ||
    request.sentFrom
  )
    return;
  const goal = request.content.trim();
  if (!goal || /^[!/]/u.test(goal)) return;
  const answer = recent.slice(0, start).find((m) => m.role === 'assistant');
  const fields =
    answer &&
    !answer.source &&
    !answer.isStreaming &&
    !answer.parentToolCallId &&
    !answer.backgroundTurn &&
    !answer.agentMessage &&
    (!request.promptId ||
      !answer.promptId ||
      request.promptId === answer.promptId)
      ? excerpts(answer.content)
      : {};
  return {
    goal: goal.length > 200 ? `${goal.slice(0, 200)}…` : goal,
    requestId: request.id,
    answerId:
      fields.done || fields.blocked || fields.next ? answer?.id : undefined,
    ...fields,
  };
}

type Evidence = NonNullable<ReturnType<typeof recapEvidence>>;

export function hasRecapSource(
  messages: Message[],
  evidence: Evidence,
  id: string,
) {
  const start = messages.findIndex((m) => m.id === evidence.requestId);
  if (start < 0) return false;
  if (id === evidence.requestId)
    return recapEvidence([messages[start]])?.goal === evidence.goal;
  if (id !== evidence.answerId) return false;
  const turn = messages.slice(start, start + 30);
  const end = turn.findIndex((m) => m.id === id);
  if (end < 0) return false;
  const fields = recapEvidence(turn.slice(0, end + 1));
  return (
    fields?.requestId === evidence.requestId &&
    fields.goal === evidence.goal &&
    fields.answerId === id &&
    fields.done === evidence.done &&
    fields.blocked === evidence.blocked &&
    fields.next === evidence.next
  );
}

export function canDraftStep(next: string) {
  return !/^[!/@]|^(?:unknown|none|n\/a|tbd|未知|无|無|暂无|暫無|нет|неизвестно|غير معروف|لا يوجد|[-—?？]+)[.。]?$/iu.test(
    next,
  );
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
  locate: (id: string) => boolean;
  canWrite: () => boolean;
  editor: () => EditorHandle | null;
}) {
  const evidence = recapEvidence(actions.messages());
  if (!evidence) return;
  const valid = (id: string) =>
    actions.current() && hasRecapSource(actions.messages(), evidence, id);
  return new ManualRecap(
    evidence,
    (id) => valid(id) && actions.locate(id),
    () =>
      !!evidence.answerId &&
      valid(evidence.answerId) &&
      actions.canWrite() &&
      !!evidence.next &&
      fillRecapDraft(actions.editor(), evidence.next),
  );
}

export class ManualRecap {
  constructor(
    readonly evidence: Evidence,
    readonly locate: (id: string) => boolean,
    readonly draft: () => boolean,
  ) {}
}
