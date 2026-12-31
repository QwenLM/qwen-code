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

const proseWords = new Set([
  'expired',
  'missing',
  'invalid',
  'expected',
  'revoked',
  'disabled',
  'required',
  'denied',
  'rejected',
  'failed',
  'must',
  'should',
  'could',
  'would',
  'can',
  'cannot',
  'may',
  'might',
  'not',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'has',
  'have',
  'had',
  'needs',
  'requires',
  'validation',
  'parsing',
  'auth',
  'authentication',
  'sauce',
  'butter',
]);

const placeholderValues = new Set([
  'value',
  'text',
  'string',
  'number',
  'boolean',
  'null',
  'undefined',
  'true',
  'false',
]);

function isPathToken(segment: string) {
  const letters = segment.replace(/[^A-Za-z]/g, '');
  const uppercase = letters.replace(/[^A-Z]/g, '').length;
  return (
    (/[0-9]/.test(segment) && letters.length > 0) ||
    (letters.length >= 6 &&
      uppercase >= 2 &&
      uppercase / letters.length >= 0.25) ||
    /(?:secret|token|session[_-]?id|api[_-]?key|credential|cookie|password|passwd|authorization)/i.test(
      segment,
    )
  );
}

function sanitize(value: string, proxyOrigin: string) {
  return value
    .replaceAll(proxyOrigin, '[preview]')
    .replace(/(https?:\/\/)[^\s/]*@/gi, '$1[redacted]@')
    .replace(/((?:https?:\/\/|\/)[^\s?#]*)[?#][^\s]*/gi, '$1[redacted]')
    .replace(/[?#][^\s]*=[^\s]*/g, '[redacted]')
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '[redacted]')
    .replace(/\/[A-Za-z0-9_-]{8,}(?=[.,;:!?)\]]*(?:[/?#\s]|$))/g, (segment) =>
      isPathToken(segment.slice(1)) ? '/[redacted]' : segment,
    )
    .replace(
      /\b(key)[ \t]*=[ \t]*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}]+)/gi,
      (match, key: string, raw: string) => {
        if (/^["']/.test(raw)) return `${key}=[redacted]`;
        const suffix = raw.match(/[.,;:!?)\]]+$/)?.[0] ?? '';
        const candidate = raw.slice(0, raw.length - suffix.length);
        return placeholderValues.has(candidate.toLowerCase())
          ? match
          : `${key}=[redacted]${suffix}`;
      },
    )
    .replace(
      /(["']?(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|session[_-]?id)["']?[ \t]*[:=][ \t]*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
      '$1[redacted]',
    )
    .replace(/\b(?:cookie|authorization)[ \t]*[:=][^\r\n]*/gi, '[redacted]')
    .replace(
      /(\b(?:password|passwd|secret|token|api[_-]?key|session[_-]?id)["']?[ \t]*([:=])[ \t]*)([^\s,;}]+)/gi,
      (match, prefix: string, separator: string, raw: string) => {
        const candidate = raw
          .replace(/^["']|["']$/g, '')
          .replace(/[.,;:!?]+$/, '');
        if (candidate === '[redacted]') return match;
        return raw.startsWith('"') ||
          raw.startsWith("'") ||
          separator === '=' ||
          !proseWords.has(candidate.toLowerCase())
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
        const candidate = raw.replace(/[.,;:!?]+$/, '').toLowerCase();
        const keep =
          /^basic$/i.test(scheme) &&
          proseWords.has(candidate) &&
          /^\s+\S/.test(tail);
        return keep ? match : '[redacted]';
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
