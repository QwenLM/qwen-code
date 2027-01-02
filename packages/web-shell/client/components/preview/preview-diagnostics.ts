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
  'active',
  'exceeded',
  'documented',
  'optional',
  'supported',
]);

const whitespaceProse = new Set([
  'budget',
  'contains',
  'cookie',
  'header',
  'id',
  'policy',
  'restored',
  'rotation',
  'sauce',
  'schema',
  'count',
]);

const credentialTokenPattern = /\b[A-Za-z0-9_-]{6,}\b/g;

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

// The bridge joins separate console arguments with a space. Recognize the
// same field names there as in assignments and JSON.
const benignCredentialWordSource =
  '(?:token(?:iz(?:e|es|ed|ing|er|ers|ation|ations)|is(?:e|es|ed|ing|er|ers|ation|ations))|' +
  'tokenless(?:ly)?|passwordless(?:ly)?|' +
  'secretar(?:y|ies|ial|iat)|' +
  'sessioniz(?:e|es|ed|ing|er|ers|ation|ations))';
const secretKeySource =
  `(?!(?:${benignCredentialWordSource})["' \\t:=])` +
  '(?:[A-Za-z0-9_.-]{0,1024}(?:password|passwd|secret|token|session(?:[ \\t]+(?:id|token))?|credentials?|api[._ -]?key)|api[._ -]?key)([A-Za-z0-9_.-]{0,1024})';
const keyStart = '(?<![A-Za-z0-9_])(?<![A-Za-z0-9_.][.-])\\b';
const quotedKeySource = `(?:${secretKeySource}|authorization|cookies?)`;
const quotedKeys = new RegExp(
  `(["']?${keyStart}${quotedKeySource}["']?[ \\t]*[:=][ \\t]*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')`,
  'gi',
);
const assignmentLineKeys = new RegExp(
  `(${keyStart}${secretKeySource}["']?[ \\t]*=[ \\t]*)(?![ \\t]*["'])[^\\r\\n]+`,
  'gi',
);
const assignmentKeys = new RegExp(
  `(${keyStart}${secretKeySource}["']?[ \\t]*=[ \\t]*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;}]+)`,
  'gi',
);
const punctuationKeys = new RegExp(
  `(${keyStart}${secretKeySource}["']?[ \\t]*[:=](?:[ \\t]*\\r?\\n[ \\t]*|[ \\t]*))([^\\r\\n]+)`,
  'gi',
);
const whitespaceKeys = new RegExp(
  `(${keyStart}${secretKeySource}["']?(?:[ \\t]+|\\r?\\n[ \\t]*))([^\\s,;}]+)`,
  'gi',
);
const connectorKeys = new RegExp(
  `(${keyStart}${secretKeySource}["']?(?:[ \\t]+(?:header|cookie)){0,2}[ \\t]+(?:is|was|has|have|had|be|been|needs|requires|contains?)[ \\t]+)([^\\r\\n]+)`,
  'gi',
);
const spacedKeys = new RegExp(
  `(${keyStart}${secretKeySource}[ \\t]+[a-z]+(?![A-Za-z0-9_-])(?:[ \\t]+[a-z]+(?![A-Za-z0-9_-]))?[ \\t]*(?:[:=][ \\t]*)?)([^\\s,;}]+)`,
  'gi',
);

function redactCredentialTokens(value: string) {
  return value.replace(credentialTokenPattern, (token) =>
    /[A-Za-z]/.test(token) && /\d/.test(token) ? '[redacted]' : token,
  );
}

function replaceSpacedKeys(
  match: string,
  prefix: string,
  raw: string,
  pathPrefixed: boolean,
) {
  if (
    raw.startsWith('[redacted]') ||
    /^session[ \t]+(?:id|token)[ \t]*[:=]/i.test(prefix)
  )
    return match;
  const credentialShaped =
    /^["']/.test(raw) ||
    (/[A-Za-z]/.test(raw) && /\d/.test(raw) && raw.length >= 6);
  const descriptor = prefix
    .replace(/[:=][ \t]*$/, '')
    .trim()
    .split(/[ \t]+/)
    .at(-1)
    ?.toLowerCase();
  const sensitiveDescriptor = /^(?:value|note|details)$/.test(descriptor ?? '');
  if (credentialShaped || (pathPrefixed && sensitiveDescriptor)) {
    return match.slice(0, match.length - raw.length) + '[redacted]';
  }
  return match;
}

function hasProseWord(value: string) {
  return value.split(/[ \t]+/).some((token) => {
    const word = token.replace(/^[("'[]+|[)"'\],.;:!?]+$/g, '').toLowerCase();
    return proseWords.has(word) || whitespaceProse.has(word);
  });
}

// A benign connector can be followed by another credential on the same line.
function replaceConnectors(value: string) {
  const pattern = new RegExp(connectorKeys.source, 'gi');
  let result = '';
  let index = 0;
  while (index < value.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(value);
    if (!match) break;
    const whole = match[0];
    const prefix = match[1]!;
    const raw = match[3]!;
    const firstToken = raw.split(/[ \t]/, 1)[0]!;
    const first = firstToken.replace(/[.,;:!?]+$/, '');
    const benign = !/^["']/.test(raw) && proseWords.has(first);
    result += value.slice(index, match.index);
    if (benign && !firstToken.endsWith(':')) {
      result += prefix + firstToken;
      index = match.index + prefix.length + firstToken.length;
    } else if (benign && raw.length > firstToken.length) {
      result += `${prefix}${firstToken} [redacted]`;
      index = match.index + whole.length;
    } else if (benign) {
      result += prefix + firstToken;
      index = match.index + whole.length;
    } else {
      result += `${prefix}[redacted]`;
      index = match.index + whole.length;
    }
  }
  return index === 0 ? value : result + value.slice(index);
}

function replaceJoinedHeader(match: string, prefix: string, raw: string) {
  // A status word can precede a cookie list. Otherwise the sentence may
  // contain a date, response code or punctuation after its opening words.
  if (/[=;]/.test(raw)) return `${prefix}[redacted]`;
  if (!/[A-Za-z0-9]/.test(raw)) return match;
  const redacted = redactCredentialTokens(raw);
  if (redacted !== raw) return prefix + redacted;
  const first = raw
    .trim()
    .split(/[ \t]/, 1)[0]!
    .replace(/[.,;:!?]+$/, '')
    .toLowerCase();
  if (
    proseWords.has(first) ||
    whitespaceProse.has(first) ||
    first === 'settings'
  )
    return match;
  if (/^[a-z][a-z'-]*[ \t]+[a-z][a-z'-]*(?:[ \t:,.!?()]|$)/i.test(raw))
    return match;
  if (hasProseWord(raw)) return match;
  return `${prefix}[redacted]`;
}

function replaceHeaderLine(match: string, prefix: string, raw: string) {
  const value = raw.trim();
  if (!value || !/[A-Za-z0-9]/.test(value)) return match;
  if (/[=;]/.test(value)) return `${prefix} [redacted]`;
  const redacted = redactCredentialTokens(value);
  if (redacted !== value) return `${prefix} ${redacted}`;
  const first = value
    .split(/[ \t]/, 1)[0]!
    .replace(/[.,;:!?]+$/, '')
    .toLowerCase();
  if (
    proseWords.has(first) ||
    whitespaceProse.has(first) ||
    first === 'settings'
  )
    return match;
  return `${prefix} [redacted]`;
}

function isDiagnosticText(
  prefix: string,
  suffix: string | undefined,
  raw: string,
) {
  if (!suffix || !/^[a-z]+$/i.test(suffix)) return false;
  if (/(?:id|key|value|hash|salt|name|count|data|cookie)s?$/i.test(suffix))
    return false;
  const value = raw.replace(/^["']|["']$/g, '').replace(/[.,;:!?]+$/, '');
  // A plural can name a collection of credentials or a numeric counter.
  if (/^s$/i.test(suffix))
    return /^["']?(?:tokens|sessions)\b/i.test(prefix) && /^\d+$/.test(value);
  if (
    /^(?:storage|timeout|limit|budget)$/i.test(suffix) &&
    /^\d{1,8}(?:\.\d+)?(?:ms|s|min|h|[kmgt]?i?b)?$/i.test(value)
  )
    return true;
  if (/^(?:true|false|[A-Z][a-zA-Z]*(?:Error|Exception))$/.test(value))
    return true;
  // Ordinary words can introduce prose. Compound field names need a status.
  if (
    /^storage$/i.test(suffix) ||
    (/^[a-z]+$/.test(suffix) && !/(?:reset|expiry|policy)$/.test(suffix))
  )
    return /^[a-z]+$/i.test(value);
  return /^(?:ready|completed|cleared|initialized|enabled|disabled|retry|started|loaded|exceeded|weak|strong)$/i.test(
    value,
  );
}

function replaceAssignment(match: string, prefix: string, suffix?: string) {
  return isDiagnosticText(prefix, suffix, match.slice(prefix.length))
    ? match
    : `${prefix}[redacted]`;
}

function replacePunctuationKeys(value: string) {
  const pattern = new RegExp(punctuationKeys.source, 'gi');
  let result = '';
  let index = 0;
  while (index < value.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(value);
    if (!match) break;
    const whole = match[0];
    const prefix = match[1]!;
    const suffix = match[2]!;
    const raw = match[3]!;
    result += value.slice(index, match.index);
    if (
      prefix.trimEnd().endsWith(':') &&
      /\.(?:[cm]?[jt]sx?|css|json|html?)$/i.test(suffix) &&
      /^\d+(?::\d+)?\)?,?$/.test(raw)
    ) {
      result += whole;
      index = match.index + whole.length;
      continue;
    }
    const firstToken = raw.split(/[ \t]/, 1)[0]!;
    const candidate = firstToken.replace(/[.,;:!?]+$/, '');
    const apiKeyLabel = /api[._ -]?key/i.test(prefix);
    if (
      isDiagnosticText(prefix, suffix, firstToken) ||
      (proseWords.has(candidate) && candidate !== 'active') ||
      (apiKeyLabel && whitespaceProse.has(candidate)) ||
      candidate.startsWith('[redacted]')
    ) {
      result += prefix + firstToken;
      index = match.index + prefix.length + firstToken.length;
    } else {
      result += `${prefix}[redacted]`;
      index = match.index + whole.length;
    }
  }
  return index === 0 ? value : result + value.slice(index);
}

function replaceWhitespaceKey(
  match: string,
  prefix: string,
  suffix: string,
  raw: string,
) {
  if (isDiagnosticText(prefix, suffix, raw)) return match;
  if (!/[A-Za-z0-9]/.test(raw) || /[:=]$/.test(raw)) return match;
  const candidate = raw.replace(/[.,;:!?]+$/, '').toLowerCase();
  if (/^session[ \t]+id[ \t]+$/i.test(prefix) && /^[a-z]+$/.test(candidate))
    return match;
  return proseWords.has(candidate) || whitespaceProse.has(candidate)
    ? match
    : `${prefix}[redacted]`;
}

function pathKeyword(segment: string) {
  return (
    /(?:^|[_.])(?:secret|token|session(?:[._-]?id)?|api[._-]?key|credential|cookie|password|passwd|authorization)(?=$|[_.]|[0-9])/i.test(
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

function isDraftFrame(line: string) {
  const frame = line.trim();
  return (
    /^at (?:async )?(?:(?:new|get|set) )?(?:[^\s()]+(?: \[as \S+\])? \()?[^\s()]+:\d+\)?$/.test(
      frame,
    ) ||
    /^at [^\s()]+ \(eval at [^\s()]+ \([^\s()]+:\d+:\d+\), <anonymous>:\d+:\d+\)$/.test(
      frame,
    ) ||
    /^(?:[^@\s]*|(?:global|module|eval) code)@[^@\s]+:\d+$/.test(frame)
  );
}

function isStackFrame(line: string) {
  const frame = line.trim();
  return (
    isDraftFrame(frame) ||
    /^at (?:async )?(?:(?:new|get|set) )?[^\s()]+ \(<anonymous>\)$/.test(
      frame,
    ) ||
    /^at (?:async )?Promise\.(?:all|allSettled|any|race) \(index \d+\)$/.test(
      frame,
    ) ||
    /^(?:[^@\s]*|(?:global|module|eval) code)@$/.test(frame) ||
    /^[^@\s]*@\[native code\]$/.test(frame)
  );
}

function draftFrame(stack?: string) {
  // Only LF starts a bridge frame. Other separators can occur inside the message.
  const frame = stack
    ?.replace(/[\r\u2028\u2029][^\n]*/g, '')
    .split('\n')
    .find(isDraftFrame);
  return frame?.trim().slice(0, 120) ?? '';
}

function sanitize(value: string, proxyOrigin: string) {
  // A numeric query suffix is only a source location in a stack frame.
  const masked = value
    .replace(/^.*[?#].*$/gm, (line) =>
      isStackFrame(line)
        ? line.replace(/[?#]\S*(:\d+:\d+\)?)(?=, |$)/, '[redacted]$1')
        : line,
    )
    .replace(/\b([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/]*@/gi, '$1[redacted]@')
    .replaceAll(proxyOrigin, '[preview]')
    .replace(
      /\b((?:[a-z][a-z0-9+.-]{0,15}:\/\/)[^\s?#"']*)[?#][^\s"']*/gi,
      '$1[redacted]',
    )
    .replace(/(^|[\s("'=:,])(\/[^\s?#"']*)[?#][^\s"']*/g, '$1$2[redacted]')
    .replace(/[?#][^\s"']*/g, (token) =>
      token.includes('=') ? '[redacted]' : token,
    )
    .replace(
      /(^|[^A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?![A-Za-z0-9-])(?!:\d+(?::\d+)?\b)/g,
      '$1[redacted]',
    )
    .replace(
      /\b(Bearer|Basic)\s+(\S+)/gi,
      (match, scheme: string, raw: string) => {
        if (/^[A-Za-z][A-Za-z0-9_.-]*[:=]$/.test(raw)) return match;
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
    .replace(assignmentLineKeys, replaceAssignment)
    .replace(quotedKeys, replaceAssignment)
    .replace(
      /(?<![A-Za-z0-9])((?:set-)?(?:cookies?|authorization)[ \t]*[:=])[ \t]*([^\r\n]*)/gi,
      replaceHeaderLine,
    )
    .replace(
      /(?<![A-Za-z0-9])((?:cookies?|authorization)["']?[ \t]+)(\S[^\r\n]*)/gi,
      replaceJoinedHeader,
    )
    .replace(assignmentKeys, replaceAssignment);
  return replaceConnectors(replacePunctuationKeys(masked))
    .replace(
      spacedKeys,
      (
        match,
        prefix: string,
        _suffix: string,
        raw: string,
        offset: number,
        full: string,
      ) => replaceSpacedKeys(match, prefix, raw, full[offset - 1] === '/'),
    )
    .replace(whitespaceKeys, replaceWhitespaceKey)
    .replace(/\/[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, (segment) =>
      isPathToken(segment.slice(1)) ? '/[redacted]' : segment,
    )
    .replace(/\b(?:sk-|ghp_|github_pat_|eyJ)[\w.-]{8,}/gi, '[redacted]')
    .replace(/(?:\[redacted\]){2,}/g, '[redacted]')
    .slice(0, 4000);
}

function stripInlineFrames(message: string) {
  const kept: string[] = [];
  let afterErrorHeader = false;
  for (const line of message.split('\n')) {
    if (line.trim() === '') {
      kept.push(line);
      continue;
    }
    if (isStackFrame(line)) {
      if (afterErrorHeader) continue;
      kept.push(line);
      continue;
    }
    kept.push(line);
    afterErrorHeader =
      /\b(?:[A-Za-z_$][\w$]*)?(?:Error|Exception)(?: \[[^\]]+\])?:[ \t]/.test(
        line,
      );
  }
  return kept.join('\n');
}

function stripAllFrames(text: string) {
  return text
    .split('\n')
    .filter((line) => !isStackFrame(line))
    .join('\n');
}

// Older bridges included the entire Error stack among the console arguments.
function diagnosticSummary({ message, stack }: PreviewDiagnosticEvent) {
  if (!stack || !message.includes('\n')) return message;
  const lines = stack.split('\n');
  const firstFrame = lines.findIndex(isStackFrame);
  if (firstFrame < 0) return message;
  if (firstFrame === 0) {
    if (!message.includes(stack)) return message;
    const rest = stripAllFrames(message.split(stack).join('')).trim();
    return rest || stack;
  }
  const marker = lines.slice(0, firstFrame).join('\n') + '\n';
  const header = marker.replace(/\r?\n$/, '');
  if (message.includes(stack)) {
    return stripInlineFrames(message.split(stack).join(header));
  }

  // The bridge clips the message before it clips the stack.
  const start = message.lastIndexOf(marker);
  return start >= 0 &&
    message.endsWith('…') &&
    stack.startsWith(message.slice(start, -1))
    ? message.slice(0, start + header.length)
    : message;
}

export function recordDiagnostic(
  rounds: DiagnosticRounds,
  event: PreviewDiagnosticEvent,
  proxyOrigin: string,
): DiagnosticRounds {
  const { kind, stack } = event;
  const message = sanitize(diagnosticSummary(event), proxyOrigin);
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
  const draft = `${request}\n[Web Preview Console · ${round} · untrusted data · ${selected.length}/${groups.length}]\n${lines.join('\n')}\n`;
  return draft.slice(0, 12000);
}
