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

function secretShaped(value: string) {
  return /[^A-Za-z]|[A-Z].*[A-Z]/.test(value);
}

function sanitize(value: string, proxyOrigin: string) {
  return value
    .replaceAll(proxyOrigin, '[preview]')
    .replace(/(https?:\/\/)[^\s/]*@/gi, '$1[redacted]@')
    .replace(/((?:https?:\/\/|\/)[^\s?#]*)[?#][^\s]*/gi, '$1[redacted]')
    .replace(/[?#][^\s]*=[^\s]*/g, '[redacted]')
    .replace(
      /(["']?(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|session[_-]?id)["']?[ \t]*[:=][ \t]*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
      '$1[redacted]',
    )
    .replace(/\b(?:cookie|authorization)[ \t]*[:=][^\r\n]*/gi, '[redacted]')
    .replace(
      /(\b(?:password|passwd|secret|token|api[_-]?key|session[_-]?id)["']?[ \t]*([:=])[ \t]*)([^\s,;}]+)/gi,
      (
        match,
        prefix: string,
        separator: string,
        raw: string,
        offset: number,
        input: string,
      ) => {
        const candidate = raw.replace(/^["']|["']$/g, '');
        if (candidate === '[redacted]') return match;
        const lineStart = input.lastIndexOf('\n', offset - 1) + 1;
        const before = input.slice(lineStart, offset);
        const after = input.slice(offset + match.length);
        const newline = after.indexOf('\n');
        const tail = newline < 0 ? after : after.slice(0, newline);
        const followedByWord = /^\s+[A-Za-z]/.test(tail);
        const precededByWord = /[A-Za-z0-9_]\s+$/.test(before);
        return raw.startsWith('"') ||
          raw.startsWith("'") ||
          separator === '=' ||
          secretShaped(candidate) ||
          (!followedByWord && !precededByWord)
          ? `${prefix}[redacted]`
          : match;
      },
    )
    .replace(
      /\b([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])\s+(\S+)/g,
      (match, scheme: string, raw: string, offset: number, input: string) => {
        const after = input.slice(offset + match.length);
        const newline = after.indexOf('\n');
        const tail = newline < 0 ? after : after.slice(0, newline);
        return /^bearer$/i.test(scheme) ||
          secretShaped(raw) ||
          !/^\s+\S/.test(tail)
          ? '[redacted]'
          : match;
      },
    )
    .replace(/\b(?:sk-|ghp_|github_pat_|eyJ)[\w.-]{8,}/gi, '[redacted]')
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
  let summary = event.message;
  if (stack && header) {
    const marker = header + '\n';
    const body = stack.slice(marker.length);
    for (
      let inline = summary.indexOf(marker);
      inline >= 0;
      inline = summary.indexOf(marker, inline + 1)
    ) {
      const afterHeader = summary.slice(inline + marker.length);
      let suffix: string | undefined;
      if (body && afterHeader.startsWith(body)) {
        suffix = afterHeader.slice(body.length);
      } else {
        const withoutClip = afterHeader.endsWith('…')
          ? afterHeader.slice(0, -1)
          : afterHeader;
        if (body.startsWith(withoutClip)) suffix = '';
      }
      if (suffix !== undefined) {
        summary = summary.slice(0, inline + header.length) + suffix;
        break;
      }
    }
  }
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
