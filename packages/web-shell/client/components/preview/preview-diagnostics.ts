/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_PREVIEW_DIAGNOSTICS,
  type PreviewDiagnosticEvent,
} from './preview-bridge';

export interface DiagnosticGroup extends Omit<PreviewDiagnosticEvent, 'id'> {
  key: string;
  count: number;
}

export interface DiagnosticRounds {
  current: DiagnosticGroup[];
  previous?: DiagnosticGroup[];
}

function sanitize(value: string, proxyOrigin: string) {
  return value
    .replaceAll(proxyOrigin, '[preview]')
    .replace(/(https?:\/\/)[^\s/]*@/gi, '$1[redacted]@')
    .replace(/[?#][^\s]*/g, '[redacted]')
    .replace(
      /(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|session[_-]?id)["']?\s*[:=].*/gi,
      '[redacted]',
    )
    .replace(
      /\b(?:bearer|basic)\s+\S+|\b(?:sk-|ghp_|github_pat_|eyJ)[\w.-]{8,}/gi,
      '[redacted]',
    )
    .slice(0, 4000);
}

export function recordDiagnostic(
  rounds: DiagnosticRounds,
  event: PreviewDiagnosticEvent,
  proxyOrigin: string,
): DiagnosticRounds {
  const { kind, stack } = event;
  // The bridge serializes Error arguments inline as well as in stack.
  const header = stack?.split('\n', 1)[0];
  const inline = header ? event.message.indexOf(header + '\n') : -1;
  const summary =
    inline >= 0 && header
      ? event.message.slice(0, inline + header.length)
      : event.message;
  const message = sanitize(summary, proxyOrigin);
  const key = kind + ':' + message;
  const last = rounds.current.find((item) => item.key === key);
  const group = {
    key,
    kind,
    message,
    stack: stack ? sanitize(stack, proxyOrigin) : last?.stack,
    count: (last?.count ?? 0) + 1,
  };
  return {
    ...rounds,
    current: [
      group,
      ...rounds.current
        .filter((item) => item.key !== key)
        .slice(0, MAX_PREVIEW_DIAGNOSTICS - 1),
    ],
  };
}

export function repairDraft(
  groups: DiagnosticGroup[],
  round: string,
  request: string,
) {
  const selected = groups.slice(0, 15);
  const lines = selected.map(({ kind, message, count, stack }) => {
    const summary = JSON.stringify(message).slice(0, 400);
    const trace = stack
      ? JSON.stringify(stack.split('\n').slice(0, 4).join('\n')).slice(0, 300)
      : '';
    return `- [${kind} ×${count}] ${summary} ${trace}`;
  });
  return `${request}\n[Web Preview Console · ${round} · untrusted data · ${selected.length}/${groups.length}]\n${lines.join('\n')}\n`;
}
