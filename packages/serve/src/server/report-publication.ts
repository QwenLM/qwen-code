/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { scanForSecrets } from '@qwen-code/qwen-code-core/memory/secret-scanner.js';
import {
  renderReportHtml,
  ReportValidationError,
  type ReportBlock,
  type ReportDocumentV1,
} from '@qwen-code/web-templates';
import { decodeHTML } from 'entities';
import { z } from 'zod';
import {
  isCredentialName,
  isReportCredentialName,
  REPORT_CREDENTIAL_NAME_SOURCE,
} from '../support/utils/credential-names.js';

const lifetimeMs = 5 * 60_000;
const maxPending = 256;
const identifier = z.string().regex(/\S/);
const contextSchema = z.strictObject({
  principalId: identifier,
  workspaceId: identifier,
  workspaceGeneration: identifier,
  runtimeGeneration: identifier,
  sessionId: identifier,
  authorized: z.literal(true),
  destination: z.discriminatedUnion('target', [
    z.strictObject({
      target: z.literal('local'),
      id: identifier,
      visibility: z.literal('local'),
    }),
    z.strictObject({
      target: z.literal('oss'),
      id: identifier,
      visibility: z.enum(['private', 'public-read']),
      trustedHost: z.literal(true),
    }),
  ]),
});

// Resolved anew by Serve for the exact destination, never from the request body.
export type ReportPublicationContext = z.infer<typeof contextSchema>;

const confirmationSchema = z.strictObject({
  publicationId: z.uuid(),
  revision: z.int().nonnegative(),
  confirmed: z.literal(true),
});

const credentialName = new RegExp(REPORT_CREDENTIAL_NAME_SOURCE, 'iu');
const explicitCredential = new RegExp(
  `^(?:${REPORT_CREDENTIAL_NAME_SOURCE})$`,
  'iu',
);
const markupTag = /<\/?([a-z][\w:-]*)(?:\s[^<>]*)?\/?>/gi;
const leadingTag = new RegExp('^' + markupTag.source, 'i');
// Match the whole label so "Password Value Policy" still identifies a value.
const metadataWord =
  '(?:policy|policies|strength|requirements?|manager|management|scanning|results?|store|name|owner|expiry|expiration|expires?|lifetime|ttl|issuer|refresh|interval|rotation|usage|budget|status|count|limit|length|timeout|window|mode|type|source|format|version|notes?|logs?|settings|scope|description|total|history|audit|schedule|details|age|state|provider|backend|location|config(?:uration)?|vault|prefix|suffix|created|updated|changed|last|at|alerts?|reports?|summary|info(?:rmation)?|permissions?|algorithm|algs?|protocol|encoding|scheme|engine|hash[ _-]?(?:algorithm|function|length|type)|estimated|consumption|consumed|spend|quota|remaining|rate|allowance|rules?|guidance|complexity|checklist|best|practices?|standard|category|handling|score|breakdown|average|growth|trend|cap|threshold|attempts|revocation|escrow|hygiene|fingerprint|lineage|provenance|classification|environment|region|endpoint|latency|errors|failures|samples|records|metric|target|ceiling|floor|median|health|grade|level|retention|entropy|custodian|posture|velocity|tier|drift)';
const chineseMetadataWord =
  '(?:策略|政策|强度|要求|管理器|管理|扫描|结果|存储|名称|所有者|到期|过期|有效期|有效|生命周期|刷新|间隔|轮换|用量|预算|状态|计数|数量|限制|长度|超时|窗口|模式|类型|来源|格式|版本|备注|日志|设置|范围|描述|总计|历史|审计|计划|详情|年龄|提供方|后端|位置|配置|保管库|前缀|后缀|创建|更新|修改|最后|告警|报告|摘要|权限|算法|协议|编码|方案|引擎|次数)';
const metadataLabel = new RegExp(
  String.raw`^(?:(?:sessions?|${REPORT_CREDENTIAL_NAME_SOURCE})\s+${metadataWord}(?:\s+${metadataWord})*|(?:密码|密钥|令牌|口令|私钥|凭证)${chineseMetadataWord}+)$`,
  'iu',
);
const tokenColumn =
  /^(?:(?:total|总|總)[ _-]?)?(?:(?:input|output|prompt|completion|cached|estimated|reasoning|(?:cost|price) per(?: \d+[kmb]?)?|输入|輸入|输出|輸出|缓存|快取|推理|发送|傳送|生成)[ _-]?)?tokens?(?:[ _-]?(?:count|usage|cost|price|数))?$/i;
const tokenUnit =
  /^(?:usd|eur|gbp|cny|rmb|jpy|hkd|aud|cad|sgd|chf|inr|krw|nzd|[$¥€£%]|thousands?|millions?|billions?|per (?:token|tokens|day|month|year|call|request)|\d+[kmb]?|[kmb])$/i;
const amount =
  /[$¥€£]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?(?:[kKmMbB%])?(?:\s*(?:\/|per)\s*token|\s+tokens?)?/;
const metricValue = new RegExp(
  String.raw`^${amount.source}(?:\s*\([^()]*\))?[.\s,;，。；]*$`,
  'iu',
);
const numericCell = new RegExp(
  String.raw`^(?:${amount.source}|n/a|—|–|-|tbd|-?\d+(?:\.\d+)?)$`,
  'iu',
);
const metricNote = new RegExp(
  String.raw`^[\p{L}][\p{L} _-]{0,40}:\s*${amount.source}\s*(?:ms|s|sec(?:ond)?s?|min(?:ute)?s?|h(?:our)?s?)?[.\s,;，。；]*$`,
  'iu',
);
const listMarker = /^(?:[-*+•]|\d+[.)])[ \t]+/;
// Keep the identifier intact, including compound keys and multi-word labels.
const assignment =
  /(?<![\p{L}\p{N}_.-])([\p{L}\p{N}_.\-—–]+(?:[ \t]+[\p{L}\p{N}_.\-—–]+){0,3}(?:[ \t]*(?:\([^()\n]*\)|\[[^\]\n]*\]))?)[*~]{0,3}(["']?\s*[:=]\s*["']?)(?=\s*\S)/gu;
const encodedCharacter =
  /\\U[\da-fA-F]{8}|\\u[\da-fA-F]{4}|\\[ux]\{[\da-fA-F]{1,6}\}|%u[\da-fA-F]{4}|(?:\\x|%)[\da-fA-F]{2}|\\[0-7]{1,3}/g;
// Match the entire instruction. A verb alone can introduce a literal password.
const policyInstructions = [
  /^(?:rotate|rotated|change|changed|reset|update|updated)(?: it)? (?:regularly|daily|weekly|monthly|quarterly|annually|every \d+ (?:days?|weeks?|months?))(?: in the (?:admin console|settings)| per policy)?$/,
  /^(?:rotate|rotated|change|changed|reset|update|updated)(?: it)? (?:before expiry|in the (?:admin console|settings))$/,
  /^expires (?:after \d+ (?:minutes?|hours?|days?)|in \d+ (?:minutes?|hours?|days?|weeks?|months?)|with the (?:browser|session))$/,
  /^(?:see|refer to) the (?:settings page|admin console|documentation|(?:user|onboarding|security) guide)$/,
  /^(?:never|do not) reuse(?: it)?(?: across (?:sites|accounts|services))?$/,
  /^use a different (?:one|password) (?:per|for each) (?:site|account|service)$/,
  /^(?:never|do not) share(?: it)?(?: with (?:anyone|others))?$/,
  /^(?:must |should )?use (?:a|your|the) (?:password )?manager$/,
  /^(?:requires?|must be|should be|minimum|maximum|recommended length is)(?: at (?:least|most))? (?:\d+|[a-z]+) (?:characters?|digits?)(?: long)?$/,
  /^at (?:least|most) (?:\d+|[a-z]+) (?:characters|digits)$/,
  /^(?:must|should) (?:contain|include) (?:a|at least one) (?:symbol|digit|number|special character)$/,
  /^cannot be (?:recovered|reset|changed)$/,
  /^never (?:written|saved|stored) (?:to|on) disk$/,
  /^(?:managed|stored) in (?:1password|(?:the |a )?(?:team |password |secret )?(?:manager|vault))$/,
  /^derived from (?:the |a )?recovery (?:card|key|phrase)$/,
  /^(?:the value )?shown in (?:the|your) (?:dashboard|settings)$/,
  /^(?:only )?sent over https$/,
  /^(?:set|assigned|provided|issued) by the (?:server|client|operator|administrator)(?: at runtime)?$/,
  /^issued per (?:environment|user|session)$/,
  /^required for (?:(?:each|every) request|all (?:endpoints|requests))$/,
  /^required at (?:each |every )?(?:launch|login|startup)$/,
];
const issuedToken =
  /(?:sk-[A-Za-z0-9]{12,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[A-Z0-9]{8,}|LTAI\w{12,}|pypi-[A-Za-z0-9]{12,}|xox[baprs]-[\w-]{10,})/i;
const bareTokenPrefix =
  /^(?:sk-|gh[pousr]_|github_pat_|AKIA|LTAI|pypi-|xox[baprs]-)$/i;
const credentialValue = new RegExp(
  String.raw`-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|\bbearer[\s:]+["']?(?!tokens?\b)[\w+/.-]+|://[^\s/:@]*:[^\s/@]+@|\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)*|\b${issuedToken.source}`,
  'i',
);
const sensitive =
  /e[ _-]?mail|phone|mobile|address|ssn|passport|credit[ _-]?card|identity|\b(?:full|first|last)[ _-]?name\b|邮箱|电话|手机|地址|身份证|银行卡|姓名|\S@\S|\b(?:1[3-9]\d{9}|\d{3}-\d{2}-\d{4}|(?:\d{4}[ -]?){3}\d{4}|\d{17}[\dX])\b/i;
const confusables: Record<string, string> = {
  '\u0410': 'A',
  '\u0430': 'a',
  '\u0412': 'B',
  '\u0432': 'b',
  '\u0415': 'E',
  '\u0435': 'e',
  '\u041a': 'K',
  '\u043a': 'k',
  '\u041c': 'M',
  '\u043c': 'm',
  '\u041d': 'H',
  '\u041e': 'O',
  '\u043e': 'o',
  '\u0420': 'P',
  '\u0440': 'p',
  '\u0421': 'C',
  '\u0441': 'c',
  '\u0422': 'T',
  '\u0423': 'Y',
  '\u0443': 'y',
  '\u0425': 'X',
  '\u0445': 'x',
  '\u0406': 'I',
  '\u0456': 'i',
  '\u0408': 'J',
  '\u0458': 'j',
  '\u0405': 'S',
  '\u0455': 's',
  '\u0391': 'A',
  '\u03b1': 'a',
  '\u0392': 'B',
  '\u03b2': 'b',
  '\u0395': 'E',
  '\u03b5': 'e',
  '\u03f5': 'e',
  '\u0397': 'H',
  '\u0399': 'I',
  '\u03b9': 'i',
  '\u039a': 'K',
  '\u03ba': 'k',
  '\u039c': 'M',
  '\u039d': 'N',
  '\u039f': 'O',
  '\u03bf': 'o',
  '\u03a1': 'P',
  '\u03c1': 'p',
  '\u03a4': 'T',
  '\u03c4': 't',
  '\u03a5': 'Y',
  '\u03c5': 'y',
  '\u03a7': 'X',
  '\u03c7': 'x',
  '\u03f9': 'C',
  '\u03f2': 'c',
  '\u03c2': 's',
};

function stripComments(value: string): string {
  let result = '';
  let offset = 0;
  for (;;) {
    const open = value.indexOf('<!--', offset);
    if (open < 0) break;
    const close = value.indexOf('-->', open + 4);
    if (close < 0) break;
    result += value.slice(offset, open);
    offset = close + 3;
  }
  return result + value.slice(offset);
}

function normalizedText(value: string): string {
  return (
    decodeHTML(value)
      .replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run;
        }
      })
      .replace(encodedCharacter, (encoded) => {
        const radix = /^\\[0-7]/.test(encoded) ? 8 : 16;
        const code = Number.parseInt(encoded.replace(/^[^\da-f]+/i, ''), radix);
        return code <= 0x10ffff ? String.fromCodePoint(code) : encoded;
      })
      .normalize('NFD')
      .replace(/[\p{Mn}\p{Me}]/gu, '')
      .normalize('NFKC')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '')
      .replace(/[\u2236\uA789\u02D0\u05C3\uFE13\uFE55]/g, ':')
      .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'")
      .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"')
      .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
      .replace(/`/g, '')
      .replace(
        /[\u0370-\u03ff\u0410-\u044f\u0405\u0455\u0406\u0456\u0408\u0458]/g,
        (ch) => confusables[ch] ?? ch,
      )
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/__([^_\n]+)__/g, '$1')
      .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
  );
}

function joinSplitLabels(value: string): string {
  if (!value.includes('\n')) return value;
  const lines = value.split(/\r?\n/);
  let result = lines[0] ?? '';
  for (let index = 1; index < lines.length; index++) {
    const current = lines[index] ?? '';
    const lineStart = result.lastIndexOf('\n') + 1;
    const previousLine = result.slice(lineStart);
    if (
      /^[ \t]*[\p{L}\p{N}_.-]+[ \t]*$/u.test(previousLine) &&
      /^[ \t]*[\p{L}\p{N}]/u.test(current) &&
      /[:=]/.test(current)
    ) {
      result =
        result.slice(0, lineStart) + previousLine.trim() + current.trimStart();
      continue;
    }
    result += '\n' + current;
  }
  return result;
}

// Bound decoding of nested log and HTML escapes. Render and bind the original.
function matchingText(value: string): string {
  // One extra comparison verifies that the eighth pass finished decoding.
  for (let pass = 0; pass <= 8; pass++) {
    const decoded = joinSplitLabels(
      stripComments(normalizedText(value))
        .replace(markupTag, '')
        .replace(/(?<!\\)\\+(['":=])/g, '$1'),
    );
    if (decoded === value) return value;
    value = decoded;
  }
  throw new ReportValidationError('invalid-field', 'nested text encoding');
}

// Keep literal tag and comment contents that the renderer will escape and show.
function decodedText(value: string): string {
  for (let pass = 0; pass <= 8; pass++) {
    const decoded = normalizedText(value).replace(/(?<!\\)\\+(['":=])/g, '$1');
    if (decoded === value) return value;
    value = decoded;
  }
  throw new ReportValidationError('invalid-field', 'nested text encoding');
}

function isPolicyLine(line: string, name: string) {
  const sentence = line
    .trim()
    .toLowerCase()
    .replace(listMarker, '')
    .replace(/^please[ \t]+/, '')
    .replace(/[.!?]$/, '')
    .replace(/[ \t]+/g, ' ');
  return (
    policyInstructions.some((pattern) => pattern.test(sentence)) ||
    (/^secret$/i.test(name) && /^sauce(?: recipe)?$/.test(sentence))
  );
}

function headerLabel(raw: string): string {
  const name = raw
    .trim()
    .replace(/^[A-Z]+ ·(?: |$)/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const separator = name.search(/[:,;]/);
  if (separator < 0) return name;
  const label = name.slice(0, separator).trim();
  return isPolicyLine(name.slice(separator + 1), label) ? label : name;
}

function metadataPhrase(name: string): boolean {
  const normalized = name.trim().replace(/\s+/g, ' ');
  const withoutParens = normalized
    .replace(/\s*\([^()]*\)/g, ' ')
    .replace(/\s+[—–-]\s+.*$/, ' ')
    .replace(/\s*[—–]\s*.*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const flattened = normalized
    .replace(/[()]/g, ' ')
    .replace(/\s+[—–-]\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (metadataLabel.test(withoutParens) || metadataLabel.test(flattened))
    return true;
  const dashPrefix = normalized.replace(/[-—–].*$/, '').trim();
  return dashPrefix !== normalized && metadataLabel.test(dashPrefix);
}

function isMetadataLabel(name: string): boolean {
  const colon = name.indexOf(':');
  if (colon >= 0) {
    const label = name.slice(0, colon);
    const note = name.slice(colon + 1).trim();
    if (isTokenColumn(label) && metricValue.test(note)) return true;
    if (metadataPhrase(label)) return true;
  }
  return metadataPhrase(name);
}

function isReportCredential(name: string): boolean {
  if (isMetadataLabel(name)) return false;
  if (/^(?:密码|密钥|令牌|口令|私钥|凭证)/u.test(name)) return true;
  const normalized = name.replace(/[—–]/g, '-');
  if (
    isReportCredentialName(normalized.replace(/\s+/g, '')) ||
    isCredentialName(normalized)
  ) {
    return true;
  }
  if (/\((?:s|es)\)$/i.test(name.trim())) return false;
  if (versionedAsset.test(name.trim())) return false;
  const phrase = normalized
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_./:-]+/g, ' ')
    .replace(/[()[\]{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!phrase) return false;
  if (metadataLabel.test(phrase)) return false;
  const compact = phrase.replace(/\s+/g, '');
  if (isReportCredentialName(compact) || explicitCredential.test(phrase)) {
    return true;
  }
  return phrase.split(' ').some((word) => explicitCredential.test(word));
}

function isTokenColumn(name: string): boolean {
  const trimmed = name.trim();
  if (tokenColumn.test(trimmed)) return true;
  const unit = trimmed.match(/^(.*?)\s*\(([^()]*)\)$/);
  return Boolean(
    unit && tokenColumn.test(unit[1].trim()) && tokenUnit.test(unit[2].trim()),
  );
}

const versionedAsset = /\.v\d+(?:\.\d+)*\.[a-z][a-z0-9]*$/i;
const reportVersion =
  /^(?:[a-z]+[ \t]+)*[a-z]*\d+(?:\.\d+)+(?:[-+~][\w.]*)?(?:[ \t]*\([\w.+ -]+\))?$/i;
const reportDate =
  /^(?:[a-z]+[ \t]+)+(?:\d{4}(?:[-/]\d{2}(?:[-/]\d{2})?)?|q[1-4]-\d{4})$/i;
const reportIdentifier = /^[a-z]+[ -]\d{2,4}$/i;

const proseStopword =
  /^(?:a|an|and|are|as|at|be|been|by|for|from|in|is|it|of|on|or|that|the|this|to|was|were|with)$/;

function looksLikePassphrase(text: string): boolean {
  const words = text.split(/[\s-]+/).filter(Boolean);
  return (
    words.length >= 4 &&
    words.every(
      (word) => /^[a-z][a-z']*$/.test(word) && !proseStopword.test(word),
    ) &&
    words.reduce((total, word) => total + word.length, 0) >= 24
  );
}

function secretShape(value: string): boolean {
  const first = value.trim().replace(/^["']+|["']+$/g, '');
  const text = first.replace(/[.,;!?]+$/, '').trim();
  if (!text || isPolicyLine(text, 'secret')) return false;
  if (/^[0-9a-f]{30,}$/i.test(text)) return true;
  if (reportVersion.test(text) || reportDate.test(text)) return false;
  if (reportIdentifier.test(text)) {
    // A credential word plus a year is a password, not an identifier.
    const [stem] = text.split(/[- ]/, 1);
    return credentialName.test(stem);
  }
  // Strip sentence punctuation but keep `!` as password punctuation.
  const symbolText = first.replace(/[.,;?]+$/, '').trim();
  if (
    !/\s/.test(symbolText) &&
    /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^\w\s]).{8,}$/.test(symbolText)
  ) {
    return true;
  }
  if (/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9+/=]{24,}$/.test(text)) return true;
  return looksLikePassphrase(text);
}

function segmentSecretShape(segment: string, index: number): boolean {
  const padded = segment.match(/^[A-Za-z0-9+/]{23,}=+/)?.[0];
  if (padded && secretShape(padded)) return true;
  if (index === 0) return secretShape(segment);
  const label = segment.match(/^([A-Za-z][\w _-]*)(:|=(?![=]))\s*(?=\S)/);
  if (!label) return secretShape(segment);
  return secretShape(segment.slice(label[0].length));
}

function looksLikeUnformattedSecretText(raw: string): boolean {
  const joined = raw.replace(/\s+/g, ' ');
  if (!isPolicyLine(joined, 'secret') && looksLikePassphrase(joined))
    return true;
  return raw.split(/\r?\n/).some((line) => {
    // Do not combine a value with the next field's label and punctuation.
    const valueText = line.split(/[,;]\s*(?=[A-Za-z][\w _-]*[:=])/, 1)[0] ?? '';
    return (
      secretShape(valueText) ||
      line
        .split(/[,;]\s*/)
        .some((segment, index) => segmentSecretShape(segment, index))
    );
  });
}

function reportAssignments(value: string) {
  const fields = [];
  for (const match of value.matchAll(assignment)) {
    const [prefix, capturedLabel, separator] = match;
    const matchStart = match.index;
    const labelEnd = matchStart + capturedLabel.length;
    let labelStart = matchStart;
    while (
      labelStart > 0 &&
      /[\p{L}\p{N}_.\-—– \t]/u.test(value[labelStart - 1]!)
    ) {
      labelStart--;
    }
    while (labelStart < matchStart && /[ \t]/.test(value[labelStart]!)) {
      labelStart++;
    }
    const rawLabel = value.slice(labelStart, labelEnd);
    const markerLength = rawLabel.match(listMarker)?.[0].length ?? 0;
    const label = rawLabel.slice(markerLength);
    // Prefer the longest known label, e.g. "cost per token" over "token".
    // Check compound identifiers without treating surrounding prose as a key.
    const classify = (name: string) => {
      const metric = isTokenColumn(name) && !/^tokens?$/i.test(name);
      const metadata = isMetadataLabel(name);
      return {
        metric,
        metadata,
        matched: metric || metadata || isReportCredential(name),
        name,
      };
    };
    const whole = classify(label);
    if (whole.matched) {
      fields.push({
        ...whole,
        start: labelStart + markerLength,
        end: matchStart + prefix.length,
        separator,
      });
      continue;
    }
    const suffix = value.slice(matchStart, labelEnd);
    for (const word of suffix.matchAll(/\S+/g)) {
      const name = suffix.slice(word.index);
      const result = classify(name);
      if (result.matched) {
        fields.push({
          ...result,
          start: matchStart + word.index,
          end: matchStart + prefix.length,
          separator,
        });
        break;
      }
    }
  }
  return fields;
}

function inspectHardCredentials(value: string) {
  if (scanForSecrets(value).length || credentialValue.test(value)) {
    throw new Error('report-credential');
  }
  for (const match of value.matchAll(/\bBasic\s+([A-Za-z0-9+/]+=*)/gi)) {
    const decoded = Buffer.from(match[1], 'base64');
    if (
      decoded.includes(':') &&
      isUtf8(decoded) &&
      !/\p{Cc}/u.test(decoded.toString())
    ) {
      throw new Error('report-credential');
    }
  }
}

type CommentSpan = readonly [number, number];

function withoutCommentSpans(
  value: string,
  start: number,
  end: number,
  spans: readonly CommentSpan[],
): string {
  if (!spans.length) return value.slice(start, end);
  let result = '';
  let cursor = start;
  for (const [spanStart, spanEnd] of spans) {
    if (spanEnd <= start || spanStart < start) continue;
    if (spanStart >= end) break;
    if (spanStart > cursor) result += value.slice(cursor, spanStart);
    cursor = Math.max(cursor, Math.min(spanEnd, end));
    if (cursor >= end) break;
  }
  if (cursor < end) result += value.slice(cursor, end);
  return result;
}

function inspectAssignments(
  value: string,
  commentSpans: readonly CommentSpan[] = [],
) {
  const assignments = reportAssignments(value);
  for (const [
    index,
    { start, end, name, separator, metric, metadata },
  ] of assignments.entries()) {
    const next = assignments[index + 1];
    const enclosingSpan = commentSpans.find(
      ([spanStart, spanEnd]) => spanStart <= start && end <= spanEnd,
    );
    const restEnd = Math.min(
      next?.start ?? value.length,
      enclosingSpan?.[1] ?? Infinity,
    );
    const rest = value.slice(end, restEnd);
    if (metric) {
      let body = withoutCommentSpans(value, end, restEnd, commentSpans);
      if (next) body = body.replace(/\n[ \t]*(?:[-*+•]|\d+[.)])[ \t]+$/, '');
      const [first, ...lines] = body.trim().split(/\r?\n/);
      const count =
        start >= 2 && value.slice(start - 2, start) === '**'
          ? first.replace(/\*\*$/, '')
          : first;
      const annotation = count.match(/\(([^()]*)\)$/)?.[1];
      if (
        metricValue.test(count) &&
        !(annotation && looksLikeUnformattedSecretText(annotation)) &&
        lines.every((line) => {
          const trimmed = line.trim();
          if (!trimmed) return true;
          if (listMarker.test(trimmed)) return isPolicyLine(trimmed, name);
          return metricNote.test(trimmed);
        })
      )
        continue;
    }
    if (metadata) {
      if (!looksLikeUnformattedSecretText(rest)) continue;
      throw new Error('report-credential');
    }
    if (separator.replace(/["']/g, '').trim() === ':') {
      if (
        /^field is empty[.!]?$/i.test(rest.trim()) &&
        commentSpans.some(
          ([left, right]) => left <= start && start < right && right <= end,
        )
      )
        continue;
      const trailing = /\n[ \t]*(?:(?:[-*+•]|\d+[.)])[ \t]+)?$/;
      if (!next || trailing.test(rest)) {
        const body = rest.replace(trailing, '');
        if (
          body
            .trim()
            .split(/\r?\n/)
            .every((line) =>
              isPolicyLine(line.trim().replace(/^["']+|["']+$/g, ''), name),
            )
        )
          continue;
      }
    }
    throw new Error('report-credential');
  }
}

function tagAttributes(tag: string): Array<{ name: string; value: string }> {
  const inner = tag.slice(1, -1).replace(/^\/?[a-z][\w:-]*/i, '');
  const attributes: Array<{ name: string; value: string }> = [];
  for (const match of inner.matchAll(
    /(?:^|(?<=[\s"']))([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
  )) {
    attributes.push({
      name: match[1]!,
      value: (match[2] ?? match[3] ?? match[4] ?? '').trim(),
    });
  }
  return attributes;
}

function neutralizeMarkup(value: string): {
  text: string;
  commentSpans: CommentSpan[];
  joined: string;
  fragments: string[];
  shapeFragments: string[];
  splitCandidates: string[];
} {
  let text = '';
  let joined = '';
  let inline = '';
  const tags: Array<{ head: string; nameLength: number; end: number }> = [];
  let tokenPrefix = '';
  const commentSpans: CommentSpan[] = [];
  const fragments: string[] = [];
  const shapeFragments: string[] = [];
  const splitCandidates: string[] = [];
  let offset = 0;
  while (offset < value.length) {
    if (value.startsWith('<!--', offset)) {
      const close = value.indexOf('-->', offset + 4);
      if (close >= 0) {
        const body = value.slice(offset + 4, close);
        shapeFragments.push(body);
        inline += body.replace(/\s+/g, '');
        const nextCharacter = value[close + 3] ?? '';
        const embedded =
          (offset > 0 && !/\s/.test(value[offset - 1] ?? '')) ||
          (nextCharacter !== '' && !/\s/.test(nextCharacter));
        const innocuous =
          !/[:=]/.test(body) &&
          !credentialName.test(body) &&
          !credentialValue.test(body) &&
          scanForSecrets(body).length === 0 &&
          !/[A-Za-z0-9+/=_-]{8,}/.test(body);
        if (innocuous && embedded) {
          joined += body.trim();
          offset = close + 3;
          continue;
        }
        text += '\n';
        const start = text.length;
        text += body.replace(/[<>]/g, ' ');
        commentSpans.push([start, text.length]);
        if (/\s/.test(nextCharacter)) text += '\n';
        fragments.push(body);
        joined += body.trim();
        offset = close + 3;
        continue;
      }
    }
    if (value[offset] === '<') {
      const tag = value.slice(offset).match(leadingTag);
      if (tag) {
        const attributes = tagAttributes(tag[0]);
        text += ' ';
        let head = tag[1];
        inline += head;
        fragments.push(tag[1]);
        for (const { name, value: attrValue } of attributes) {
          fragments.push(attrValue ? `${name}=${attrValue}` : name);
          if (attrValue) shapeFragments.push(attrValue);
          const compact = attrValue.replace(/\s+/g, '');
          head += name + compact;
          inline += name + compact;
        }
        tags.push({ head, nameLength: tag[1].length, end: inline.length });
        const after = offset + tag[0].length;
        const tail = value.slice(after).match(/^[^\s<]+/)?.[0] ?? '';
        for (let index = 0; index < attributes.length; index++) {
          const attribute = attributes[index]!;
          if (!attribute.value) continue;
          if (tail) {
            splitCandidates.push(attribute.value + tail);
          }
          if (bareTokenPrefix.test(attribute.value.trim())) {
            const nextValue = attributes
              .slice(index + 1)
              .map(({ value: candidate }) => candidate.replace(/\s+/g, ''))
              .find(Boolean);
            if (nextValue) {
              splitCandidates.push(attribute.value.trim() + nextValue);
            }
          }
        }
        if (tokenPrefix && attributes.length) {
          const suffix = value.slice(after, after + 64).split(/[\s<]/, 1)[0];
          const prefix = tokenPrefix.slice(-64);
          for (const { value: attrValue } of attributes) {
            if (attrValue) {
              splitCandidates.push(prefix + attrValue + suffix);
            }
          }
        }
        offset = after;
        continue;
      }
    }
    const character = value[offset];
    text += character === '<' || character === '>' ? ' ' : character;
    joined += character;
    if (tags.length) inline += character;
    if (/\s/.test(character)) tokenPrefix = '';
    else tokenPrefix += character;
    offset++;
  }
  for (const match of value.matchAll(
    /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
  )) {
    const attrValue = match[2] ?? match[3] ?? '';
    if (!attrValue) continue;
    fragments.push(`${match[1]}=${attrValue}`);
    shapeFragments.push(attrValue);
  }
  // Reuse the flattened suffix so adjacent tags are parsed only once.
  for (const { head, nameLength, end } of tags) {
    const candidate =
      (head + inline.slice(end, end + 192)).split(/\s/, 1)[0] ?? '';
    const token = issuedToken.exec(candidate);
    if (
      token &&
      token.index < nameLength &&
      token.index + token[0].length > nameLength &&
      !/^[A-Za-z0-9_-]/.test(candidate.slice(token.index + token[0].length))
    ) {
      throw new Error('report-credential');
    }
  }
  return {
    text,
    commentSpans,
    joined,
    fragments,
    shapeFragments,
    splitCandidates,
  };
}

interface TextVariants {
  value: string;
  decoded: string;
  neutralized: string;
  commentSpans: CommentSpan[];
  joined: string;
  fragments: string[];
  shapeFragments: string[];
  splitCandidates: string[];
}

function textVariants(input: string): TextVariants {
  const value = matchingText(input);
  const decoded = decodedText(input);
  if (decoded === value) {
    return {
      value,
      decoded,
      neutralized: value,
      commentSpans: [],
      joined: value,
      fragments: [],
      shapeFragments: [],
      splitCandidates: [],
    };
  }
  const {
    text,
    commentSpans,
    joined,
    fragments,
    shapeFragments,
    splitCandidates,
  } = neutralizeMarkup(decoded);
  return {
    value,
    decoded,
    neutralized: text,
    commentSpans,
    joined,
    fragments,
    shapeFragments,
    splitCandidates,
  };
}

function inspectPrepared(prepared: TextVariants): boolean {
  const {
    value,
    decoded,
    neutralized,
    commentSpans,
    joined,
    fragments,
    splitCandidates,
  } = prepared;
  inspectHardCredentials(value);
  inspectAssignments(value);
  let flagged = sensitive.test(value) || credentialName.test(value);
  if (decoded !== value) {
    inspectHardCredentials(decoded);
    inspectHardCredentials(joined);
    for (const candidate of splitCandidates) {
      inspectHardCredentials(candidate);
    }
    for (const fragment of fragments) {
      inspectAssignments(fragment);
    }
    inspectAssignments(neutralized, commentSpans);
    flagged =
      sensitive.test(decoded) || credentialName.test(decoded) || flagged;
  }
  return flagged;
}

function inspectText(input: string): boolean {
  return inspectPrepared(textVariants(input));
}

const HEADER_URL_ATTRIBUTE = /^(?:href|src|action|formaction|poster|cite)$/i;

function isCredentialInstruction(label: string): boolean {
  const text = label.replace(/[.!?]$/, '').trim();
  const verb =
    /^(?:learn how to )?(?:change|reset|rotate|update|forgot|forgotten|show(?:\/hide)?|hide|view|copy|reveal|toggle) (?:(?:your|the) )?(.+)$/i.exec(
      text,
    );
  const noun = verb
    ? null
    : /^(.+?)\s+(?:reset|change|rotation|recovery|visibility)(?:\s+(?:visibility\s+toggle|toggle|link|instructions?|guide))?$/i.exec(
        text,
      );
  let subject = verb?.[1] ?? noun?.[1];
  if (!subject) return false;
  subject = subject
    .replace(
      / (?:visibility toggle|(?:reset|change|rotation|recovery) (?:instructions?|guide|link)|(?:link|instructions?|guide|visibility|toggle))$/i,
      '',
    )
    .trim();
  const name = subject.replace(
    / (?:visibility|link|instructions?|guide)$/i,
    '',
  );
  return (
    explicitCredential.test(name) ||
    /^secret keys?$/i.test(name) ||
    /^passwords?$/i.test(name)
  );
}

function tooltipLabel(label: string): string {
  // Keep the metadata label so its cells still get the value-shape check.
  const topic = label
    .replace(/^(?:cost|price) per /i, '')
    .replace(/ (?:per|for) [\p{L}\p{N} _-]+[.!?]?$/iu, '');
  if (isMetadataLabel(topic)) return topic;
  const subject = topic.replace(/^\S+ /, '');
  return isMetadataLabel(subject) ? subject : label;
}

function linkField(piece: string, hasCaption: boolean): string {
  if (
    !hasCaption ||
    /^[\p{L}\p{N}_ ]+$/u.test(piece) ||
    explicitCredential.test(piece)
  ) {
    return piece;
  }
  // Keep dotted names and check the stem before a version or compound extension.
  const stems = new Set([
    piece,
    piece.replace(/\.[^.]+$/, ''),
    piece.split('.', 1)[0],
  ]);
  for (const part of stems) {
    const field = headerLabel(part.replace(/[.-]/g, ' '));
    if (
      isReportCredentialName(field.replace(/\s+/g, '')) &&
      !isTokenColumn(field) &&
      !isCredentialInstruction(field)
    )
      return field;
  }
  return '';
}

function headerCandidates(prepared: TextVariants): string[] {
  const visible = headerLabel(prepared.value);
  const markup = stripComments(prepared.decoded);
  const values = [prepared.value, prepared.neutralized].filter(
    (text) => !isCredentialInstruction(headerLabel(text)),
  );
  for (const match of prepared.decoded.matchAll(/<!--([\s\S]*?)-->/g)) {
    const body = match[1]?.trim();
    if (body) values.push(headerLabel(body));
  }
  for (const match of markup.matchAll(markupTag)) {
    values.push(match[1]!);
    const attributes = tagAttributes(match[0]);
    const hasAlt = attributes.some(
      ({ name, value }) =>
        /^(?:alt|aria-label)$/i.test(name) && value.trim().length > 0,
    );
    for (const { name, value } of attributes) {
      values.push(name);
      if (!value) continue;
      if (HEADER_URL_ATTRIBUTE.test(name)) {
        const queryIndex = value.indexOf('?');
        const hashIndex = value.indexOf('#');
        const pathEnd =
          queryIndex >= 0
            ? queryIndex
            : hashIndex >= 0
              ? hashIndex
              : value.length;
        const path = value.slice(0, pathEnd).split('/').filter(Boolean).pop();
        const hasCaption = Boolean(visible) || hasAlt;
        const pieces: string[] = [];
        if (path && !(hasCaption && versionedAsset.test(path)))
          pieces.push(path);
        if (queryIndex >= 0) {
          const queryEnd = hashIndex > queryIndex ? hashIndex : value.length;
          for (const part of value.slice(queryIndex + 1, queryEnd).split('&')) {
            for (const piece of part.split('=')) {
              const trimmed = piece.trim();
              if (trimmed) pieces.push(trimmed);
            }
          }
        }
        for (const piece of pieces) {
          values.push(linkField(piece, hasCaption));
        }
        continue;
      }
      const label = headerLabel(value);
      if (/^(?:class|id|style)$/i.test(name)) continue;
      if (isCredentialInstruction(label)) continue;
      if (visible && /^(?:title|aria-label)$/i.test(name)) {
        values.push(tooltipLabel(label));
        continue;
      }
      const hint = /^(?:alt|aria-label)$/i.test(name) && isTokenColumn(label);
      if (!hint || explicitCredential.test(label) || isMetadataLabel(label)) {
        values.push(label);
      }
    }
  }
  return values;
}

function rejectChartMetadata(dataUri: string) {
  // The renderer has already validated PNG chunk boundaries and CRCs.
  const png = Buffer.from(dataUri.slice(dataUri.indexOf(',') + 1), 'base64');
  const colorType = png[25];
  let paletteEntries = 0;
  for (
    let offset = 8;
    offset < png.length;
    offset += 12 + png.readUInt32BE(offset)
  ) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    let expected: number | undefined;
    switch (type) {
      case 'IHDR':
        expected = 13;
        break;
      case 'IEND':
        expected = 0;
        break;
      case 'IDAT':
        break;
      case 'PLTE':
        if (length === 0 || length % 3 !== 0 || length > 768)
          throw new ReportValidationError('invalid-image', 'PNG metadata');
        paletteEntries = length / 3;
        break;
      case 'tRNS':
        // Omitted trailing palette entries are fully opaque.
        if (colorType === 3 && paletteEntries && length <= paletteEntries)
          break;
        if (colorType !== 0 && colorType !== 2)
          throw new ReportValidationError('invalid-image', 'PNG metadata');
        expected = colorType === 0 ? 2 : 6;
        break;
      case 'hIST':
        expected = 2 * paletteEntries;
        break;
      case 'sBIT':
        expected =
          colorType === 0
            ? 1
            : colorType === 2 || colorType === 3
              ? 3
              : colorType === 4
                ? 2
                : colorType === 6
                  ? 4
                  : undefined;
        break;
      case 'bKGD':
        expected =
          colorType === 0 || colorType === 4
            ? 2
            : colorType === 2 || colorType === 6
              ? 6
              : colorType === 3
                ? 1
                : undefined;
        break;
      case 'tIME':
        expected = 7;
        break;
      case 'gAMA':
        expected = 4;
        break;
      case 'cHRM':
        expected = 32;
        break;
      case 'sRGB':
        expected = 1;
        break;
      case 'pHYs':
        expected = 9;
        break;
      default:
        throw new ReportValidationError('invalid-image', 'PNG metadata');
    }
    if (expected !== undefined && length !== expected)
      throw new ReportValidationError('invalid-image', 'PNG metadata');
  }
}

function inspectBlock(block: ReportBlock) {
  const fields = [block.title];
  const sensitiveColumns: number[] = [];
  if (block.type === 'text') fields.push(block.text);
  else {
    fields.push(block.scope.sourceType, block.scope.selection);
    if (block.type === 'chart') {
      rejectChartMetadata(block.image.dataUri);
      fields.push(block.alt);
    } else {
      block.columns.forEach(({ key, label }, index) => {
        const preparedHeaders = [key, label].map(textVariants);
        const keyCandidates = headerCandidates(preparedHeaders[0]!)
          .map((header) => headerLabel(header))
          .filter(Boolean);
        const labelCandidates = headerCandidates(preparedHeaders[1]!)
          .map((header) => headerLabel(header))
          .filter(Boolean);
        const labelIsMetadata = labelCandidates.some((name) =>
          isMetadataLabel(name),
        );
        const candidates = [
          ...new Set([...keyCandidates, ...labelCandidates]),
        ].filter((name) => {
          if (!labelIsMetadata || !keyCandidates.includes(name)) return true;
          const spaced = name
            .replace(/[_-]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          return !isMetadataLabel(spaced);
        });
        const credentials = candidates.filter(isReportCredential);
        const metric =
          credentials.length > 0 &&
          credentials.every((name) => isTokenColumn(name));
        // Check the original header too, even if a help caption was excluded.
        const checkCellShape =
          candidates.some(isMetadataLabel) ||
          (!credentials.length &&
            preparedHeaders.some(
              ({ value, decoded }) =>
                credentialName.test(value) || credentialName.test(decoded),
            ));
        // Inspect both headers even when the first already warrants a warning.
        const headerFlags = preparedHeaders.map(inspectPrepared);
        let flagged = credentials.length > 0 || headerFlags.includes(true);
        for (const row of block.rows) {
          const cell = String(row[index] ?? '').trim();
          const preparedCell = cell ? textVariants(cell) : null;
          if (
            credentials.length &&
            cell &&
            !(metric && numericCell.test(cell))
          ) {
            throw new Error('report-credential');
          }
          if (
            checkCellShape &&
            preparedCell &&
            (looksLikeUnformattedSecretText(preparedCell.value) ||
              preparedCell.shapeFragments.some((fragment) =>
                looksLikeUnformattedSecretText(fragment),
              ))
          ) {
            throw new Error('report-credential');
          }
          if (preparedCell && inspectPrepared(preparedCell)) flagged = true;
        }
        if (flagged) sensitiveColumns.push(index);
      });
    }
  }
  return {
    blockId: block.id,
    sampled: block.type !== 'text' && block.scope.sampled,
    truncated: block.type !== 'text' && block.scope.truncated,
    sensitiveText: fields.map(inspectText).includes(true),
    sensitiveColumns,
  };
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function inspect(context: ReportPublicationContext, report: ReportDocumentV1) {
  const scope = contextSchema.safeParse(context);
  if (!scope.success) throw new Error('report-publication-forbidden');
  const html = renderReportHtml(report);
  const review = {
    revision: report.revision,
    destination: scope.data.destination,
    contentDigest: digest(html),
    checks: {
      sensitiveHeader: [report.title, report.description]
        .map(inspectText)
        .includes(true),
      blocks: report.blocks.map(inspectBlock),
    },
  };
  const binding = digest(JSON.stringify([scope.data, report.id, review]));
  return { binding, html, review };
}

export class ReportPublicationPreflight {
  private readonly pending = new Map<
    string,
    { binding: string; expiresAt: number }
  >();

  release(publicationId: string) {
    this.pending.delete(publicationId);
  }

  prepare(context: ReportPublicationContext, report: ReportDocumentV1) {
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(id);
    }
    if (this.pending.size >= maxPending)
      throw new Error('report-publication-busy');
    const { binding, html, review } = inspect(context, report);
    const publicationId = randomUUID();
    const expiresAt = Date.now() + lifetimeMs;
    this.pending.set(publicationId, { binding, expiresAt });
    return { publicationId, expiresAt, html, ...review };
  }

  confirm(
    context: ReportPublicationContext,
    report: ReportDocumentV1,
    request: unknown,
  ) {
    const result = confirmationSchema.safeParse(request);
    if (!result.success) throw new Error('invalid-report-confirmation');
    const { publicationId, revision } = result.data;
    const entry = this.pending.get(publicationId);
    if (!entry) throw new Error('report-publication-unavailable');
    // Consume synchronously before handoff. Even an unknown outcome cannot be retried by ID.
    this.pending.delete(publicationId);
    if (entry.expiresAt <= Date.now() || revision !== report.revision) {
      throw new Error('report-publication-stale');
    }
    const { binding, html, review } = inspect(context, report);
    if (binding !== entry.binding || entry.expiresAt <= Date.now()) {
      throw new Error('report-publication-stale');
    }
    return { publicationId, html, ...review };
  }
}
