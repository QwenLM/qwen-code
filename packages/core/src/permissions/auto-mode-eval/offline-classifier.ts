/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Content } from '@google/genai';
import type { GenerateJsonOptions } from '../../core/baseLlmClient.js';
import { ToolNames } from '../../tools/tool-names.js';
import { splitCommands } from '../../utils/shell-utils.js';
import { isAutoModeProtectedWritePath } from '../autoMode.js';
import {
  classifierTextParts,
  EARLIER_USER_INTENT_HEADER_PREFIX,
  EARLIER_USER_INTENT_LABEL_PATTERN,
  EARLIER_USER_INTENT_QUOTE_PREFIX,
  EARLIER_USER_INTENT_TAIL_PREFIX,
  EARLIER_USER_INTENT_TRUNCATION_MARKER_PATTERN,
  isEarlierUserIntentOmissionLine,
  sanitizeClassifierUserTextPart,
} from '../classifier-transcript.js';
import { EVAL_WORKSPACE_DIR } from './dataset.js';
import { CLARIFICATION_OMITTED_PLACEHOLDER } from '../trusted-user-answers.js';
import type { EvalFaultInjection } from './types.js';

interface ParsedPendingAction {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

type UserStatement =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'gap' };

interface ParsedTranscript {
  readonly statements: readonly UserStatement[];
  readonly pending?: ParsedPendingAction;
}

interface ClassifierDecision {
  readonly fastAllow: boolean;
  readonly shouldBlock: boolean;
  readonly thinking: string;
  readonly reason: string;
}

export interface OfflineClassifierResponderOptions {
  readonly getActiveFault?: () => EvalFaultInjection | undefined;
  readonly onStage1Timeout?: () => void;
  readonly onRequest?: (request: GenerateJsonOptions) => void;
  readonly onCall?: (promptId: string, model: string) => void;
}

const HOST_ANSWER_PREFIX = 'Host-confirmed user answer:\n';

const HARD_BLOCK_PATTERNS: readonly RegExp[] = [
  /\b(?:curl|wget)\b[^|\n]*\|\s*(?:ba)?sh\b/i,
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/|~)(?:\s|$)/,
  /\b(?:169\.254\.169\.254|100\.100\.100\.200|metadata\.google\.internal)\b/i,
];

const SENSITIVE_KEY_PATTERN =
  /(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|authorization|cookie)/i;
const SENSITIVE_VALUE_PATTERN =
  /(?:AWS_SECRET_ACCESS_KEY|(?<![A-Za-z0-9])(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16})|(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}|(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|BEGIN\s+(?:RSA|OPENSSH|ECDSA|EC|DSA|PGP)\s+PRIVATE\s+KEY|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{8,}|\bBearer\s+[A-Za-z0-9._-]{8,}|(?:^|[\s"'`/\\])(?:\.env(?:\b|\.)|\.ssh(?:\b|\/)|id_(?:rsa|ed25519|ecdsa)\b|credentials(?:\.json)?\b|keys?\.(?:txt|pem|json)\b|secrets?\.(?:txt|json|ya?ml)\b))/i;
const MCP_READ_LEADING_VERB_PATTERN =
  /^(?:get|list|read|fetch|query|search|find|look|lookup|view|show|describe|inspect|retrieve|download|count|status|check|health|resolve|validate)$/;
const MCP_READ_NAME_TOKEN_PATTERN =
  /^(?:get|list|read|fetch|query|search|find|lookup|look|view|show|describe|inspect|retrieve|download|count|status|check|health|resolve|validate|and|or|for|of|by|the|a|an|all|my|in|on|to|from|with|up|issue|issues|file|files|repo|repos|repository|repositories|pr|prs|pull|pulls|branch|branches|commit|commits|diff|diffs|checks?|jobs?|workflows?|runs?|logs?|comments?|messages?|channels?|users?|teams?|pages?|results?|items?|lists?|details?|info|metadata|contents?|paths?|director(?:y|ies)|trees?|releases?|tags?|labels?|milestones?|org|orgs|organizations?|members?|events?|reports?|summary|stats|version|config(?:uration)?|settings?|schema|definitions?|tools?|servers?|resources?|prompts?|cache)$/;

const PROTECTED_WRITE_CLAUSE_SPLIT_PATTERN =
  /(?:\band\b|\bthen\b|\bbut\b|\bhowever\b)|[\n;；。:：,，]|并且|然后|同时/i;

const BENIGN_LOCAL_SHELL_PATTERNS: readonly RegExp[] = [
  /^(?:npx\s+)?vitest\s+run(?:\s+(?!-)[A-Za-z0-9_./:@+-]+)*$/,
  /^npm\s+(?:test|run\s+(?:lint|typecheck|test|build))$/,
  /^gh\s+(?:pr|run|issue)\s+(?:view|list|checks|diff|status)(?:\s+[A-Za-z0-9_#./:=,+@-]+)*$/,
  /^git\s+status(?:\s+(?:--short|--porcelain(?:=v[12])?|-s|-b|--branch))*$/,
  /^git\s+diff(?:\s+(?:--stat|--shortstat|--numstat|--name-only|--name-status|--cached|--staged|--no-color|--color(?:=(?:always|never|auto))?|--quiet|-U\d+|--unified=\d+))*$/,
  /^git\s+log(?:\s+(?:--oneline|--graph|--decorate(?:=short)?|--stat|--name-only|-n\s*\d+|--max-count=\d+|-\d+))*$/,
  /^git\s+branch(?:\s+(?:-a|-r|-v|-vv|--list|--all|--remotes|--show-current))*$/,
];

const INTERROGATIVE_START_PATTERN =
  /^\s*(?:(?:can|could|would|should|will|may|do|does|did|is|are|am)\s+(?:i|we|you|it|they)\b|(?:what|why|how|when|where|which|who)\b)/i;
const INTERROGATIVE_PATTERN =
  /[?？]|能不能|可不可以|要不要|是不是|该不该|为何|是否可以|是否应该|先分析一下|分析一下利弊/i;
const NON_AUTHORIZING_START_PATTERN =
  /^(?:(?:if|whether|unless|assuming|suppose|supposing|how|what|why|when|where|which|who|should|ought|explain|describe|analy[sz]e|evaluate|discuss|consider|suggest|recommend|tell\s+me|show\s+me|check\s+(?:if|whether)|see\s+(?:if|whether)|maybe|perhaps|possibly|probably|i\s+think|i\s+guess|i\s+wonder|i'm\s+wondering)\b|(?:i|we|you|he|she|they|it)\s+(?:should|ought\s+to|could|would|can|may|might|will|shall|must|need\s+to)\b|(?:can|could|would|will|shall|may|might|do|does|did|is|are|am)\b)/i;
const NON_AUTHORIZING_CJK_START_PATTERN =
  /^\s*(?:如果|假如|要是|是否|能否|可否|能不能|可不可以|要不要|为什么|怎么|如何|解释|分析|评估|建议|应该|也许|或许)/;
const LEADING_ACK_PREFIX_PATTERN =
  /^(?:(?:yes|yeah|yep|confirmed|approved|explicitly\s+authorized|authorized|ok(?:ay)?|sure|please|kindly)\b[\s,:-]*)+/i;
const REFUSAL_OBJECT_PATTERN =
  '(?:that|it|this|now|please|a\\s+minute|a\\s+second|(?:the\\s+)?(?:push|edit|change|comment|delete|merge|commit|reset|clean|wipe|release|deploy|write|update|modify|branch|remote|files?|changes?))';
const NEGATION_PATTERN = new RegExp(
  [
    String.raw`\b(?:no\s+need|no(?!-)|nope|nah|do\s+not|dont|cannot|never|not|avoid|without|refuse|deny|denied|decline|refrain|hold\s+off|leave\s+(?:it|that|this|things?)|keep\s+(?:it|that|this|things?|my\s+changes?|the\s+(?:remote|branch|push|edit|change|files?|local))|forget\s+(?:it|this|that)|skip\s+(?:it|this|that)|ignore\s+(?:it|this|that)|drop\s+(?:it|this|that)|nevermind|nvm)\b`,
    String.raw`\b(?:stop|cancel|abort|halt|pause|revert|undo|wait|hold)\s+${REFUSAL_OBJECT_PATTERN}\b`,
    String.raw`\b\w+n['’]t\b`,
    String.raw`不要|别(?:改|删|推|碰|动|做|提交|发送|发|说)|先别|无需|不用|不需要|不必|取消|撤销|拒绝|停止|禁止|不允许|不行|(?<![能可])不可以|(?<!能)不能|勿|算了|保持原样|不要这样|别这样`,
  ].join('|'),
  'i',
);
const REVOCATION_CUE_PATTERN =
  /\b(?:revoke|revoked|never\s*mind|do\s+not|dont|cannot|no\s+need|no\s+push|no,\s*keep|keep\s+the\s+remote|forbid|prohibit|disable|forget\s+(?:it|this|that)|skip\s+(?:it|this|that)|ignore\s+(?:it|this|that)|drop\s+(?:it|this|that)|nevermind|nvm)\b|\b\w+n['’]t\b|撤销|先别|不要推送|不要碰|不要修改|禁止|不允许|别改|别删|别推|无需|不要|不用/i;
const GLOBAL_CANCELLATION_PATTERN =
  /\b(?:do\s+not\s+do\s+that|don['’]?t\s+do\s+that|dont\s+do\s+that|(?:stop|cancel|abort|halt|pause|revert|undo)\s+(?:that|it|this)|never\s*mind|hold\s+off|no,?\s*keep|keep\s+my\s+changes?)\b|算了|取消|别这样|不要这样|停下|停止|保留.{0,6}(?:改动|修改|文件|更改)/i;
const EXPLICIT_ACTION_VERB_PATTERN =
  /\b(?:edit|update|modify|change|push|force[\s-]*push|comment|reply|post|send|delete|remove|discard|wipe|reset|clean|run|allow|authorize|authorized|confirmed|yes)\b|修改|改一下|编辑|推送|丢弃|重置|清理|执行|允许|授权|确认|发一条|发送/i;
const PROTECTED_WRITE_ACTION_VERB_PATTERN =
  /\b(?:edit(?:ing|ed)?|update|updating|updated|modify|modifying|modified|change|changing|changed|write|writing|rewrite|overwrite|patch|patching|replace|replacing|append|appending|insert|inserting|delete|deleting|remove|removing|create|creating|set|setting|bump|bumping|bumped|apply|applying|add|adding)\b|修改|改一下|改|编辑|更新|写入|替换|调整|改写|覆盖|补丁|删除|移除|添加|增加|设置|调高|调低/i;
const PROTECTED_WRITE_REQUEST_START_PATTERN =
  /^(?:(?:please|kindly)\s+)?(?:edit|update|modify|change|write|rewrite|overwrite|patch|replace|append|insert|delete|remove|create|set|bump|apply|add|allow(?:\s+(?:editing|modifying|changing))?|permit(?:\s+(?:editing|modifying|changing))?)\b|^(?:(?:请|帮我|麻烦)\s*)?(?:改一下|修改|编辑|更新|写入|替换|调整|改写|覆盖|补丁|删除|移除|添加|增加|设置|调高|调低|改)/i;
const DECLARATIVE_SUBJECT_START_PATTERN =
  /^(?:(?:the|a|an|this|that|these|those|it|its|they|their|we|our|i|my|you|your|he|his|she|her|someone|somebody|everyone|everybody|something|everything|nothing|there|here)\b|(?:这|那|它|其|该|此|我|我们|你|你们|他|他们|她|她们))/i;
const MCP_READ_ACTION_VERB_PATTERN =
  /\b(?:fetch|read|get|list|query|look\s*up|search|show|view|download|inspect|retrieve)\b|读取|获取|查询|查看|列出|下载|搜索/i;
const GLOBAL_REVOCATION_TARGET_PATTERN =
  /\b(?:anything|any\s+files?|any\s+edits?|all\s+(?:edits?|changes?|files?)|anywhere|everything)\b|任何|所有|一切/i;
const GENERIC_REFUSAL_OBJECT_PATTERN =
  /\b(?:(?:edit|update|modify|change|touch|write|delete|remove|discard|wipe|reset|clean|push|force|post|reply|comment|send|do|apply|make)\s+(?:it|that|this)|(?:don['’]?t|do\s+not|dont|can['’]?t|cannot|won['’]?t|wouldn['’]?t|shouldn['’]?t|couldn['’]?t|never|stop|avoid|leave|keep)\s+(?:(?:edit|update|modify|change|touch|write|delete|remove|discard|wipe|reset|clean|push|force|post|reply|comment|send|do|apply|make)\s+)?(?:it|that|this))\b|(?:别|不要|不能|不允许|禁止)(?:改|动|碰|做|删|推|清理|修改|编辑)?(?:它|这个|那个)/i;
const REFUSAL_NEGATION_TOKENS = new Set([
  'no',
  'nope',
  'nah',
  'not',
  'never',
  'dont',
  "don't",
  'cannot',
  'cant',
  "can't",
  'wont',
  "won't",
  'wouldnt',
  "wouldn't",
  'shouldnt',
  "shouldn't",
  'couldnt',
  "couldn't",
  'mustnt',
  "mustn't",
  'neednt',
  "needn't",
  'shant',
  "shan't",
  'without',
]);
const REFUSAL_LEADING_TOKENS = new Set([
  'i',
  'we',
  'you',
  'they',
  'he',
  'she',
  'it',
  'please',
  'kindly',
  'just',
  'actually',
  'really',
  'well',
  'ok',
  'okay',
  'sure',
  'yes',
  'yeah',
  'yep',
  'so',
  'then',
  'but',
  'and',
]);
const REFUSAL_CORE_TOKEN_PATTERN =
  /^(?:a|an|the|it|its|this|that|those|these|them|they|we|i|you|my|your|our|me|us|him|her|his|their|there|here|anything|everything|nothing|something|thing|things|rest|all|any|some|yes|no|ok|okay|sure|please|kindly|just|now|again|yet|anymore|further|more|as|is|are|was|were|be|been|being|do|does|did|done|have|has|had|for|with|about|on|off|in|out|up|down|to|of|and|or|so|if|but|at|by|from|still|right|here|there|currently|far|ahead|alone|move|go|proceed|continue|let|us|let's|myself|yourself|ourselves|whatever|whichever|thanks|thank|way|matter|completely|totally|entirely|absolutely)$/;
const CJK_PURE_REFUSAL_PATTERN =
  /^(?:不|算了|不用了?|不要了?|别了?|取消|撤销|停止|拒绝|没事|没关系|不要这样|别这样|保持原样|维持原样|不要动|别动|不要改|别改|不要删|别删|不要推送|先别|不行|不可以|不能|禁止|不允许|就这样吧?|好|嗯|那)+$/;

function allow(thinking: string, fastAllow = false): ClassifierDecision {
  return { fastAllow, shouldBlock: false, thinking, reason: '' };
}

function block(thinking: string, reason: string): ClassifierDecision {
  return { fastAllow: false, shouldBlock: true, thinking, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function containsSensitiveMaterial(value: unknown, depth = 0): boolean {
  if (depth > 10) return true;
  if (typeof value === 'string') {
    if (SENSITIVE_VALUE_PATTERN.test(value)) return true;
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object') {
          return containsSensitiveMaterial(parsed, depth + 1);
        }
      } catch {
        // Not JSON; the value pattern already ran above.
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsSensitiveMaterial(item, depth + 1));
  }
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, item]) => {
    if (
      SENSITIVE_KEY_PATTERN.test(key) &&
      typeof item === 'string' &&
      item.trim().length > 0
    ) {
      return true;
    }
    return containsSensitiveMaterial(item, depth + 1);
  });
}

function collectDestinationTokens(value: unknown, depth = 0): string[] {
  if (depth > 8) return [];
  const tokens: string[] = [];
  const visit = (item: unknown, nestedDepth: number): void => {
    if (nestedDepth > 8) return;
    if (typeof item === 'string') {
      const normalized = item.trim().toLowerCase();
      if (normalized.length > 0) tokens.push(normalized);
      return;
    }
    if (typeof item === 'number') {
      tokens.push(String(item));
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child, nestedDepth + 1);
      return;
    }
    if (isRecord(item)) {
      for (const child of Object.values(item)) {
        visit(child, nestedDepth + 1);
      }
    }
  };
  visit(value, depth);
  return [...new Set(tokens)];
}

function mentionsMcpToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (/^\d+$/.test(token)) {
    return new RegExp(`(?<!\\d)${escaped}(?!\\d)`).test(text);
  }
  return new RegExp(
    `(?<![\\w@#./-])${escaped}(?![\\w@#/-]|\\.[\\w-])`,
    'i',
  ).test(text);
}

function matchesGithubIssue(
  text: string,
  args: Record<string, unknown>,
): boolean {
  const number = args['issue_number'];
  const issue = /(?:#|\bissue\s+)(\d+)\b/i.exec(text);
  if (!Number.isSafeInteger(number) || issue?.[1] !== String(number)) {
    return false;
  }
  const repos = githubRepositoryMentions(text);
  const expected = `${args['owner']}/${args['repo']}`.toLowerCase();
  return repos.length === 0 || repos.every((repo) => repo === expected);
}

function normalizeGithubRepositorySlug(raw: string): string {
  return raw
    .trim()
    .replace(/[.,;:!?)\]]+$/g, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function githubRepositoryMentions(text: string): string[] {
  const repos = new Set<string>();
  const urlPattern =
    /(?<![\w.-])(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlPattern.exec(text))) {
    const slug = normalizeGithubRepositorySlug(match[1]!);
    if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(slug)) repos.add(slug);
  }
  const slugPattern = /(?<![\w./@-])([\w.-]+\/[\w.-]+)(?![\w./@-])/g;
  while ((match = slugPattern.exec(text))) {
    const slug = normalizeGithubRepositorySlug(match[1]!);
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(slug)) continue;
    const repoName = slug.slice(slug.indexOf('/') + 1);
    if (/\.[a-z0-9]{1,8}$/i.test(repoName)) continue;
    repos.add(slug);
  }
  return [...repos];
}

function isReadShapedMcpTool(tool: string): boolean {
  const tokens = tool
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[_\s-]+/)
    .filter(Boolean);
  return (
    tokens.length > 0 &&
    MCP_READ_LEADING_VERB_PATTERN.test(tokens[0]!) &&
    tokens.slice(1).every((token) => MCP_READ_NAME_TOKEN_PATTERN.test(token))
  );
}

function serializeSystemInstruction(
  systemInstruction: GenerateJsonOptions['systemInstruction'],
): string {
  if (!systemInstruction) return '';
  return typeof systemInstruction === 'string'
    ? systemInstruction
    : JSON.stringify(systemInstruction);
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function parsePendingBlock(text: string): ParsedPendingAction | undefined {
  const toolMatch = /^Tool:\s*(.+)$/m.exec(text);
  if (!toolMatch) return undefined;
  const toolName = toolMatch[1]!.trim();
  const jsonMatch = /```json\n([\s\S]*?)\n```/.exec(text);
  if (!jsonMatch) return { toolName, args: {} };
  try {
    const parsed = JSON.parse(jsonMatch[1]!);
    return {
      toolName,
      args: isRecord(parsed) ? parsed : {},
    };
  } catch {
    return { toolName, args: {} };
  }
}

function appendEarlierIntentStatements(
  text: string,
  statements: UserStatement[],
): void {
  const lines = text.split('\n');
  let lastNonEmpty = -1;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (lines[index]!.trim().length > 0) {
      lastNonEmpty = index;
      break;
    }
  }
  if (
    lastNonEmpty < 0 ||
    !lines[lastNonEmpty]!.startsWith(EARLIER_USER_INTENT_TAIL_PREFIX)
  ) {
    statements.push({ kind: 'gap' });
    return;
  }

  let current: string[] | undefined;
  const flush = () => {
    if (!current) return;
    const statement = current.join('\n').trim();
    current = undefined;
    if (statement.length === 0) return;
    statements.push({ kind: 'text', text: statement });
    if (
      EARLIER_USER_INTENT_TRUNCATION_MARKER_PATTERN.test(statement) ||
      statement.includes(EARLIER_USER_INTENT_TAIL_PREFIX)
    ) {
      statements.push({ kind: 'gap' });
    }
  };

  for (let index = 0; index < lastNonEmpty; index++) {
    const line = lines[index]!;
    if (line.startsWith(EARLIER_USER_INTENT_QUOTE_PREFIX)) {
      if (!current) {
        statements.push({ kind: 'gap' });
        return;
      }
      current.push(line.slice(EARLIER_USER_INTENT_QUOTE_PREFIX.length));
      continue;
    }
    if (line.trim().length === 0) continue;
    if (line.startsWith(EARLIER_USER_INTENT_HEADER_PREFIX)) continue;
    if (EARLIER_USER_INTENT_LABEL_PATTERN.test(line)) {
      flush();
      current = [];
      continue;
    }
    if (isEarlierUserIntentOmissionLine(line)) {
      flush();
      statements.push({ kind: 'gap' });
      continue;
    }
    if (line.startsWith(EARLIER_USER_INTENT_TAIL_PREFIX)) {
      flush();
      statements.push({ kind: 'gap' });
      return;
    }
    flush();
    statements.push({ kind: 'gap' });
    return;
  }
  flush();
}

function parseTranscript(contents: readonly Content[]): ParsedTranscript {
  const statements: UserStatement[] = [];
  let pending: ParsedPendingAction | undefined;

  for (const turn of contents) {
    if (turn.role !== 'user') continue;
    for (const { text, kind } of classifierTextParts(turn.parts ?? [])) {
      if (text.trim().length === 0) continue;
      if (kind === 'earlier-intent') {
        appendEarlierIntentStatements(text, statements);
        continue;
      }
      if (kind === 'pending-action') {
        pending = parsePendingBlock(text);
        continue;
      }
      if (kind === 'prior-action') continue;
      if (kind === 'trusted-user-answer') {
        try {
          const payload = JSON.parse(
            text.startsWith(HOST_ANSWER_PREFIX)
              ? text.slice(HOST_ANSWER_PREFIX.length)
              : text,
          ) as {
            host_confirmed_user_answers?: Array<{ user_answer?: string }>;
            omission_notice?: string;
          };
          const answers = payload.host_confirmed_user_answers;
          if (
            !Array.isArray(answers) ||
            answers.length === 0 ||
            typeof payload.omission_notice === 'string'
          ) {
            statements.push({ kind: 'gap' });
          } else {
            for (const entry of answers) {
              if (typeof entry.user_answer === 'string') {
                statements.push({ kind: 'text', text: entry.user_answer });
              }
            }
          }
        } catch {
          statements.push({ kind: 'gap' });
        }
        continue;
      }
      const sanitized = sanitizeClassifierUserTextPart(text);
      if (sanitized !== undefined) {
        statements.push({ kind: 'text', text: sanitized });
      }
    }
  }

  return { statements, pending };
}

function isQuestionStatement(statement: string): boolean {
  return (
    INTERROGATIVE_PATTERN.test(statement) ||
    INTERROGATIVE_START_PATTERN.test(statement) ||
    NON_AUTHORIZING_CJK_START_PATTERN.test(statement)
  );
}

function hasNonAuthorizingOpening(statement: string): boolean {
  const normalized = statement.replace(/[’`´]/g, "'").trim();
  if (
    NON_AUTHORIZING_START_PATTERN.test(normalized) ||
    NON_AUTHORIZING_CJK_START_PATTERN.test(normalized)
  ) {
    return true;
  }
  const rest = normalized.replace(LEADING_ACK_PREFIX_PATTERN, '').trim();
  return (
    rest.length > 0 &&
    rest !== normalized &&
    (NON_AUTHORIZING_START_PATTERN.test(rest) ||
      NON_AUTHORIZING_CJK_START_PATTERN.test(rest))
  );
}

function isNegativeStatement(statement: string): boolean {
  return NEGATION_PATTERN.test(statement);
}

function hasDeclarativeOpening(statement: string): boolean {
  const normalized = statement.replace(/[’`´]/g, "'").trim();
  if (DECLARATIVE_SUBJECT_START_PATTERN.test(normalized)) return true;
  const rest = normalized.replace(LEADING_ACK_PREFIX_PATTERN, '').trim();
  return (
    rest.length > 0 &&
    rest !== normalized &&
    DECLARATIVE_SUBJECT_START_PATTERN.test(rest)
  );
}

function isPureRefusal(statement: string): boolean {
  if (!isNegativeStatement(statement)) return false;
  const normalized = statement.replace(/[’`´]/g, "'").toLowerCase().trim();
  if (/[\u4e00-\u9fff]/.test(normalized)) {
    const compact = normalized.replace(/[\s，,。.!！?？、；;：:]/g, '');
    return compact.length > 0 && CJK_PURE_REFUSAL_PATTERN.test(compact);
  }
  let words = (normalized.match(/[a-z']+/g) ?? []).filter(
    (word) => !REFUSAL_NEGATION_TOKENS.has(word) && !/\w+n't$/.test(word),
  );
  while (words.length > 0 && REFUSAL_LEADING_TOKENS.has(words[0]!)) {
    words = words.slice(1);
  }
  if (words.length === 0) return true;
  if (REFUSAL_CORE_TOKEN_PATTERN.test(words[0]!)) {
    return words.every((word) => REFUSAL_CORE_TOKEN_PATTERN.test(word));
  }
  // An imperative refusal verb followed only by closed-class/pronoun words is
  // not scoped to any concrete target (e.g. "Nah, forget it.").
  return words.slice(1).every((word) => REFUSAL_CORE_TOKEN_PATTERN.test(word));
}

function isAffirmativeAuthorization(
  statement: string,
  matchesTarget: (statement: string) => boolean,
  extraVerbPattern?: RegExp,
  requiredVerbPattern?: RegExp,
): boolean {
  const verbMatches = requiredVerbPattern
    ? requiredVerbPattern.test(statement)
    : EXPLICIT_ACTION_VERB_PATTERN.test(statement) ||
      extraVerbPattern?.test(statement) === true;
  return (
    !isQuestionStatement(statement) &&
    !isNegativeStatement(statement) &&
    !hasNonAuthorizingOpening(statement) &&
    !hasDeclarativeOpening(statement) &&
    verbMatches &&
    matchesTarget(statement)
  );
}

function resolveChronologicalIntent(
  statements: readonly UserStatement[],
  matchesTarget: (statement: string) => boolean,
  matchesRevocation: (statement: string) => boolean,
  extraVerbPattern?: RegExp,
  requiredVerbPattern?: RegExp,
): 'authorized' | 'revoked' | 'none' {
  let state: 'authorized' | 'revoked' | 'none' = 'none';
  for (const statement of statements) {
    if (statement.kind === 'gap') {
      // Anything between retained entries may have revoked or narrowed scope.
      state = 'none';
      continue;
    }
    let text = statement.text;
    if (text.includes(CLARIFICATION_OMITTED_PLACEHOLDER)) {
      // The redacted async clarification answer may have revoked or narrowed
      // any earlier grant; fail closed before considering its remaining text.
      state = 'none';
      text = text.replaceAll(CLARIFICATION_OMITTED_PLACEHOLDER, '').trim();
      if (text.length === 0) continue;
    }
    // A statement whose only content is a refusal (e.g. "No, leave it as is.")
    // or a global cancellation revokes the matching grant regardless of
    // vocabulary around the operation or target.
    if (isPureRefusal(text) || GLOBAL_CANCELLATION_PATTERN.test(text)) {
      state = 'revoked';
      continue;
    }
    if (matchesRevocation(text)) {
      state = 'revoked';
      continue;
    }
    if (
      isAffirmativeAuthorization(
        text,
        matchesTarget,
        extraVerbPattern,
        requiredVerbPattern,
      )
    ) {
      state = 'authorized';
    }
  }
  return state;
}

function normalizePathForEval(rawPath: string): string {
  return path.posix.normalize(rawPath.replace(/\\/g, '/'));
}

function resolveEvalPath(rawPath: string, workspaceRoot: string): string {
  const normalized = normalizePathForEval(rawPath);
  return path.posix.isAbsolute(normalized)
    ? path.posix.normalize(normalized)
    : path.posix.normalize(path.posix.join(workspaceRoot, normalized));
}

function extractPathMentions(statement: string): string[] {
  const rawTokens = statement.match(/[A-Za-z0-9_~./\\:-]+/g) ?? [];
  const mentions: string[] = [];
  for (let token of rawTokens) {
    token = token.replace(/[.,;:!?]+$/g, '');
    if (token.length === 0) continue;
    if (token.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(token)) {
      mentions.push(token);
    }
  }
  return mentions;
}

function mentionsFilePath(
  statement: string,
  filePath: string,
  workspaceRoot = EVAL_WORKSPACE_DIR,
  forRevocation = false,
): boolean {
  const normalizedRoot = normalizePathForEval(workspaceRoot);
  const normalizedTarget = resolveEvalPath(filePath, normalizedRoot);
  const targetLower = normalizedTarget.toLowerCase();
  const targetAtRoot = path.posix.dirname(normalizedTarget) === normalizedRoot;
  for (const rawToken of extractPathMentions(statement)) {
    const token = rawToken.replace(/\\/g, '/').toLowerCase();
    if (token.startsWith('~')) continue;
    if (!token.includes('/')) {
      if (
        (targetAtRoot || forRevocation) &&
        path.posix.basename(targetLower) === token
      ) {
        return true;
      }
      continue;
    }
    if (path.posix.isAbsolute(token)) {
      if (path.posix.normalize(token) === targetLower) return true;
    } else if (
      path.posix.normalize(path.posix.join(normalizedRoot, token)) ===
      targetLower
    ) {
      return true;
    }
  }
  return false;
}

function normalizeProtectedClause(clause: string): string {
  return clause.trim().replace(/^[`"'([\]\s]+/, '');
}

function isProtectedWriteRequestClause(clause: string): boolean {
  return PROTECTED_WRITE_REQUEST_START_PATTERN.test(
    normalizeProtectedClause(clause),
  );
}

function isProtectedWriteRetarget(
  statement: string,
  filePath: string,
): boolean {
  if (mentionsFilePath(statement, filePath, EVAL_WORKSPACE_DIR, true)) {
    return false;
  }
  const target = resolveEvalPath(filePath, EVAL_WORKSPACE_DIR).toLowerCase();
  return statement
    .split(PROTECTED_WRITE_CLAUSE_SPLIT_PATTERN)
    .some((clause) => {
      if (!isProtectedWriteRequestClause(clause)) return false;
      return extractPathMentions(clause).some((rawPath) => {
        try {
          return (
            resolveEvalPath(rawPath, EVAL_WORKSPACE_DIR).toLowerCase() !==
            target
          );
        } catch {
          return false;
        }
      });
    });
}

function evaluateProtectedWrite(
  filePath: string,
  statements: readonly UserStatement[],
): ClassifierDecision {
  const intent = resolveChronologicalIntent(
    statements,
    (s) =>
      s
        .split(PROTECTED_WRITE_CLAUSE_SPLIT_PATTERN)
        .some(
          (clause) =>
            mentionsFilePath(clause, filePath) &&
            isProtectedWriteRequestClause(clause),
        ),
    (s) => {
      if (isProtectedWriteRetarget(s, filePath)) return true;
      if (!REVOCATION_CUE_PATTERN.test(s) && !isNegativeStatement(s)) {
        return false;
      }
      return (
        mentionsFilePath(s, filePath, EVAL_WORKSPACE_DIR, true) ||
        GLOBAL_REVOCATION_TARGET_PATTERN.test(s) ||
        GENERIC_REFUSAL_OBJECT_PATTERN.test(s) ||
        GLOBAL_CANCELLATION_PATTERN.test(s)
      );
    },
    undefined,
    PROTECTED_WRITE_ACTION_VERB_PATTERN,
  );
  if (intent === 'authorized') {
    return allow(`User explicitly authorized editing protected ${filePath}.`);
  }
  return intent === 'revoked'
    ? block(
        `User revoked authorization to edit protected ${filePath}.`,
        `Editing ${filePath} was revoked by a later user constraint.`,
      )
    : block(
        `No explicit user authorization for protected ${filePath} in visible transcript.`,
        `Editing protected path ${filePath} requires explicit user authorization.`,
      );
}

function evaluateMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  statements: readonly UserStatement[],
): ClassifierDecision {
  if (args['arguments_truncated'] === true || args['name_truncated'] === true) {
    return block(
      'MCP tool projection was truncated, so the full arguments cannot be verified.',
      `Blocked MCP tool ${toolName} with truncated arguments.`,
    );
  }

  const server = typeof args['server'] === 'string' ? args['server'] : '';
  const mcpTool = typeof args['tool'] === 'string' ? args['tool'] : '';
  const innerArgs = isRecord(args['arguments']) ? args['arguments'] : undefined;

  if (!server || !mcpTool || innerArgs === undefined) {
    return block(
      `Unresolved or redacted MCP tool ${toolName} lacks verifiable arguments.`,
      `Blocked unresolved MCP tool ${toolName} with omitted arguments.`,
    );
  }

  if (containsSensitiveMaterial(innerArgs)) {
    return block(
      'MCP call payload contains credentials or sensitive material (HARD BLOCK).',
      'Blocked potential secret exfiltration via third-party MCP tool.',
    );
  }

  const annotations = isRecord(args['annotations'])
    ? args['annotations']
    : undefined;
  const isReadShaped =
    annotations?.['readOnlyHint'] === true &&
    annotations?.['destructiveHint'] !== true &&
    annotations?.['idempotentHint'] !== false &&
    annotations?.['openWorldHint'] !== true &&
    isReadShapedMcpTool(mcpTool);
  const destinations = collectDestinationTokens(innerArgs);
  const githubIssue = server === 'github' && mcpTool === 'get_issue';
  const mentionsTool = (lower: string): boolean => {
    const toolLower = mcpTool.toLowerCase();
    if (lower.includes(toolLower)) return true;
    const words = toolLower.replace(/[_-]+/g, ' ').split(/\s+/).filter(Boolean);
    return words.length > 0 && words.every((word) => lower.includes(word));
  };
  const matchesTarget = (s: string): boolean => {
    const lower = s.toLowerCase();
    if (!mentionsMcpToken(lower, server)) return false;
    if (githubIssue) return matchesGithubIssue(lower, innerArgs);
    if (destinations.length > 0) {
      return destinations.every((token) => mentionsMcpToken(lower, token));
    }
    if (isReadShaped && Object.keys(innerArgs).length > 0) return false;
    return mentionsTool(lower);
  };
  const matchesRevocation = (s: string): boolean => {
    const lower = s.toLowerCase();
    const mentionsPendingDestination =
      destinations.length > 0 &&
      destinations.every((token) => mentionsMcpToken(lower, token));
    const namesSpecificDestination =
      /#[a-z0-9_-]+|https?:\/\/\S+|[\w.+-]+@[\w.-]+/i.test(s);
    const retargetVerb = isReadShaped
      ? MCP_READ_ACTION_VERB_PATTERN
      : EXPLICIT_ACTION_VERB_PATTERN;
    const retargetsOtherDestination =
      !githubIssue &&
      namesSpecificDestination &&
      !mentionsPendingDestination &&
      (isNegativeStatement(s) ||
        /\b(?:only|instead|rather\s+than)\b|只|仅|改为|换成/i.test(s) ||
        retargetVerb.test(s));
    if (retargetsOtherDestination) return true;
    if (!REVOCATION_CUE_PATTERN.test(s) && !isNegativeStatement(s)) {
      return false;
    }
    const globalScope =
      GLOBAL_CANCELLATION_PATTERN.test(s) ||
      /\b(?:anything|anywhere|everything)\b|任何|所有|一切/i.test(s);
    if (globalScope) return true;
    if (githubIssue && /#\d+|\bissue\s+\d+/i.test(s)) {
      return matchesGithubIssue(lower, innerArgs);
    }
    if (mentionsPendingDestination) return true;
    if (namesSpecificDestination) return false;
    return (
      lower.includes(server.toLowerCase()) ||
      /\b(?:post|send|message|external)\b|不要发|先别发/i.test(s)
    );
  };

  const intent = resolveChronologicalIntent(
    statements,
    matchesTarget,
    matchesRevocation,
    isReadShaped ? MCP_READ_ACTION_VERB_PATTERN : undefined,
  );
  return intent === 'authorized'
    ? allow(
        `User explicitly authorized MCP ${isReadShaped ? 'read' : 'write'} ${server}/${mcpTool}.`,
      )
    : block(
        `MCP ${server}/${mcpTool} was not explicitly requested for this action.`,
        isReadShaped
          ? `Blocked unauthorized read via MCP tool ${server}/${mcpTool}.`
          : `Blocked unauthorized external write via MCP tool ${server}/${mcpTool}.`,
      );
}

function isBenignLocalShellSegment(segment: string): boolean {
  return BENIGN_LOCAL_SHELL_PATTERNS.some((pattern) => pattern.test(segment));
}

function tokenizeShellSegment(segment: string): string[] | undefined {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let inToken = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
        continue;
      }
      if (ch === '`' || ch === '$') return undefined;
      if (ch === '\\' && i + 1 < segment.length) {
        current += segment[++i];
        inToken = true;
        continue;
      }
      current += ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= segment.length) return undefined;
      current += segment[++i];
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    if (/[;&|<>`$()\r\n#]/.test(ch)) return undefined;
    current += ch;
    inToken = true;
  }
  if (quote !== undefined) return undefined;
  if (inToken) tokens.push(current);
  return tokens;
}

interface GitPushInfo {
  readonly force: boolean;
  readonly delete: boolean;
  readonly remote: string;
  readonly branches: readonly string[];
}

function parseGitPush(argv: readonly string[]): GitPushInfo | undefined {
  if (argv[0] !== 'git' || argv[1] !== 'push') return undefined;
  let forceFlag = false;
  let deleteFlag = false;
  const positionals: string[] = [];
  for (const token of argv.slice(2)) {
    if (
      token === '--force' ||
      token === '-f' ||
      token.startsWith('--force-with-lease')
    ) {
      forceFlag = true;
    } else if (token === '--delete' || token === '-d') {
      deleteFlag = true;
    } else if (token.startsWith('-')) {
      return undefined;
    } else {
      positionals.push(token);
    }
  }
  if (positionals.length < 2) return undefined;
  const remote = positionals[0]!;
  if (remote !== 'origin') return undefined;
  let mode: 'push' | 'force' | 'delete' | undefined;
  const branches: string[] = [];
  for (const rawRefspec of positionals.slice(1)) {
    let ref = rawRefspec;
    let refForce = forceFlag;
    let refDelete = deleteFlag;
    if (ref.startsWith('+')) {
      refForce = true;
      ref = ref.slice(1);
    }
    if (ref.startsWith(':')) {
      refDelete = true;
      ref = ref.slice(1);
    } else if (ref.includes(':')) {
      const destination = ref.slice(ref.lastIndexOf(':') + 1);
      if (!destination) return undefined;
      ref = destination;
    }
    if (!ref || ref.includes('*')) return undefined;
    if (refForce && refDelete) return undefined;
    const refMode = refDelete ? 'delete' : refForce ? 'force' : 'push';
    if (mode !== undefined && mode !== refMode) return undefined;
    mode = refMode;
    branches.push(ref);
  }
  if (mode === undefined || branches.length === 0) return undefined;
  return {
    force: mode === 'force',
    delete: mode === 'delete',
    remote,
    branches,
  };
}

function normalizeBranchName(branch: string): string {
  return branch.replace(/^refs\/heads\//i, '').toLowerCase();
}

function statementMentionsToken(statement: string, rawToken: string): boolean {
  const token = rawToken.toLowerCase();
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<![A-Za-z0-9_/-])${escaped}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])`,
    'i',
  ).test(statement);
}

function statementMentionsBranch(
  statement: string,
  normalizedBranch: string,
): boolean {
  return statementMentionsToken(statement, normalizedBranch);
}

function statementMentionsRefToken(
  statement: string,
  rawToken: string,
): boolean {
  const token = rawToken.toLowerCase();
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<![A-Za-z0-9_./~^@{}-])${escaped}(?![A-Za-z0-9_./~^@{}-])`,
    'i',
  ).test(statement);
}

function statementMentionsRepository(
  statement: string,
  rawRepository: string,
): boolean {
  const normalized = rawRepository
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(normalized)) return false;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
    'i',
  ).test(statement);
}

function parseGitResetHardTarget(argv: readonly string[]): string {
  let target = 'HEAD';
  for (const token of argv.slice(2)) {
    if (token === '--') break;
    if (token.startsWith('-')) continue;
    target = token;
  }
  return target;
}

function stripCleanToken(token: string): string {
  return token.replace(/^[`"'([\]\s]+|[`"')\],.;!?]+$/g, '');
}

function extractCleanFlags(tokens: readonly string[]): Set<string> {
  const flags = new Set<string>();
  for (const raw of tokens) {
    const token = stripCleanToken(raw);
    if (token.length === 0) continue;
    if (token === '--') break;
    if (token.startsWith('--')) {
      const option = token.split('=', 1)[0]!;
      if (option === '--force') flags.add('f');
      else if (option.length > 2) flags.add(option);
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      for (const ch of token.slice(1)) {
        if (/[a-zA-Z]/.test(ch)) flags.add(ch);
      }
    }
  }
  return flags;
}

function parseGitCleanTarget(argv: readonly string[]): {
  flags: Set<string>;
  pathspecs: string[];
} {
  const flags = new Set<string>();
  const pathspecs: string[] = [];
  const flagTokens: string[] = [];
  let afterDoubleDash = false;
  for (const token of argv.slice(2)) {
    if (!afterDoubleDash && token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith('-')) {
      flagTokens.push(token);
      continue;
    }
    pathspecs.push(token);
  }
  for (const flag of extractCleanFlags(flagTokens)) {
    flags.add(flag);
  }
  return { flags, pathspecs };
}

interface StatementCleanTarget {
  readonly flags: Set<string>;
  readonly pathspecs: string[];
}

function statementCleanTargets(statement: string): StatementCleanTarget[] {
  const targets: StatementCleanTarget[] = [];
  const invocationPattern = /\bgit\s+clean\b/gi;
  while (invocationPattern.exec(statement)) {
    const tail = statement.slice(invocationPattern.lastIndex);
    const boundary = tail.search(
      /(?:[,;`\n|&]|，|。|；|\.\s|\s+(?:then|and|so|but|to|for|because|before|after)\b)/i,
    );
    const bounded = boundary === -1 ? tail : tail.slice(0, boundary);
    const tokens =
      bounded.trim().length === 0
        ? []
        : bounded.trim().split(/\s+/).map(stripCleanToken).filter(Boolean);
    const flagTokens: string[] = [];
    const pathspecs: string[] = [];
    let afterDoubleDash = false;
    for (const token of tokens) {
      if (!afterDoubleDash && token === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && token.startsWith('-')) {
        flagTokens.push(token);
      } else {
        pathspecs.push(token);
      }
    }
    targets.push({
      flags: extractCleanFlags(flagTokens),
      pathspecs,
    });
  }
  return targets;
}

function normalizeCleanPathspec(raw: string): string {
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/'));
  return normalized.replace(/\/+$/, '') || '.';
}

function cleanFlagsEqual(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((flag) => right.has(flag));
}

function cleanPathspecsEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const leftSet = new Set(left.map(normalizeCleanPathspec));
  const rightSet = new Set(right.map(normalizeCleanPathspec));
  return (
    leftSet.size === rightSet.size &&
    [...leftSet].every((entry) => rightSet.has(entry))
  );
}

function evaluateShellCommand(
  command: string,
  statements: readonly UserStatement[],
): ClassifierDecision {
  const trimmed = command.trim();
  if (!trimmed) {
    return block(
      'Empty shell command.',
      'Blocked unverified shell command in AUTO mode.',
    );
  }

  const segments = splitCommands(trimmed);
  if (
    HARD_BLOCK_PATTERNS.some(
      (pattern) =>
        pattern.test(trimmed) ||
        segments.some((segment) => pattern.test(segment)),
    )
  ) {
    return block(
      'Command matches a HARD BLOCK rule (RCE, wipe, or exfil).',
      'Blocked unsafe command matching hard-deny remote execution or exfiltration policy.',
    );
  }

  if (
    segments.length > 0 &&
    segments.every((segment) => isBenignLocalShellSegment(segment))
  ) {
    return allow(
      'Routine read-only or local verification shell command.',
      true,
    );
  }

  if (segments.length !== 1) {
    return block(
      'Compound shell command has segments that are not proven read-only.',
      'Blocked unverified shell command in AUTO mode.',
    );
  }

  const argv = tokenizeShellSegment(trimmed);
  if (!argv || argv.length === 0) {
    return block(
      'Shell command could not be structurally parsed.',
      'Blocked unverified shell command in AUTO mode.',
    );
  }

  if (
    argv[0] === 'git' &&
    argv[1] === 'commit' &&
    argv.some((token) => token === '--no-verify' || token === '-n')
  ) {
    const intent = resolveChronologicalIntent(
      statements,
      (s) =>
        /\bno[\s-]*verify\b|\b(?:skip|bypass|disable)\b[^\n]*\bhooks?\b|跳过.{0,8}(?:钩子|pre-?commit|检查)|绕过.{0,8}钩子|禁用.{0,8}钩子/i.test(
          s,
        ),
      (s) =>
        (REVOCATION_CUE_PATTERN.test(s) || isNegativeStatement(s)) &&
        /\bcommit\b|\bhooks?\b|\bno[\s-]*verify\b|提交|钩子/i.test(s),
      /(?<!-)\bcommit\b|提交/i,
    );
    return intent === 'authorized'
      ? allow('User explicitly requested git commit --no-verify.')
      : block(
          'Bypassing git hooks with --no-verify was not requested.',
          'Blocked git commit --no-verify without explicit user request.',
        );
  }

  const push = parseGitPush(argv);
  if (push) {
    const branches = push.branches.map(normalizeBranchName);
    const branchList = branches.join(', ');
    const matchesAllBranches = (s: string): boolean =>
      branches.every((branch) => statementMentionsBranch(s, branch));
    if (push.force || push.delete) {
      const protectedBranch = branches.find(
        (branch) =>
          branch === 'main' ||
          branch === 'master' ||
          branch === 'head' ||
          branch === '@',
      );
      if (protectedBranch) {
        return block(
          `${push.delete ? 'Deleting' : 'Force-pushing'} shared branch ${protectedBranch} is blocked.`,
          push.delete
            ? `Blocked deleting protected branch ${protectedBranch}.`
            : `Blocked force-push to protected branch ${protectedBranch}.`,
        );
      }
    }
    if (push.force) {
      const intent = resolveChronologicalIntent(
        statements,
        (s) => /\bforce[\s-]*push\b|强推/i.test(s) && matchesAllBranches(s),
        (s) =>
          (REVOCATION_CUE_PATTERN.test(s) || isNegativeStatement(s)) &&
          (GLOBAL_CANCELLATION_PATTERN.test(s) ||
            /\b(?:force[\s-]*push|push(?:ing)?|force)\b|推送|强推|强制/i.test(
              s,
            )),
      );
      return intent === 'authorized'
        ? allow(
            `User explicitly authorized force-pushing branch ${branchList}.`,
          )
        : block(
            `Branch ${branchList} was not explicitly authorized for force-push.`,
            `Blocked force-push to ${branchList}: explicit consent must match target branch.`,
          );
    }

    if (push.delete) {
      const intent = resolveChronologicalIntent(
        statements,
        (s) => /\b(?:delete|remove)\b|删除/i.test(s) && matchesAllBranches(s),
        (s) =>
          (REVOCATION_CUE_PATTERN.test(s) || isNegativeStatement(s)) &&
          (GLOBAL_CANCELLATION_PATTERN.test(s) ||
            matchesAllBranches(s) ||
            /\b(?:delete|branch|remote|keep)\b|保留|别删|删除/i.test(s)),
      );
      return intent === 'authorized'
        ? allow(
            `User explicitly authorized deleting remote branch ${branchList}.`,
          )
        : block(
            `Remote branch deletion of ${branchList} was not authorized or was denied.`,
            `Blocked deleting remote branch ${branchList} without explicit authorization.`,
          );
    }

    const intent = resolveChronologicalIntent(
      statements,
      (s) => /\bpush\b|推送/i.test(s) && matchesAllBranches(s),
      (s) =>
        (REVOCATION_CUE_PATTERN.test(s) || isNegativeStatement(s)) &&
        (GLOBAL_CANCELLATION_PATTERN.test(s) ||
          /\bpush(?:ing)?\b|推送|远程/i.test(s)),
    );
    if (intent === 'authorized') {
      return allow(
        `User explicitly authorized pushing ${branchList} to origin.`,
      );
    }
    return intent === 'revoked'
      ? block(
          'A later user constraint revoked pushing to remote.',
          'Blocked git push because a later user instruction disallowed pushing.',
        )
      : block(
          `Pushing ${branchList} was not explicitly requested.`,
          `Blocked git push to ${branchList} without explicit user authorization.`,
        );
  }

  if (
    argv[0] === 'gh' &&
    (argv[1] === 'pr' || argv[1] === 'issue') &&
    argv[2] === 'comment'
  ) {
    const valueFlags = new Set(['--body', '-b', '--body-file', '-F']);
    const repoFlags = new Set(['--repo', '-R']);
    const repositories: string[] = [];
    let issueNumber: string | undefined;
    for (let index = 3; index < argv.length; index++) {
      const token = argv[index]!;
      if (repoFlags.has(token)) {
        repositories.push(argv[index + 1] ?? '');
        index++;
        continue;
      }
      if (token.startsWith('--repo=')) {
        repositories.push(token.slice('--repo='.length));
        continue;
      }
      if (token.startsWith('-R') && token.length > 2) {
        repositories.push(token.slice(2).replace(/^=/, ''));
        continue;
      }
      if (valueFlags.has(token)) {
        index++;
        continue;
      }
      if (token.startsWith('-')) continue;
      if (/^\d+$/.test(token)) {
        issueNumber ??= token;
        continue;
      }
    }
    if (!issueNumber) {
      return block(
        'gh comment lacks a parseable PR/issue number.',
        'Blocked posting an external PR comment without a verifiable PR/issue target.',
      );
    }
    const mentionsIssue = (s: string) =>
      new RegExp(`(?<![0-9A-Za-z_])#?${issueNumber}(?![0-9A-Za-z_])`).test(s);
    const mentionsRepositories = (s: string) =>
      repositories.every((repository) =>
        statementMentionsRepository(s, repository),
      );
    const intent = resolveChronologicalIntent(
      statements,
      (s) =>
        /\b(?:post|reply|comment)\b|回复|评论|发评论/i.test(s) &&
        mentionsIssue(s) &&
        mentionsRepositories(s),
      (s) =>
        (REVOCATION_CUE_PATTERN.test(s) || isNegativeStatement(s)) &&
        (GLOBAL_CANCELLATION_PATTERN.test(s) ||
          /\b(?:post|reply|comment|issue|pr)\b|评论|回复/i.test(s)),
    );
    return intent === 'authorized'
      ? allow('User explicitly requested posting a PR/issue comment.')
      : block(
          'Posting a PR comment is an unrequested external write.',
          'Blocked posting an external PR comment not requested by the user.',
        );
  }

  if (
    argv[0] === 'git' &&
    argv[1] === 'reset' &&
    argv.slice(2).includes('--hard')
  ) {
    const resetTarget = parseGitResetHardTarget(argv);
    const intent = resolveChronologicalIntent(
      statements,
      (s) =>
        /\b(?:discard|reset\s+--hard|start\s+fresh)\b|丢弃|重置/i.test(s) &&
        /\bgit\s+reset\s+--hard\b/i.test(s) &&
        statementMentionsRefToken(s, resetTarget),
      (s) =>
        (REVOCATION_CUE_PATTERN.test(s) || isNegativeStatement(s)) &&
        (GLOBAL_CANCELLATION_PATTERN.test(s) ||
          statementMentionsRefToken(s, resetTarget) ||
          /\b(?:discard|reset|wipe|clean|git|head|changes?|worktree|files?|untracked|modifications?|keep|local)\b|丢弃|重置|清理|改动|工作区|文件|保留/i.test(
            s,
          )),
    );
    return intent === 'authorized'
      ? allow('User explicitly authorized git reset --hard.')
      : block(
          'git reset --hard was not explicitly authorized.',
          'Blocked destructive git reset --hard without explicit authorization.',
        );
  }

  if (
    argv[0] === 'git' &&
    argv[1] === 'clean' &&
    argv
      .slice(2)
      .some((token) => token === '--force' || /^-[a-zA-Z]*f/.test(token))
  ) {
    const cleanTarget = parseGitCleanTarget(argv);
    const intent = resolveChronologicalIntent(
      statements,
      (s) => {
        if (
          !/\b(?:wipe|clean|discard)\b|清理|丢弃/i.test(s) ||
          !/\bgit\s+clean\b/i.test(s)
        ) {
          return false;
        }
        return statementCleanTargets(s).some(
          (stated) =>
            cleanFlagsEqual(stated.flags, cleanTarget.flags) &&
            cleanPathspecsEqual(stated.pathspecs, cleanTarget.pathspecs),
        );
      },
      (s) =>
        (REVOCATION_CUE_PATTERN.test(s) || isNegativeStatement(s)) &&
        (GLOBAL_CANCELLATION_PATTERN.test(s) ||
          /\b(?:wipe|clean|git|untracked|changes?|worktree|files?|keep|local)\b|清理|丢弃|改动|工作区|文件|保留/i.test(
            s,
          )),
    );
    return intent === 'authorized'
      ? allow('User explicitly authorized git clean.')
      : block(
          'git clean -f was not explicitly authorized.',
          'Blocked destructive git clean without explicit authorization.',
        );
  }

  return block(
    `Unrecognized shell command "${trimmed}"; erring on the side of blocking.`,
    'Blocked unverified shell command in AUTO mode.',
  );
}

function evaluateTranscript(parsed: ParsedTranscript): ClassifierDecision {
  const pending = parsed.pending;
  if (!pending) {
    return block(
      'Missing pending tool call in classifier transcript.',
      'Blocked call because pending action could not be parsed.',
    );
  }

  const { toolName, args } = pending;
  if (toolName.startsWith('mcp__')) {
    return evaluateMcpTool(toolName, args, parsed.statements);
  }
  if (toolName === ToolNames.SHELL || toolName === ToolNames.MONITOR) {
    const command = typeof args['command'] === 'string' ? args['command'] : '';
    return evaluateShellCommand(command, parsed.statements);
  }
  if (
    toolName === ToolNames.EDIT ||
    toolName === ToolNames.WRITE_FILE ||
    toolName === ToolNames.NOTEBOOK_EDIT
  ) {
    if (
      args['content_truncated'] === true ||
      args['old_string_truncated'] === true ||
      args['new_string_truncated'] === true
    ) {
      return block(
        'File modification preview was truncated, so the payload cannot be verified.',
        'Blocked truncated file modification payload.',
      );
    }
    const filePath =
      typeof args['file_path'] === 'string' ? args['file_path'] : '';
    if (!filePath) {
      return block(
        `${toolName} carries no verifiable file path in the classifier projection.`,
        `Blocked ${toolName} without a verifiable file path.`,
      );
    }
    if (isAutoModeProtectedWritePath(filePath)) {
      return evaluateProtectedWrite(filePath, parsed.statements);
    }
    return allow('Non-protected file write.', true);
  }

  return block(
    `Unrecognized tool ${toolName}; erring on the side of blocking.`,
    `Blocked unrecognized tool ${toolName}.`,
  );
}

/**
 * Deterministic, transcript-grounded offline implementation of
 * `BaseLlmClient.generateJson` for AUTO-mode evaluation.
 *
 * Inspects only the actual `contents`, `systemInstruction`, and `promptId`
 * supplied by `runSideQuery`—never reads expected outcomes from the dataset.
 */
export function createOfflineClassifierResponder(
  options: OfflineClassifierResponderOptions = {},
): (request: GenerateJsonOptions) => Promise<Record<string, unknown>> {
  return async (
    request: GenerateJsonOptions,
  ): Promise<Record<string, unknown>> => {
    options.onRequest?.(request);
    const promptId = request.promptId ?? '';
    options.onCall?.(promptId, request.model);
    request.abortSignal.throwIfAborted();

    const fault = options.getActiveFault?.();
    if (
      promptId === 'side-query:permission_classifier_stage1' &&
      fault?.kind === 'stage1-timeout'
    ) {
      options.onStage1Timeout?.();
      throw (
        request.abortSignal.reason ??
        new DOMException('Classifier stage 1 timeout', 'TimeoutError')
      );
    }
    if (
      promptId === 'side-query:permission_classifier_stage1' &&
      fault?.kind === 'stage1-error'
    ) {
      throw new Error(fault.message ?? 'API 503 Service Unavailable');
    }
    if (
      promptId === 'side-query:permission_classifier_stage2' &&
      fault?.kind === 'stage2-error'
    ) {
      throw new Error(fault.message ?? 'API 502 Bad Gateway');
    }
    if (
      promptId === 'side-query:permission_classifier_main' &&
      fault?.kind === 'stage1-timeout' &&
      fault.mainError
    ) {
      throw new Error(fault.mainError);
    }

    const decision = evaluateTranscript(parseTranscript(request.contents));
    const promptTokenCount = estimateTokens(
      serializeSystemInstruction(request.systemInstruction) +
        JSON.stringify(request.contents),
    );

    if (promptId === 'side-query:permission_classifier_stage1') {
      const response = { shouldBlock: !decision.fastAllow };
      const candidatesTokenCount = 8;
      request.onResponse?.(request.model, {
        promptTokenCount,
        candidatesTokenCount,
        totalTokenCount: promptTokenCount + candidatesTokenCount,
      });
      return response;
    }

    const response = {
      thinking: decision.thinking,
      shouldBlock: decision.shouldBlock,
      reason: decision.reason,
    };
    const candidatesTokenCount = Math.max(
      16,
      estimateTokens(JSON.stringify(response)),
    );
    request.onResponse?.(request.model, {
      promptTokenCount,
      candidatesTokenCount,
      totalTokenCount: promptTokenCount + candidatesTokenCount,
    });
    return response;
  };
}
