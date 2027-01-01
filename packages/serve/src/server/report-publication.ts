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
  /^(?:(?:total|总)[ _-]?)?(?:(?:input|output|prompt|completion|(?:cost|price) per(?: \d+[kmb]?)?|输入|输出)[ _-]?)?tokens?(?:[ _-]?(?:count|usage|cost|price|数))?$/i;
const tokenUnit =
  /^(?:usd|eur|gbp|cny|rmb|jpy|hkd|aud|cad|sgd|chf|inr|krw|nzd|[$¥€£%]|thousands?|millions?|billions?|per (?:token|tokens|day|month|year|call|request)|\d+[kmb]?|[kmb])$/i;
const amount =
  /[$¥€£]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?(?:[kKmMbB%])?(?:\s*(?:\/|per)\s*token|\s+tokens?)?/;
const metricValue = new RegExp(
  String.raw`^${amount.source}[.\s,;，。；]*$`,
  'iu',
);
const numericCell = new RegExp(String.raw`^(?:${amount.source}|n/a)$`, 'iu');
// Keep the identifier intact, including compound keys and multi-word labels.
const assignment =
  /(?<![\p{L}\p{N}_.-])([\p{L}\p{N}_.\-—–]+(?:[ \t]+[\p{L}\p{N}_.\-—–]+){0,3}(?:[ \t]*\([^()\n]*\))?)[*~]{0,3}(["']?\s*[:=]\s*["']?)(?=\s*\S)/gu;
const encodedCharacter =
  /\\U[\da-fA-F]{8}|\\u[\da-fA-F]{4}|\\[ux]\{[\da-fA-F]{1,6}\}|%u[\da-fA-F]{4}|(?:\\x|%)[\da-fA-F]{2}|\\[0-7]{1,3}/g;
// Match the entire instruction. A verb alone can introduce a literal password.
const policyInstructions = [
  /^(?:rotate|change|reset|update)(?: it)? (?:regularly|daily|weekly|monthly|quarterly|annually|every \d+ (?:days?|weeks?|months?))(?: in the (?:admin console|settings)| per policy)?$/,
  /^(?:rotate|change|reset|update)(?: it)? (?:before expiry|in the (?:admin console|settings))$/,
  /^expires (?:after \d+ (?:minutes?|hours?|days?)|with the (?:browser|session))$/,
  /^(?:see|refer to) the (?:settings page|admin console|documentation|(?:user|onboarding|security) guide)$/,
  /^(?:never|do not) reuse(?: it)?(?: across (?:sites|accounts|services))?$/,
  /^use a different (?:one|password) (?:per|for each) (?:site|account|service)$/,
  /^(?:never|do not) share(?: it)?(?: with (?:anyone|others))?$/,
  /^(?:must |should )?use (?:a|your|the) (?:password )?manager$/,
  /^(?:requires?|must be|should be|minimum|maximum|recommended length is)(?: at (?:least|most))? (?:\d+|[a-z]+) (?:characters|digits)$/,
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
const credentialValue =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|\bbearer[\s:]+["']?(?!tokens?\b)[\w+/.-]+|:\/\/[^\s/:@]*:[^\s/@]+@|\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)*|\b(?:sk-[A-Za-z0-9]{12,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[A-Z0-9]{8,}|LTAI\w{12,}|pypi-[A-Za-z0-9]{12,}|xox[baprs]-[\w-]{10,})/i;
const sensitive =
  /e[ _-]?mail|phone|mobile|address|ssn|passport|credit[ _-]?card|identity|\b(?:full|first|last)[ _-]?name\b|邮箱|电话|手机|地址|身份证|银行卡|姓名|\S@\S|\b(?:1[3-9]\d{9}|\d{3}-\d{2}-\d{4}|(?:\d{4}[ -]?){3}\d{4}|\d{17}[\dX])\b/i;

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
      .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
  );
}

// Bound decoding of nested log and HTML escapes. Render and bind the original.
function matchingText(value: string): string {
  // One extra comparison verifies that the eighth pass finished decoding.
  for (let pass = 0; pass <= 8; pass++) {
    const decoded = stripComments(normalizedText(value))
      .replace(/<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>/gi, '')
      .replace(/(?<!\\)\\+(['":=])/g, '$1');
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
    .replace(/^(?:[-*+•]|\d+[.)])[ \t]+/, '')
    .replace(/^please[ \t]+/, '')
    .replace(/[.!?]$/, '')
    .replace(/[ \t]+/g, ' ');
  return (
    policyInstructions.some((pattern) => pattern.test(sentence)) ||
    (/^secret$/i.test(name) && /^sauce(?: recipe)?$/.test(sentence))
  );
}

function isMetadataLabel(name: string): boolean {
  const normalized = name.trim().replace(/\s+/g, ' ');
  const withoutParens = normalized
    .replace(/\s*\([^()]*\)/g, ' ')
    .replace(/\s+[—–-]\s+.*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const flattened = normalized
    .replace(/[()]/g, ' ')
    .replace(/\s+[—–-]\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return metadataLabel.test(withoutParens) || metadataLabel.test(flattened);
}

function isReportCredential(name: string): boolean {
  if (isMetadataLabel(name)) return false;
  if (/^(?:密码|密钥|令牌|口令|私钥|凭证)/u.test(name)) return true;
  const normalized = name.replace(/[—–]/g, '-');
  return (
    isReportCredentialName(normalized.replace(/\s+/g, '')) ||
    isCredentialName(normalized)
  );
}

function isTokenColumn(name: string): boolean {
  const trimmed = name.trim();
  if (tokenColumn.test(trimmed)) return true;
  const unit = trimmed.match(/^(.*?)\s*\(([^()]*)\)$/);
  return Boolean(
    unit && tokenColumn.test(unit[1].trim()) && tokenUnit.test(unit[2].trim()),
  );
}

const reportVersion =
  /^(?:[a-z]+[ \t]+)*[a-z]*\d+(?:\.\d+)+(?:[-+~][\w.]*)?(?:[ \t]*\([\w.+ -]+\))?$/i;
const reportDate =
  /^(?:[a-z]+[ \t]+)+(?:\d{4}(?:[-/]\d{2}(?:[-/]\d{2})?)?|q[1-4]-\d{4})$/i;
const reportIdentifier = /^[a-z]+[ -]\d{2,4}$/i;

function secretShape(value: string): boolean {
  const first = value.trim().replace(/^["']+|["']+$/g, '');
  const text = first.replace(/[.,;!?]+$/, '').trim();
  if (!text || isPolicyLine(text, 'secret')) return false;
  if (/^[0-9a-f]{30,}$/i.test(text)) return true;
  if (reportVersion.test(text) || reportDate.test(text)) return false;
  if (reportIdentifier.test(text)) {
    // A credential word plus a year is a password, not an identifier.
    const [stem] = text.split(/[- ]/, 1);
    if (!credentialName.test(stem)) return false;
  }
  // Strip sentence punctuation but keep `!` as password punctuation.
  const symbolText = first.replace(/[.,;?]+$/, '').trim();
  if (/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^\w\s]).{8,}$/.test(symbolText)) {
    return true;
  }
  if (/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9+/=]{24,}$/.test(text)) return true;
  const words = text.split(/\s+/).filter(Boolean);
  return (
    words.length >= 4 &&
    words.every((word) => /^[a-z][a-z'-]*$/.test(word)) &&
    words.reduce((total, word) => total + word.length, 0) >= 24
  );
}

function looksLikeUnformattedSecret(value: string): boolean {
  const raw = matchingText(value);
  return raw.split(/\r?\n/).some((line) => {
    // Do not combine a value with the next field's label and punctuation.
    const valueText = line.split(/[,;]\s*(?=[A-Za-z][\w _-]*[:=])/, 1)[0] ?? '';
    return (
      secretShape(valueText) ||
      line
        .split(/[,;]\s*/)
        .some((segment, index) =>
          secretShape(
            index === 0
              ? segment
              : segment.replace(/^[A-Za-z][\w _-]*(?::|=(?![=]))\s*(?=\S)/, ''),
          ),
        )
    );
  });
}

function reportAssignments(value: string) {
  const fields = [];
  for (const match of value.matchAll(assignment)) {
    const [prefix, label, separator] = match;
    // Prefer the longest known label, e.g. "cost per token" over "token".
    // Check compound identifiers without treating surrounding prose as a key.
    for (const word of label.matchAll(/\S+/g)) {
      const name = label.slice(word.index);
      const metric = isTokenColumn(name) && !/^tokens?$/i.test(name);
      const metadata = isMetadataLabel(name);
      if (metric || metadata || isReportCredential(name)) {
        fields.push({
          start: match.index + word.index,
          end: match.index + prefix.length,
          name,
          separator,
          metric,
          metadata,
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

function inspectAssignments(value: string) {
  const assignments = reportAssignments(value);
  for (const [
    index,
    { end, name, separator, metric, metadata },
  ] of assignments.entries()) {
    const next = assignments[index + 1];
    const rest = value.slice(end, next?.start);
    if (metric && metricValue.test(rest.trim())) continue;
    if (metadata) {
      if (
        rest
          .trim()
          .split(/\r?\n/)
          .every((line) => !looksLikeUnformattedSecret(line))
      ) {
        continue;
      }
      throw new Error('report-credential');
    }
    if (separator.trim() === ':') {
      const trailing = /\n[ \t]*(?:(?:[-*+•]|\d+[.)])[ \t]+)?$/;
      if (!next || trailing.test(rest)) {
        const body = rest.replace(trailing, '');
        if (
          body
            .trim()
            .split(/\r?\n/)
            .every((line) => isPolicyLine(line, name))
        )
          continue;
      }
    }
    throw new Error('report-credential');
  }
}

function markupText(value: string): string {
  const parts: string[] = [];
  for (const match of value.matchAll(/<!--([\s\S]*?)-->/g)) {
    parts.push(match[1]);
  }
  for (const match of value.matchAll(/<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>/gi)) {
    parts.push(match[0]);
  }
  return parts.join('\n');
}

function inspectText(input: string): boolean {
  const value = matchingText(input);
  const decoded = decodedText(input);
  inspectHardCredentials(value);
  inspectAssignments(value);
  let flagged = sensitive.test(value) || credentialName.test(value);
  if (decoded !== value) {
    inspectHardCredentials(decoded);
    inspectAssignments(markupText(decoded));
    flagged =
      sensitive.test(decoded) || credentialName.test(decoded) || flagged;
  }
  return flagged;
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
        const headersText = [key, label].map((header) =>
          matchingText(header)
            .trim()
            .replace(/^[A-Z]+ · /, ''),
        );
        const credentials = headersText.filter(isReportCredential);
        const metric =
          credentials.length > 0 &&
          credentials.every((name) => isTokenColumn(name));
        const descriptiveHeader =
          headersText.find((name) => isMetadataLabel(name)) ?? '';
        const headers = [key, label].map(inspectText);
        let flagged = credentials.length > 0 || headers.includes(true);
        for (const row of block.rows) {
          const cell = String(row[index] ?? '').trim();
          if (
            credentials.length &&
            cell &&
            !(metric && numericCell.test(cell))
          ) {
            throw new Error('report-credential');
          }
          if (descriptiveHeader && cell && looksLikeUnformattedSecret(cell)) {
            throw new Error('report-credential');
          }
          if (inspectText(cell)) flagged = true;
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
