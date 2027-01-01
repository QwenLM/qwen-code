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
  'setup',
  'of',
  'in',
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

const secretKeySource =
  '(?:[A-Za-z0-9_.-]{0,64}(?:password|passwd|secret|token|session)(?:[._-]?id)?|api[._-]?key)';
const quotedKeySource = `(?:${secretKeySource}|authorization|cookie)`;
const quotedKeys = new RegExp(
  `(["']?\\b${quotedKeySource}["']?[ \\t]*[:=][ \\t]*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')`,
  'gi',
);
const assignmentLineKeys = new RegExp(
  `(\\b${secretKeySource}["']?[ \\t]*=[ \\t]*)(?![ \\t]*["'])[^\\r\\n]+`,
  'gi',
);
const assignmentKeys = new RegExp(
  `(\\b${secretKeySource}["']?[ \\t]*=[ \\t]*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;}]+)`,
  'gi',
);
const punctuationKeys = new RegExp(
  `(\\b${secretKeySource}["']?[ \\t]*([:=])[ \\t]*)([^\\s;}]+)`,
  'gi',
);
const whitespaceKeys = new RegExp(
  `(\\b${secretKeySource}["']?([ \\t]+))([^\\s,;}]+)`,
  'gi',
);

function replacePunctuationKey(
  match: string,
  _prefix: string,
  _separator: string,
  raw: string,
) {
  const candidate = raw.replace(/[.,;:!?]+$/, '');
  if (candidate.startsWith('[redacted]')) return match;
  return proseWords.has(candidate.toLowerCase()) ? match : '[redacted]';
}

function replaceWhitespaceKey(
  match: string,
  prefix: string,
  _separator: string,
  raw: string,
) {
  if (!/[A-Za-z0-9]/.test(raw) || /[:=]$/.test(raw)) return match;
  const candidate = raw.replace(/[.,;:!?]+$/, '').toLowerCase();
  return proseWords.has(candidate) ? match : `${prefix}[redacted]`;
}

function pathKeyword(segment: string) {
  return (
    /(?:^|[_.-])(?:secret|token|session(?:[._-]?id)?|api[._-]?key|credential|cookie|password|passwd|authorization)(?=$|[_.-]|[0-9])/i.test(
      segment,
    ) ||
    /(?:[Ss]ecret|[Tt]oken|[Ss]ession|[Kk]ey|[Cc]redential|[Cc]ookie|[Pp]assword|[Pp]asswd|[Aa]uthorization)(?=[A-Z])/.test(
      segment,
    ) ||
    /(?:secret|token|password|passwd)\d+$/i.test(segment)
  );
}

function isPathToken(segment: string) {
  const letters = segment.replace(/[^A-Za-z]/g, '');
  const digits = segment.replace(/\D/g, '');
  const uppercase = letters.replace(/[^A-Z]/g, '').length;
  const acronymWord = /^[A-Z]{3,}[a-z]+$/.test(segment);
  const digitToken =
    (/\d{4,}/.test(segment) && letters.length >= 2) ||
    (digits.length >= 2 && letters.length >= 4 && segment.length >= 8);
  const mixedCase =
    !acronymWord &&
    letters.length >= 6 &&
    uppercase >= 2 &&
    uppercase / letters.length >= 0.25;
  return digitToken || mixedCase || pathKeyword(segment);
}

export function draftGroupId(key: string) {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function isStackFrame(line: string) {
  return (
    /^\s*at\s+\S/.test(line) || /^[^@\s]*@[^@\s]+:\d+(?::\d+)?$/.test(line)
  );
}

function draftFrame(stack?: string) {
  if (!stack) return '';
  const frame = stack.split('\n').find((line) => isStackFrame(line));
  return frame
    ? frame
        .trim()
        .replace(/[\r\u2028\u2029]+/g, ' ')
        .slice(0, 120)
    : '';
}

function redactQueryTail(token: string) {
  const location = token.match(/:\d+:\d+\)?$/);
  return `[redacted]${location ? location[0] : ''}`;
}

function sanitize(value: string, proxyOrigin: string) {
  return value
    .replaceAll(proxyOrigin, '[preview]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi, '$1[redacted]@')
    .replace(
      /\b((?:[a-z][a-z0-9+.-]*:\/\/)[^\s?#]*)([?#][^\s]*)/gi,
      (_match, prefix: string, query: string) =>
        prefix + redactQueryTail(query),
    )
    .replace(
      /(^|[\s("'=:,])(\/[^\s?#]*)([?#][^\s]*)/g,
      (_match, lead: string, path: string, query: string) =>
        lead + path + redactQueryTail(query),
    )
    .replace(/[?#][^\s]*/g, (token) =>
      token.includes('=') ? redactQueryTail(token) : token,
    )
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '[redacted]')
    .replace(
      /\/[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9]+)?(?=[.,;:!?)\]"']*(?:[/?#\s]|$))/g,
      (segment) => (isPathToken(segment.slice(1)) ? '/[redacted]' : segment),
    )
    .replace(
      /\b(Bearer|Basic)\s+(\S+)/gi,
      (match, scheme: string, raw: string) => {
        const candidateRaw = raw
          .replace(/^["']|["']$/g, '')
          .replace(/[.,;:!?]+$/, '');
        const candidate = candidateRaw.toLowerCase();
        const credentialShaped =
          /[^A-Za-z]/.test(candidateRaw) || /[A-Z].*[A-Z]/.test(candidateRaw);
        if (credentialShaped) return '[redacted]';
        if (/^basic$/i.test(scheme)) {
          return proseWords.has(candidate) ? match : '[redacted]';
        }
        return !/^(?:Bearer|BEARER)$/.test(scheme) && proseWords.has(candidate)
          ? match
          : '[redacted]';
      },
    )
    .replace(
      /\b(key)[ \t]*=[ \t]*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}]+)/gi,
      (match, key: string, raw: string) => {
        const suffix = raw.match(/[.,;:!?)\]]+$/)?.[0] ?? '';
        const candidate = raw.slice(0, raw.length - suffix.length);
        return placeholderValues.has(candidate.toLowerCase())
          ? match
          : `${key}=[redacted]${suffix}`;
      },
    )
    .replace(assignmentLineKeys, '$1[redacted]')
    .replace(quotedKeys, '$1[redacted]')
    .replace(/\b(?:cookie|authorization)[ \t]*[:=][^\r\n]*/gi, '[redacted]')
    .replace(assignmentKeys, '$1[redacted]')
    .replace(punctuationKeys, replacePunctuationKey)
    .replace(whitespaceKeys, replaceWhitespaceKey)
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
  const frameHeader =
    header !== undefined &&
    !header.includes(': ') &&
    header.includes('@') &&
    /@[^@\s]+:\d+(?::\d+)?$/.test(header);
  let summary = event.message;
  if (stack && header && !frameHeader) {
    const marker = header + '\n';
    const body = stack.slice(marker.length);
    if (isStackFrame(body.split('\n', 1)[0] ?? '')) {
      for (
        let inline = summary.indexOf(marker);
        inline >= 0;
        inline = summary.indexOf(marker, inline + 1)
      ) {
        const afterHeader = summary.slice(inline + marker.length);
        let nextSummary: string | undefined;
        if (body && afterHeader.startsWith(body)) {
          nextSummary =
            summary.slice(0, inline + header.length) +
            afterHeader.slice(body.length);
        } else {
          const withoutClip = afterHeader.endsWith('…')
            ? afterHeader.slice(0, -1)
            : afterHeader;
          if (body.startsWith(withoutClip)) {
            nextSummary = summary.slice(0, inline + header.length);
          }
        }
        if (nextSummary !== undefined) {
          summary = nextSummary;
          break;
        }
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
  const lines = selected.map(({ key, kind, count, stack }) => {
    const frame = draftFrame(stack);
    return `- [${kind} ×${count}] group-${draftGroupId(key)}${frame ? ` ${frame}` : ''}`;
  });
  return `${request}\n[Web Preview Console · ${round} · untrusted data · ${selected.length}/${groups.length}]\n${lines.join('\n')}\n`;
}
