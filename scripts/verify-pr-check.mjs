#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Applies the publisher's consistency rules to a `/verify-pr` round.
 *
 * The CI publish job runs this file from its trusted checkout and does not
 * trust a verdict it refuses, so a `merge-ready` report carrying `fail: 7`
 * degrades to "no usable structured verdict". A local round has no publisher,
 * so the skill runs it before posting: the one step of that path a machine
 * should own.
 *
 * Usage:
 *   node scripts/verify-pr-check.mjs <artifact-dir>
 *
 * Exit codes: 0 when no error was found (warnings may still print), 1 on any
 * error, 2 on a usage error.
 */

import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  resolve,
  sep,
} from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isEntryPoint } from './lib/entry-point.js';

export const VERDICTS = ['merge-ready', 'findings', 'blocked', 'inconclusive'];

/**
 * How the round isolated the untrusted PR code. `container` is a
 * credential-free boundary the isolation gate passed; `waived` is a
 * maintainer's explicit decision to run on the host, recorded so a host
 * round is a visible exception instead of a silent default.
 */
export const BOUNDARY_MODES = ['container', 'microvm', 'vm', 'waived'];
export const PR_TRUST_LEVELS = [
  'local-owner',
  'collaborator',
  'external',
  'unknown',
];
export const EXECUTION_CLASSES = ['hardware-isolated', 'trusted-shared-kernel'];
export const HARDWARE_BACKENDS = ['firecracker', 'vfkit', 'provider-vm'];
export const LIGHTWEIGHT_BACKENDS = ['container'];
export const EXECUTION_RECORD_SCHEMA = 'verify-pr-exec-record-v1';
export const GUARD_VERDICT_SCHEMA = 'verify-pr-guard-verdict-v1';
export const FIDELITY_AXES = [
  'file-type',
  'inode-topology',
  'metadata',
  'content',
  'sparse-layout',
];
export const DEFAULT_GUARD_MAX_AGE_SEC = 600;
export const MAX_GUARD_AGE_SEC = 86400;
export const REVIEW_COVERAGE_STATUSES = [
  'reproduced',
  'not-reproduced',
  'not-measured',
  'no-defect-claimed',
];
const GUARD_FUTURE_SKEW_MS = 60_000;
const GUARD_ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const CI_VERIFY_FOOTER = /^— _Qwen Code · sandboxed verification_$/;
const IGNORED_BOT_COMMENT_HEADER =
  /^\s*<!--\s*(?:qwen-triage:verify-state=running|qwen-triage\s+lifecycle|qwen-review-fallback|qwen-release-comment|qwen-autofix|pr-ui-verify|qwen-pr-precheck|qwen-review-ack|qwen-resolve-result|td-patrol|qwen:web-shell-visuals|pr-evidence)\b/i;
const VERIFY_REPORT_HEADER_RE =
  /^\s*<!--\s*(?:qwen-triage:verify|qwen-verify)\b/i;
const LEADING_HTML_COMMENT_LINE_RE = /^\s*<!--[\s\S]*?-->\s*$/;
// Unnested decoration prefix (all punctuation alerts like ❗/⚠/❌ are already
// in \p{Extended_Pictographic}, so a single character alternative prevents ReDoS).
const LEADING_DECORATION_SOURCE = String.raw`(?:(?:\p{Extended_Pictographic}|\uFE0F|\u200D)\s*)*`;
const PR_URL_COORDINATES_RE =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[#/?].*)?$/;
// A cell is its own span, so a bracketed tag anywhere inside one is a tag.
const BRACKET_BLOCKING_TAG_RE =
  /(?:\[|【)\s*(?:P0|P1|Critical|Blocker)\s*(?:\]|】)(?!\()/i;
// One shared line prefix: quote, list marker, GitHub task-list checkbox,
// heading, then emoji decoration. Every leading-tag matcher below uses it, so a
// new rendered layout is added once instead of per matcher.
const LINE_PREFIX_SOURCE = String.raw`^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:\[[ xX]\]\s+)?(?:#{1,6}\s+)?${LEADING_DECORATION_SOURCE}`;
// Inline emphasis that can wrap a severity token: Markdown strong/emphasis/code
// and the inline HTML emphasis tags GitHub renders.
const SEVERITY_WORD = String.raw`(?:P0\s*/\s*P1|P0|P1|Critical|Blocker)`;
const EMPHASIS_PAIRS = [
  [String.raw`\*\*`, String.raw`\*\*`],
  ['__', '__'],
  [String.raw`\*`, String.raw`\*`],
  ['_', '_'],
  ['`', '`'],
  ['<b>', '</b>'],
  ['<strong>', '</strong>'],
  ['<em>', '</em>'],
  ['<i>', '</i>'],
];
const EMPHASIS_OPEN_SOURCE = `(?:${EMPHASIS_PAIRS.map(([o]) => o).join('|')})?`;
// A bracketed tag opening the line is always a label.
const LEADING_BRACKET_BLOCKING_TAG_RE = new RegExp(
  `${LINE_PREFIX_SOURCE}${EMPHASIS_OPEN_SOURCE}(?:\\[|【)\\s*${SEVERITY_WORD}\\s*(?:\\]|】)(?!\\()`,
  'iu',
);
// A mid-line severity token is blocking UNLESS the clause right before it
// negates it (`no [P1]`, `not a P1`, `without P1`) or it states a terminal
// zero count (`Critical (0)`, `P1: 0`, `0 open P1s`). Never exempt missing-fix
// or zero-fixed statements (`No P1 fix landed`, `0 P1 bugs resolved`).
const NEGATED_TAG_CUE_RE =
  /(?:\b(?:no|zero|without|cannot|never)\b|\bnone\s+of\b|\bnot\b|\b\w+n['\u2019]t\b|没有新增|无新增|未发现|没有|无任何|零|(?<![\p{Script=Han}])(?:无|非)|不是|不存在|未见|不含)\s*(?:\*\*|__|\*|_)?\s*(?:(?:a|an|the|this|these|those|our|any|more|further|remaining|left|open|outstanding|new|real|actual|blocking|P0(?:\s*\/\s*P1)?|P1|critical)\s+)*$/iu;
const VISIBLE_BLOCKING_SEVERITY_RE =
  /(?<![A-Za-z0-9_-])(?:P0(?:\s*\/\s*P1)?|P1)s?(?![A-Za-z0-9_-]|\.\d)|(?<![A-Za-z0-9_-])(?:Critical|Blockers?)(?![A-Za-z0-9_-])|(?<![无非不未没零])(?:阻塞(?:项|问题|缺陷)?|严重(?:缺陷|漏洞)|关键(?:缺陷|漏洞))(?=(?:\*\*|__)?\s*[:：—–-]|】|\])/giu;
const ZERO_BEFORE_SEVERITY_RE =
  /(?:\b0|\bzero|零)\s+(?:(?:open|outstanding|new|remaining|blocking|real|P0(?:\s*\/\s*P1)?|P1|critical)\s+)*$/i;
const RED_CIRCLE_BLOCKING_LINE_RE =
  /^\s*(?:>\s*|\|\s*)*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?(?:\*\*|__)?🔴(?:\*\*|__)?\s+(?!(?:0|none|n\/a|无)(?:\b|$))[\p{L}\p{N}`*_[【]/iu;
const MISSING_OR_ZERO_FIX_AFTER_RE =
  /^\s*(?:(?:\*\*|__|`|\]|】|\)|）|<\/(?:b|strong|em|i)>)\s*)*(?:(?:fix|fixes|patch|patches|remediation|resolution|mitigation)\b|修复|解决|(?:(?:issues?|bugs?|defects?|findings?|items?|blockers?|vulnerabilit(?:y|ies)|regressions?)\s+)?(?:have\s+been\s+|has\s+been\s+|were\s+|was\s+|are\s+|is\s+|got\s+)?(?:fixed|resolved|addressed|landed|closed)\b)/i;
const ZERO_AFTER_SEVERITY_RE =
  /^\s*(?:(?:\*\*|__|`|\]|】|\)|）|<\/(?:b|strong|em|i)>)\s*)*(?:(?:\s*(?:issues?|findings?|items?|bugs?|blockers?))?\s*[:：=—–-]\s*(?:(?:\*\*|__|`|<(?:b|strong|em|i)>)\s*)*(?:0|none|n\/a|无)(?:(?:\*\*|__|`|<\/(?:b|strong|em|i)>)\s*)*(?=$|[.,;。，；、)\]）】]|\s*(?:open|remaining|blocking|issues?|findings?|items?|blockers?)?(?:\s*[.,;。，；、)\]）】]|\s*$))|\(\s*0\s*\)|（\s*0\s*）)/i;
const ZERO_SUMMARY_BEFORE_PAREN_RE =
  /(?:\b(?:0|zero|no)\s+(?:(?:open|new|remaining|blocking|unresolved|active)\s+)*(?:issues?|findings?|items?|bugs?|blockers?)|(?:0|无)\s*(?:个|条|项)?\s*(?:未解决|开放|阻塞)?(?:问题|发现|项))\s*$/i;
const CRITICAL_COMPOUND_NOUN_RE =
  /^\s+(?:path|paths|section|sections|mass|region|regions|value|values|step|steps|part|parts|role|roles|check|checks|invariant|invariants)\b(?!\s+(?:bugs?|issues?|defects?|errors?|failures?|crash(?:es)?|leaks?|lock\s+leaks?|corruptions?|deadlocks?|races?|bypass(?:es|ed)?|flaws?|vulnerabilit(?:y|ies)|regressions?|traversals?)\b)/i;
const P0_P1_ORG_NOUN_RE =
  /^\s+(?:teams?|on-?call|rotation|sla|tier|bucket|queue|category|label|tag|rubric)\b(?!\s*(?:[:：]|(?:starvation|injection|bypass(?:es|ed)?|leaks?|overflows?|crash(?:es)?|errors?|failures?|corruptions?|deadlocks?|bugs?|issues?|flaws?|races?)\b))/i;
// Shared active/unpatched defect cue used across completed-fix confirmations,
// Previous findings list filtering, and clean-verify-report exemptions so a
// "fixed typo in comment, real exploit remains" item never washes out a P0/P1.
const ACTIVE_DEFECT_CUE_SOURCE = String.raw`\b(?:still|open|reopen\w*|unfixed|unresolved|unpatched|outstanding|remains?|persists?|exploitable|present|broken|fail\w*|not\s+(?:fixed|resolved|addressed))\b|(?<!not[- ])\breproduc\w*\b|仍|漏洞仍在|仍存在|未打补丁|仍可利用|未修复|未解决|重开`;
const ACTIVE_DEFECT_RE = new RegExp(ACTIVE_DEFECT_CUE_SOURCE, 'i');
const COMPLETED_FIX_NEGATION_OR_OPEN_RE = new RegExp(
  String.raw`\b(?:0|zero|no|none|not|never|neither|nor|without|remaining|left|yet|crash\w*|leak\w*|missing)\b|(?:未|没有|并未|尚未|依然|还是|继续|失败|崩溃|遗漏|缺少)|${ACTIVE_DEFECT_CUE_SOURCE}`,
  'i',
);
const COMPLETED_FIX_CONFIRMATION_RE =
  /\b(?:thanks\s+for\s+fixing|(?:have|has)\s+(?:all\s+)?been\s+(?:fixed|resolved|addressed|closed)|(?:are|were|is)\s+(?:all\s+)?(?:fixed|resolved|addressed|closed)|verified\s+(?:the\s+|that\s+the\s+|all\s+)?(?:P0(?:\s*\/\s*P1)?|P1|Critical|Blocker)s?\s+(?:fix|fixes|patch|remediation|resolution)|confirmed\s+(?:the\s+)?(?:P0(?:\s*\/\s*P1)?|P1|Critical|Blocker)s?\s+(?:fix|fixes|patch)\s+works)\b|(?:^|[\s,(（—–-])(?:all\s+)?(?:P0(?:\s*\/\s*P1)?|P1|Critical|Blockers?)s?(?:\s+(?:issues?|findings?|items?|bugs?|blockers?))?\s+(?:fixed|resolved|addressed|closed)\b|(?:已修复|均已修复|全部修复|已经修复|已解决|均已解决|已在[^。；;\n]{0,20}(?:修复|解决))/i;

function unwrapLeadingFormatting(prefix) {
  let out = prefix;
  for (;;) {
    const next = out.replace(
      /(?:\*\*|__|[*_]|\[|【|\(|（|<\/?(?:b|strong|em|i)>)\s*$/gi,
      '',
    );
    if (next === out) return out;
    out = next;
  }
}

function isNegatedBlockingMention(before, after) {
  if (MISSING_OR_ZERO_FIX_AFTER_RE.test(after)) return false;
  const unwrapped = unwrapLeadingFormatting(before);
  return (
    NEGATED_TAG_CUE_RE.test(before) ||
    NEGATED_TAG_CUE_RE.test(unwrapped) ||
    ZERO_BEFORE_SEVERITY_RE.test(before) ||
    ZERO_BEFORE_SEVERITY_RE.test(unwrapped)
  );
}

function stripUrlsForSeverityScan(line) {
  // Replace only the URL destination inside Markdown links `[text](https://...)`
  // (preserving any optional title and the link brackets) and bare URLs
  // stopping before brackets/quotes/commas/semicolons/CJK punctuation and
  // trimming trailing ASCII punctuation so `https://x.test/docs，[P1]`,
  // `https://x.test/a,[P1]`, or `https://x.test/a,P1: bug` never swallows an
  // adjacent blocking tag.
  return line
    .replace(/(\]\(\s*)https?:\/\/[^)\s]+/gi, '$1url')
    .replace(
      /https?:\/\/[^\s<>()[\]"',;\u3000-\u303f\uff00-\uffef]+/gi,
      (match) => {
        const trailing = /[.:!?]+$/.exec(match)?.[0] ?? '';
        return ` ${trailing}`;
      },
    );
}

const CLAUSE_SPLIT_RE =
  /(?:[;；。!?！？\n]|(?<![A-Za-z]\.[A-Za-z])\.(?=\s|$)|(?:[,，]\s*|\s+)(?:but|however|while|yet|still|although|though)\b|(?:[,，]\s*|\s*)(?:但是|不过|然而|虽然|尽管|但|仍))/gi;

function computeClauseBreaks(text) {
  const breaks = [];
  for (const m of text.matchAll(CLAUSE_SPLIT_RE)) {
    breaks.push({ start: m.index, end: m.index + m[0].length });
  }
  return breaks;
}

function localClauseAroundIndex(text, index, breaks) {
  // Binary search the precomputed break list in O(log B) so lines with
  // thousands of severity tokens stay O(N) instead of O(N^2).
  let lo = 0;
  let hi = breaks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (breaks[mid].start < index) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const start = lo > 0 ? breaks[lo - 1].end : 0;
  const end = lo < breaks.length ? breaks[lo].start : text.length;
  return { clause: text.slice(start, end), end };
}

function findUnexemptedBlockingSeverityMatches(
  line,
  { limit = Infinity } = {},
) {
  const sanitized = stripUrlsForSeverityScan(line);
  const matches = [];
  const re = new RegExp(VISIBLE_BLOCKING_SEVERITY_RE.source, 'giu');
  const hasCompletedFixCue = COMPLETED_FIX_CONFIRMATION_RE.test(sanitized);
  let clauseBreaks = null;
  for (const m of sanitized.matchAll(re)) {
    const mEnd = m.index + m[0].length;
    const before =
      m.index > 240
        ? sanitized.slice(m.index - 240, m.index)
        : sanitized.slice(0, m.index);
    const after = sanitized.slice(mEnd, mEnd + 240);
    // Only exempt a mid-sentence Markdown link `[P1](url)` when it is an
    // explicit documentation/reference mention (`See [P1](url)`, `per [P1](url)`)
    // with NO active/unfixed defect cue on the line (`same [P1](url) ... NOT
    // fixed` stays blocking).
    const isMarkdownLink =
      /(?:\[|【)\s*$/.test(before) && /^\s*(?:\]|】)\(/.test(after);
    if (isMarkdownLink) {
      const beforeLink = before.replace(/(?:\[|【)\s*$/, '');
      const afterLink = after.replace(/^\s*(?:\]|】)\([^)]*\)/, '');
      const startsLineOrList =
        m.index <= 240 &&
        /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?(?:\[[ xX]\]\s+)?(?:\*\*|__|[*_]|<(?:b|strong|em|i)>)*\s*$/i.test(
          beforeLink,
        );
      const introducesDefect =
        /^\s*(?:\*\*|__|[*_]|<\/(?:b|strong|em|i)>)*\s*[:：—–-]/i.test(
          afterLink,
        );
      const explicitDocRef =
        /\b(?:see|per|under|from|about|for|link(?:ed)?\s+to|docs?\s+for)\s+$/i.test(
          beforeLink,
        );
      if (
        !startsLineOrList &&
        !introducesDefect &&
        explicitDocRef &&
        !ACTIVE_DEFECT_RE.test(sanitized) &&
        !/\b(?:bypass(?:es|ed|ing)?|crash(?:es|ed|ing)?|leaks?|leaking|corrupt(?:s|ed|ing)?|overflow(?:s|ed|ing)?|deadlocks?|exploits?|vuln\w*|breaks?|drops?\s+\w+|regressions?)\b|绕过|崩溃|泄漏|损坏|死锁/i.test(
          sanitized,
        )
      ) {
        continue;
      }
    }
    if (isNegatedBlockingMention(before, after)) {
      continue;
    }
    if (ZERO_AFTER_SEVERITY_RE.test(after)) {
      continue;
    }
    // Parenthesized zero-count summary (`0 open issues (P0/P1)`, `No remaining
    // blocking issues (P0/P1/Critical)`).
    const parenOpen = Math.max(
      before.lastIndexOf('('),
      before.lastIndexOf('（'),
    );
    if (
      parenOpen !== -1 &&
      !/[)）]/.test(before.slice(parenOpen + 1)) &&
      /[)）]/.test(after) &&
      ZERO_SUMMARY_BEFORE_PAREN_RE.test(before.slice(0, parenOpen))
    ) {
      continue;
    }
    const unformatted =
      !/(?:\*\*|__|[*_]|\[|【|\(|（|<\/?(?:b|strong|em|i)>|🔴)\s*$/iu.test(
        before,
      );
    if (
      /^critical$/i.test(m[0]) &&
      unformatted &&
      (/\bnon\s+$/i.test(before) || CRITICAL_COMPOUND_NOUN_RE.test(after))
    ) {
      continue;
    }
    if (/^p[01]$/i.test(m[0]) && unformatted && P0_P1_ORG_NOUN_RE.test(after)) {
      continue;
    }
    // Bare dotted heading with no defect statement (`### P1.`).
    if (
      m.index <= 240 &&
      /^\s*(?:>\s*)*#{1,6}\s+$/.test(before) &&
      /^\.\s*$/.test(sanitized.slice(mEnd))
    ) {
      continue;
    }
    // Completed-fix / approval confirmation clause (`All P1 issues are
    // resolved, LGTM!`, `All P0/P1 fixed`, `中文说明（P0/P1 已修复）`) with no
    // negation/open/repro cue. Also verify no trailing contrastive clause in
    // the same sentence (`..., but the exploit still works`) carries an active
    // defect cue.
    const inParenCompletedFix = unformatted || /(?:[(（])\s*$/.test(before);
    if (hasCompletedFixCue && inParenCompletedFix) {
      if (clauseBreaks === null) clauseBreaks = computeClauseBreaks(sanitized);
      const { clause, end: clauseEnd } = localClauseAroundIndex(
        sanitized,
        m.index,
        clauseBreaks,
      );
      const restOfLine = sanitized.slice(clauseEnd);
      const sentenceEndIdx = restOfLine.search(
        /[;；。!?！？\n]|(?<![A-Za-z]\.[A-Za-z])\.(?=\s|$)/,
      );
      const trailingSameSentence =
        sentenceEndIdx === -1
          ? restOfLine
          : restOfLine.slice(0, sentenceEndIdx);
      const trailingIsContrastive =
        /^\s*(?:[,，]\s*)?(?:(?:but|however|while|yet|still|although|though)\b|但|但是|不过|然而|虽然|尽管|仍)/i.test(
          trailingSameSentence,
        );
      // Fail closed on ANY contrastive clause (`fixed but the auth bypass
      // works.`, `fixed although the bypass stays as a minor follow-up`) unless
      // it exclusively notes non-blocking P2/P3/nit/suggestion count items with
      // no active-defect or defect-noun cue.
      const trailingIsBenignNonBlockingAside =
        /(?:\b(?:p[2-9]|nits?|suggestions?|style|cosmetic)\b|建议|轻微|非阻塞)/i.test(
          trailingSameSentence,
        ) &&
        !/\bas\s+a\s+minor\s+follow[- ]?up\b/i.test(trailingSameSentence) &&
        !ACTIVE_DEFECT_RE.test(trailingSameSentence) &&
        !/\b(?:bypass(?:es|ed|ing)?|crash(?:es|ed|ing)?|leaks?|leaking|corrupt(?:s|ed|ing)?|overflow(?:s|ed|ing)?|deadlocks?|exploits?|vuln\w*|broken|fail\w*|bugs?|defects?|regressions?|stays?)\b|崩溃|泄漏|绕过|丢失|损坏|死锁/i.test(
          trailingSameSentence,
        );
      const trailingHasContrastiveActiveDefect =
        trailingIsContrastive && !trailingIsBenignNonBlockingAside;
      if (
        !COMPLETED_FIX_NEGATION_OR_OPEN_RE.test(clause) &&
        COMPLETED_FIX_CONFIRMATION_RE.test(clause) &&
        !trailingHasContrastiveActiveDefect
      ) {
        continue;
      }
    }
    matches.push(m);
    if (matches.length >= limit) break;
  }
  return matches;
}

function hasUnnegatedInlineBlockingTag(line) {
  const sanitized = stripUrlsForSeverityScan(line);
  const re = new RegExp(BRACKET_BLOCKING_TAG_RE.source, 'giu');
  for (const m of sanitized.matchAll(re)) {
    const before = sanitized.slice(0, m.index);
    const after = sanitized.slice(m.index + m[0].length);
    if (!isNegatedBlockingMention(before, after)) return true;
  }
  return false;
}
const LEADING_BACKTICK_BRACKET_TAG_RE = new RegExp(
  `${LINE_PREFIX_SOURCE}(?:\\*\\*|__)?` +
    '`(?:\\[|【)\\s*' +
    SEVERITY_WORD +
    '\\s*(?:\\]|】)`',
  'iu',
);
const LEADING_FORMATTED_BLOCKING_TAG_RE = new RegExp(
  `${LINE_PREFIX_SOURCE}(?:${EMPHASIS_PAIRS.map(
    ([o, c]) => `${o}${LEADING_DECORATION_SOURCE}${SEVERITY_WORD}\\.?${c}`,
  ).join('|')})(?:\\s+\\S|\\s*[:：—–-])`,
  'iu',
);
const LIST_P0_P1_TAG_RE = new RegExp(
  String.raw`^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)(?:\[[ xX]\]\s+)?${LEADING_DECORATION_SOURCE}(?:P0|P1)(?:\.?(?:\s+\S|[（(])|、\s*\S)`,
  'iu',
);
const TRANSLATION_SUMMARY_RE =
  /^\s*<summary>\s*(?:中文说明|中文摘要|中文译文|中文|Chinese(?:\s+(?:summary|translation))?)(?:\s*(?:[—–\-:：].*|[（(][^）)]*[）)]))?\s*<\/summary>\s*$/i;
const LINE_LEADING_BLOCKING_TAG_RE = new RegExp(
  `${LINE_PREFIX_SOURCE}(?:${EMPHASIS_OPEN_SOURCE}(?:P0\\s*/\\s*P1|P0|P1)(?:\\*\\*|__|${'`'}|\\*)?(?:\\s*(?:[:：—–]|$|\\(|（)|\\s+-|-(?=\\s|$)|\\.\\s+\\S)|${EMPHASIS_OPEN_SOURCE}(?:Critical|Blocker|Blockers)(?:\\*\\*|__|${'`'}|\\*)?(?:\\s*(?:[:：—–]|$|\\(|（)|\\s+-|-(?=\\s|$))|${EMPHASIS_OPEN_SOURCE}(?:阻塞(?:项|问题|缺陷)?|严重(?:缺陷|漏洞)|关键(?:缺陷|漏洞))(?:\\*\\*|__|${'`'}|\\*)?\\s*[:：—–-])`,
  'iu',
);
const BLOCKING_SECTION_HEADING_RE = new RegExp(
  `${String.raw`^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?${LEADING_DECORATION_SOURCE}(?:\*\*|__)?(?:P0|P1|Critical|Blocker|Blockers|Blocking)(?:\s+(?:issues?|findings?|items?))?(?:\*\*|__)?(?:\s*[（(]\s*[1-9]\d*(?:\s*(?:open|remaining|blocking|unresolved|new|issues?|findings?|items?|blockers?|条|项|个))?\s*[）)])?(?:\s*[:：.])?\s*$`}|${String.raw`^\s*(?:>\s*)*(?:#{1,6}\s+)?(?:阻塞|缺陷|严重|关键)(?:问题|项|发现|缺陷|清单)(?:\s*[（(]\s*[1-9]\d*(?:\s*(?:open|remaining|blocking|条|项|个))?\s*[）)])?(?:\s*[:：])?\s*$`}`,
  'iu',
);
const EMPTY_BLOCKING_PARAGRAPH_RE =
  /^\s*(?:>\s*)*(?:(?:all\s+clear|clean)(?:[,;—–:\s-]+(?:(?:nothing|none|zero)\s+(?:at\s+this\s+time|here|remain(?:s|ing)?|open|outstanding|left|found|to\s+(?:fix|address|report)|issues?\s+(?:found|open|outstanding|remain(?:s|ing)?|left))|(?:no|0|zero)\s+(?:open\s+|outstanding\s+|remaining\s+|blocking\s+)?(?:(?:P0(?:\s*\/\s*P1)?|P1|Critical)\s+)?(?:blockers?|issues?|findings?|items?|defects?|bugs?)(?:\s+(?:at\s+this\s+time|here|remain(?:s|ing)?|open|outstanding|left|found))?))?|(?:none|nothing|zero)\s+(?:at\s+this\s+time|here|remain(?:s|ing)?|open|outstanding|left|found|to\s+(?:fix|address|report)|for\s+this\s+head|at\s+the\s+verified\s+head|issues?\s+(?:found|open|outstanding|remain(?:s|ing)?|left))|(?:no|0|zero)\s+(?:open\s+|outstanding\s+|remaining\s+|blocking\s+)?(?:(?:P0(?:\s*\/\s*P1)?|P1|Critical)\s+)?(?:blockers?|issues?|findings?|items?|defects?|bugs?)(?:\s+(?:at\s+this\s+time|here|remain(?:s|ing)?|open|outstanding|left|found))?|无(?:新增|开放|未解决)?阻塞(?:项|问题)?|未发现(?:阻塞|严重)?(?:问题|缺陷)|没有(?:阻塞|严重)?(?:问题|缺陷)|全部清零)\s*[.!?。！]?\s*$/i;
const SEVERITY_KV_BLOCKING_TAG_RE =
  /(?:\b(?:severity|priority)|优先级|严重度|严重程度|严重级别|严重性)\s*(?:\*\*|__)?\s*[:：=]\s*(?:\*\*|__)?\s*(?:\*\*|__|`)?(?:P0|P1|Critical|Blocker)\b/i;
const LEADING_SEVERITY_KV_NO_COLON_RE = new RegExp(
  String.raw`^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?${LEADING_DECORATION_SOURCE}(?:\*\*|__)?(?:\b(?:severity|priority)|优先级|严重度|严重程度|严重级别|严重性)(?:\*\*|__)?\s+(?:\*\*|__|${'`'})?(?:P0|P1|Critical|Blocker)\b`,
  'iu',
);
const ZERO_OR_NONE_PAYLOAD_RE =
  /^(?:(?:\*\*|__|`)?(?:none|0|n\/a|无)(?:\*\*|__|`)?\.?|\(\s*0\s*\)|（\s*0\s*）)\s*$/i;
const EXPLICIT_ZERO_BLOCKERS_LINE_RE =
  /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?(?:\*\*|__)?(?:(?:0|no|zero|无)\s+(?:open\s+)?(?:blocking\s+)?(?:P0|P1|P0\/P1|Critical|Blockers?)(?:s|\s+(?:findings?|items?|issues?))?|(?:P0\/P1|P0\s*\/\s*P1)\s*(?:[:：—–-]\s*(?:\*\*|__|`)?(?:none|0|n\/a|无)(?:\*\*|__|`)?|\(\s*0\s*\)))\.?(?:\*\*|__)?\s*$/i;
const NONE_ONLY_LINE_RE =
  /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:none|0|n\/a|无)\.?\s*$/i;
const TABLE_SEVERITY_HEADER_RE =
  /^(?:severity|priority|level|优先级|严重度|严重程度|严重级别|级别|等级)$/i;
const TABLE_COUNT_HEADER_RE =
  /^(?:count|total|found|findings|open|unresolved|remaining|outstanding|fixed|resolved|closed|verified|数量|个数|条数|未解决|未处理|开放|未完成|未修复|已修复|已解决)$/i;
const TABLE_AT_COMMIT_HEADER_RE = /^at\s+`?([0-9a-f]{7,40})`?$/i;
const TABLE_ROW_ORDINAL_RE = /^\d{1,9}$/;
const TABLE_STATUS_HEADER_RE =
  /^(?:status|state|verdict|resolution|(?:review|finding)[-_\s]+resolution|disposition|at\s+`?[0-9a-f]{7,40}`?|状态|结论|结果|处置|复核状态|修复状态)$/i;
const TABLE_DISPOSITION_STATUS_HEADER_RE =
  /^(?:disposition|(?:review|finding)[-_\s]+resolution|at\s+`?[0-9a-f]{7,40}`?|处置|复核状态|修复状态)$/i;
const TABLE_EXPLICIT_PREVIOUS_FINDING_HEADER_RE =
  /^(?:previous[- ]findings?|prior[- ]findings?|历史发现|上轮发现|原发现)$/i;
const TABLE_EXPLICIT_FINDING_ID_HEADER_RE =
  /^(?:(?:finding|item|review|issue|ledger|bug|defect|case)[-\s_]*(?:#|id)|发现编号|问题编号|缺陷编号)$/i;
const TABLE_GENERIC_ID_HEADER_RE = /^(?:#|id|no\.?|编号|序号)$/i;
// Any other `… ID`/`… 编号` header names a business object (account, tenant,
// order), not the finding: its value must not decide identity or pairing, so
// renaming `ID` to `Account ID` cannot change how many defects a row states.
const TABLE_BUSINESS_ID_HEADER_RE =
  /^(?:.*[-_\s](?:id|no\.?)|.*(?:编号|号)|accounts?|tenants?|customers?|users?|账户|账号|帐号|租户|客户|用户)$/i;
const TABLE_CROSS_REF_HEADER_RE =
  /^(?:related|see\s+also|refs|references?|cross[- ]?refs?|links?|关联|相关|另见|参考)$/i;
const PREVIOUS_FINDING_SECTION_TITLE_RE =
  /^(?:previous[- ](?:findings?|rounds?)|prior[- ](?:findings?|rounds?)|previously\s+(?:addressed|handled|resolved|fixed|verified|closed)\s+(?:findings?|items?|issues?)|earlier\s+(?:review\s+|round\s+)?(?:findings?|items?|issues?)|历史发现|历史问题|上轮发现|上轮问题|已处理(?:的)?(?:发现|问题)|上一轮)(?:\s*(?:statuses?|summary|disposition|table|状态|处置|汇总|复核))?(?:\s*(?:\([^)]*\)|（[^）]*）))?\s*[:：]?\s*$/i;
const PREVIOUS_FINDING_SECTION_HEADING_RE = new RegExp(
  String.raw`^\s*(?:>\s*)*#{1,6}\s+${PREVIOUS_FINDING_SECTION_TITLE_RE.source.slice(1)}`,
  'i',
);
const FINDING_ID_TOKEN_SOURCE = String.raw`(?:R\d+-(?:F)?\d+|(?:[PNR]-)?F\d+|R-\d+)`;
const STANDALONE_LEDGER_ID_RE = new RegExp(`^${FINDING_ID_TOKEN_SOURCE}$`, 'i');
// The id is terminated by any sentence delimiter (`:` `：` `，` `、` `;` `；`
// `(` `（`), with or without a following space (CJK usage adds none), while a
// trailing `-` `—` `–` `.` `)` `]` must still be followed by space/end so a
// longer hyphen run (`R1-1-extra`) or a decimal (`R1-1.5`) never reads as the
// shorter id. Deliberately wider than `ledger.ts` `LEDGER_ID_READBACK`, which
// anchors threads in the review CLI and so must refuse prose lists like
// "R3-2, R3-4 were fixed"; here an extra identity only forbids a merge, which
// is the safe direction.
const LEADING_LEDGER_ID_RE = new RegExp(
  String.raw`^(${FINDING_ID_TOKEN_SOURCE})(?:(?:\*\*|__|${'`'}|\]|】)*(?:[,;:，、；：]|[()（）]|(?:[)—–.\-]|\])(?=(?:\*\*|__|${'`'}|\]|】)*(?:\s|$))|(?=\s|$)))`,
  'i',
);
const BODY_LEDGER_ID_CROSSREF_RE = new RegExp(
  `(?<![A-Za-z0-9_-])${FINDING_ID_TOKEN_SOURCE}(?![A-Za-z0-9_-])`,
  'gi',
);
const EXPLICIT_TABLE_FINDING_ID_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const GENERIC_ALPHANUM_ID_TOKEN_RE =
  /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const NON_ID_SEVERITY_TOKENS = new Set([
  'p0',
  'p1',
  'p2',
  'p3',
  'p4',
  'critical',
  'blocker',
]);
// Narrow terminal review-disposition tokens only (never ambiguous bare domain
// states like `declined`, `closed`, or `passed` used in payment/ticket tables).
const TABLE_FIXED_STATUS_CELL_RE =
  /^(?:\*\*|__|`)?(?:fixed|resolved|verified|not[- ]reproduced|superseded|declined[- ]with[- ]rationale|已修复|已解决|未复现|已被取代|已取代|已弃用)(?:\*\*|__|`)?(?:\s*(?:\([^)]*\)|（[^）]*）))?$/i;
const BLANK_STATUS_PLACEHOLDER_RE = /^(?:-|—)?$/;
const STANDALONE_BLOCKING_SEVERITY_RE = /^(?:P0|P1|Critical|Blocker)$/i;
const ANNOTATED_BLOCKING_SEVERITY_RE =
  /^(?:P0|P1|Critical|Blocker)(?:\s*(?:\([^)]*\)|（[^）]*）|[:：—–-]\s*\S.*))?$/i;
const ZERO_OR_NONE_CELL_RE = /^(?:0|none|n\/a|无|-|—)?$/i;
const NUMERIC_OR_ZERO_COUNT_CELL_RE = /^(?:\d+|none|n\/a|无|-|—)?$/i;
const LIST_ITEM_RE = /^(\s*(?:>\s*)*)(?:[-*+]\s+|\d+[.)]\s+)/;
const TABLE_SEPARATOR_CELL_RE = /^:?-{1,}:?$/;
const REVIEW_ANCHOR_TOKEN_RE =
  /(?:issuecomment-|discussion_r|pullrequestreview-)\d+|(?:\/(?:files|changes|commits\/[0-9a-f]{7,40})(?:\?[^)#\s]*)?#r|(?<![\w/])#r)\d{6,}(?!\d)/g;
const THEMATIC_BREAK_LINE_RE =
  /^\s*(?:>\s*)*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const CITATION_TARGET_SOURCE = String.raw`(?:https?:\/\/[^\s,，.;。；)\]）】]+|\[[^\]]*\]\([^)]*\)|(?:issuecomment-|discussion_r|pullrequestreview-)\d+|(?<![\w/])#r\d{6,}(?!\d)|(?:the\s+following\s+)?(?:review|reviews|comment|comments|thread|threads|finding|findings|item|items|issue|issues|point|points)\b|\bthe\s+following\b|第\s*\d+|发现|问题|评论|评审|阻塞项|\b(?:it|them)\b|\b(?:this|that|these|those)\b(?![ \t]+[a-z]))`;
const NEGATED_CITATION_VERB_SOURCE = String.raw`(?:restate|cite|mention|reference|cover|address|verify|check|test|run|execute|exercise|probe|evaluate|review|validate|confirm|measure|open|read|examine|touch|investigate|look\s+at|include|quote|report|discuss|list|audit|inspect)`;
const NEGATED_CITATION_OMIT_VERB_SOURCE = String.raw`(?:omits?|omitted|skips?|skipped|ignores?|ignored|excludes?|excluded|leaves?\s+out|left\s+out)`;
const NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE = String.raw`(?:reproduc\w*|observ\w*|encounter\w*|trigger\w*|hit|fail\w*|chang\w*|modif\w*|edit\w*|break\w*|broke|alter\w*|patch\w*|regress\w*|introduc\w*|affect\w*|need\w*|mock\w*|stub\w*|skip\w*|omit\w*|ignor\w*|bypass\w*|suppress\w*|find\s+(?:any\s+|a\s+|the\s+)?(?:bug|defect|failure|issue|error|regression|problem|bypass|leak|crash)s?|see\s+(?:any\s+|a\s+|the\s+)?(?:bug|defect|failure|issue|error|regression|problem|bypass|leak|crash)s?)\b`;
const NEGATED_CITATION_DIRECT_MODIFIERS_SOURCE = String.raw`(?:(?:at|into|on|over|through|up|to)\s+)?(?:(?:the|this|that|these|those|any|all|every|referenced|linked|cited|above|below|prior|previous|earlier|open|resolved|blocking|maintainer|other|remaining|inline|top-level)\s+){0,4}`;
const NEGATED_CITATION_TEST_OBJECT_SOURCE = String.raw`(?:tests?|specs?|cases?|suites?|checks?|assertions?|runs?|builds?|jobs?|steps?|fixtures?|examples?|scenarios?)`;
const NEGATED_CITATION_NEG_QUANT_SUBJECT_SOURCE = String.raw`(?:nobody|no\s+one|none\s+of\s+(?!(?:(?:the|our|my|this|that|these|those)\s+)?(?:[a-z0-9][a-z0-9_-]*\s+){0,2}${NEGATED_CITATION_TEST_OBJECT_SOURCE}\s+(?:(?:has|have|had|is|are|was|were)\s+)?fail\w*\b)(?:us|them|(?:the|our|my|this|that|these|those)\s+(?:[a-z0-9][a-z0-9_-]*\s+){0,2}[a-z][a-z0-9_-]*)|no\s+(?!(?:bug|defect|issue|error|failure|regression|finding|problem|blocker|warning|diff(?:erence)?|change|conflict|drift|leak|crash|gap|mismatch|violation|exception|item|comment|thread|review|data|file|code)s?\b)[a-z][a-z0-9_-]*)(?:\s+(?:in|on|with|from|of|at)\s+(?:(?:the|our|my|this|that)\s+)?[a-z][a-z0-9_-]*(?:\s+[a-z0-9_-]+){0,2})?`;
const NEGATED_CITATION_FILLER_SOURCE = String.raw`(?:(?:(?:have|has|had|found)\s+(?:a\s+|the\s+)?(?:time|capacity|chance|opportunity)\s+to|(?:(?:be|been)\s+)?able\s+to|manage[ds]?\s+to|tr(?:y|ied|ies)\s+to|attempt(?:ed|s)?\s+to|(?:got|gotten)\s+around\s+to|get\s+(?:(?:a|the)\s+chance\s+|around\s+)?to)\s+)?`;
const NEGATED_CITATION_NON_VERB_GUARD_SOURCE = String.raw`(?:in|on|of|from|for|at|with|about|under|within|by|to|against|regarding|remain\w*|stay\w*|are|is|were|was)\b`;
const NEGATED_CITATION_ACTIVE_RE = new RegExp(
  String.raw`(?:(?:\b(?:we|i|ci|nobody|no\s+one|(?:this|the|our)\s+(?:report|round|pr|patch|run|check|verifier|agent|team|author|reviewer|runner|harness|pipeline|bot|job|workflow|suite))\s+(?:(?:did|do|does|have|has|will|would|could|can)\s+not|didn['\u2019]t|don['\u2019]t|doesn['\u2019]t|haven['\u2019]t|hasn['\u2019]t|won['\u2019]t|wouldn['\u2019]t|couldn['\u2019]t|can['\u2019]t|cannot|never)\s+(?:(?:actually|really|fully|directly|even|ever|yet|truly)\s+){0,2}${NEGATED_CITATION_FILLER_SOURCE}(?!${NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE})[a-z]+(?:-[a-z]+)?\s+${NEGATED_CITATION_DIRECT_MODIFIERS_SOURCE}${CITATION_TARGET_SOURCE})|(?:\b${NEGATED_CITATION_NEG_QUANT_SUBJECT_SOURCE}\s+(?:(?:has|have|had|is|are|was|were|will|would|could|can)\s+)?(?:(?:ever|actually|really|yet|fully|directly|truly)\s+){0,2}${NEGATED_CITATION_FILLER_SOURCE}(?!${NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE}|${NEGATED_CITATION_NON_VERB_GUARD_SOURCE})[a-z]+(?:-[a-z]+)?\s+${NEGATED_CITATION_DIRECT_MODIFIERS_SOURCE}${CITATION_TARGET_SOURCE})|(?:\b(?:unable|not\s+able|failed|fails|failing|refused|declined|forgot|neglected|chose\s+not|decided\s+not|opted\s+not)\s+to\s+(?:(?:actually|really|fully|directly)\s+)?(?!${NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE})[a-z]+(?:-[a-z]+)?\s+${NEGATED_CITATION_DIRECT_MODIFIERS_SOURCE}${CITATION_TARGET_SOURCE})|(?:(?:^\s*|\b(?:but|and|yet|while|though)\s+|[,;—–(（]\s*)not\s+|\b(?:except(?:\s+for)?|excluding|other\s+than)\s+)${NEGATED_CITATION_DIRECT_MODIFIERS_SOURCE}${CITATION_TARGET_SOURCE}|(?:\b(?:does\s+not|doesn['\u2019]t|did\s+not|didn['\u2019]t|do\s+not|don['\u2019]t|have\s+not|haven['\u2019]t|has\s+not|hasn['\u2019]t|will\s+not|won['\u2019]t|would\s+not|wouldn['\u2019]t|could\s+not|couldn['\u2019]t|cannot|can['\u2019]t|never)\s+(?:(?:actually|really|fully|directly|even|ever|yet|truly)\s+){0,2}${NEGATED_CITATION_FILLER_SOURCE}(?:re-?)?${NEGATED_CITATION_VERB_SOURCE}(?:\s+(?:or|and)\s+(?:re-?)?${NEGATED_CITATION_VERB_SOURCE})?\b|\b${NEGATED_CITATION_NEG_QUANT_SUBJECT_SOURCE}\s+(?:(?:has|have|had|is|are|was|were|will|would|could|can)\s+)?(?:(?:ever|actually|really|yet|fully|directly|truly)\s+){0,2}${NEGATED_CITATION_FILLER_SOURCE}(?:(?:re-?)?verif(?:y|ied|ies|ying)|(?:re-?)?${NEGATED_CITATION_VERB_SOURCE}(?:ed|d|s|n?ing)?)\b|\b(?:without\s+(?:restating|citing|mentioning|referencing|covering|addressing|verifying|checking|re-?checking|testing|including|reviewing|opening|reading|looking\s+at)|(?:(?:this\s+(?:report|round)|the\s+(?:report|round)|we|i)\s+(?:intentionally\s+|explicitly\s+)?|intentionally\s+|explicitly\s+)?(?<!\b(?:not|never)\s+(?:(?:actually|really|intentionally|explicitly)\s+)?)(?<!n['\u2019]t\s+(?:(?:actually|really|intentionally|explicitly)\s+)?)${NEGATED_CITATION_OMIT_VERB_SOURCE})\b|\b(?:deferred|postponed|pending(?:\s+(?:verification|review|check|audit)\s+of)?)\b|\b(?:not[\s-]+(?:(?:yet|actually|really|fully)[\s-]+)?(?:verified|checked|re-?checked|tested|covered|addressed|cited|mentioned|restated|reviewed|opened|read|inspected|examined|evaluated|measured|executed|run)|unverified|untested|unchecked|unreviewed|uninspected|unaddressed|uncited|unmentioned|omitted|skipped|ignored|out\s+of\s+scope)(?:\s*[:：—–-]|\b))[^.;\n]{0,60}${CITATION_TARGET_SOURCE}|(?:本轮|本报告|报告|我们|我)\s*(?:未|没有|并未|从未|无法|未能|暂未|不)\s*(?!再?复现|发现(?:任何)?(?:缺陷|问题|漏洞|错误)|触发|遇到|重现|修改|改动|更改|跳过|忽略|略过|绕过|屏蔽)[^。；;\n]{0,30}${CITATION_TARGET_SOURCE}|(?:未|没有|并未|暂未|无法|未能|不)(?:复述|引用|提及|涵盖|覆盖|回应|处理|验证|核验|核实|复核|包含|列出|检查|审阅|查看|打开|实测)[^。；;\n]{0,30}${CITATION_TARGET_SOURCE}|(?:待验证|待核验|待复核|超出范围)[^。；;\n]{0,30}${CITATION_TARGET_SOURCE}|(?:本轮|本报告|报告|我们)\s*(?:跳过|忽略|略过)(?:(?:并|和|与|及)(?:跳过|忽略|略过))?[^。；;\n]{0,30}${CITATION_TARGET_SOURCE}|^\s*(?:本轮|本报告|报告|我们)\s*(?:未|没有|并未|暂未|无法|未能)(?:验证|核验|核实|覆盖|处理|复核)\s*[。.]?\s*$)`,
  'i',
);
const NEGATED_CITATION_PASSIVE_RE = new RegExp(
  String.raw`${CITATION_TARGET_SOURCE}[^.;,，\n]{0,40}(?:\b(?:(?:(?:has|have|had)\s+not|hasn['\u2019]t|haven['\u2019]t|hadn['\u2019]t)\s+(?:(?:yet|actually|really|fully|ever)\s+){0,2}been\s+(?:(?:actually|really|fully|directly|truly)\s+)?(?!${NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE})[a-z]+(?:-[a-z]+)?|(?:(?:is|was|were|are|remains?|will\s+not\s+be|won['\u2019]t\s+be|cannot\s+be|can['\u2019]t\s+be|could\s+not\s+be|couldn['\u2019]t\s+be)\s+(?:not\s+)?|(?:isn['\u2019]t|wasn['\u2019]t|weren['\u2019]t|aren['\u2019]t)\s+)(?:(?:yet|actually|really|fully|directly|truly|even|ever)\s+){0,2}(?:(?<=(?:\b(?:not|cannot)|n['\u2019]t)\s+(?:(?:be|yet|actually|really|fully|directly|truly|even|ever)\s+){0,3})(?!${NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE})[a-z]+(?:-[a-z]+)?|not-(?:(?:yet|actually|really|fully)-)?(?:verified|checked|re-?checked|tested|covered|addressed|cited|mentioned|restated|reviewed|opened|read|inspected|examined|evaluated|measured|executed|run)|unmentioned|uncited|unaddressed|unverified|untested|unchecked|unreviewed|uninspected|omitted|skipped|ignored|excluded|deferred|pending|left\s+out|out\s+of\s+scope))\b|[:：—–-]\s*(?:not[\s-]+(?:(?:yet|actually|really|fully)[\s-]+)?(?:verified|checked|re-?checked|tested|covered|addressed|cited|mentioned|inspected|reviewed|measured|executed|run)|(?:unable|not\s+able|failed|fails|failing)\s+to\s+(?!${NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE})[a-z]+(?:-[a-z]+)?|(?:could|did|do|does|would|will|can)\s+not\s+(?:(?:actually|really|fully|be)\s+){0,2}(?!${NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE})[a-z]+(?:-[a-z]+)?|(?:couldn['\u2019]t|didn['\u2019]t|don['\u2019]t|doesn['\u2019]t|won['\u2019]t|can['\u2019]t|cannot)\s+(?:(?:actually|really|fully|be)\s+){0,2}(?!${NEGATED_CITATION_POSITIVE_VERIFY_VERB_SOURCE})[a-z]+(?:-[a-z]+)?|unverified|untested|unchecked|unreviewed|uninspected|omitted|skipped|ignored|excluded|deferred|pending|out\s+of\s+scope)\b|(?:未|没有|并未|暂未|无法|未能)(?:验证|核验|核实|复核|覆盖|处理|提及|复述|引用|检查|审阅|实测)|(?:已|被)(?:跳过|忽略|略过))`,
  'i',
);
const NEGATED_CITATION_TABLE_STATUS_CELL_RE =
  /^(?:not[\s-]+(?:(?:yet|actually|really|fully)[\s-]+)?(?:verified|checked|re-?checked|tested|covered|addressed|cited|mentioned|restated|reviewed|inspected|examined|evaluated|measured|executed|run)|unable\s+to\s+(?:verify|check|test|review)|failed\s+to\s+(?:verify|check|test|review)|unverified|untested|unchecked|unreviewed|uninspected|omitted|skipped|ignored|excluded|deferred|pending|todo|tbd|out\s+of\s+scope|left\s+out|未验证|未核验|未核实|未复核|未覆盖|未处理|待验证|暂未验证|无法验证|未能验证|跳过|已跳过|被忽略|忽略)$/i;
const PASTED_CHECKER_ERROR_LINE_RE =
  /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:(?:error|warn)\s+)?(?:report\.md does not reference verified blocking|comment\.md does not reference verified blocking|merge-ready omits (?:open|resolved) blocking|merge-ready with blocking review item|merge-ready cannot dismiss (?:open|resolved) blocking|assertions\.json reviewCoverage omits (?:open|resolved) blocking)/i;
// Project-wide test/build/lint commands without a specific file target: kept in
// `descriptionTokens` so two defects naming DIFFERENT broken commands still
// conflict, while Pass-1 bilingual merging requires at least one non-generic
// token overlap so two unrelated defects sharing `pnpm test` never merge.
const GENERIC_PROJECT_COMMAND_RE =
  /^(?:(?:corepack\s+)?(?:pnpm|npm|yarn|bun)(?:\s+run)?\s+(?:test|build|lint|typecheck|format|check|preflight|dev|start|ci)(?::[\w-]+)?|(?:npx\s+)?(?:vitest|jest|mocha|pytest|eslint|prettier|tsc)(?:\s+run)?|cargo\s+(?:test|build|check)|go\s+(?:test|build)|mvn\s+(?:test|verify|compile))$/i;
const GENERIC_SEVERITY_TOKENS = new Set(['p0', 'p1', 'critical', 'blocker']);
const GRAPHQL_WINDOW_LIMIT = 100;

/**
 * Who caused a failed assertion. `pr` is the only one that can stamp a defect
 * on the PR: an `environment` red belongs in an expected-red assertion once an
 * A/A control proves both arms fail, and a `harness` fault is `inconclusive`.
 */
export const ATTRIBUTIONS = ['pr', 'harness', 'environment'];

/**
 * Above this many assertions, a round has almost certainly folded an existing
 * test suite into its own counts. The four such rounds among 18 recent CI
 * artifacts (3918 to 7737) each counted whole workspace suites; one counted
 * them again for every mutant run, so 7737 held a few dozen checks of its own.
 */
const SUITE_SIZED_TOTAL = 1000;

const KEBAB_PNG = /^[a-z0-9]+(?:-[a-z0-9]+)*\.png$/;
const OID = /^[0-9a-f]{7,40}$/;
// GFM renders an ATX heading indented up to three spaces as a heading too
// (four spaces become a code block), so the indent is part of the shape,
// not a way around it.
const HEADING = /^ {0,3}#{1,6}\s/;
// A heading is a short title; past this it is a paragraph wearing a heading's
// font size. GitHub renders an H1 at 2em, so a long heading line is a wall of
// giant text however well-formed the Markdown is.
const HEADING_TITLE_MAX = 120;
const FOOTER =
  /^_— .+ via Qwen Code \/verify-pr \(v[^;]+; skill [0-9a-f]{12}\)_$/;

const HELP = `Usage: node scripts/verify-pr-check.mjs [--context <snapshot>] [--context-root <pr-clone>] [--context-sha256 <digest>] [--execution-record <record>] [--execution-record-sha256 <digest>] [--guard <verdict>] [--guard-sha256 <digest>] [--guard-max-age-sec <sec>] [--require-guard] [--review-threads <snapshot>] [--review-threads-sha256 <digest>] [--fidelity-probe <probe>] [--fidelity-probe-sha256 <digest>] [--publish-lane] <artifact-dir>

Checks a local round against the rules the CI publisher enforces:

  - report.md, verdict.txt and assertions.json exist and carry content
  - verdict.txt is exactly one of merge-ready | findings | blocked | inconclusive
  - assertions.json holds non-negative integers, a positive total, and
    total == pass + fail
  - assertions.json gates, when present, lists { suite, pass, fail } entries
    (skipped optional) with non-negative integer counts up to 2^53-1
  - a merge-ready verdict carries no failed assertion
  - a findings/blocked verdict whose failures ledger attributes no failure to
    the PR is a contradiction: expected reds are passes
  - a mutations.json claiming per-commit coverage covers every commit it lists,
    and lists at least one commit (an empty set makes the claim vacuous)
  - boundary.json declares where the untrusted PR code ran: mode container
    with a non-empty detail, backed by the boundary-gate.json record a passing
    --require-isolation --artifact-dir gate run wrote, or a VM/waived
    executionApproval written by prepare. Local-trust records carry source,
    basis, authenticated by/permission, head and round without a public URL;
    comment approvals carry the validated permalink and comment metadata.
    Both must deeply equal the host-held --context executionApproval, bind
    its bytes with --context-sha256, and match the trusted head; prepare has
    already registered comment approvals to an in-flight head and round.
    Host/VM publication requires a valid owner/repo slug and positive pr or
    number in that snapshot; the artifact name/context cannot fill either.
    The approval permalink must cite that PR. This host-coordinate binding
    also requires a real artifact directory, not a symlink or other
    non-directory; pass the resolved path. A shape-only waiver or a PR-side
    record alone is refused.
    The CI publish job's own ci-lane record is honored only under
    --publish-lane, the flag the publish job passes (an argv claim, not an
    authenticated identity). On the CI entry path ($QWEN_VERIFY_CONTEXT
    set) an absent declaration — or a container declaration whose gate record
    is absent — is only a warning: the publish job (CI lane) or the host check
    step (container recipe) writes both before the verdict is trusted
  - an unreadable artifact (a directory, a non-regular file such as a FIFO or
    symlink, or a permission-denied file in its place) is reported as
    unreadable, not silently treated as absent

and warns (without failing) when the report does not lead with its verdict and
head OID, when the verdict line is a heading (GitHub renders the whole
paragraph as one giant H1), when evidence/ carries no kebab-case PNG capture,
when a round with failures carries no failures ledger at all, when over
${SUITE_SIZED_TOTAL} assertions come with no gate results (an existing test suite
counted as the round's own), when the Methodology's **Boundary.** disclosure
is empty, still a template, or contradicts the recorded mode, or when
comment.md — the exact body a local round posts, optional — repeats the
heading shape or lacks the attribution footer.

With --context <snapshot>, the head-OID check reads that file instead of the
round's own context.json. Pass a copy the round never saw: the artifact
directory is writable by the PR code the round executed, so a --context path
inside the PR-writable tree is refused — it cannot supply the coordinates
that judge its waiver. Pass --context-root <pr-clone> (the host-held PR clone
path, which must contain the artifact dir) to name that tree explicitly; the
trust root must come from the host, never from git state inside the tree the
round controls. Without it, a pr<n>-verify-<ts> dir under tmp/ falls back to
the clone root (the tmp container's parent); a plain dir is its own root.

The path and link-count guards only refuse a context that is demonstrably
round-controlled (inside the trust root, or a hard link retaining a second
name); a single-link file outside the root is NOT proof the host wrote it.
Pass --context-sha256 <digest> — the sha256 that verify-pr-prepare.mjs prints
host-side when it writes the snapshot — to bind the content: the check refuses
a --context whose bytes do not match, so a rewritten or substituted snapshot
is rejected even when its path and link count look clean.

With --guard <verdict> (produced host-side by verify-pr-guard.mjs --compare
--out <file>), the checker enforces the pre-publish guard mechanically: the
verdict must live outside the PR-writable tree (never symlinked or hard-linked),
match --guard-sha256 when provided, carry schema ${GUARD_VERDICT_SCHEMA}, be
clean with zero reasons, match the PR coordinates and verified head, report an
OPEN PR state, and have fresh start/now/compare timestamps within
--guard-max-age-sec (default ${DEFAULT_GUARD_MAX_AGE_SEC}s, max ${MAX_GUARD_AGE_SEC}s).
Pass --require-guard before local publication so missing guard evidence or a
missing --guard-sha256 fails closed. A guard-verdict.json planted inside the
PR-writable artifact directory is always refused.

With --review-threads <snapshot> (host-held review-threads.json prepared by
verify-pr-prepare.mjs), the checker extracts blocking inline threads (open or
resolved), standing change-request bodies, maintainer formal review bodies
(COMMENTED/APPROVED included), and maintainer top-level blocking comments
(Critical, Blocker, P0, P1 — including severity-column table rows and multiple
findings within one comment) and verifies that assertions.json reviewCoverage
accounts for every finding (with per-finding { url, finding } entries when a
comment carries more than one blocker) before allowing merge-ready, with
citations in both report.md and comment.md (when present) for not-reproduced
items. Pass --review-threads-sha256 <digest> (printed by prepare as
review-sha256) to bind its bytes; when the bound host --context snapshot
carries reviewSha256, the checker enforces exact digest agreement to block
cross-PR empty/stale snapshot substitution. A review-threads.json planted
inside the PR-writable artifact directory is always refused.

Exit codes: 0 no errors, 1 errors found, 2 usage.
`;

// The artifact directory is writable by the PR code the round executed, so
// a path may be a directory or otherwise unreadable. Degrade to a sentinel
// instead of crashing with EISDIR before any check runs — but an unreadable
// artifact is NOT an absent one: main() reports it as an error, so a damaged
// mutations.json or comment.md cannot silently drop its check.
const UNREADABLE = '\u0000unreadable';
// Artifacts are reports and JSON, never bulk data; a PR-planted sparse file
// of arbitrary size must not be read whole into memory (R12 deferred).
const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
function readIfExists(path) {
  // lstat, not existsSync + readFileSync: a FIFO blocks open(2) forever with
  // no writer, and a symlink to /dev/zero reads without end — neither raises
  // the synchronous error the catch below relies on. A non-regular file in
  // this PR-writable tree is a refusal, not a hang. A symlink is non-regular
  // too: it can point outside the tree, so it is refused rather than followed.
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > MAX_ARTIFACT_BYTES) return UNREADABLE;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return UNREADABLE;
  }
}

// A filesystem root contains every path on its volume: '/' on POSIX, a drive
// root like 'C:\' on Windows. Both must fail closed rather than be used as a
// discriminating trust root (R17-1, deferred Windows drive-root case). '/' is
// also a valid root spelling on Windows (where sep is '\\'), so accept it on
// every platform, not only where it equals sep (R6-1).
export function isFilesystemRoot(root) {
  return root === sep || root === '/' || /^[A-Za-z]:[\\/]$/.test(root);
}

const CASE_INSENSITIVE_FS =
  process.platform === 'darwin' || process.platform === 'win32';
const normalizeFsPath = (p) => (CASE_INSENSITIVE_FS ? p.toLowerCase() : p);
const realPath = (p) => realpathSync.native(p);

// Root-aware containment. A filesystem root contains every path, so it must
// fail closed rather than compare against '//' — no real path starts with
// '//', which silently disabled the refusal for a round dir directly under a
// root-level tmp/ (R17-1). Both the --context refusal and the --context-root
// containment test use this so the two stay consistent.
function withinRoot(root, p) {
  if (isFilesystemRoot(root)) return true;
  const normRoot = normalizeFsPath(root);
  const normP = normalizeFsPath(p);
  return (
    normP === normRoot ||
    normP.startsWith(normRoot.endsWith(sep) ? normRoot : normRoot + sep)
  );
}

/** OIDs are quoted at every length from 7 to 40; compare case-insensitively by prefix. */
function sameCommit(a, b) {
  const al = String(a).toLowerCase();
  const bl = String(b).toLowerCase();
  return al.startsWith(bl) || bl.startsWith(al);
}

/**
 * A coverage claim is universally quantified over an enumerable set, so it has
 * to be checked against that set rather than believed. A round wrote "every
 * production commit since the previous round was mutated on its own" while two
 * commits had no row; only a self-audit caught it.
 *
 * The enumeration comes from `git log --no-merges <previous>..<head> --not
 * <target>` in the round, not from this script: a checker with no repository
 * cannot derive it, so an incomplete list is the skill rule's job. What is
 * machine-checkable is the claim against the list the round itself supplies —
 * plus the one incomplete list that would otherwise pass every check, the
 * empty one.
 */
export function checkMutationCoverage(text) {
  const errors = [];
  if (text === null || text === undefined || text.trim() === '') {
    return { errors };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { errors: ['mutations.json is not valid JSON'] };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { errors: ['mutations.json must be an object with rows'] };
  }
  if (parsed.coverageClaim !== 'per-commit') return { errors };

  const commits = parsed.productionCommits;
  const rows = parsed.rows;
  if (!Array.isArray(commits) || !Array.isArray(rows)) {
    errors.push(
      "mutations.json claims per-commit coverage: it needs productionCommits[] from git log and rows[] carrying each row's commit",
    );
    return { errors };
  }
  if (!commits.every((oid) => typeof oid === 'string' && OID.test(oid))) {
    errors.push(
      'mutations.json productionCommits must be hex commit ids (7-40 characters)',
    );
    return { errors };
  }
  // An empty enumeration is the cheapest way to make the claim uncheckable:
  // "every commit was mutated" is vacuously true over no commits at all.
  if (commits.length === 0) {
    errors.push(
      'mutations.json claims per-commit coverage over an empty productionCommits list: a claim over an empty set is vacuously true, so enumerate the commits (git log --no-merges <previous>..<head> --not <target>) or drop the claim',
    );
    return { errors };
  }

  const mutated = rows
    .map((row) => row?.commit)
    .filter((oid) => typeof oid === 'string' && OID.test(oid));
  const uncovered = commits.filter(
    (oid) => !mutated.some((seen) => sameCommit(seen, oid)),
  );
  if (uncovered.length > 0) {
    errors.push(
      `mutations.json claims per-commit coverage but ${uncovered.length} of ${commits.length} production commits have no row: ${uncovered.join(', ')}`,
    );
  }
  return { errors };
}

/**
 * A round that executes untrusted PR code without declaring where it ran
 * reads exactly like one that ran inside the boundary. Two local rounds on
 * PR #16866 executed the whole battery on the maintainer's host with no
 * isolation gate, no waiver, and no boundary line in the report — the rule
 * existed only as prose. The declaration is the artifact that makes the
 * exception visible; the checker refuses a round without one.
 */
// A container declaration must be backed by a gate record: the record is
// written by verify-pr-prepare.mjs --require-isolation (gate
// "require-isolation"). The CI publish job writes its own "ci-lane"
// record, and that value is honored ONLY under --publish-lane, the flag
// the publish job passes. The record lives in the PR-writable artifact
// tree and the flag is argv, so this corroborates an operator who ran the
// gate — it is not proof against a round that forges both.
function gateRecordErrors(gateText, { publishLane = false } = {}) {
  if (gateText === null || gateText === undefined || gateText.trim() === '') {
    return [
      'boundary-gate.json is missing: a mode:"container" declaration must be backed by a gate run — verify-pr-prepare.mjs --require-isolation --artifact-dir <round-dir> inside the boundary (the CI publish job writes its own ci-lane record)',
    ];
  }
  let gate;
  try {
    gate = JSON.parse(gateText);
  } catch {
    return ['boundary-gate.json is not valid JSON'];
  }
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) {
    return ['boundary-gate.json must be an object'];
  }
  const values = publishLane
    ? ['require-isolation', 'ci-lane']
    : ['require-isolation'];
  if (!values.includes(gate.gate) || gate.passed !== true) {
    return [
      `boundary-gate.json does not record a passed isolation gate (gate: ${values.join(' | ')}, passed: true)`,
    ];
  }
  // A container claim needs the facts the gate itself established, not a
  // two-key file PR content can leave behind: an OBSERVED boundary marker
  // (a self-chosen container= string cannot distinguish a real container
  // from a bare host), the credential-free attestation, and the signal list.
  // The CI publisher's ci-lane record is exempt — the publish job writes it
  // inside the lane it owns.
  if (gate.gate !== 'ci-lane') {
    const observed = Array.isArray(gate.observed) ? gate.observed : [];
    if (observed.length === 0) {
      return [
        'boundary-gate.json records no observed boundary marker (/.dockerenv or /run/.containerenv): a declared container= string alone is not an observed boundary; for host/VM execution keep the delivered head/round registration, choose --execution host|vm explicitly, and rerun prepare with its approved approval arguments BEFORE the battery; never hand-write the declaration',
      ];
    }
    if (gate.credentialFree !== true) {
      return [
        'boundary-gate.json does not record the credential-free attestation (credentialFree: true)',
      ];
    }
    if (!Array.isArray(gate.signals) || gate.signals.length === 0) {
      return ['boundary-gate.json records no isolation signals'];
    }
  }
  if (
    gate.uid !== undefined &&
    (!Number.isInteger(gate.uid) ||
      gate.uid < 0 ||
      gate.uid > Number.MAX_SAFE_INTEGER)
  ) {
    return ['boundary-gate.json uid must be a non-negative integer'];
  }
  return [];
}

/**
 * Whether a round log carries a `container-nonce: <value>` line whose value's
 * sha256 equals the gate record's hash (R16-1). Walks the round dir, skipping
 * the declaration and gate record themselves, the TOP-LEVEL binary `evidence/`
 * subtree (the skill's PNG artifacts never carry the nonce, and charging the
 * byte budget against them would refuse a compliant round with large evidence —
 * R3-1; a nested dir named evidence is still scanned — R4-5), and any
 * non-regular file (a symlink is not followed). This is the SINGLE authoritative
 * matcher (the step-7 shell no longer re-implements it, R1-2/R2-6), so it reads
 * each log whole — a marker behind earlier output or straddling a chunk boundary
 * is still found (the partial line is scanned before the carry is capped, R3-3)
 * — while bounding the AGGREGATE work: one hoisted scratch buffer (R2-5), a
 * total byte budget, and a visited-entry cap that counts directories too, so a
 * PR-planted dir of huge no-newline files, many empty files, or a forest of
 * empty dirs cannot stall the check (R3-3, R4-4). Returns { found, bounded } so
 * the caller can tell "no marker" from "stopped at the bound" (R4-1). The
 * plaintext lives only container-local, so a host battery cannot produce a match.
 */
function nonceLogMatches(roundDir, expected) {
  const CHUNK_BYTES = 1024 * 1024;
  const TOTAL_BUDGET = 64 * 1024 * 1024;
  // The carry is capped to bound the per-chunk concatenation (a no-newline file
  // would otherwise grow it quadratically), but the partial line is SCANNED
  // before capping so a marker at its head is never lost (R3-3).
  const CARRY_CAP = 256;
  const MAX_ENTRIES = 20000;
  const buf = Buffer.alloc(CHUNK_BYTES);
  let budget = TOTAL_BUDGET;
  let visited = 0;
  let bounded = false;
  const matches = (text) => {
    for (const line of text.split('\n')) {
      const match = /container-nonce:[ \t]*(\S+)/.exec(line);
      if (
        match &&
        createHash('sha256').update(match[1]).digest('hex') === expected
      ) {
        return true;
      }
    }
    return false;
  };
  const walk = (d) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (budget <= 0 || visited >= MAX_ENTRIES) {
        bounded = true;
        return false;
      }
      const p = join(d, entry.name);
      if (entry.isDirectory()) {
        // Only the TOP-LEVEL evidence/ subtree (the skill's binary PNG
        // artifacts) is exempt from the byte budget; a nested directory named
        // evidence is still scanned, so a log there is not silently lost
        // (R4-5). Directories count against the entry cap so a planted forest
        // of empty dirs cannot make the walk unbounded (R4-4).
        if (d === roundDir && entry.name === 'evidence') continue;
        visited++;
        if (walk(p)) return true;
        continue;
      }
      if (!entry.isFile()) continue;
      if (
        entry.name === 'boundary.json' ||
        entry.name === 'boundary-gate.json'
      ) {
        continue;
      }
      visited++;
      let fd;
      try {
        fd = openSync(p, 'r');
      } catch {
        continue;
      }
      try {
        let carry = '';
        let pos = 0;
        while (budget > 0) {
          const toRead = Math.min(CHUNK_BYTES, budget);
          const n = readSync(fd, buf, 0, toRead, pos);
          if (n === 0) break;
          pos += n;
          budget -= n;
          // The budget can exhaust on the LAST file, where no next entry would
          // trip the loop-top check; record the bound here so the caller can
          // tell exhaustion from a genuine absence (R4-1).
          if (budget <= 0) bounded = true;
          const text = carry + buf.toString('utf8', 0, n);
          const lastNl = text.lastIndexOf('\n');
          if (lastNl >= 0) {
            if (matches(text.slice(0, lastNl))) return true;
            const partial = text.slice(lastNl + 1);
            if (matches(partial)) return true;
            carry = partial.slice(-CARRY_CAP);
          } else {
            if (matches(text)) return true;
            carry = text.slice(-CARRY_CAP);
          }
          if (n < toRead) break;
        }
        if (carry && matches(carry)) return true;
      } catch {
        // An unreadable file is skipped, not a crash out of the check.
      } finally {
        closeSync(fd);
      }
    }
    return false;
  };
  const found = walk(roundDir);
  return { found, bounded };
}

/**
 * The container nonce corroboration (R16-1 / D17-1 / D17-2). The gate record
 * carries only the nonce hash, never the plaintext, and a mode:"container"
 * declaration is refused unless a round log line hashes to it. Runs against
 * the round dir (the checker is the authoritative enforcement point, not the
 * shell recipe). A missing/invalid gate is left to gateRecordErrors; the
 * ci-lane record the publish job writes is exempt.
 */
export function containerNonceErrors(boundaryText, gateText, roundDir) {
  let boundary;
  try {
    boundary = JSON.parse(boundaryText);
  } catch {
    return [];
  }
  if (
    !boundary ||
    typeof boundary !== 'object' ||
    boundary.mode !== 'container'
  ) {
    return [];
  }
  let gate;
  try {
    gate = JSON.parse(gateText);
  } catch {
    return [];
  }
  if (
    !gate ||
    typeof gate !== 'object' ||
    gate.gate !== 'require-isolation' ||
    gate.passed !== true
  ) {
    return [];
  }
  const expected = gate.nonceSha256;
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) {
    return [
      'boundary-gate.json records no nonceSha256 (the 64-hex sha256 of the container-local nonce): a mode:"container" declaration must be tied to a nonce the battery echoed from inside the boundary, not a plaintext copied from the PR-writable record',
    ];
  }
  if (roundDir) {
    const { found, bounded } = nonceLogMatches(roundDir, expected);
    if (found) return [];
    if (bounded) {
      return [
        'the nonce log scan hit its resource bound (64 MiB total / 20000 entries) before reading a matching container-nonce line: refusing mode:"container" — the marker may exist beyond the bound; reduce the round\'s non-evidence log volume or echo the nonce into an early log; if execution must move to a host or VM, keep the current head/round in-flight registration and re-run prepare with --execution host|vm and its approval arguments BEFORE the battery; never hand-write the declaration',
      ];
    }
  }
  return [
    'round logs carry no container-nonce line whose sha256 matches boundary-gate.json nonceSha256: refusing mode:"container" — the battery must echo the container-local nonce ($HOME/.qwen-verify-nonce) into its logs; if execution must move to a host or VM, keep the current head/round in-flight registration and re-run prepare with --execution host|vm and its approval arguments BEFORE the battery; never hand-write the declaration',
  ];
}

// A waiver's approval must be a permalink a reader can open, not free text:
// the maintainer's approval comment on the PR or an issue. The capture
// groups let the checker compare the target against the round's own
// coordinates when they are available.
const APPROVAL_PERMALINK =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)#issuecomment-\d+$/;

// The skill's template strings are <placeholder> shaped; a declaration
// that still carries one was copied, not filled in. The tell is the
// skill's own tokens or a wholly-<…> value — not any angle brackets: a
// maintainer written as the standard git identity `Name <email>` is a
// filled-in value, not a placeholder.
const TEMPLATE_TOKENS = [
  '<maintainer>',
  '<why this round may run outside a boundary>',
  '<image, network policy, credential-free mount>',
  '<owner>/<repo>',
  '<round-dir>',
];
// A surviving template token inside an otherwise filled value is still a
// placeholder: "node:22-bookworm, <network policy>, credential-free mount"
// leaves the egress policy unstated even though the image was edited. The
// body excludes '@' so a filled git identity whose local part starts with a
// token word ("Name <repo@example.com>") is not accused — the skill's
// placeholders never carry an address.
const TEMPLATE_TOKEN_RE =
  /<(?:image|network(?: policy)?|credential-free mount|maintainer|permalink|why|round-dir|owner|repo)\b[^>@]*>/i;
const placeholder = (value) =>
  typeof value === 'string' &&
  (/^<[^>]+>$/.test(value.trim()) ||
    TEMPLATE_TOKENS.some((token) => value.includes(token)) ||
    TEMPLATE_TOKEN_RE.test(value));

const SHA256_RE = /^[0-9a-f]{64}$/;
const FULL_OID_RE = /^[0-9a-f]{40}$/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIsoTimestamp(value) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_RE.test(value.trim())) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Independently cross-checks a host snapshot's `trustClassification` object so
 * a self-contradictory classification (e.g. `prTrust: "external"` or non-empty
 * `escalationReasons` paired with `executionClass: "trusted-shared-kernel"`)
 * cannot pass the publication gate even if the upstream classifier were faulty.
 */
export function checkTrustClassification(tc, expectedHead = null) {
  if (tc === undefined) {
    return { errors: [], requiredExecutionClass: null };
  }
  if (tc === null || typeof tc !== 'object' || Array.isArray(tc)) {
    return {
      errors: ['trustClassification must be a JSON object'],
      requiredExecutionClass: 'hardware-isolated',
    };
  }
  const errors = [];
  if (tc.headRefOid && expectedHead && tc.headRefOid !== expectedHead) {
    errors.push(
      `stale trustClassification.headRefOid ${tc.headRefOid} (expected ${expectedHead})`,
    );
  }
  if (!PR_TRUST_LEVELS.includes(tc.prTrust)) {
    errors.push(
      `trustClassification.prTrust must be one of ${PR_TRUST_LEVELS.join(' | ')} (got ${JSON.stringify(tc.prTrust)})`,
    );
  }
  if (!EXECUTION_CLASSES.includes(tc.executionClass)) {
    errors.push(
      `trustClassification.executionClass must be one of ${EXECUTION_CLASSES.join(' | ')} (got ${JSON.stringify(tc.executionClass)})`,
    );
  }
  if (
    tc.escalationReasons !== undefined &&
    !Array.isArray(tc.escalationReasons)
  ) {
    errors.push('trustClassification.escalationReasons must be an array');
  }
  const hasEscalations =
    Array.isArray(tc.escalationReasons) && tc.escalationReasons.length > 0;
  const untrustedAuthor = tc.prTrust === 'external' || tc.prTrust === 'unknown';
  if (untrustedAuthor && tc.executionClass !== 'hardware-isolated') {
    errors.push(
      `trustClassification contradicts itself: prTrust=${tc.prTrust} cannot pair with executionClass=${JSON.stringify(tc.executionClass)} (must be hardware-isolated)`,
    );
  }
  if (hasEscalations && tc.executionClass !== 'hardware-isolated') {
    errors.push(
      `trustClassification contradicts itself: non-empty escalationReasons cannot pair with executionClass=${JSON.stringify(tc.executionClass)} (must be hardware-isolated)`,
    );
  }
  const requiredExecutionClass =
    untrustedAuthor || hasEscalations || errors.length > 0
      ? 'hardware-isolated'
      : tc.executionClass;
  return { errors, requiredExecutionClass };
}

/**
 * Validates the host-held execution-record.json that replaces guest
 * self-certification for microVM and provider-VM rounds (D9/D10).
 */
export function checkExecutionRecord(
  text,
  {
    expectedBase = null,
    expectedHead = null,
    coordinates = null,
    expectedSha256 = null,
    actualSha256 = null,
    expectedContextSha256 = null,
    requiredExecutionClass = null,
  } = {},
) {
  const errors = [];
  if (text === null || text === undefined || text.trim() === '') {
    return {
      errors: ['execution-record.json is missing or empty'],
      record: null,
    };
  }
  if (expectedSha256 && actualSha256 && actualSha256 !== expectedSha256) {
    return {
      errors: [
        'execution-record.json does not match --execution-record-sha256: the host execution record was modified or substituted',
      ],
      record: null,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      errors: ['execution-record.json is not valid JSON'],
      record: null,
    };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      errors: ['execution-record.json must be a JSON object'],
      record: null,
    };
  }
  const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
  if (parsed.schemaVersion !== EXECUTION_RECORD_SCHEMA) {
    errors.push(
      `execution-record.json schemaVersion must be "${EXECUTION_RECORD_SCHEMA}" (got ${JSON.stringify(parsed.schemaVersion)})`,
    );
  }
  for (const field of [
    'runId',
    'repo',
    'baseRefOid',
    'headRefOid',
    'contextDigest',
    'backend',
    'backendVersion',
    'platform',
    'launchPolicyDigest',
    'trustedInputDigest',
  ]) {
    if (!nonEmpty(parsed[field])) {
      errors.push(`execution-record.json missing required field ${field}`);
    }
  }
  if (!Number.isInteger(parsed.pr) || parsed.pr <= 0) {
    errors.push('execution-record.json pr must be a positive integer');
  }
  // Without host-held coordinates the record cannot be anchored to this
  // round; refuse rather than accept a self-consistent forged record.
  if (
    !coordinates ||
    typeof coordinates.owner !== 'string' ||
    typeof coordinates.repo !== 'string'
  ) {
    errors.push(
      'execution-record.json requires a host-held --context to anchor repo, pr, and headRefOid to this round',
    );
  }
  if (!expectedHead) {
    errors.push(
      'execution-record.json requires a host-held --context headRefOid to anchor headRefOid to this round',
    );
  }
  if (
    parsed.supervisorPid !== undefined &&
    !Number.isInteger(parsed.supervisorPid)
  ) {
    errors.push(
      'execution-record.json supervisorPid must be an integer when present',
    );
  }
  if (nonEmpty(parsed.baseRefOid) && !FULL_OID_RE.test(parsed.baseRefOid)) {
    errors.push('execution-record.json baseRefOid must be a 40-hex OID');
  } else if (
    expectedBase &&
    nonEmpty(parsed.baseRefOid) &&
    parsed.baseRefOid !== expectedBase
  ) {
    errors.push(
      `execution-record.json baseRefOid ${parsed.baseRefOid} does not match expected base ${expectedBase}`,
    );
  }
  if (nonEmpty(parsed.headRefOid) && !FULL_OID_RE.test(parsed.headRefOid)) {
    errors.push('execution-record.json headRefOid must be a 40-hex OID');
  } else if (
    expectedHead &&
    nonEmpty(parsed.headRefOid) &&
    parsed.headRefOid !== expectedHead
  ) {
    errors.push(
      `execution-record.json headRefOid ${parsed.headRefOid} does not match expected head ${expectedHead}`,
    );
  }
  if (coordinates && nonEmpty(parsed.repo)) {
    const expectedRepo = `${coordinates.owner}/${coordinates.repo}`;
    if (
      parsed.repo.toLowerCase() !== expectedRepo.toLowerCase() ||
      parsed.pr !== coordinates.number
    ) {
      errors.push(
        `execution-record.json cites ${parsed.repo}#${parsed.pr}, not this round's ${expectedRepo}#${coordinates.number}`,
      );
    }
  }
  for (const digestField of [
    'contextDigest',
    'launchPolicyDigest',
    'trustedInputDigest',
  ]) {
    if (nonEmpty(parsed[digestField]) && !SHA256_RE.test(parsed[digestField])) {
      errors.push(`execution-record.json ${digestField} must be 64-hex sha256`);
    }
  }
  if (
    expectedContextSha256 &&
    nonEmpty(parsed.contextDigest) &&
    parsed.contextDigest !== expectedContextSha256
  ) {
    errors.push(
      `execution-record.json contextDigest ${parsed.contextDigest} does not match host context sha256 ${expectedContextSha256}`,
    );
  }

  const { prTrust, executionClass, backend } = parsed;
  if (!PR_TRUST_LEVELS.includes(prTrust)) {
    errors.push(
      `execution-record.json prTrust must be one of ${PR_TRUST_LEVELS.join(' | ')}`,
    );
  }
  if (!EXECUTION_CLASSES.includes(executionClass)) {
    errors.push(
      `execution-record.json executionClass must be one of ${EXECUTION_CLASSES.join(' | ')}`,
    );
  }
  if (
    requiredExecutionClass === 'hardware-isolated' &&
    executionClass !== 'hardware-isolated'
  ) {
    errors.push(
      `execution-record.json executionClass=${JSON.stringify(executionClass)} violates host context requirement executionClass=hardware-isolated`,
    );
  }
  if (
    (prTrust === 'external' || prTrust === 'unknown') &&
    executionClass !== 'hardware-isolated'
  ) {
    errors.push(
      `execution-record.json prTrust=${prTrust} requires executionClass=hardware-isolated (got ${JSON.stringify(executionClass)})`,
    );
  }
  if (
    executionClass === 'hardware-isolated' &&
    !HARDWARE_BACKENDS.includes(backend)
  ) {
    errors.push(
      `execution-record.json executionClass=hardware-isolated requires backend in ${HARDWARE_BACKENDS.join(' | ')} (got ${JSON.stringify(backend)})`,
    );
  }
  if (
    executionClass === 'trusted-shared-kernel' &&
    !LIGHTWEIGHT_BACKENDS.includes(backend)
  ) {
    errors.push(
      `execution-record.json executionClass=trusted-shared-kernel requires backend in ${LIGHTWEIGHT_BACKENDS.join(' | ')} (got ${JSON.stringify(backend)})`,
    );
  }

  if (parsed.outputStatus !== 'complete') {
    errors.push(
      `execution-record.json outputStatus must be "complete" before publish (got ${JSON.stringify(parsed.outputStatus)})`,
    );
  }

  const startedMs = parseIsoTimestamp(parsed.startedAt);
  const endedMs = parseIsoTimestamp(parsed.endedAt);
  const destroyedMs = parseIsoTimestamp(parsed.destroyedAt);
  if (startedMs === null || endedMs === null) {
    errors.push(
      'execution-record.json requires valid ISO startedAt and endedAt',
    );
  } else if (endedMs < startedMs) {
    errors.push('execution-record.json endedAt must not precede startedAt');
  }
  if (parsed.teardownStatus !== 'destroyed') {
    errors.push(
      `execution-record.json teardownStatus must be "destroyed" before publish (got ${JSON.stringify(parsed.teardownStatus)})`,
    );
  }
  if (destroyedMs === null || (startedMs !== null && destroyedMs < startedMs)) {
    errors.push(
      'execution-record.json destroyedAt must be a valid ISO timestamp at or after startedAt',
    );
  }
  if (parsed.diskDestroyed !== true) {
    errors.push(
      'execution-record.json diskDestroyed must be true before publish',
    );
  }
  if (parsed.tokenRevoked !== true) {
    errors.push(
      'execution-record.json tokenRevoked must be true before publish',
    );
  }

  if (backend === 'firecracker' || backend === 'vfkit') {
    for (const digestField of ['kernelDigest', 'rootfsDigest']) {
      if (
        !nonEmpty(parsed[digestField]) ||
        !SHA256_RE.test(parsed[digestField])
      ) {
        errors.push(
          `execution-record.json ${digestField} must be 64-hex sha256 for backend ${backend}`,
        );
      }
    }
    if (!Number.isInteger(parsed.workerPid) || parsed.workerPid <= 1) {
      errors.push(
        `execution-record.json workerPid must be an integer > 1 for backend ${backend}`,
      );
    }
    if (!nonEmpty(parsed.workerExe)) {
      errors.push(
        `execution-record.json workerExe is required for backend ${backend}`,
      );
    }
    if (parsed.workerExitEvidence !== 'absent') {
      errors.push(
        `execution-record.json workerExitEvidence must be "absent" before publish (got ${JSON.stringify(parsed.workerExitEvidence)})`,
      );
    }
  } else if (backend === 'provider-vm') {
    const pl = parsed.providerLifecycle;
    if (pl === null || typeof pl !== 'object' || Array.isArray(pl)) {
      errors.push(
        'execution-record.json providerLifecycle is required for backend provider-vm',
      );
    } else {
      if (!nonEmpty(pl.allocationId)) {
        errors.push(
          'execution-record.json providerLifecycle.allocationId is required',
        );
      }
      if (!nonEmpty(pl.freshDiskId)) {
        errors.push(
          'execution-record.json providerLifecycle.freshDiskId is required',
        );
      }
      if (pl.boundRunId !== parsed.runId) {
        errors.push(
          'execution-record.json providerLifecycle.boundRunId must match runId',
        );
      }
      if (pl.boundHeadRefOid !== parsed.headRefOid) {
        errors.push(
          'execution-record.json providerLifecycle.boundHeadRefOid must match headRefOid',
        );
      }
      if (pl.terminationState !== 'terminated') {
        errors.push(
          `execution-record.json providerLifecycle.terminationState must be "terminated" (got ${JSON.stringify(pl.terminationState)})`,
        );
      }
      if (pl.diskDeleted !== true) {
        errors.push(
          'execution-record.json providerLifecycle.diskDeleted must be true before publish',
        );
      }
    }
  }

  return { errors, record: parsed };
}

export function checkBoundary(
  text,
  gateText = null,
  {
    publishLane = false,
    coordinates = null,
    executionRecord = null,
    executionRecordSha256 = null,
  } = {},
) {
  if (text === null || text === undefined || text.trim() === '') {
    return {
      errors: [
        'boundary.json is missing: every round declares where the untrusted PR code ran — for a container, write {"mode":"container","detail":…} only after the isolation gate passes; for host/VM execution, keep the current head/round in-flight registration and re-run prepare with --execution host|vm and its approval arguments before the battery instead of hand-writing a declaration',
      ],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { errors: ['boundary.json is not valid JSON'] };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { errors: ['boundary.json must be an object with a mode'] };
  }
  if (!BOUNDARY_MODES.includes(parsed.mode)) {
    return {
      errors: [
        `boundary.json mode must be one of ${BOUNDARY_MODES.join(' | ')}; got ${JSON.stringify(parsed.mode)}`,
      ],
    };
  }
  const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
  if (parsed.mode === 'container' && !nonEmpty(parsed.detail)) {
    return {
      errors: [
        'boundary.json mode container needs a non-empty detail naming the boundary (image and network policy, or the CI lane)',
      ],
    };
  }
  if (parsed.mode === 'container' && placeholder(parsed.detail)) {
    return {
      errors: [
        'boundary.json detail still carries a <placeholder>: name the actual image and network policy',
      ],
    };
  }
  if (parsed.mode === 'container') {
    const gateErrors = gateRecordErrors(gateText, { publishLane });
    if (gateErrors.length > 0) return { errors: gateErrors };
    if (
      parsed.executionClass !== undefined &&
      parsed.executionClass !== 'trusted-shared-kernel'
    ) {
      return {
        errors: [
          `boundary.json mode container cannot declare executionClass=${JSON.stringify(parsed.executionClass)} (must be "trusted-shared-kernel")`,
        ],
      };
    }
    if (executionRecord) {
      if (executionRecord.executionClass !== 'trusted-shared-kernel') {
        return {
          errors: [
            `boundary.json mode container contradicts execution-record.json executionClass=${JSON.stringify(executionRecord.executionClass)}`,
          ],
        };
      }
      if (
        parsed.executionClass !== undefined &&
        parsed.executionClass !== executionRecord.executionClass
      ) {
        return {
          errors: [
            `boundary.json executionClass=${JSON.stringify(parsed.executionClass)} contradicts execution-record.json executionClass=${JSON.stringify(executionRecord.executionClass)}`,
          ],
        };
      }
    }
  }

  const isProviderVmBoundary =
    parsed.mode === 'vm' &&
    (parsed.backend === 'provider-vm' ||
      executionRecord?.backend === 'provider-vm');

  if (parsed.mode === 'microvm' || isProviderVmBoundary) {
    if (!executionRecord) {
      return {
        errors: [
          `boundary.json ${parsed.mode === 'microvm' ? 'mode microvm' : 'mode vm with backend provider-vm'} requires a host-held --execution-record (guest-written declarations cannot self-certify hardware isolation)`,
        ],
      };
    }
    const expectedBackendSet =
      parsed.mode === 'microvm' ? ['firecracker', 'vfkit'] : ['provider-vm'];
    const errors = [];
    if (executionRecord.executionClass !== 'hardware-isolated') {
      errors.push(
        `boundary.json mode ${parsed.mode} requires executionClass=hardware-isolated (execution-record.json has ${JSON.stringify(executionRecord.executionClass)})`,
      );
    }
    if (!expectedBackendSet.includes(executionRecord.backend)) {
      errors.push(
        `boundary.json mode ${parsed.mode} requires backend in ${expectedBackendSet.join(' | ')} (execution-record.json has ${JSON.stringify(executionRecord.backend)})`,
      );
    }
    for (const field of [
      'backend',
      'executionClass',
      'prTrust',
      'runId',
      'headRefOid',
    ]) {
      if (parsed[field] !== executionRecord[field]) {
        errors.push(
          `boundary.json ${field} (${JSON.stringify(parsed[field])}) must match execution-record.json (${JSON.stringify(executionRecord[field])})`,
        );
      }
    }
    if (parsed.writtenAfterTeardown !== true) {
      errors.push(
        `boundary.json mode ${parsed.mode} must set writtenAfterTeardown: true`,
      );
    }
    if (
      executionRecordSha256 &&
      parsed.executionRecordSha256 !== executionRecordSha256
    ) {
      errors.push(
        'boundary.json executionRecordSha256 must match the host execution record digest',
      );
    }
    return { errors };
  }

  // A waived host round and an attested VM both run outside an observed
  // container boundary, so both need the maintainer's recorded approval.
  // The VM additionally records what the operator attested (nothing mounted).
  if ((parsed.mode === 'waived' || parsed.mode === 'vm') && executionRecord) {
    return {
      errors: [
        `boundary.json mode ${parsed.mode} contradicts a host --execution-record`,
      ],
    };
  }
  const approvalMode = parsed.mode === 'waived' || parsed.mode === 'vm';
  if (approvalMode && (!nonEmpty(parsed.by) || !nonEmpty(parsed.reason))) {
    return {
      errors: [
        `boundary.json mode ${parsed.mode} needs non-empty by (the maintainer who approved execution outside an observed container) and reason (why this round may run outside a boundary)`,
      ],
    };
  }
  if (approvalMode && (placeholder(parsed.by) || placeholder(parsed.reason))) {
    return {
      errors: [
        `boundary.json ${parsed.mode} declaration still carries a <placeholder>: record the actual maintainer and reason`,
      ],
    };
  }
  if (parsed.mode === 'vm' && !nonEmpty(parsed.attestation)) {
    return {
      errors: [
        'boundary.json mode vm needs a non-empty attestation: what the operator confirmed before declaring the VM credential-free (nothing mounted, no host credentials)',
      ],
    };
  }
  if (parsed.mode === 'vm' && placeholder(parsed.attestation)) {
    return {
      errors: [
        'boundary.json vm attestation still carries a <placeholder>: record what the operator actually confirmed',
      ],
    };
  }
  // A local trusted-head declaration has no public comment permalink. Its
  // host-held executionApproval record is mandatory at the CLI check below;
  // this pure shape check does not admit that record on its own.
  if (approvalMode && parsed.source !== 'local-trust') {
    const match = APPROVAL_PERMALINK.exec(parsed.approval ?? '');
    if (!match) {
      return {
        errors: [
          `boundary.json mode ${parsed.mode} needs approval: a permalink to the maintainer's approval comment (https://github.com/<owner>/<repo>/pull/<n>#issuecomment-<id>) — free-text by is a claim, not a verifiable reference${coordinates ? '' : ' (no round coordinates available, so only the URL shape is checked)'}`,
        ],
      };
    }
    // The permalink is the declaration's only machine-checkable element: it
    // must cite this round's PR, not any comment on any repository.
    if (
      coordinates &&
      (match[1].toLowerCase() !== coordinates.owner.toLowerCase() ||
        match[2].toLowerCase() !== coordinates.repo.toLowerCase() ||
        match[3] !== String(coordinates.number))
    ) {
      return {
        errors: [
          `boundary.json approval permalink cites ${match[1]}/${match[2]}#${match[3]}, not this round's ${coordinates.owner}/${coordinates.repo}#${coordinates.number}: the approval must be the maintainer's comment on this PR`,
        ],
      };
    }
  }
  // `by` is a recorded claim, not an identity the checker can verify; the
  // approval permalink and the maintainer's review are the enforcement there.
  return { errors: [] };
}

/** Validates a VM/host declaration against prepare's host-held approval. */
export function executionApprovalErrors(
  boundaryText,
  snapshot,
  {
    contextProvided = false,
    contextDigestVerified = false,
    boundaryUnreadable = false,
  } = {},
) {
  const hasSnapshotApproval =
    snapshot?.executionApproval &&
    typeof snapshot.executionApproval === 'object' &&
    !Array.isArray(snapshot.executionApproval);
  if (
    hasSnapshotApproval &&
    !boundaryUnreadable &&
    (!boundaryText || !boundaryText.trim())
  ) {
    return [
      `host --context carries a preflight executionApproval for mode ${JSON.stringify(snapshot.executionApproval.mode)}, but artifact boundary.json is missing or empty`,
    ];
  }
  let declared;
  try {
    declared = JSON.parse(boundaryText ?? '');
  } catch {
    return [];
  }
  if (
    hasSnapshotApproval &&
    (declared?.mode === 'container' ||
      declared?.mode === 'microvm' ||
      (declared?.mode === 'vm' && declared?.backend === 'provider-vm'))
  ) {
    const modeLabel =
      declared.mode === 'vm' ? 'vm (provider-vm)' : declared.mode;
    return [
      `host --context carries a preflight executionApproval for mode ${JSON.stringify(snapshot.executionApproval.mode)}, which contradicts boundary.json mode ${modeLabel}; re-run prepare for the actual execution mode instead of rewriting boundary.json`,
    ];
  }
  if (
    !declared ||
    !['vm', 'waived'].includes(declared.mode) ||
    (declared.mode === 'vm' && declared.backend === 'provider-vm')
  ) {
    return [];
  }
  if (!contextProvided) {
    return [
      `boundary.json mode ${declared.mode} needs the host-held --context snapshot containing prepare's executionApproval`,
    ];
  }
  if (!contextDigestVerified) {
    return [
      `boundary.json mode ${declared.mode} needs --context-sha256 matching the host snapshot's bytes so its executionApproval predates publication`,
    ];
  }
  const approval = snapshot?.executionApproval;
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) {
    return [
      'the trusted --context snapshot has no executionApproval object; prepare must approve this VM/host execution before artifacts are created',
    ];
  }
  const stringFields = [
    'mode',
    'source',
    'by',
    'basis',
    'permission',
    'head',
    'reason',
  ];
  if (
    stringFields.some(
      (field) => typeof approval[field] !== 'string' || !approval[field],
    ) ||
    !Number.isSafeInteger(approval.round) ||
    approval.round <= 0 ||
    !['vm', 'waived'].includes(approval.mode) ||
    !/^[0-9a-f]{40}$/.test(approval.head) ||
    !['admin', 'maintain', 'write'].includes(approval.permission) ||
    (approval.mode === 'vm' &&
      (typeof approval.attestation !== 'string' || !approval.attestation))
  ) {
    return [
      'executionApproval must carry non-empty mode/source/by/basis/permission/head/reason, a valid round and permission, and VM attestation',
    ];
  }
  if (approval.source === 'local-trust') {
    const snapshotAuthorLogin =
      typeof snapshot?.author?.login === 'string' &&
      snapshot.author.login.trim() !== ''
        ? snapshot.author.login
        : null;
    const eligible =
      (approval.basis === 'own-pr' && snapshotAuthorLogin === approval.by) ||
      (approval.basis === 'same-repository' &&
        snapshot?.isCrossRepository === false) ||
      (approval.basis === 'external-fork' &&
        snapshot?.isCrossRepository === true &&
        snapshotAuthorLogin !== null &&
        snapshotAuthorLogin !== approval.by);
    if (!eligible) {
      return [
        'local-trust executionApproval does not match this snapshot: own-pr requires by == author.login; same-repository requires isCrossRepository == false; external-fork requires isCrossRepository == true and a non-empty author.login != by',
      ];
    }
  } else if (approval.source === 'comment') {
    if (
      approval.basis !== 'maintainer-comment' ||
      !APPROVAL_PERMALINK.test(approval.approval ?? '') ||
      !Number.isSafeInteger(approval.comment?.id) ||
      approval.comment.id <= 0 ||
      !/^[0-9a-f]{64}$/.test(approval.comment?.bodySha256 ?? '') ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        approval.registrationNonce ?? '',
      )
    ) {
      return [
        'comment executionApproval needs basis maintainer-comment, an approval permalink, numeric comment.id, 64-hex comment.bodySha256 and its registrationNonce',
      ];
    }
  } else {
    return [
      'executionApproval source must be local-trust or comment, with its matching basis',
    ];
  }
  const errors = [];
  if (
    approval.mode !== declared.mode ||
    approval.head !== snapshot?.headRefOid
  ) {
    errors.push(
      'executionApproval mode/head does not match the declaration and trusted headRefOid; a moved head needs a fresh approval',
    );
  }
  if (!isDeepStrictEqual(approval, declared)) {
    errors.push(
      'boundary.json differs from the host-held executionApproval; restore the declaration prepare wrote instead of editing the PR-side copy',
    );
  }
  return errors;
}

// GitHub renders CRLF and LF identically, so a Windows-authored artifact
// must not fail the line-anchored checks on a stray \r.
function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * The verdict line is a plain paragraph. Three rounds of PR #15984 opened
 * with `# PR … — **Verdict: …** — <the whole verdict paragraph>` on one line,
 * which GitHub renders as a single giant H1 — structurally valid Markdown,
 * visually a wall of bold text. A heading carrying the verdict, or any
 * over-long heading in the lead, is that defect's shape.
 */
function leadShapeWarnings(text, verdict, label) {
  const first = text.split('\n').find((line) => line.trim() !== '');
  if (!first || !HEADING.test(first)) return [];
  const holdsVerdict = verdict !== null && first.includes(verdict);
  if (!holdsVerdict && first.length <= HEADING_TITLE_MAX) return [];
  return [
    `${label} opens with a heading${holdsVerdict ? ' carrying the verdict' : ` of ${first.length} characters`}: GitHub renders the whole line as one giant H1 — the verdict line is a plain paragraph (no leading #), and a heading is a short title on its own line`,
  ];
}

function normalizeMethodologyHeading(line) {
  return line
    .trim()
    .replace(/^(?:>\s*)+/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*•]\s+|\d+[.)]\s+)+/, '')
    .replace(/^(\*{1,2}|_{1,2})/, '')
    .replace(/(\*{1,2}|_{1,2})$/, '')
    .replace(/^\d+[.)]\s+/, '')
    .trim();
}

function isMethodologyOpeningLine(
  line,
  nextNonBlankLine,
  { requireBoundaryAfterBareList = false } = {},
) {
  if (!/^Methodology\b/i.test(normalizeMethodologyHeading(line))) return false;
  const trimmed = line.trim();
  const isList = /^(?:[-*•]\s+|\d+[.)]\s+)/.test(trimmed);
  if (
    !isList ||
    /\*\*Methodology/i.test(trimmed) ||
    trimmed.includes('**Boundary.**')
  ) {
    return (
      /^#{1,6}\s+/.test(trimmed) ||
      /^(?:>\s*)+/.test(trimmed) ||
      /\*\*Methodology/i.test(trimmed) ||
      /^\d+[.)]\s+/.test(trimmed) ||
      /^[-*•]\s+Methodology\b/i.test(trimmed)
    );
  }
  if (!requireBoundaryAfterBareList) return true;
  return (
    typeof nextNonBlankLine === 'string' &&
    nextNonBlankLine.trim().startsWith('**Boundary.**')
  );
}

/**
 * The Methodology must OPEN with the Boundary line, not merely mention the
 * rule somewhere: a bare token search passes a report that discusses the
 * requirement while reporting nothing about where the PR code actually ran.
 */
function boundaryLineWarnings(text, label, boundaryMode = null) {
  const lines = text.split('\n');
  const token = '**Boundary.**';
  // A Methodology heading or Boundary disclosure inside a code fence is a
  // copied template, not the round's own declaration: scan prose only, so a
  // fenced example neither satisfies the disclosure nor accuses a real
  // Methodology that follows it. Track ``` / ~~~ fences (a closing run is the
  // same character, at least as long, with nothing after it).
  const prose = [];
  let fence = null;
  for (const line of lines) {
    const run = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (run) {
      const [, , marks, rest] = run;
      if (fence === null) {
        fence = { char: marks[0], len: marks.length };
        continue;
      }
      if (
        marks[0] === fence.char &&
        marks.length >= fence.len &&
        rest.trim() === ''
      ) {
        fence = null;
        continue;
      }
    }
    if (fence === null) prose.push(line);
  }
  const isMethodology = (line, i) => {
    const next = prose.slice(i + 1).find((l) => l.trim() !== '') ?? null;
    return isMethodologyOpeningLine(line, next, {
      requireBoundaryAfterBareList: true,
    });
  };
  let idx = prose.findIndex((line, i) => isMethodology(line, i));
  if (idx === -1) {
    // Setext form: a "Methodology" line underlined by === or ---.
    idx = prose.findIndex(
      (line, i) =>
        /^Methodology\s*$/i.test(line.trim()) &&
        /^(?:={3,}|-{3,})\s*$/.test((prose[i + 1] ?? '').trim()),
    );
  }
  // A Setext underline (=== / ---) belongs to the heading, not the body:
  // skip it when looking for the first line after the Methodology opening,
  // or a valid Setext heading is accused of missing its Boundary line.
  const setext =
    idx !== -1 && /^(?:={3,}|-{3,})\s*$/.test((prose[idx + 1] ?? '').trim());
  const warnings = [];
  let boundaryLine = null;
  if (idx === -1) {
    warnings.push(
      `${label} has no Methodology section (a Methodology heading or the numbered **Methodology** label): it opens with a **Boundary.** line naming where the untrusted PR code ran (the image and network policy, or the recorded waiver)`,
    );
    // Still police the disclosure: fall back to the first Boundary line so
    // an empty or template disclosure is reported even without the section.
    boundaryLine =
      prose.find((line) => line.trim().startsWith(token))?.trim() ?? null;
  } else {
    // The label line may carry the Boundary line on the same line, with only
    // a separator between ("8. **Methodology** — **Boundary.** …"); a prose
    // mention ("we discuss the **Boundary.** rule") is not a declaration.
    const opening = prose[idx].trim();
    if (
      /(?:#{1,6}\s+|\d+\.\s+)?\*{0,2}Methodology\*{0,2}\s*(?:[—:-]\s*)?\*\*Boundary\.\*\*/i.test(
        opening,
      )
    ) {
      boundaryLine = opening;
    } else {
      const first = prose
        .slice(setext ? idx + 2 : idx + 1)
        .find((line) => line.trim() !== '');
      if (first && first.trim().startsWith(token)) {
        boundaryLine = first.trim();
      } else {
        warnings.push(
          `${label}: the first line after the Methodology opening must be the **Boundary.** line — a prose mention of the rule elsewhere does not declare where the untrusted PR code ran`,
        );
      }
    }
  }
  if (boundaryLine !== null) {
    // The disclosure must say something and must not contradict the recorded
    // declaration. The content is what follows the token — on the same-line
    // form the label precedes it. The recorded mode is authoritative: a
    // container claim contradicted by waiver/VM prose is flagged, but a
    // truthful waiver phrased without the "waiv" stem is not accused.
    const content = boundaryLine
      .slice(boundaryLine.indexOf(token) + token.length)
      .trim();
    if (content === '' || placeholder(content)) {
      warnings.push(
        `${label}: the **Boundary.** line carries ${content === '' ? 'no disclosure' : 'a <placeholder> disclosure'} — name the image and network policy, or the recorded waiver`,
      );
    }
    // Probe for a positive waiver/VM claim, not the bare word: a truthful
    // container report may say "not a VM" or "no VM used" without claiming
    // a VM boundary. The abbreviated "VM" needs an execution preposition;
    // the full phrase "virtual machine" is specific enough on its own.
    if (
      boundaryMode === 'container' &&
      (/\bwaived\b/i.test(content) ||
        /\b(?:in|on|inside|within|using|via)\s+(?:a\s+|an\s+)?vm\b|virtual machine/i.test(
          content,
        ))
    ) {
      warnings.push(
        `${label}: boundary.json records a container but the **Boundary.** line claims a waiver or VM — the prose names a boundary the declaration contradicts`,
      );
    }
    // A waiver/VM is contradicted by prose naming a container runtime. Probe
    // for a positive container signal (an image, a network policy), not the
    // bare word "container": a truthful "no container was used" must not be
    // accused, and a waiver phrased without the "waiv" stem is not flagged.
    if (
      (boundaryMode === 'waived' ||
        boundaryMode === 'vm' ||
        boundaryMode === 'microvm') &&
      /node:\d|--network none/i.test(content)
    ) {
      warnings.push(
        `${label}: boundary.json records a ${boundaryMode} but the **Boundary.** line names a container runtime — the prose names a boundary the declaration contradicts`,
      );
    }
  }
  return warnings;
}

/**
 * Extracts structured `**Transform.** <value>` (or `**Transform:** <value>`)
 * declarations from the report's visible `Methodology` section (ignoring fenced
 * and indented code blocks and HTML comments). Returns `{ present, raw,
 * normalized, conflicting }` so `merge-ready` can verify exact agreement
 * between `report.md` and `assertions.json transform`.
 */
function extractMethodologyTransform(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { present: false, raw: null, normalized: null, conflicting: false };
  }
  const { lines, fenced } = scanMarkdownVisibility(normalizeNewlines(text));
  const isMethodologyOpening = (line, i) => {
    if (fenced[i]) return false;
    return isMethodologyOpeningLine(line, null);
  };
  const extractSection = (openIdx, level) => {
    const out = [lines[openIdx]];
    for (let i = openIdx + 1; i < lines.length; i++) {
      if (fenced[i]) continue;
      const trimmed = lines[i].trim();
      const atx = /^(#{1,6})\s+/.exec(trimmed);
      if (atx && atx[1].length <= level) break;
      if (
        i + 1 < lines.length &&
        !fenced[i + 1] &&
        trimmed !== '' &&
        /^(?:={2,}|-{2,})\s*$/.test(lines[i + 1].trim())
      ) {
        const nextLvl = lines[i + 1].trim().startsWith('=') ? 1 : 2;
        if (nextLvl <= level && i > openIdx) break;
      }
      out.push(lines[i]);
    }
    return out;
  };
  // Collect every candidate Methodology opening (ATX, numbered/bold, Setext `--`/`==`)
  // and skip bare TOC list entries (`2. Methodology` immediately followed by
  // `3. Findings` with no Boundary/Transform body) so a TOC never hijacks the
  // real Methodology section below.
  const candidates = [];
  for (let i = 0; i < lines.length; i++) {
    if (isMethodologyOpening(lines[i], i)) {
      const m = /^(\s*)(#{1,6})\s+/.exec(lines[i]);
      candidates.push({ idx: i, level: m ? m[2].length : 2 });
    } else if (
      !fenced[i] &&
      /^Methodology\s*$/i.test(lines[i].trim()) &&
      i + 1 < lines.length &&
      !fenced[i + 1] &&
      /^(?:={2,}|-{2,})\s*$/.test(lines[i + 1].trim())
    ) {
      candidates.push({
        idx: i,
        level: lines[i + 1].trim().startsWith('=') ? 1 : 2,
      });
    }
  }
  if (candidates.length === 0) {
    return { present: false, raw: null, normalized: null, conflicting: false };
  }
  const transformValSource =
    String.raw`((?:\*\*|__|[*_` +
    '`' +
    String.raw`]|<(?:b|strong|em|i)>)*[A-Za-z0-9][A-Za-z0-9_/-]*(?:\*\*|__|[*_` +
    '`' +
    String.raw`]|<\/(?:b|strong|em|i)>)*)`;
  const lineStartTokenRe = new RegExp(
    String.raw`^\s*(?:[-*+•]\s+|\d+[.)]\s+)?\*\*Transform[.:：]?\*\*\s*[:：]?\s*${transformValSource}`,
    'i',
  );
  const anyTokenRe = new RegExp(
    String.raw`(?:^|\s)\*\*Transform[.:：]?\*\*\s*[:：]?\s*${transformValSource}`,
    'gi',
  );
  const collectFromSection = (sectionLines) => {
    const hits = [];
    let detailsDepth = 0;
    for (let sIdx = 0; sIdx < sectionLines.length; sIdx++) {
      const rawLine = sectionLines[sIdx];
      if (/^\s*>/.test(rawLine)) continue;
      // Strip `<details>...</details>` spans (U+0130-safe tag scan on the
      // original line) while preserving visible prefixes/suffixes outside folds
      // (`**Transform.** none. <details>...</details>`).
      let line = '';
      let cursor = 0;
      for (const tag of rawLine.matchAll(/<details\b[^>]*>|<\/details>/gi)) {
        if (detailsDepth === 0) {
          line += rawLine.slice(cursor, tag.index);
        }
        if (/^<details/i.test(tag[0])) {
          detailsDepth += 1;
        } else {
          detailsDepth = Math.max(0, detailsDepth - 1);
        }
        cursor = tag.index + tag[0].length;
      }
      if (detailsDepth === 0) {
        line += rawLine.slice(cursor);
      }
      if (line.trim() === '') continue;
      // Strip inline code spans that wrap the label itself (`` `**Transform.**` ``),
      // while keeping `` **Transform.** `none` `` intact.
      const cleanLine = line.replace(/`[^`]*\*\*Transform[^`]*`/gi, ' ');
      if (sIdx === 0 || lineStartTokenRe.test(cleanLine)) {
        // Use matchAll so same-line dual declarations (`**Transform.** none.
        // **Transform.** extract-repack.`) are both collected and flagged.
        for (const m of cleanLine.matchAll(anyTokenRe)) {
          const raw = normalizeTableCellToken(
            m[1].replace(/<\/?(?:b|strong|em|i)>/gi, ''),
          );
          hits.push({
            raw,
            normalized: raw
              .trim()
              .toLowerCase()
              .replace(/[\s_]+/g, '-'),
          });
        }
      }
    }
    return hits;
  };
  let found = [];
  for (const cand of candidates) {
    const sec = extractSection(cand.idx, cand.level);
    const hits = collectFromSection(sec);
    if (hits.length > 0) {
      found = found.concat(hits);
    }
  }
  if (found.length === 0) {
    return { present: false, raw: null, normalized: null, conflicting: false };
  }
  const distinct = new Set(found.map((f) => f.normalized));
  return {
    present: true,
    raw: found[0].raw,
    normalized: found[0].normalized,
    conflicting: distinct.size > 1,
  };
}

function parseGuardTimestamp(value) {
  if (typeof value !== 'string' || !GUARD_ISO_UTC_RE.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  // Reject calendar rollovers such as 2026-02-31T00:00:00Z that V8 silently
  // parses into March.
  if (!new Date(ms).toISOString().startsWith(value.slice(0, 19))) return null;
  return ms;
}

/**
 * Validates a host-held `verify-pr-guard.mjs --compare --out` verdict record
 * before local publication. Fails closed on dirty verdicts, moved heads,
 * non-OPEN PR states, PR/repo mismatches, missing timestamps, inverted order,
 * or stale captures so reviews or pushes arriving mid-round cannot be skipped.
 */
export function checkGuardVerdict(
  rawText,
  {
    expectedHead = null,
    coordinates = null,
    maxAgeSec = DEFAULT_GUARD_MAX_AGE_SEC,
    nowMs = Date.now(),
  } = {},
) {
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return ['--guard verdict is not valid JSON'];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return ['--guard verdict must be a JSON object'];
  }
  if (parsed.schema !== GUARD_VERDICT_SCHEMA) {
    errors.push(
      `--guard verdict schema must be ${JSON.stringify(GUARD_VERDICT_SCHEMA)}; got ${JSON.stringify(parsed.schema)}`,
    );
  }
  if (typeof parsed.clean !== 'boolean') {
    errors.push('--guard verdict clean must be a boolean');
  }
  if (
    !Array.isArray(parsed.reasons) ||
    !parsed.reasons.every((r) => typeof r === 'string')
  ) {
    errors.push('--guard verdict reasons must be an array of strings');
  } else if (parsed.clean === false) {
    const detail =
      parsed.reasons.length > 0
        ? `: ${parsed.reasons.slice(0, 5).join('; ')}`
        : '';
    errors.push(`--guard verdict is dirty${detail}`);
  } else if (parsed.clean === true && parsed.reasons.length > 0) {
    errors.push(
      `--guard verdict claims clean=true but still lists ${parsed.reasons.length} dirty reason(s)`,
    );
  }

  const repoMatch =
    typeof parsed.repo === 'string'
      ? /^([\w.-]+)\/([\w.-]+)$/.exec(parsed.repo)
      : null;
  if (!repoMatch) {
    errors.push('--guard verdict must carry a valid owner/repo slug');
  }
  if (!Number.isInteger(parsed.pr) || parsed.pr <= 0) {
    errors.push('--guard verdict must carry a positive integer pr number');
  }
  if (coordinates && repoMatch && Number.isInteger(parsed.pr)) {
    if (
      repoMatch[1].toLowerCase() !== coordinates.owner.toLowerCase() ||
      repoMatch[2].toLowerCase() !== coordinates.repo.toLowerCase() ||
      parsed.pr !== coordinates.number
    ) {
      errors.push(
        `--guard verdict targets ${parsed.repo}#${parsed.pr}, not ${coordinates.owner}/${coordinates.repo}#${coordinates.number}`,
      );
    }
  }

  const head40 = /^[0-9a-f]{40}$/;
  const validStartHead = head40.test(parsed.startHeadRefOid ?? '');
  const validNowHead = head40.test(parsed.nowHeadRefOid ?? '');
  if (!validStartHead || !validNowHead) {
    errors.push(
      '--guard verdict must carry 40-hex startHeadRefOid and nowHeadRefOid',
    );
  } else {
    if (parsed.startHeadRefOid !== parsed.nowHeadRefOid) {
      errors.push(
        `--guard verdict shows head moved ${parsed.startHeadRefOid} -> ${parsed.nowHeadRefOid}`,
      );
    }
    if (expectedHead && parsed.nowHeadRefOid !== expectedHead) {
      errors.push(
        `--guard verdict head ${parsed.nowHeadRefOid} does not match verified head ${expectedHead}`,
      );
    }
  }

  if (parsed.startState !== 'OPEN' || parsed.nowState !== 'OPEN') {
    errors.push(
      `--guard verdict requires an OPEN PR at start and now; got startState=${JSON.stringify(parsed.startState)}, nowState=${JSON.stringify(parsed.nowState)}`,
    );
  }

  const startMs = parseGuardTimestamp(parsed.startCapturedAt);
  const nowSnapMs = parseGuardTimestamp(parsed.nowCapturedAt);
  const comparedMs = parseGuardTimestamp(parsed.comparedAt);
  if (startMs === null || nowSnapMs === null || comparedMs === null) {
    errors.push(
      '--guard verdict requires valid UTC ISO-8601 startCapturedAt, nowCapturedAt, and comparedAt timestamps (re-capture snapshots with current verify-pr-guard.mjs)',
    );
  } else {
    if (nowSnapMs < startMs) {
      errors.push(
        `--guard verdict nowCapturedAt (${parsed.nowCapturedAt}) precedes startCapturedAt (${parsed.startCapturedAt})`,
      );
    }
    if (comparedMs < nowSnapMs) {
      errors.push(
        `--guard verdict comparedAt (${parsed.comparedAt}) precedes nowCapturedAt (${parsed.nowCapturedAt})`,
      );
    }
    if (
      nowSnapMs - nowMs > GUARD_FUTURE_SKEW_MS ||
      comparedMs - nowMs > GUARD_FUTURE_SKEW_MS
    ) {
      errors.push(
        '--guard verdict carries a future timestamp beyond the allowed clock skew',
      );
    }
    const maxAgeMs = maxAgeSec * 1000;
    const snapAgeMs = nowMs - nowSnapMs;
    if (snapAgeMs > maxAgeMs) {
      errors.push(
        `--guard verdict nowCapturedAt is stale (${Math.round(snapAgeMs / 1000)}s old, limit ${maxAgeSec}s): re-fetch --now and re-run --compare before posting`,
      );
    }
    const compareAgeMs = nowMs - comparedMs;
    if (compareAgeMs > maxAgeMs) {
      errors.push(
        `--guard verdict comparedAt is stale (${Math.round(compareAgeMs / 1000)}s old, limit ${maxAgeSec}s): re-run --compare before posting`,
      );
    }
  }

  return errors;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parsePrUrlCoordinates(url) {
  if (typeof url !== 'string') return null;
  const match = PR_URL_COORDINATES_RE.exec(url);
  if (!match) return null;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { owner: match[1], repo: match[2], number };
}

function coordinatesMismatch(url, coordinates) {
  if (!coordinates || typeof url !== 'string' || url.trim() === '') return null;
  const parsed = parsePrUrlCoordinates(url);
  if (!parsed) {
    return `--review-threads contains a non-PR URL ${JSON.stringify(url)} that cannot be bound to ${coordinates.owner}/${coordinates.repo}#${coordinates.number}`;
  }
  if (
    parsed.owner.toLowerCase() !== coordinates.owner.toLowerCase() ||
    parsed.repo.toLowerCase() !== coordinates.repo.toLowerCase() ||
    parsed.number !== coordinates.number
  ) {
    return `--review-threads targets ${parsed.owner}/${parsed.repo}#${parsed.number}, not ${coordinates.owner}/${coordinates.repo}#${coordinates.number}`;
  }
  return null;
}

function countPrecedingBackslashes(line, pos) {
  let count = 0;
  for (let i = pos - 1; i >= 0 && line[i] === '\\'; i--) count++;
  return count;
}

function findInlineCodeSpanEnd(line, start) {
  let tickLen = 0;
  while (start + tickLen < line.length && line[start + tickLen] === '`') {
    tickLen++;
  }
  const closer = '`'.repeat(tickLen);
  let searchFrom = start + tickLen;
  while (searchFrom < line.length) {
    const candidate = line.indexOf(closer, searchFrom);
    if (candidate === -1) return { tickLen, end: -1 };
    const beforeOk = candidate === 0 || line[candidate - 1] !== '`';
    const afterOk =
      candidate + tickLen === line.length || line[candidate + tickLen] !== '`';
    if (beforeOk && afterOk) {
      return { tickLen, end: candidate + tickLen };
    }
    searchFrom = candidate + 1;
  }
  return { tickLen, end: -1 };
}

function stripInlineCodeSpans(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`' && countPrecedingBackslashes(line, i) % 2 === 0) {
      const { tickLen, end } = findInlineCodeSpanEnd(line, i);
      if (end !== -1) {
        i = end;
        continue;
      }
      out += '`'.repeat(tickLen);
      i += tickLen;
      continue;
    }
    out += line[i];
    i++;
  }
  return out;
}

function splitMarkdownTableRow(line) {
  const stripped = line.replace(/^\s*(?:>\s*)+/, '').trim();
  if (!stripped.includes('|')) return null;
  const cells = [];
  let current = '';
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    // GFM §4.10: pipe delimiters split cells BEFORE inline code spans are
    // parsed inside each cell; only `\|` escapes a pipe. Leave other backslash
    // escapes such as `\`` intact so downstream inline-code stripping still
    // treats `\`[P1]\`` as literal backticks rather than a hidden code span.
    if (ch === '\\' && i + 1 < stripped.length && stripped[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  if (stripped.startsWith('|') && cells[0] === '') cells.shift();
  if (stripped.endsWith('|') && cells[cells.length - 1] === '') cells.pop();
  return cells.length > 0 ? cells : null;
}

function isMarkdownTableSeparator(line, expectedCols) {
  const cells = splitMarkdownTableRow(line);
  if (!cells || cells.length !== expectedCols) return false;
  return cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell));
}

function normalizeFullwidthSeverity(text) {
  return text
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/［/g, '[')
    .replace(/］/g, ']');
}

function normalizeTableCellToken(cell) {
  let text = normalizeFullwidthSeverity(cell.trim());
  for (let pass = 0; pass < 4; pass++) {
    const prev = text;
    text = text
      .replace(/^(?:\p{Extended_Pictographic}|\uFE0F|\u200D)\s*/u, '')
      .replace(/^\[([^\]]+)\]\((?:[^()\s]|\([^()\s]*\))*\)$/, '$1')
      .replace(/^\*\*(.*)\*\*$/, '$1')
      .replace(/^__(.*)__$/, '$1')
      .replace(/^\*(.*)\*$/, '$1')
      .replace(/^_(.*)_$/, '$1')
      .replace(/^\\`(.*)\\`$/, '$1')
      .replace(/^`(.*)`$/, '$1')
      .replace(/^\[(.*)\]$/, '$1')
      .replace(/^【(.*)】$/, '$1')
      .trim();
    if (text === prev) break;
  }
  return text;
}

/**
 * Single CommonMark-aware visibility & code-block scanner used across finding
 * extraction, bilingual fold splitting, and citation verification:
 * - Type-2 HTML comment blocks (`<!--` at line start after <=3 spaces or quote
 *   prefix) run until the first line containing `-->`, even if that line looks
 *   like a code fence, and never leak a fence delimiter from inside the comment.
 * - CommonMark §4.4 indented code blocks (4+ columns at top level, or 4+
 *   columns beyond the active list item's content column) are marked as code
 *   without interrupting paragraphs or misclassifying list continuations.
 * - Inline HTML comments outside code blocks and balanced backtick code spans
 *   are stripped only when a closing `-->` exists on a non-fenced line.
 */
function scanMarkdownVisibility(body) {
  const rawLines = normalizeNewlines(body).split('\n');
  const lines = [];
  const fenced = [];
  let fenceChar = null;
  let fenceLen = 0;
  let fenceQuoteDepth = 0;
  let fenceListIndent = null;
  let inBlockComment = false;
  let inInlineComment = false;
  // CommonMark §4.4 + §5.2 state for indented code blocks:
  // 'block-end' | 'blank' | 'indented-code' | 'paragraph' | 'list'
  let prevLineKind = 'block-end';
  let listContentCol = 0;
  let listItemIndent = null;
  let fenceListContentCol = null;
  let prevQuoted = false;
  const lineQuoteDepth = (raw) =>
    (/^\s*(?:>\s*)+/.exec(raw)?.[0]?.match(/>/g) ?? []).length;

  const hasNonFencedInlineCloser = (startLine, startCol) => {
    if (rawLines[startLine].indexOf('-->', startCol) !== -1) return true;
    const startQuoted = /^\s*>/.test(rawLines[startLine]);
    for (let j = startLine + 1; j < rawLines.length; j++) {
      const l = rawLines[j];
      const unq = l.replace(/^\s*(?:>\s*)+/, '');
      // An INLINE comment cannot cross a CommonMark paragraph interruption:
      // blank line, ATX heading, thematic break, list item, blockquote start,
      // fenced code block, or GFM table separator all terminate the paragraph.
      if (unq.trim() === '') return false;
      if (!startQuoted && /^\s*>/.test(l)) return false;
      if (
        /^ {0,3}(?:#{1,6}(?:\s|$)|(?:[-*_]\s*){3,}$|(?:[-*+]\s+|\d+[.)]\s+))/.test(
          unq,
        )
      ) {
        return false;
      }
      const cells = splitMarkdownTableRow(l);
      if (cells && isMarkdownTableSeparator(l, cells.length)) return false;
      const fm = /^(\s*(?:>\s*)?)(`{3,}|~{3,})/.exec(l);
      if (fm) {
        const rest = l.slice(fm[0].length);
        if (fm[2][0] !== '`' || !rest.includes('`')) {
          return false;
        }
      }
      if (l.includes('-->')) return true;
    }
    return false;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (inBlockComment) {
      const endIdx = line.indexOf('-->');
      if (endIdx !== -1) {
        inBlockComment = false;
        // CommonMark Type-2 HTML block consumes the entire closing line; strip it.
      }
      lines.push('');
      fenced.push(false);
      prevLineKind = 'block-end';
      continue;
    }

    const curQuoteDepth = lineQuoteDepth(line);
    if (
      fenceChar !== null &&
      fenceQuoteDepth > 0 &&
      curQuoteDepth < fenceQuoteDepth
    ) {
      fenceChar = null;
      fenceLen = 0;
      fenceQuoteDepth = 0;
      fenceListIndent = null;
      fenceListContentCol = null;
    }

    const curQuoted = /^\s*>/.test(line);
    if (prevQuoted && !curQuoted) {
      listContentCol = 0;
      listItemIndent = null;
      if (prevLineKind === 'list') prevLineKind = 'block-end';
    }
    // CommonMark §5.1: each `>` blockquote marker consumes at most one optional
    // space, preserving any further indentation (e.g. `>     code` -> 4 spaces).
    const unquotedLine = line.replace(/^ {0,3}>(?: {0,4}>)* ?/, '');
    const unquotedLeading = /^([ \t]*)/.exec(unquotedLine)?.[1] ?? '';
    const unquotedIndent = lineIndentWidth(unquotedLeading);
    const isUnquotedBlank = unquotedLine.trim() === '';

    // CommonMark §4.4 indented code block: starts after document start, blank
    // line, block boundary, or another indented code line when indented by at
    // least 4 columns beyond the active list content column. Never interrupts a
    // paragraph or misclassifies a list continuation / nested sub-bullet.
    const canStartIndentedCode =
      fenceChar === null &&
      !inInlineComment &&
      !isUnquotedBlank &&
      (prevLineKind === 'block-end' ||
        prevLineKind === 'blank' ||
        prevLineKind === 'indented-code') &&
      unquotedIndent >= listContentCol + 4;
    if (canStartIndentedCode) {
      lines.push(line);
      fenced.push(true);
      prevLineKind = 'indented-code';
      prevQuoted = curQuoted;
      continue;
    }

    // CommonMark §5.2: a fence opened inside a list item (either as its first
    // child `- ``` ` or indented inside its body) ends when the list item ends
    // — at a sibling/shallower list item or any non-blank line dedented below
    // the list item's content column — so an unclosed fence inside one item
    // cannot swallow a subsequent blocker.
    if (fenceChar !== null && fenceListIndent !== null && !inInlineComment) {
      const sibling = LIST_ITEM_RE.exec(line);
      const siblingCloses =
        sibling && lineIndentWidth(sibling[1]) <= fenceListIndent;
      const dedentCloses =
        !isUnquotedBlank &&
        fenceListContentCol !== null &&
        unquotedIndent < fenceListContentCol;
      if (siblingCloses || dedentCloses) {
        fenceChar = null;
        fenceLen = 0;
        fenceQuoteDepth = 0;
        fenceListIndent = null;
        fenceListContentCol = null;
        listContentCol = 0;
        listItemIndent = null;
        prevLineKind = 'block-end';
      }
    }

    if (!inInlineComment) {
      // CommonMark §4.5 & §5.2: a fenced code block opens at 0..3 spaces past
      // the active container content column (never at 4+ spaces after a
      // paragraph, which renders as paragraph text), or as the first child of
      // a list item (`- ``` `).
      const directFence =
        /^((?: {0,3}>(?: {0,4}>)* ?)?)([ \t]*)(`{3,}|~{3,})/.exec(line);
      const listFirstChildFence =
        fenceChar === null
          ? /^((?: {0,3}>(?: {0,4}>)* ?)?)([ \t]*(?:[-*+]\s+|\d+[.)]\s+))(`{3,}|~{3,})/.exec(
              line,
            )
          : null;
      const fenceMatch = directFence ?? listFirstChildFence;
      if (fenceMatch) {
        const prefix = fenceMatch[1];
        const marker = fenceMatch[3];
        const rest = line.slice(fenceMatch[0].length);
        const isListFence = !directFence && Boolean(listFirstChildFence);
        const fenceCol = isListFence
          ? lineIndentWidth(fenceMatch[2])
          : unquotedIndent;
        const allowedOpenIndent = isListFence
          ? lineIndentWidth(/^([ \t]*)/.exec(fenceMatch[2])?.[1] ?? '') <=
            listContentCol + 3
          : unquotedIndent <= listContentCol + 3;
        if (fenceChar === null) {
          if (allowedOpenIndent && (marker[0] !== '`' || !rest.includes('`'))) {
            if (isListFence) {
              listContentCol = fenceCol;
              listItemIndent = lineIndentWidth(
                /^([ \t]*)/.exec(fenceMatch[2])?.[1] ?? '',
              );
            } else if (unquotedIndent < listContentCol) {
              listContentCol = 0;
              listItemIndent = null;
            }
            fenceChar = marker[0];
            fenceLen = marker.length;
            fenceQuoteDepth = (prefix.match(/>/g) ?? []).length;
            const insideListItem =
              isListFence ||
              (listContentCol > 0 && unquotedIndent >= listContentCol);
            fenceListIndent = insideListItem
              ? isListFence
                ? lineIndentWidth(/^([ \t]*)/.exec(fenceMatch[2])?.[1] ?? '')
                : (listItemIndent ?? 0)
              : null;
            fenceListContentCol = insideListItem ? listContentCol : null;
            lines.push(line);
            fenced.push(true);
            prevQuoted = curQuoted;
            continue;
          }
        } else if (
          marker[0] === fenceChar &&
          marker.length >= fenceLen &&
          rest.trim() === '' &&
          unquotedIndent <= listContentCol + 3
        ) {
          const wasListFence = fenceListIndent !== null;
          fenceChar = null;
          fenceLen = 0;
          fenceQuoteDepth = 0;
          fenceListIndent = null;
          fenceListContentCol = null;
          if (!wasListFence) {
            listContentCol = 0;
            listItemIndent = null;
          }
          lines.push(line);
          fenced.push(true);
          prevLineKind = 'block-end';
          prevQuoted = curQuoted;
          continue;
        }
      }
    }

    if (fenceChar !== null) {
      lines.push(line);
      fenced.push(true);
      continue;
    }

    // CommonMark §4.6 Type-2 HTML comment block: `<!--` at start of line
    // (after optional quote prefix and up to 3 spaces) hides through the first
    // line containing `-->`, regardless of any fence-looking characters.
    if (!inInlineComment && /^(?:>\s*)* {0,3}<!--/.test(line)) {
      const openIdx = line.indexOf('<!--');
      const sameLineEnd = line.indexOf('-->', openIdx + 4);
      if (sameLineEnd !== -1) {
        const prefix = line.slice(0, openIdx);
        const suffix = line.slice(sameLineEnd + 3);
        const combined = `${prefix}${suffix}`;
        lines.push(combined);
        fenced.push(false);
        prevLineKind =
          combined.replace(/^\s*(?:>\s*)+/, '').trim() === ''
            ? 'block-end'
            : 'paragraph';
        continue;
      }
      let hasBlockCloser = false;
      for (let j = i + 1; j < rawLines.length; j++) {
        if (rawLines[j].includes('-->')) {
          hasBlockCloser = true;
          break;
        }
      }
      if (hasBlockCloser) {
        inBlockComment = true;
        lines.push('');
        fenced.push(false);
        prevLineKind = 'block-end';
        continue;
      }
    }

    let pos = 0;
    let rebuilt = '';
    while (pos < line.length) {
      if (inInlineComment) {
        const endIdx = line.indexOf('-->', pos);
        if (endIdx === -1) {
          pos = line.length;
        } else {
          inInlineComment = false;
          pos = endIdx + 3;
        }
        continue;
      }
      if (line[pos] === '`' && countPrecedingBackslashes(line, pos) % 2 === 0) {
        const { tickLen, end } = findInlineCodeSpanEnd(line, pos);
        if (end !== -1) {
          rebuilt += line.slice(pos, end);
          pos = end;
          continue;
        }
        rebuilt += '`'.repeat(tickLen);
        pos += tickLen;
        continue;
      }
      if (
        line.startsWith('<!--', pos) &&
        hasNonFencedInlineCloser(i, pos + 4)
      ) {
        inInlineComment = true;
        pos += 4;
        continue;
      }
      rebuilt += line[pos];
      pos++;
    }
    lines.push(rebuilt);
    fenced.push(false);

    // Update CommonMark block & active list-content-column tracking.
    const visUnquoted = rebuilt.replace(/^ {0,3}>(?: {0,4}>)* ?/, '');
    if (visUnquoted.trim() === '') {
      prevLineKind = 'blank';
    } else {
      const visIndent = lineIndentWidth(
        /^([ \t]*)/.exec(visUnquoted)?.[1] ?? '',
      );
      const listMarkerMatch = /^([ \t]*)((?:[-*+]\s+|\d+[.)]\s+))/.exec(
        visUnquoted,
      );
      if (listMarkerMatch) {
        const markerIndent = lineIndentWidth(listMarkerMatch[1]);
        listItemIndent = markerIndent;
        listContentCol = markerIndent + listMarkerMatch[2].length;
        prevLineKind = 'list';
      } else if (
        /^\s*(?:(?:#{1,6}(?:\s|$))|(?:[-*_]\s*){3,}$|<\/?(?:details|summary|div|section|hr|table|h[1-6]|pre|blockquote)\b)/i.test(
          visUnquoted,
        )
      ) {
        listContentCol = 0;
        listItemIndent = null;
        prevLineKind = 'block-end';
      } else {
        if (
          (prevLineKind === 'blank' || prevLineKind === 'block-end') &&
          visIndent < listContentCol
        ) {
          listContentCol = 0;
          listItemIndent = null;
        }
        prevLineKind = 'paragraph';
      }
    }
    prevQuoted = curQuoted;
  }
  return { lines, fenced };
}

function countDetailsTagDelta(unquotedLine) {
  const visible = stripInlineCodeSpans(unquotedLine);
  const opens = (visible.match(/<details\b[^>]*>/gi) ?? []).length;
  const closes = (visible.match(/<\/details>/gi) ?? []).length;
  return { opens, closes };
}

/**
 * Per-line historical-section state, shared by the main body and a translation
 * fold so a fold inherits the section it sits in instead of starting empty.
 * `sawMarker` records whether this section stated its own heading/rule yet.
 */
function historySectionStates(lines, fenced) {
  const states = new Array(lines.length).fill(false);
  const sawMarker = new Array(lines.length).fill(false);
  const skip = new Array(lines.length).fill(false);
  let inSection = false;
  let sectionQuoteDepth = 0;
  let underlineIdx = -1;
  let sawSectionMarker = false;
  // Isolate `<details>` folds so a fold inherits the outer section it sits in
  // (per doc contract above) while a heading inside `<details>` (such as
  // `## 历史发现` inside a Chinese translation fold) NEVER leaks out to change
  // the section state of lines after `</details>` (R1-1 invariant-c).
  let detailsDepth = 0;
  let savedOuterInSection = false;
  let savedOuterQuoteDepth = 0;

  const lineQuoteDepth = (rawLine) => {
    const prefix = /^\s*(?:>\s*)+/.exec(rawLine)?.[0] ?? '';
    return (prefix.match(/>/g) ?? []).length;
  };

  for (let i = 0; i < lines.length; i++) {
    if (fenced[i] || i === underlineIdx) {
      skip[i] = i === underlineIdx;
      states[i] = inSection;
      sawMarker[i] = sawSectionMarker;
      continue;
    }
    const line = lines[i];
    const curQuoteDepth = lineQuoteDepth(line);
    if (inSection && curQuoteDepth < sectionQuoteDepth) {
      inSection = false;
      sectionQuoteDepth = 0;
    }
    const unquotedLine = line.replace(/^\s*(?:>\s*)+/, '');
    const { opens, closes } = countDetailsTagDelta(unquotedLine);
    const prevDetailsDepth = detailsDepth;
    if (prevDetailsDepth === 0 && opens > 0) {
      savedOuterInSection = inSection;
      savedOuterQuoteDepth = sectionQuoteDepth;
    }

    if (/^\s*#{1,6}\s+/.test(unquotedLine)) {
      inSection = PREVIOUS_FINDING_SECTION_HEADING_RE.test(
        line.replace(/[*_~`]/g, ''),
      );
      sectionQuoteDepth = inSection ? curQuoteDepth : 0;
      sawSectionMarker = true;
    } else if (/^\s*(?:[-*_]\s*){3,}$/.test(unquotedLine)) {
      inSection = false;
      sectionQuoteDepth = 0;
      sawSectionMarker = true;
    } else if (
      i + 1 < lines.length &&
      !fenced[i + 1] &&
      unquotedLine.trim() !== '' &&
      !unquotedLine.includes('|') &&
      !/^\s*(?:[-*+]\s+|\d+[.)]\s+)/.test(unquotedLine) &&
      lineQuoteDepth(lines[i + 1]) === curQuoteDepth &&
      /^\s*(?:=+|-+)\s*$/.test(lines[i + 1].replace(/^\s*(?:>\s*)+/, ''))
    ) {
      underlineIdx = i + 1;
      inSection = PREVIOUS_FINDING_SECTION_TITLE_RE.test(
        unquotedLine.replace(/[*_~`]/g, '').trim(),
      );
      sectionQuoteDepth = inSection ? curQuoteDepth : 0;
      sawSectionMarker = true;
    }
    states[i] = inSection;
    sawMarker[i] = sawSectionMarker;
    detailsDepth = Math.max(0, detailsDepth + opens - closes);
    if (
      (prevDetailsDepth > 0 || opens > 0) &&
      detailsDepth === 0 &&
      closes > 0
    ) {
      inSection = savedOuterInSection;
      sectionQuoteDepth = savedOuterQuoteDepth;
    }
  }
  return { states, sawMarker, skip };
}

function splitTranslationDetailsBlocks(lines, fenced) {
  const mainLines = [];
  const mainFenced = [];
  const translationLines = [];
  const translationFenced = [];
  const translationSectionStates = [];
  const translationFoldIds = [];
  let foldSerial = 0;
  const translationSourceIdx = [];
  const afterCloseBodyByIdx = new Map();
  let inTranslationDepth = 0;

  const isPureTranslationSummary = (summaryLine) => {
    if (!TRANSLATION_SUMMARY_RE.test(summaryLine)) return false;
    const inner = summaryLine
      .replace(/^\s*<summary>/i, '')
      .replace(/<\/summary>\s*$/i, '')
      .trim();
    return !isStandaloneBlockingLine(inner);
  };

  const hasClosingDetails = (fromIndex) => {
    let depth = 1;
    for (let j = fromIndex; j < lines.length; j++) {
      if (fenced[j]) continue;
      const unquoted = lines[j].replace(/^\s*(?:>\s*)+/, '');
      const { opens, closes } = countDetailsTagDelta(unquoted);
      depth += opens - closes;
      if (depth <= 0) return true;
    }
    return false;
  };

  const findLastClosingDetails = (text) => {
    // Match `</details>` directly on the original string rather than slicing
    // by offsets from `.toLowerCase()` — characters like U+0130 (`İ`) expand
    // from 1 to 2 UTF-16 code units under `.toLowerCase()`, which would shift
    // the slice past `</details>` and swallow a trailing `[P1]` tag.
    let last = null;
    for (const m of text.matchAll(/<\/details>/gi)) {
      last = m;
    }
    return last
      ? { start: last.index, end: last.index + last[0].length }
      : null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenced[i]) {
      if (inTranslationDepth > 0) {
        translationLines.push(line);
        translationSectionStates.push(false);
        translationSourceIdx.push(i);
        translationFoldIds.push(foldSerial);
        translationFenced.push(true);
      } else {
        mainLines.push(line);
        mainFenced.push(true);
      }
      continue;
    }
    const unquoted = line.replace(/^\s*(?:>\s*)+/, '');
    const quotePrefix = (line.match(/^\s*(?:>\s*)+/) ?? [''])[0];
    if (inTranslationDepth === 0) {
      foldSerial += 1;
      const inlineDetails =
        /^\s*<details\b[^>]*>\s*(<summary>[\s\S]*?<\/summary>)([\s\S]*)$/i.exec(
          unquoted,
        );
      if (inlineDetails && isPureTranslationSummary(inlineDetails[1])) {
        const restAfterSummary = inlineDetails[2];
        const { opens, closes } = countDetailsTagDelta(restAfterSummary);
        const netAfterLine = 1 + opens - closes;
        if (netAfterLine <= 0) {
          const closeSpan = findLastClosingDetails(restAfterSummary);
          const beforeClose = closeSpan
            ? restAfterSummary.slice(0, closeSpan.start)
            : restAfterSummary;
          const afterClose = closeSpan
            ? restAfterSummary.slice(closeSpan.end)
            : '';
          if (beforeClose.trim() !== '') {
            translationLines.push(`${quotePrefix}${beforeClose}`);
            translationSectionStates.push(false);
            translationSourceIdx.push(i);
            translationFoldIds.push(foldSerial);
            translationFenced.push(false);
          }
          if (afterClose.trim() !== '') {
            const trailing = `${quotePrefix}${afterClose}`;
            mainLines.push(trailing);
            mainFenced.push(false);
            afterCloseBodyByIdx.set(i, trailing);
          }
          continue;
        }
        if (hasClosingDetails(i + 1)) {
          inTranslationDepth = netAfterLine;
          if (restAfterSummary.trim() !== '') {
            translationLines.push(`${quotePrefix}${restAfterSummary}`);
            translationSectionStates.push(false);
            translationSourceIdx.push(i);
            translationFoldIds.push(foldSerial);
            translationFenced.push(false);
          }
          continue;
        }
      }
      if (/^\s*<details\b[^>]*>\s*$/i.test(unquoted)) {
        let nextIdx = i + 1;
        while (
          nextIdx < lines.length &&
          !fenced[nextIdx] &&
          lines[nextIdx].replace(/^\s*(?:>\s*)+/, '').trim() === ''
        ) {
          nextIdx++;
        }
        const nextUnquoted =
          nextIdx < lines.length
            ? lines[nextIdx].replace(/^\s*(?:>\s*)+/, '')
            : '';
        if (
          nextIdx < lines.length &&
          !fenced[nextIdx] &&
          isPureTranslationSummary(nextUnquoted) &&
          hasClosingDetails(nextIdx + 1)
        ) {
          inTranslationDepth = 1;
          i = nextIdx;
          continue;
        }
      }
    } else if (inTranslationDepth > 0) {
      const { opens, closes } = countDetailsTagDelta(unquoted);
      inTranslationDepth += opens - closes;
      if (inTranslationDepth <= 0) {
        inTranslationDepth = 0;
        // Preserve any trailing text after the closing `</details>` on the same line.
        const closeSpan = findLastClosingDetails(unquoted);
        const beforeClose =
          closeSpan && closeSpan.start > 0
            ? unquoted.slice(0, closeSpan.start)
            : '';
        const afterClose = closeSpan ? unquoted.slice(closeSpan.end) : '';
        if (beforeClose.trim() !== '') {
          translationLines.push(`${quotePrefix}${beforeClose}`);
          translationSectionStates.push(false);
          translationSourceIdx.push(i);
          translationFoldIds.push(foldSerial);
          translationFenced.push(false);
        }
        if (afterClose.trim() !== '') {
          const trailing = `${quotePrefix}${afterClose}`;
          mainLines.push(trailing);
          mainFenced.push(false);
          afterCloseBodyByIdx.set(i, trailing);
        }
        continue;
      }
      translationLines.push(line);
      translationSectionStates.push(false);
      translationSourceIdx.push(i);
      translationFoldIds.push(foldSerial);
      translationFenced.push(false);
      continue;
    }
    mainLines.push(line);
    mainFenced.push(false);
  }
  // The enclosing heading is a property of the BODY: a heading inside one
  // fold must not leak into the state another fold inherits.
  const bodyOnly = lines.slice();
  for (const idx of translationSourceIdx) {
    // Keep the quote prefix: dropping `>` would read as leaving the blockquote.
    bodyOnly[idx] = (lines[idx].match(/^\s*(?:>\s*)+/) ?? [''])[0];
  }
  for (const [idx, trailing] of afterCloseBodyByIdx) {
    bodyOnly[idx] = trailing;
  }
  const bodyStates = historySectionStates(bodyOnly, fenced);
  for (let k = 0; k < translationSectionStates.length; k++) {
    translationSectionStates[k] = bodyStates.states[translationSourceIdx[k]];
  }
  return {
    mainLines,
    mainFenced,
    translationLines,
    translationFenced,
    translationSectionStates,
    translationFoldIds,
  };
}

function compactFindingExcerpt(line) {
  const clean = line
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > 96 ? `${clean.slice(0, 93)}...` : clean;
}

function lineIndentWidth(prefix) {
  let width = 0;
  for (const ch of prefix) {
    if (ch === '\t') {
      width += 4 - (width % 4);
    } else {
      width += 1;
    }
  }
  return width;
}

function isBlankOrQuoteBlank(line) {
  return line.replace(/^\s*(?:>\s*)+/, '').trim() === '';
}

const REPRO_STEP_LINE_RE =
  /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__)?(?:repro(?:duction)?(?:\s+steps?)?|steps?(?:\s+to\s+reproduce)?|how\s+to\s+reproduce|logs?|command|environment|复现(?:步骤|方式|命令)?|重现(?:步骤|方式)?|步骤|日志|命令|环境)(?:\*\*|__)?\s*[:：]/i;

// Used ONLY inside `extractDefectBodyForPairing` (never for splitting nested
// blocking items like `Observed: [P1] R2-2: …`): keeps Expected/Actual/Observed/
// Evidence sub-lines out of bilingual pairing tokens so shared commands inside
// them cannot merge two unrelated findings.
const PAIRING_DETAIL_SKIP_RE =
  /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__)?(?:repro(?:duction)?(?:\s+steps?)?|steps?(?:\s+to\s+reproduce)?|how\s+to\s+reproduce|expected(?:\s+(?:behavior|result))?|actual(?:\s+(?:behavior|result))?|observed|evidence|logs?|command|environment|复现(?:步骤|方式|命令)?|重现(?:步骤|方式)?|步骤|预期(?:结果|行为)?|实际(?:结果|行为)?|日志|命令|环境)(?:\*\*|__)?\s*[:：]/i;

const REPRO_SENTENCE_LINE_RE =
  /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:(?:run|execute)\b[^\n]*(?:\brepro(?:duce|duction)?\b|:\s*$)|(?:运行|执行)[^\n]*(?:复现|重现|：\s*$))/i;

const CODE_FILE_TOKEN_RE =
  /(?:^|[/\\])[A-Za-z0-9._-]+\.(?:[cm]?[jt]sx?|json|ya?ml|md|mdx|sh|bash|zsh|py|java|kt|go|rs|rb|css|scss|less|html?|xml|sql|toml|ini|conf|cfg|gradle|proto|graphql|svg|png|webp|txt)(?::\d+(?::\d+)?)?$|(?:^|[/\\])(?:\.env(?:\.[A-Za-z0-9_-]+)?|dockerfile|makefile|jenkinsfile|procfile)(?::\d+)?$/i;

function isZeroOrNoneBlockingLine(rawLine) {
  const normalizedLine = normalizeFullwidthSeverity(rawLine);
  const stripped = normalizeFullwidthSeverity(stripInlineCodeSpans(rawLine));
  if (
    EXPLICIT_ZERO_BLOCKERS_LINE_RE.test(normalizedLine) ||
    EXPLICIT_ZERO_BLOCKERS_LINE_RE.test(stripped)
  ) {
    return true;
  }
  // Check only the payload directly after the severity marker itself — never a
  // trailing `hits: 0` or `(0)` in a real finding sentence.
  const payload = stripLeadingSeverity(normalizedLine);
  const strippedPayload = stripLeadingSeverity(stripped);
  if (
    payload !== '' &&
    payload !== normalizedLine.trim() &&
    ZERO_OR_NONE_PAYLOAD_RE.test(payload)
  ) {
    return true;
  }
  if (
    strippedPayload !== '' &&
    strippedPayload !== stripped.trim() &&
    ZERO_OR_NONE_PAYLOAD_RE.test(strippedPayload)
  ) {
    return true;
  }
  return false;
}

function isNonBlockingReproUiMention(rawLine) {
  const reproPrefix = REPRO_STEP_LINE_RE.exec(rawLine);
  if (!reproPrefix) return false;
  const afterRepro = rawLine.slice(reproPrefix[0].length);
  const leadsWithTag =
    LEADING_BACKTICK_BRACKET_TAG_RE.test(afterRepro) ||
    LEADING_FORMATTED_BLOCKING_TAG_RE.test(afterRepro) ||
    LINE_LEADING_BLOCKING_TAG_RE.test(afterRepro) ||
    /^\s*(?:\*\*|__|`)?(?:\[|【|［)\s*(?:P0|P1|Critical|Blockers?)\s*(?:\]|】|］)/i.test(
      afterRepro,
    ) ||
    /^\s*(?:\*\*|__)?(?:\b(?:severity|priority)|优先级|严重度|严重程度|严重级别)\s*(?:\*\*|__)?\s*[:：=]/i.test(
      afterRepro,
    );
  return !leadsWithTag && currentStatement(afterRepro).id === null;
}

function isStandaloneBlockingLine(rawLine) {
  const normalizedLine = normalizeFullwidthSeverity(rawLine);
  const stripped = normalizeFullwidthSeverity(stripInlineCodeSpans(rawLine));
  return (
    !isZeroOrNoneBlockingLine(rawLine) &&
    !isNonBlockingReproUiMention(rawLine) &&
    (LEADING_BACKTICK_BRACKET_TAG_RE.test(normalizedLine) ||
      LEADING_FORMATTED_BLOCKING_TAG_RE.test(normalizedLine) ||
      LIST_P0_P1_TAG_RE.test(normalizedLine) ||
      LEADING_BRACKET_BLOCKING_TAG_RE.test(stripped) ||
      hasUnnegatedInlineBlockingTag(stripped) ||
      SEVERITY_KV_BLOCKING_TAG_RE.test(stripped) ||
      LEADING_SEVERITY_KV_NO_COLON_RE.test(stripped) ||
      LINE_LEADING_BLOCKING_TAG_RE.test(normalizedLine) ||
      RED_CIRCLE_BLOCKING_LINE_RE.test(stripped) ||
      findUnexemptedBlockingSeverityMatches(stripped, { limit: 1 }).length > 0)
  );
}

function hasDeeperContinuationLine(lines, fenced, idx, startsMarkdownTableAt) {
  const line = lines[idx];
  const baseLead = /^(\s*(?:>\s*)*)/.exec(line)?.[1] ?? '';
  const baseWidth = lineIndentWidth(baseLead);
  const baseQuoted = baseLead.includes('>');
  let nextIdx = idx + 1;
  while (
    nextIdx < lines.length &&
    !fenced[nextIdx] &&
    isBlankOrQuoteBlank(lines[nextIdx])
  ) {
    nextIdx++;
  }
  if (nextIdx >= lines.length || fenced[nextIdx]) {
    return false;
  }
  const nextLine = lines[nextIdx];
  if (baseQuoted && !/^\s*>/.test(nextLine)) return false;
  if (startsMarkdownTableAt && startsMarkdownTableAt(nextIdx)) return false;
  const unquotedNext = nextLine.replace(/^\s*(?:>\s*)+/, '');
  if (
    /^\s*(?:#{1,6}(?:\s|$)|(?:[-*_]\s*){3,}$|<\/?(?:details|summary|div|section|hr|table|h[1-6]|pre|blockquote)\b)/i.test(
      unquotedNext,
    )
  ) {
    return false;
  }
  const nextLead = /^(\s*(?:>\s*)*)/.exec(nextLine)?.[1] ?? '';
  return lineIndentWidth(nextLead) > baseWidth;
}

function startsIndependentBlockingLineAt(
  lines,
  fenced,
  idx,
  startsMarkdownTableAt,
) {
  const rawLine = lines[idx];
  if (!isStandaloneBlockingLine(rawLine)) return false;
  // A bare severity annotation (`  - Severity: P1`, `  优先级：P1`, `  P1:`)
  // with no text on its line AND no deeper continuation line belongs to its
  // parent; if followed by a deeper continuation (`  - [P1]\n    R2-2: …`),
  // it opens an independent finding.
  if (stripLeadingSeverity(rawLine) !== '') return true;
  return hasDeeperContinuationLine(lines, fenced, idx, startsMarkdownTableAt);
}

function formatMultiLineExcerpt(itemLines) {
  const first = itemLines[0] ?? '';
  if (stripLeadingSeverity(first) === '' && itemLines.length > 1) {
    for (let j = 1; j < itemLines.length; j++) {
      const next = itemLines[j].replace(/^\s*(?:>\s*)+/, '').trim();
      if (next !== '') return `${first.trim()} ${next}`;
    }
  }
  return first;
}

function extractDefectBodyForPairing(rawText) {
  const rawLines = rawText.split('\n');
  if (rawLines.length <= 1) return rawText;
  const baseQuoted = /^\s*>/.test(rawLines[0]);
  const kept = [rawLines[0]];
  let inFence = false;
  let skipDeeperThan = null;
  for (let j = 1; j < rawLines.length; j++) {
    const ln = rawLines[j];
    const unquoted = ln.replace(/^\s*(?:>\s*)+/, '');
    if (/^\s*(`{3,}|~{3,})/.test(unquoted)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || isBlankOrQuoteBlank(ln)) continue;
    const indent = lineIndentWidth(/^(\s*(?:>\s*)*)/.exec(ln)?.[1] ?? '');
    if (skipDeeperThan !== null) {
      if (indent > skipDeeperThan) continue;
      skipDeeperThan = null;
    }
    if (!baseQuoted && /^\s*>/.test(ln)) continue;
    if (PAIRING_DETAIL_SKIP_RE.test(ln) || REPRO_SENTENCE_LINE_RE.test(ln)) {
      skipDeeperThan = indent;
      continue;
    }
    if (isStandaloneBlockingLine(ln) && stripLeadingSeverity(ln) === '') {
      continue;
    }
    if (LIST_ITEM_RE.test(ln)) {
      // Keep non-repro detail bullets (`- File: export.ts`, `- 文件：import.ts`)
      // so file/location tokens stated in nested bullets still reach pairing.
      kept.push(unquoted.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, ''));
      continue;
    }
    kept.push(ln);
  }
  return kept.join('\n');
}

/**
 * Extracts each distinct blocking finding (P0, P1, Critical, Blocker) from a
 * pre-scanned `(lines, fenced)` Markdown section, including severity-column
 * tables (any header), heading-led blocker lists (with CommonMark lazy and
 * indented continuations), and multiple inline/numbered blockers per comment.
 */
function extractBlockingFindingsFromSection(
  lines,
  fenced,
  { verifiedHead = null, inheritedSectionStates = null } = {},
) {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const headOid =
    typeof verifiedHead === 'string' && OID.test(verifiedHead)
      ? verifiedHead.toLowerCase()
      : null;
  const findings = [];
  const summaryTableFindings = [];

  const startsMarkdownTableAt = (idx) => {
    if (
      idx >= lines.length ||
      fenced[idx] ||
      (idx + 1 < lines.length && fenced[idx + 1])
    ) {
      return false;
    }
    if (!lines[idx].includes('|')) return false;
    const rawCells = lines[idx].split('|').map((cell) => cell.trim());
    if (
      rawCells.length > 2 &&
      rawCells.some((cell) => STANDALONE_BLOCKING_SEVERITY_RE.test(cell))
    ) {
      return true;
    }
    const hdr = splitMarkdownTableRow(lines[idx]);
    if (hdr === null) {
      return lines[idx]
        .split('|')
        .some((cell) => STANDALONE_BLOCKING_SEVERITY_RE.test(cell.trim()));
    }
    if (isMarkdownTableSeparator(lines[idx + 1] ?? '', hdr.length)) return true;
    return hdr.some((cell) =>
      STANDALONE_BLOCKING_SEVERITY_RE.test(cell.trim()),
    );
  };

  const collectIndentedContinuationLines = (
    startIdx,
    { isList = false, minQuoteDepth = 0 } = {},
  ) => {
    const startLine = lines[startIdx];
    const listMatch = isList ? LIST_ITEM_RE.exec(startLine) : null;
    const baseLead = listMatch
      ? listMatch[1]
      : (/^(\s*(?:>\s*)*)/.exec(startLine)?.[1] ?? '');
    const baseIndent = lineIndentWidth(baseLead);
    const baseQuoted = baseLead.includes('>');
    const itemLines = [normalizeFullwidthSeverity(startLine)];
    let hasBody = stripLeadingSeverity(startLine) !== '';
    let k = startIdx + 1;
    while (k < lines.length && !fenced[k]) {
      if (isBlankOrQuoteBlank(lines[k])) {
        if (hasBody) break;
        let peek = k + 1;
        while (
          peek < lines.length &&
          !fenced[peek] &&
          isBlankOrQuoteBlank(lines[peek])
        ) {
          peek++;
        }
        if (peek >= lines.length || fenced[peek]) break;
        if (baseQuoted && !/^\s*>/.test(lines[peek])) break;
        const peekLead = /^(\s*(?:>\s*)*)/.exec(lines[peek])?.[1] ?? '';
        if (lineIndentWidth(peekLead) <= baseIndent) break;
        itemLines.push('');
        k = peek;
        continue;
      }
      const nextLine = lines[k];
      if (baseQuoted && !/^\s*>/.test(nextLine)) break;
      if (minQuoteDepth > 0) {
        const depth = (/^\s*(?:>\s*)+/.exec(nextLine)?.[0]?.match(/>/g) ?? [])
          .length;
        if (depth < minQuoteDepth) break;
      }
      if (startsMarkdownTableAt(k)) break;
      const unquotedNext = nextLine.replace(/^\s*(?:>\s*)+/, '');
      if (
        /^\s*(?:#{1,6}(?:\s|$)|(?:[-*_]\s*){3,}$|<\/?(?:details|summary|div|section|hr|table|h[1-6]|pre|blockquote)\b)/i.test(
          unquotedNext,
        )
      ) {
        break;
      }
      const contLead = /^(\s*(?:>\s*)*)/.exec(nextLine)?.[1] ?? '';
      const contWidth = lineIndentWidth(contLead);
      if (LIST_ITEM_RE.test(nextLine)) {
        if (!isList || contWidth <= baseIndent + 1) break;
      } else if (contWidth <= baseIndent) {
        break;
      }
      if (
        startsIndependentBlockingLineAt(lines, fenced, k, startsMarkdownTableAt)
      ) {
        break;
      }
      itemLines.push(normalizeFullwidthSeverity(nextLine));
      if (stripLeadingSeverity(nextLine) !== '') hasBody = true;
      k++;
    }
    return { itemLines, endIdx: k };
  };

  const ownSection = historySectionStates(lines, fenced);

  for (let i = 0; i < lines.length; i++) {
    if (fenced[i] || ownSection.skip[i]) continue;
    const inPreviousFindingSection = ownSection.sawMarker[i]
      ? ownSection.states[i]
      : (inheritedSectionStates?.[i] ?? false);
    const line = lines[i];
    if (splitMarkdownTableRow(line) === null && line.includes('|')) {
      const cells = line.split('|').map((cell) => cell.trim());
      const severityCells = cells
        .map((cell, index) => ({ cell, index }))
        .filter(({ cell }) => STANDALONE_BLOCKING_SEVERITY_RE.test(cell));
      if (severityCells.length > 0) {
        findings.push(
          buildFindingRecord(line, {
            tableMeta: {
              cells,
              nonIdentityCols: new Set(),
            },
          }),
        );
        continue;
      }
    }
    // 1. Markdown table: detect severity cells (any header) and per-row tags.
    if (startsMarkdownTableAt(i)) {
      const strippedHeaderLine = lines[i].replace(/^\s*(?:>\s*)+/, '').trim();
      const rawHeaderCells = strippedHeaderLine
        .split('|')
        .map((cell) => cell.trim());
      if (strippedHeaderLine.startsWith('|') && rawHeaderCells[0] === '') {
        rawHeaderCells.shift();
      }
      if (
        strippedHeaderLine.endsWith('|') &&
        rawHeaderCells[rawHeaderCells.length - 1] === ''
      ) {
        rawHeaderCells.pop();
      }
      const malformedSeverityRow =
        !isMarkdownTableSeparator(
          lines[i + 1] ?? '',
          rawHeaderCells.filter((cell) => cell !== '').length,
        ) &&
        rawHeaderCells.length >= 2 &&
        rawHeaderCells.some((cell) =>
          STANDALONE_BLOCKING_SEVERITY_RE.test(normalizeTableCellToken(cell)),
        );
      const headerCells = malformedSeverityRow
        ? rawHeaderCells
        : splitMarkdownTableRow(lines[i]);
      const headerlessDefectRow = malformedSeverityRow;
      const severityCols = [];
      const countCols = [];
      const statusCols = [];
      const atCommitStatusCols = [];
      const generalStatusCols = [];
      const explicitFindingIdCols = [];
      const genericIdCols = [];
      const crossRefCols = [];
      const previousFindingCols = [];
      const businessIdCols = [];
      let hasDispositionStatusHeader = false;
      let hasExplicitPreviousFindingHeader = false;
      for (let c = 0; c < headerCells.length; c++) {
        const normalized = normalizeTableCellToken(headerCells[c]);
        if (
          headerlessDefectRow &&
          STANDALONE_BLOCKING_SEVERITY_RE.test(normalized)
        ) {
          severityCols.push(c);
        }
        if (TABLE_SEVERITY_HEADER_RE.test(normalized)) severityCols.push(c);
        if (TABLE_COUNT_HEADER_RE.test(normalized)) countCols.push(c);
        if (TABLE_STATUS_HEADER_RE.test(normalized)) {
          statusCols.push(c);
          const atCommit = TABLE_AT_COMMIT_HEADER_RE.exec(normalized);
          if (atCommit) {
            atCommitStatusCols.push({ col: c, oid: atCommit[1].toLowerCase() });
          } else {
            generalStatusCols.push(c);
          }
          if (TABLE_DISPOSITION_STATUS_HEADER_RE.test(normalized)) {
            hasDispositionStatusHeader = true;
          }
        }
        if (TABLE_EXPLICIT_PREVIOUS_FINDING_HEADER_RE.test(normalized)) {
          hasExplicitPreviousFindingHeader = true;
          previousFindingCols.push(c);
        }
        if (TABLE_EXPLICIT_FINDING_ID_HEADER_RE.test(normalized)) {
          explicitFindingIdCols.push(c);
        } else if (TABLE_GENERIC_ID_HEADER_RE.test(normalized)) {
          genericIdCols.push(c);
        } else if (TABLE_BUSINESS_ID_HEADER_RE.test(normalized)) {
          businessIdCols.push(c);
        }
        if (TABLE_CROSS_REF_HEADER_RE.test(normalized)) {
          crossRefCols.push(c);
        }
      }
      // Only treat a table as a historical finding-disposition table when it
      // has an unambiguous disposition/head-status column (`At <oid>`,
      // `Disposition`, `Review resolution`, `处置`, `复核状态`, `修复状态`),
      // sits under a previous-finding/round status heading, or has an explicit
      // `Previous finding`/`Prior finding`/`历史发现` column — never on generic
      // `#`/`ID`/`No.`/`编号` + `Status` or bare `Resolution` domain tables.
      const isDispositionTable =
        statusCols.length > 0 &&
        (hasDispositionStatusHeader ||
          inPreviousFindingSection ||
          hasExplicitPreviousFindingHeader);
      // In a historical-findings section, or in a disposition table, a lone
      // `Previous finding` column states the item the row is about, so it IS the
      // row identity — a section titled `Previous findings (still open)` carries
      // no status column yet still enumerates items by id. In an ordinary
      // findings table, and whenever a separate finding-ID column exists, the
      // same header only references an earlier item and stays out of identity
      // and pairing.
      const identityIdCols =
        (isDispositionTable || inPreviousFindingSection) &&
        explicitFindingIdCols.length === 0 &&
        genericIdCols.length === 0
          ? [...explicitFindingIdCols, ...previousFindingCols]
          : explicitFindingIdCols;
      const referencedPreviousCols = previousFindingCols.filter(
        (c) => !identityIdCols.includes(c),
      );
      // Reference and identifier columns never state the finding's own
      // description identity and never feed bilingual pairing: a referenced
      // prior finding (`R1-8`), a cross-reference, or a business account
      // (`acct-42`, under `ID` or `Account ID` alike) cannot make two rows the
      // same finding.
      const referenceCols = new Set([
        ...crossRefCols,
        ...referencedPreviousCols,
        ...businessIdCols,
        ...identityIdCols,
        ...genericIdCols,
      ]);
      const nonIdentityCols = new Set([
        ...severityCols,
        ...countCols,
        ...statusCols,
        ...referenceCols,
      ]);
      // Column order says nothing about which commit is newer, so among several
      // `At <oid>` columns the deciding one is the column naming this round's
      // verified head. A lone column has no ordering to disambiguate and still
      // decides (otherwise every historical table would become permanent debt
      // once the head advances). With several columns and no unique head match
      // — head unknown, absent, or quoted twice — every one must be terminal, so
      // a parent commit's `fixed` cannot mask a `reopened` recorded for the head.
      const headMatchedAtCols = headOid
        ? atCommitStatusCols.filter((e) => sameCommit(headOid, e.oid))
        : [];
      const decidingAtCols =
        headMatchedAtCols.length === 1
          ? [headMatchedAtCols[0].col]
          : atCommitStatusCols.length === 1
            ? [atCommitStatusCols[0].col]
            : atCommitStatusCols.map((e) => e.col);
      let r = headerlessDefectRow ? i : i + 2;
      while (r < lines.length) {
        if (fenced[r] || isBlankOrQuoteBlank(lines[r])) break;
        const rowLine = lines[r];
        const cells =
          headerlessDefectRow && r === i
            ? rawHeaderCells
            : splitMarkdownTableRow(rowLine);
        if (!cells) break;
        const severityCellIndices = new Set(severityCols);
        let hasSeverityCell = false;
        // When a table declares an explicit Severity/Priority column, only
        // that column classifies row severity so prose words like `critical`
        // in a Detail column to its left cannot override `Severity = P2`, and
        // description words like `Fixed blocker` in a resolved disposition row
        // cannot re-trigger an already-classified row.
        for (let c = 0; c < cells.length; c++) {
          if (severityCols.length > 0 && !severityCols.includes(c)) continue;
          const norm = normalizeTableCellToken(cells[c] ?? '');
          if (
            STANDALONE_BLOCKING_SEVERITY_RE.test(norm) ||
            (severityCols.includes(c) &&
              ANNOTATED_BLOCKING_SEVERITY_RE.test(norm))
          ) {
            hasSeverityCell = true;
            severityCellIndices.add(c);
          }
        }
        const hasDescriptionCell = cells.some(
          (cell, idx) =>
            !severityCellIndices.has(idx) &&
            !countCols.includes(idx) &&
            normalizeTableCellToken(cell) !== '' &&
            !NUMERIC_OR_ZERO_COUNT_CELL_RE.test(normalizeTableCellToken(cell)),
        );
        // A count row is recognised structurally — every non-severity cell is a
        // bare number — not by a header vocabulary, so `| P1 | 0 | 2 |` under
        // `Open`/`Fixed` headers is a breakdown just like `Count`/`Total`.
        const nonSeverityCellIndices = cells
          .map((_, idx) => idx)
          .filter((idx) => !severityCellIndices.has(idx));
        const rowHasCountValues =
          nonSeverityCellIndices.length > 0 &&
          nonSeverityCellIndices.every((idx) =>
            NUMERIC_OR_ZERO_COUNT_CELL_RE.test(
              normalizeTableCellToken(cells[idx] ?? ''),
            ),
          );
        // Exclude already-identified severity cells so `| [P1] | 0 |` stays a
        // pure zero-count summary row rather than an independent inline tag.
        // When no explicit Severity column exists on the table, inspect non-
        // count/non-status cells with the full visible severity detector
        // (`**P1**`, `(P1)`, `P1:`, unmatched backtick `` `P1 ``, and `🔴`).
        const hasInlineTagInRow = cells.some((cell, idx) => {
          if (severityCellIndices.has(idx)) return false;
          const cleaned = normalizeFullwidthSeverity(
            stripInlineCodeSpans(cell),
          );
          if (
            BRACKET_BLOCKING_TAG_RE.test(cleaned) ||
            SEVERITY_KV_BLOCKING_TAG_RE.test(cleaned)
          ) {
            return true;
          }
          if (severityCols.length > 0) return false;
          if (countCols.includes(idx) || statusCols.includes(idx)) return false;
          return (
            RED_CIRCLE_BLOCKING_LINE_RE.test(cleaned) ||
            findUnexemptedBlockingSeverityMatches(cleaned, { limit: 1 })
              .length > 0
          );
        });
        // Skip rows ONLY in confirmed historical finding-disposition tables
        // whose other cells carry no explicit inline blocking tag AND whose
        // effective status columns are terminal: every deciding `At <oid>`
        // column (when present) must be terminal AND every non-blank general
        // status column (`Status`/`Resolution`/`Verdict`/etc.) must also be
        // terminal so an `At <oid>` cannot mask an open `Status`.
        let hasTerminalAtCommit = false;
        let hasNonTerminalAtCommit = false;
        for (const c of decidingAtCols) {
          if (
            TABLE_FIXED_STATUS_CELL_RE.test(
              normalizeTableCellToken(cells[c] ?? ''),
            )
          ) {
            hasTerminalAtCommit = true;
          } else {
            hasNonTerminalAtCommit = true;
          }
        }
        const atCommitTerminal =
          decidingAtCols.length === 0 ||
          (hasTerminalAtCommit && !hasNonTerminalAtCommit);
        let hasTerminalGeneralStatus = false;
        let hasNonTerminalGeneralStatus = false;
        for (const c of generalStatusCols) {
          const tok = normalizeTableCellToken(cells[c] ?? '');
          if (BLANK_STATUS_PLACEHOLDER_RE.test(tok)) continue;
          if (TABLE_FIXED_STATUS_CELL_RE.test(tok)) {
            hasTerminalGeneralStatus = true;
          } else {
            hasNonTerminalGeneralStatus = true;
          }
        }
        const rowStatusTerminal =
          !hasNonTerminalGeneralStatus &&
          atCommitTerminal &&
          (decidingAtCols.length > 0 || hasTerminalGeneralStatus);
        // R1-1: a disposition row whose description OR status cell still
        // asserts an ongoing/contradictory/partial defect (`replay still
        // double-charges on main`, `fixed (partial: Windows still crashes)`,
        // `重放仍会重复扣款`) must NOT be exempted as resolved, while
        // historical bug titles (`Login fails on empty password | P1 | fixed`)
        // and benign status notes (`fixed（上一轮）`, `fixed (in abc1234)`)
        // stay exempt.
        const hasActiveDefectInRow = cells.some((cell, idx) => {
          if (severityCellIndices.has(idx) || countCols.includes(idx)) {
            return false;
          }
          const cleaned = normalizeFullwidthSeverity(
            stripInlineCodeSpans(cell),
          ).replace(
            /\b(?:no\s+longer|(?:does|did|do|can|could)\s+not|(?:doesn['\u2019]t|didn['\u2019]t|don['\u2019]t|can['\u2019]t|cannot|never))\s+[a-z-]+(?:\s+[a-z-]+)?\b/gi,
            ' ',
          );
          if (statusCols.includes(idx)) {
            return /\b(?:partial(?:ly)?|incomplete|only\s+(?:on|for|partially)|except|caveat|wip|todo|tbd|pending|still\b(?!\s+(?:pass\w*|work\w*|green|clean|safe|ok|valid|enforced|guarded|fixed|resolved|holds?|good)\b)|reopen(?:ed|s|ing)?|unfixed|unresolved|unpatched|persists?|crash(?:es|ed|ing)?|fail(?:s|ed|ing)?|broken|not\s+(?:yet\s+)?(?:fixed|resolved|addressed|patched|remediated))\b|(?:部分|仅限|仍(?:然|在|会|可|旧)?(?!正常|通过|有效|成立|保持正常|安全|已修复)|依然(?!正常|通过|有效|安全)|尚未修复|未修复|未解决|未打补丁|漏洞仍在|待修|重开)/i.test(
              cleaned,
            );
          }
          return /\b(?:still\b(?!\s+(?:pass\w*|work\w*|green|clean|safe|ok|valid|enforced|guarded|fixed|resolved|holds?|good)\b)|reopen(?:ed|s|ing)?\b|unfixed\b|unresolved\b|unpatched\b|remains?\s+(?:open|broken|unfixed|unresolved|unpatched|exploitable|failing|present|reproducible)\b|persists?\b|not\s+(?:yet\s+)?(?:fixed|resolved|addressed|patched|remediated)\b)|(?:仍(?:然|在|会|可|旧)?(?!正常|通过|有效|成立|保持正常|安全|已修复)|依然(?!正常|通过|有效|安全)|尚未修复|未修复|未解决|未打补丁|漏洞仍在|重开)/i.test(
            cleaned,
          );
        });
        const isResolvedStatusRow =
          isDispositionTable &&
          !hasInlineTagInRow &&
          !hasActiveDefectInRow &&
          rowStatusTerminal;
        const isPureCountSummaryRow =
          rowHasCountValues && !hasDescriptionCell && !hasInlineTagInRow;
        const explicitOpenCountCol = countCols.find((c) =>
          /^(?:open|unresolved|remaining|outstanding|未解决|未处理|开放|未完成|未修复)$/i.test(
            normalizeTableCellToken(headerCells[c] ?? ''),
          ),
        );
        const dispositionCountColumn = countCols.some((c) =>
          /^(?:fixed|resolved|closed|verified|已解决|已修复|已关闭|已完成)$/i.test(
            normalizeTableCellToken(headerCells[c] ?? ''),
          ),
        );
        const openCountCol =
          explicitOpenCountCol ??
          (countCols.length === 1 && !dispositionCountColumn
            ? countCols[0]
            : undefined);
        // With two unspecified count columns, the first is the open count. An
        // explicitly named open column wins over other dispositions. Merely
        // adding a numbered column does not turn a defect row into a tally.
        const isZeroCountSummary =
          isPureCountSummaryRow &&
          !(dispositionCountColumn && explicitOpenCountCol === undefined) &&
          (openCountCol !== undefined
            ? ZERO_OR_NONE_CELL_RE.test(
                normalizeTableCellToken(cells[openCountCol] ?? ''),
              )
            : (countCols.length > 1 &&
                ZERO_OR_NONE_CELL_RE.test(
                  normalizeTableCellToken(cells[countCols[0]] ?? ''),
                )) ||
              (countCols.length === 0 &&
                headerCells.every((cell) => {
                  const token = normalizeTableCellToken(cell);
                  return (
                    token === '' ||
                    STANDALONE_BLOCKING_SEVERITY_RE.test(token) ||
                    NUMERIC_OR_ZERO_COUNT_CELL_RE.test(token)
                  );
                }) &&
                cells.filter((cell) => cell !== '').length === 2 &&
                ZERO_OR_NONE_CELL_RE.test(
                  normalizeTableCellToken(
                    cells.findLast(
                      (cell) => String(cell ?? '').trim() !== '',
                    ) ?? '',
                  ),
                )));
        if (
          !isResolvedStatusRow &&
          !isZeroCountSummary &&
          (hasSeverityCell || hasInlineTagInRow)
        ) {
          const rowNonIdentityCols = new Set([
            ...nonIdentityCols,
            ...severityCellIndices,
          ]);
          const entry = buildFindingRecord(rowLine, {
            tableMeta: {
              cells,
              explicitFindingIdCols: identityIdCols,
              genericIdCols,
              nonIdentityCols: rowNonIdentityCols,
              referenceCols,
              severityCellIndices,
            },
          });
          if (isPureCountSummaryRow) {
            summaryTableFindings.push(entry);
          } else {
            findings.push(entry);
          }
        }
        r++;
      }
      i = r - 1;
      continue;
    }

    const normalizedLine = normalizeFullwidthSeverity(line);
    const stripped = normalizeFullwidthSeverity(stripInlineCodeSpans(line));

    // 2. Blocking section heading (e.g. "**Blockers**", "### Blockers (2)",
    // "### Critical"): skip if followed by None/0, defer to an immediately
    // following Markdown table to avoid double counting, or collect every
    // top-level list item under it (including after a brief intro paragraph).
    if (
      BLOCKING_SECTION_HEADING_RE.test(stripped) &&
      !isZeroOrNoneBlockingLine(line)
    ) {
      let nextIdx = i + 1;
      while (
        nextIdx < lines.length &&
        !fenced[nextIdx] &&
        isBlankOrQuoteBlank(lines[nextIdx])
      ) {
        nextIdx++;
      }
      if (
        nextIdx < lines.length &&
        !fenced[nextIdx] &&
        (NONE_ONLY_LINE_RE.test(lines[nextIdx]) ||
          EMPTY_BLOCKING_PARAGRAPH_RE.test(lines[nextIdx]) ||
          isZeroOrNoneBlockingLine(lines[nextIdx]))
      ) {
        // A filler "none" line does not end this heading's lists.
        nextIdx++;
        while (
          nextIdx < lines.length &&
          !fenced[nextIdx] &&
          isBlankOrQuoteBlank(lines[nextIdx])
        ) {
          nextIdx++;
        }
        if (
          nextIdx >= lines.length ||
          /^\s*(?:>\s*)?#{1,6}(?:\s|$)/.test(lines[nextIdx])
        ) {
          i = nextIdx - 1;
          continue;
        }
      }
      if (nextIdx < lines.length && startsMarkdownTableAt(nextIdx)) {
        i = nextIdx - 1;
        continue;
      }
      // Before the list under `### Blockers`, allow up to one brief non-blocking
      // intro paragraph and any number of blank-line-separated standalone
      // blocking paragraphs, stopping at headings, rules, tables, fences, quote
      // exits, or a non-blocking paragraph that follows a blocking paragraph.
      let listStart = nextIdx;
      const preListFindings = [];
      let sawPreListBlocker = false;
      let structuredBlockIdx = -1;
      const headingQuoteDepth = (
        /^\s*(?:>\s*)+/.exec(line)?.[0]?.match(/>/g) ?? []
      ).length;
      const quoteDepthOf = (raw) =>
        (/^\s*(?:>\s*)+/.exec(raw)?.[0]?.match(/>/g) ?? []).length;
      if (
        listStart < lines.length &&
        !fenced[listStart] &&
        !LIST_ITEM_RE.test(lines[listStart]) &&
        !/^\s*(?:>\s*)?#{1,6}(?:\s|$)/.test(lines[listStart])
      ) {
        let probe = listStart;
        const preBlockers = [];
        let sawNonBlockingIntro = false;
        while (probe < lines.length) {
          while (
            probe < lines.length &&
            !fenced[probe] &&
            isBlankOrQuoteBlank(lines[probe])
          ) {
            probe++;
          }
          if (probe >= lines.length) break;
          if (fenced[probe]) {
            const fp = /^(\s*(?:>\s*)*)/.exec(lines[probe])?.[1] ?? '';
            if (
              preBlockers.length > 0 &&
              lineIndentWidth(fp) >= headingQuoteDepth * 2 + 2
            ) {
              while (probe < lines.length && fenced[probe]) probe++;
              continue;
            }
            break;
          }
          if (quoteDepthOf(lines[probe]) < headingQuoteDepth) break;
          if (LIST_ITEM_RE.test(lines[probe])) {
            listStart = probe;
            preListFindings.push(...preBlockers);
            break;
          }
          const unquotedProbe = lines[probe].replace(/^\s*(?:>\s*)+/, '');
          if (
            startsMarkdownTableAt(probe) ||
            /^\s*<details\b/i.test(unquotedProbe)
          ) {
            structuredBlockIdx = probe;
            preListFindings.push(...preBlockers);
            break;
          }
          if (
            /^\s*(?:#{1,6}(?:\s|$)|(?:[-*_]\s*){3,}$|<\/?(?:details|summary|div|section|hr|table|h[1-6]|pre|blockquote)\b)/i.test(
              unquotedProbe,
            )
          ) {
            break;
          }
          let paraHasBlocker = false;
          while (
            probe < lines.length &&
            !fenced[probe] &&
            !isBlankOrQuoteBlank(lines[probe]) &&
            !LIST_ITEM_RE.test(lines[probe]) &&
            !startsMarkdownTableAt(probe)
          ) {
            if (quoteDepthOf(lines[probe]) < headingQuoteDepth) break;
            const uq = lines[probe].replace(/^\s*(?:>\s*)+/, '');
            if (
              /^\s*(?:#{1,6}(?:\s|$)|(?:[-*_]\s*){3,}$|<\/?(?:details|summary|div|section|hr|table|h[1-6]|pre|blockquote)\b)/i.test(
                uq,
              )
            ) {
              break;
            }
            if (
              startsIndependentBlockingLineAt(
                lines,
                fenced,
                probe,
                startsMarkdownTableAt,
              )
            ) {
              paraHasBlocker = true;
              sawPreListBlocker = true;
              const { itemLines: paraLines, endIdx: pNext } =
                collectIndentedContinuationLines(probe, {
                  isList: false,
                  minQuoteDepth: headingQuoteDepth,
                });
              preBlockers.push(
                buildFindingRecord(paraLines.join('\n'), {
                  excerptLine: formatMultiLineExcerpt(paraLines),
                }),
              );
              probe = pNext;
              continue;
            }
            probe++;
          }
          if (!paraHasBlocker) {
            if (preBlockers.length > 0 || sawNonBlockingIntro) break;
            sawNonBlockingIntro = true;
          }
        }
      }
      const firstListMatch =
        listStart < lines.length && !fenced[listStart]
          ? LIST_ITEM_RE.exec(lines[listStart])
          : null;
      if (firstListMatch) {
        const baseIndent = lineIndentWidth(firstListMatch[1]);
        const baseQuoted = firstListMatch[1].includes('>');
        const listFindings = [...preListFindings];
        let cursor = listStart;
        let inItemParagraph = false;
        let currentItemLines = null;
        const flushCurrentItem = () => {
          if (currentItemLines && currentItemLines.length > 0) {
            listFindings.push(
              buildFindingRecord(currentItemLines.join('\n'), {
                excerptLine: formatMultiLineExcerpt(currentItemLines),
              }),
            );
            currentItemLines = null;
          }
        };
        const interruptsParagraph = (lineText, lineIdx) => {
          const unquoted = lineText.replace(/^\s*(?:>\s*)+/, '');
          if (/^\s*#{1,6}(?:\s|$)/.test(unquoted)) return true;
          if (/^\s*(?:[-*_]\s*){3,}$/.test(unquoted)) return true;
          if (
            /^\s*<\/?(?:details|summary|div|section|hr|table|h[1-6]|pre|blockquote)\b/i.test(
              unquoted,
            )
          ) {
            return true;
          }
          if (startsMarkdownTableAt(lineIdx)) return true;
          return false;
        };
        while (cursor < lines.length) {
          const curLine = lines[cursor];
          if (fenced[cursor]) {
            const fencePrefix = /^(\s*(?:>\s*)?)/.exec(curLine)?.[1] ?? '';
            if (
              lineIndentWidth(fencePrefix) <= baseIndent &&
              /^(\s*(?:>\s*)?)(`{3,}|~{3,})/.test(curLine) &&
              (cursor === listStart || !fenced[cursor - 1])
            ) {
              break;
            }
            inItemParagraph = false;
            if (currentItemLines) currentItemLines.push(curLine);
            cursor++;
            continue;
          }
          if (isBlankOrQuoteBlank(curLine)) {
            inItemParagraph = false;
            let peek = cursor + 1;
            while (
              peek < lines.length &&
              !fenced[peek] &&
              isBlankOrQuoteBlank(lines[peek])
            ) {
              peek++;
            }
            if (peek >= lines.length) break;
            const peekLine = lines[peek];
            if (baseQuoted && !/^\s*>/.test(peekLine)) break;
            if (fenced[peek]) {
              const pf = /^(\s*(?:>\s*)?)/.exec(peekLine)?.[1] ?? '';
              if (lineIndentWidth(pf) >= baseIndent + 2) {
                if (currentItemLines) currentItemLines.push('');
                cursor = peek;
                continue;
              }
              break;
            }
            if (LIST_ITEM_RE.test(peekLine)) {
              if (currentItemLines) currentItemLines.push('');
              cursor = peek;
              continue;
            }
            const peekLeading = /^(\s*(?:>\s*)?)/.exec(peekLine)?.[1] ?? '';
            if (lineIndentWidth(peekLeading) >= baseIndent + 2) {
              if (currentItemLines) currentItemLines.push('');
              cursor = peek;
              continue;
            }
            break;
          }
          // CommonMark §5.1: inside a blockquoted list, a non-blank line
          // without `>` immediately following a paragraph line is a lazy
          // continuation unless it opens a paragraph-interrupting block or an
          // independent blocking finding.
          if (baseQuoted && !/^\s*>/.test(curLine)) {
            if (
              !inItemParagraph ||
              interruptsParagraph(curLine, cursor) ||
              startsIndependentBlockingLineAt(
                lines,
                fenced,
                cursor,
                startsMarkdownTableAt,
              )
            ) {
              break;
            }
            if (currentItemLines) currentItemLines.push(curLine);
            cursor++;
            continue;
          }
          // Column-0 `>` quote inside an unquoted blocker list (e.g. quoting
          // an error log between item 1 and item 2) stays within item 1 when
          // more list items follow, instead of dropping the rest of the section.
          if (
            !baseQuoted &&
            /^\s*>/.test(curLine) &&
            lineIndentWidth(/^(\s*)/.exec(curLine)?.[1] ?? '') <= baseIndent
          ) {
            let afterQuote = cursor + 1;
            while (
              afterQuote < lines.length &&
              !fenced[afterQuote] &&
              (/^\s*>/.test(lines[afterQuote]) ||
                isBlankOrQuoteBlank(lines[afterQuote]))
            ) {
              afterQuote++;
            }
            if (
              afterQuote < lines.length &&
              !fenced[afterQuote] &&
              LIST_ITEM_RE.test(lines[afterQuote])
            ) {
              if (
                startsIndependentBlockingLineAt(
                  lines,
                  fenced,
                  cursor,
                  startsMarkdownTableAt,
                )
              ) {
                flushCurrentItem();
                currentItemLines = [curLine];
                inItemParagraph = true;
              } else {
                inItemParagraph = false;
                if (currentItemLines) currentItemLines.push(curLine);
              }
              cursor++;
              continue;
            }
            break;
          }
          const itemMatch = LIST_ITEM_RE.exec(curLine);
          if (itemMatch) {
            const isNestedSubItem = lineIndentWidth(itemMatch[1]) > baseIndent;
            const startsBlocker = startsIndependentBlockingLineAt(
              lines,
              fenced,
              cursor,
              startsMarkdownTableAt,
            );
            const isTrailingReproBullet =
              !isNestedSubItem &&
              !startsBlocker &&
              (listFindings.length > 0 || currentItemLines !== null) &&
              REPRO_STEP_LINE_RE.test(curLine) &&
              currentStatement(curLine).id === null;
            if (isTrailingReproBullet) {
              if (currentItemLines) currentItemLines.push(curLine);
            } else if (!isNestedSubItem || startsBlocker) {
              // Suppress a bare category-grouping header (`- Export issues:`)
              // ONLY when it is a short, untagged, id-less, token-less phrase
              // ending in `:` AND governs at least two nested blocking items;
              // longer or single-child business defect parents (`- Exporting
              // invoices deletes customer notes:`) are always preserved.
              let isCategoryGroupingHeader = false;
              if (
                isNestedSubItem &&
                startsBlocker &&
                currentItemLines &&
                currentItemLines.length === 1 &&
                !isStandaloneBlockingLine(currentItemLines[0]) &&
                /[:：]\s*$/.test(currentItemLines[0]) &&
                currentStatement(currentItemLines[0]).id === null &&
                buildFindingRecord(currentItemLines[0]).descriptionTokens
                  .size === 0
              ) {
                const label = currentItemLines[0]
                  .replace(/^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)/, '')
                  .replace(/[:：]\s*$/, '')
                  .replace(/[*_`~]/g, '')
                  .trim();
                const words = label.split(/\s+/).filter(Boolean);
                const shortCategory = /^[\x20-\x7e]+$/.test(label)
                  ? words.length >= 1 && words.length <= 3
                  : label.length >= 1 &&
                    label.length <= 6 &&
                    !/[丢删崩漏错乱断挂]|失败|重复|阻塞|绕过|覆盖|泄漏|异常|超时/.test(
                      label,
                    );
                if (shortCategory) {
                  let nestedBlockerCount = 0;
                  for (let scan = cursor; scan < lines.length; scan++) {
                    if (fenced[scan] || isBlankOrQuoteBlank(lines[scan])) {
                      continue;
                    }
                    const m = LIST_ITEM_RE.exec(lines[scan]);
                    if (!m) break;
                    if (lineIndentWidth(m[1]) <= baseIndent) break;
                    if (
                      startsIndependentBlockingLineAt(
                        lines,
                        fenced,
                        scan,
                        startsMarkdownTableAt,
                      )
                    ) {
                      nestedBlockerCount++;
                      if (nestedBlockerCount >= 2) break;
                    }
                  }
                  isCategoryGroupingHeader = nestedBlockerCount >= 2;
                }
              }
              if (isCategoryGroupingHeader) {
                currentItemLines = null;
              } else {
                flushCurrentItem();
              }
              if (!NONE_ONLY_LINE_RE.test(curLine)) {
                currentItemLines = [curLine];
              }
            } else if (currentItemLines) {
              currentItemLines.push(curLine);
            }
            inItemParagraph = true;
            cursor++;
            continue;
          }
          const leading = /^(\s*(?:>\s*)*)/.exec(curLine)?.[1] ?? '';
          if (
            lineIndentWidth(leading) <= baseIndent &&
            (!inItemParagraph || interruptsParagraph(curLine, cursor))
          ) {
            break;
          }
          if (
            startsIndependentBlockingLineAt(
              lines,
              fenced,
              cursor,
              startsMarkdownTableAt,
            )
          ) {
            flushCurrentItem();
            currentItemLines = [curLine];
            inItemParagraph = true;
            cursor++;
            continue;
          }
          if (lineIndentWidth(leading) > baseIndent) {
            inItemParagraph = !interruptsParagraph(curLine, cursor);
          }
          if (currentItemLines) currentItemLines.push(curLine);
          cursor++;
        }
        flushCurrentItem();
        if (listFindings.length > 0) {
          findings.push(...listFindings);
        }
        // The list under `### Blockers` was consumed (including `- None` / `1. None`
        // lists yielding 0 findings) — never emit the heading itself as finding 1.
        i = cursor - 1;
        continue;
      }
      if (structuredBlockIdx !== -1) {
        if (preListFindings.length > 0) findings.push(...preListFindings);
        i = structuredBlockIdx - 1;
        continue;
      }
      if (
        sawPreListBlocker ||
        (nextIdx < lines.length &&
          !fenced[nextIdx] &&
          startsIndependentBlockingLineAt(
            lines,
            fenced,
            nextIdx,
            startsMarkdownTableAt,
          ))
      ) {
        i = nextIdx - 1;
        continue;
      }
      // If a `### Blockers` heading is followed directly by a fenced code/log
      // block (including a list-item first-child fence `- ``` ... ````), do not
      // turn the bare heading itself into a phantom finding.
      if (nextIdx < lines.length && fenced[nextIdx]) {
        let afterFence = nextIdx;
        while (afterFence < lines.length && fenced[afterFence]) afterFence++;
        i = afterFence - 1;
        continue;
      }
      // If a bare tag line (`  - P1:`, `  P0:`) has a deeper continuation
      // body (`    R2-2: ...`) rather than a list, fall through to step 3 so
      // its continuation body is collected instead of emitting an empty tag.
      // A bare dotted heading (`### P1.`) with no list/table/body beneath it
      // carries no defect statement and is skipped.
      if (!hasDeeperContinuationLine(lines, fenced, i, startsMarkdownTableAt)) {
        if (!/^\s*(?:>\s*)*#{1,6}\s+(?:P0|P1)\.\s*$/i.test(stripped)) {
          findings.push(buildFindingRecord(line));
        }
        continue;
      }
    }

    // 3. Inline / bulleted / numbered / heading blocking line.
    if (isStandaloneBlockingLine(line)) {
      const isList = LIST_ITEM_RE.test(line);
      const isPreviousFixedItem = (itemText) => {
        if (!inPreviousFindingSection) return false;
        const cleanItem = normalizeFullwidthSeverity(
          stripInlineCodeSpans(itemText),
        );
        const hasTerminalDisposition =
          /\b(?:fixed|resolved|verified|addressed|not[- ]reproduced|superseded|declined[- ]with[- ]rationale)\b|已修复|已解决|未复现|已被取代|已取代/i.test(
            cleanItem,
          );
        return hasTerminalDisposition && !ACTIVE_DEFECT_RE.test(cleanItem);
      };
      // One item per distinct blocking tag on the line: `- [P1] A. [P1] B.`
      // and `- **P1** A. **P0** B.` each state two blockers, while `- [P1]
      // Critical auth bypass` (redundant labels in one sentence) stays one.
      const strippedLineForTags = normalizeFullwidthSeverity(
        stripInlineCodeSpans(line),
      );
      const unexemptedOnLine =
        findUnexemptedBlockingSeverityMatches(strippedLineForTags);
      const sanitizedForTags = stripUrlsForSeverityScan(strippedLineForTags);
      // Collapse immediately adjacent redundant severity labels (`**P1**
      // **Critical** auth bypass`, `[P1] [Blocker] leak`) into one tag, while
      // keeping separated tags (`- **P1** A. **P0** B.`, `P1: A, P0: B`) distinct.
      const distinctNonAdjacent = (matches) => {
        let count = 0;
        let prevEnd = -Infinity;
        for (const m of matches) {
          const between = sanitizedForTags.slice(Math.max(0, prevEnd), m.index);
          if (count === 0 || !/^[\s\]】*_,，/:：—–-]*$/.test(between)) {
            count++;
          }
          prevEnd = m.index + m[0].length;
        }
        return count;
      };
      const bracketTagCount = distinctNonAdjacent(
        unexemptedOnLine.filter((m) => {
          const b = sanitizedForTags.slice(0, m.index);
          const a = sanitizedForTags.slice(m.index + m[0].length);
          return /(?:\[|【)\s*$/.test(b) && /^\s*(?:\]|】)/.test(a);
        }),
      );
      const formattedTagCount = distinctNonAdjacent(
        unexemptedOnLine.filter((m) => {
          const b = sanitizedForTags.slice(0, m.index);
          const a = sanitizedForTags.slice(m.index + m[0].length);
          return /(?:\*\*|__)$/.test(b) && /^(?:\*\*|__)/.test(a);
        }),
      );
      const commaLabeledCount = distinctNonAdjacent(
        unexemptedOnLine.filter((m) => {
          const b = sanitizedForTags.slice(0, m.index);
          const a = sanitizedForTags.slice(m.index + m[0].length);
          return (
            /(?:^|[,，;；]\s*)(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__|\[|【)?\s*$/.test(
              b,
            ) && /^(?:\*\*|__|\]|】)?\s*[:：]/.test(a)
          );
        }),
      );
      const sentenceTagCount = strippedLineForTags
        .split(/(?:[;；。!?！？]+|(?<![A-Za-z]\.[A-Za-z])\.(?=\s+))/)
        .filter(
          (part) =>
            part.trim() !== '' &&
            stripLeadingSeverity(part) !== '' &&
            findUnexemptedBlockingSeverityMatches(part, { limit: 1 }).length >
              0,
        ).length;
      const tagCount = Math.max(
        1,
        bracketTagCount,
        formattedTagCount,
        commaLabeledCount,
        sentenceTagCount,
      );
      if (
        isList ||
        (stripLeadingSeverity(line) === '' &&
          hasDeeperContinuationLine(lines, fenced, i, startsMarkdownTableAt))
      ) {
        const { itemLines, endIdx } = collectIndentedContinuationLines(i, {
          isList,
        });
        const joined = itemLines.join('\n');
        if (!isPreviousFixedItem(joined)) {
          for (let k = 0; k < tagCount; k++) {
            findings.push(
              buildFindingRecord(joined, {
                excerptLine: formatMultiLineExcerpt(itemLines),
              }),
            );
          }
        }
        i = endIdx - 1;
      } else if (!isPreviousFixedItem(normalizedLine)) {
        for (let k = 0; k < tagCount; k++) {
          findings.push(buildFindingRecord(normalizedLine));
        }
      }
    }
  }

  return findings.length > 0 ? findings : summaryTableFindings;
}

// A finding's own statement, separated from lead-ins and references about
// earlier items. Lead-in clauses (`R1-8 was fixed. …`, `R1-8: fixed last round. …`,
// `R1-8, R1-9 were fixed. …`, `R1-8 (fixed last round) …`, `R1-8 已修复。…`) are
// stripped so neither their ids nor their files can pair unrelated defects.
// A completed-fix predicate never matches an attributive adjective before a
// noun (`R2-1: Closed sessions …`, `R2-1: 已关闭的会话…`), a bare CJK verb
// (`R2-1: 关闭会话…`), or a full defect clause (`R2-1: Closed in background tabs
// in export.ts lose state.`).
const FIX_VERB_EN_SOURCE = String.raw`(?:fixed|resolved|closed|verified|superseded|addressed|patched|merged|landed)`;
const FIX_MODIFIER_TOKEN_SOURCE =
  String.raw`(?:` +
  '`[^`\\n]+`' +
  String.raw`|(?:[^\s,.;:!?—–)）\]】<]|\.(?!\s|$))+)`;
const FIX_VERB_NON_CLOSED_EN_SOURCE = String.raw`(?:fixed|resolved|addressed|verified|superseded|landed|merged|remediated|patched|mitigated)`;
const FIX_PAREN_NOTE_SOURCE = String.raw`(?:\s*(?:\([^)\n]{1,80}\)|（[^）\n]{1,80}）))?`;
const FIX_PREDICATE_AFTER_ID_RE = new RegExp(
  [
    // English with auxiliary or completion adverb: `was fixed`, `already resolved`.
    // Keep `closed` restricted to explicit resolution targets even with `is/was`
    // so `R2-1: is closed on the main thread; worker leaks` retains its ID.
    String.raw`^\s*(?:(?:was|were|is|are|has\s+been|have\s+been|already|now)\s+)+${FIX_VERB_NON_CLOSED_EN_SOURCE}(?![\w-])(?:\s+(?:in|at|by|on|via|since|as|for|before|after|under|during|last|previous|earlier|previously|already|now|upstream|here|above|${FIX_VERB_EN_SOURCE})\b(?!-)(?:\s+${FIX_MODIFIER_TOKEN_SOURCE}){0,3})?${FIX_PAREN_NOTE_SOURCE}\s*(?:$|[,.;:!?—–)）\]】\n])`,
    String.raw`^\s*(?:(?:was|were|is|are|has\s+been|have\s+been|already|now)\s+)*closed(?![\w-])(?:\s+(?:in\s+(?:commit|pr|round|r\d+|#?\d+|head|main)|at\s+[0-9a-f]{7,40}|(?:last|previous|earlier)\s+round|previously|already|now|upstream|above|here)\b(?!-)(?:\s+${FIX_MODIFIER_TOKEN_SOURCE}){0,2})?${FIX_PAREN_NOTE_SOURCE}\s*(?:$|[,.;:!?—–)）\]】\n])`,
    // English terse form (`R1-8: fixed.`, `R1-8: fixed last round.`, `R1-8: fixed in legacy.ts.`):
    String.raw`^\s*${FIX_VERB_NON_CLOSED_EN_SOURCE}(?![\w-])(?:\s+(?:in|at|by|on|via|since|as|for|before|after|under|during|last|previous|earlier|previously|already|now|upstream|here|above|${FIX_VERB_EN_SOURCE})\b(?!-)(?:\s+${FIX_MODIFIER_TOKEN_SOURCE}){0,3})?${FIX_PAREN_NOTE_SOURCE}\s*(?:$|[,.;:!?—–)）\]】\n])`,
    // CJK must carry a completion/prior-round prefix and reach a clause boundary
    // right after the completion verb (so `已关闭的会话…` / `已关闭会话时…` never match).
    String.raw`^\s*(?:均已|都已|已经|已|在上一轮|上一轮(?:已|已经)?|上轮(?:已|已经)?|此前(?:已|已经)?|之前(?:已|已经)?|原(?:本)?已)(?:\s*(?:在|于|由|被)\s*(?:` +
      '`[^`\\n]+`' +
      String.raw`|[^\s，。；,;!！?？]{0,32}?)(?:\s*(?:中|里|内))?\s*)?(?:修复|解决|关闭|验证|取代|处理|合并|合入|修正)(?:了|过|完毕|完成)?(?:\s*(?:于|在)\s*(?:` +
      '`[^`\\n]+`' +
      String.raw`|(?:[^\s，。；,.!?！？)）\]】]|\.(?!\s|$))+))?${FIX_PAREN_NOTE_SOURCE}\s*(?:$|[，。；,.!?！？—–)）\]】\n])`,
  ].join('|'),
  'i',
);
// ASCII `.`/`;` end a clause only before whitespace/end, so the dot inside
// `legacy.ts` is not a sentence end; CJK `。`/`；` need no following space.
// A bare `,`/`，` also ends the lead-in clause: `R1-8 was fixed, `import.ts`
// still duplicates orders.` states a NEW defect after the comma, so erasing the
// whole statement would leave zero tokens and let the fold pair by position.
const LEAD_IN_BOUNDARY_RE =
  /[。；\n]|[.;](?=\s|$)|,\s*(?:(?:but|however|while|whereas|yet)\b)?|，\s*(?:但是?|不过|然而)?|(?:^|\s)[—–](?:\s|$)|\s-\s/gi;

const REF_MARKER_SOURCE = String.raw`(?:\b(?:see\s+also|see|refs?|references?|cf\.?)\b|另见|参见|另請參見|另見|參見|参考|參考|见|見)`;
const PAREN_REF_OR_FIX_RE =
  /\((?:[^()\n]|\([^()\n]*\))*\)|（(?:[^（）\n]|（[^（）\n]*）)*）|\[[^\]\n]*\](?!\()/g;
const PAREN_REF_MARKER_LEAD_RE = new RegExp(
  String.raw`^${REF_MARKER_SOURCE}(?:[\s:：,，]|$)`,
  'i',
);
const FINDING_ID_IN_TEXT_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])${FINDING_ID_TOKEN_SOURCE}(?![A-Za-z0-9_-])`,
  'i',
);
const INLINE_REF_HEAD_RE = new RegExp(
  String.raw`(^|[.。;；,，:：—–\n]|\s-\s)\s*(?:\*\*|__|\*)?${REF_MARKER_SOURCE}[\s:：,，]*(?:\*\*|__|\*)?\s*(?:\*\*|__|${'`'}|\[)?${FINDING_ID_TOKEN_SOURCE}(?![\w-])(?:\]\([^)]*\))?(?:\*\*|__|${'`'})?(?:[\s,，、;；/&]+(?:(?:and|和|与)\s*)?(?:\*\*|__|${'`'}|\[)?${FINDING_ID_TOKEN_SOURCE}(?![\w-])(?:\]\([^)]*\))?(?:\*\*|__|${'`'})?)*`,
  'i',
);
const LISTED_ID_ITEM_SOURCE = String.raw`(?:(?:and|和|与)\s*)?(?:\*\*|__|${'`'}|\[)?${FINDING_ID_TOKEN_SOURCE}(?![\w-])(?:\]\([^)]*\))?(?:\*\*|__|${'`'})?`;
const LISTED_IDS_AFTER_RE = new RegExp(
  String.raw`^(?:[\s,，、;；/&]*${LISTED_ID_ITEM_SOURCE})(?:[\s,，、;；/&]+${LISTED_ID_ITEM_SOURCE})*`,
  'i',
);
const PAREN_FIX_LEAD_RE = new RegExp(
  String.raw`^${FINDING_ID_TOKEN_SOURCE}\s*(?:\(([^()\n]*)\)|（([^）\n]*)）)`,
  'i',
);
const LEADING_ID_LINK_RE = new RegExp(
  String.raw`^(?:\*\*|__)*\[(${FINDING_ID_TOKEN_SOURCE})\]\([^)]*\)`,
  'i',
);
const NOTE_PREFIX_RE =
  /^\s*(?:note|context|background|fyi|ps|注|备注|说明)\s*[:：]\s*/i;

const LEADING_DECORATION_PREFIX_RE = new RegExp(
  `^${LEADING_DECORATION_SOURCE}`,
  'u',
);

function stripLeadingSeverity(text) {
  let rest = normalizeFullwidthSeverity(
    text.replace(/^[ \t]*(?:>[ \t]*)+/gm, '').trim(),
  );
  rest = rest
    .replace(/^(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .trim();
  rest = rest.replace(LEADING_DECORATION_PREFIX_RE, '').trim();
  rest = rest.replace(/^(?:\*\*|__|[*_]|<(?:b|strong|em|i)>)+/i, '').trim();
  rest = rest
    .replace(
      /^(?:`?(?:\[|【)\s*(?:P0|P1|Critical|Blockers?)\s*(?:\]|】)`?|(?:\b(?:severity|priority)|优先级|严重度|严重程度|严重级别)\s*(?:\*\*|__)?\s*[:：=]?\s*(?:\*\*|__)?\s*(?:\*\*|__|`)?(?:\[|【)?\s*(?:P0|P1|Critical|Blockers?)\s*(?:\]|】)?(?![A-Za-z0-9_])|(?:\*\*|__|`)?(?:P0|P1)(?![A-Za-z0-9_])\.?|(?:\*\*|__|`)?(?:Critical|Blockers?)(?![A-Za-z0-9_])(?:\*\*|__|`|\.?[:：—–-]|(?=\s*(?:$|[（(]))))(?:\*\*|__|`)?(?:\s*(?:[:：—–-、]|(?=\s)))?\s*/i,
      '',
    )
    .trim();
  // Emphasis/HTML that wrapped the severity token leaves a closer behind
  // (`*P1*: leak` -> `*: leak`, `<b>P1</b>: leak` -> `</b>: leak`). A backtick is
  // deliberately NOT stripped here: at this position it opens the statement's
  // own code span (`` `useRetry` and `cache` drop notes ``).
  rest = rest
    .replace(/^(?:\*\*|__|\*|_|<\/(?:b|strong|em|i)>)+\s*/, '')
    .replace(/^[:：—–-]\s*/, '')
    .trim();
  return rest;
}

function unwrapLeadingIdMarkup(text) {
  const linkMatch = LEADING_ID_LINK_RE.exec(text);
  const unlinked = linkMatch
    ? `${linkMatch[1]}${text.slice(linkMatch[0].length)}`
    : text;
  return unlinked.replace(/^(?:\*\*|__|`|\[|【)+/, '');
}

function stripAfterLeadingId(after, idAlreadyConsumedColon) {
  // Never cross whitespace to consume the opening backtick of a code span
  // (`**[P1] R2-1:** `useRetry` and `cache` ...`).
  if (idAlreadyConsumedColon) {
    return after.replace(/^(?:\*\*|__|`|\]|】)*\s*/, '');
  }
  return after.replace(
    /^(?:\*\*|__|`|\]|】)*\s*[:：](?:\*\*|__|`|\]|】)*\s*/,
    '',
  );
}

function parseIdFixClause(text) {
  const cleaned = unwrapLeadingIdMarkup(text.replace(/^[\s\-*•—–]+/, ''));
  const idMatch = LEADING_LEDGER_ID_RE.exec(cleaned);
  if (!idMatch) return null;
  const after = cleaned.slice(idMatch[0].length);
  const afterIds = after.replace(LISTED_IDS_AFTER_RE, '');
  const consumedColon = /[:：]/.test(idMatch[0]);
  const trailingColon = /^(?:\*\*|__|`|\]|】)*\s*[:：]/.test(afterIds);
  const hasColon = consumedColon || trailingColon;
  const predicateTail = hasColon
    ? stripAfterLeadingId(afterIds, consumedColon && !trailingColon)
    : afterIds.replace(/^(?:\*\*|__|`|\]|】)*\s*/, '');
  if (!FIX_PREDICATE_AFTER_ID_RE.test(predicateTail)) return null;
  return { predicateTail, hasColon };
}

function stripParentheticalReferences(text) {
  return text.replace(PAREN_REF_OR_FIX_RE, (whole) => {
    const inner = whole
      .slice(1, -1)
      .trim()
      .replace(/^(?:\*\*|__|\*)+/, '')
      .trim();
    const withoutNote = inner.replace(NOTE_PREFIX_RE, '');
    if (
      PAREN_REF_MARKER_LEAD_RE.test(withoutNote) &&
      FINDING_ID_IN_TEXT_RE.test(withoutNote)
    ) {
      return ' ';
    }
    if (parseIdFixClause(withoutNote)) return ' ';
    return whole;
  });
}

function stripInlineReferenceClauses(text) {
  let out = '';
  let remaining = text;
  for (;;) {
    const m = INLINE_REF_HEAD_RE.exec(remaining);
    if (!m) break;
    const leadSep = m[1];
    const clauseStart = m.index + leadSep.length;
    out += remaining.slice(0, clauseStart);
    const afterHead = m.index + m[0].length;
    // Stop at a closing bracket so an inline reference inside a mixed
    // parenthetical (`(previous round, see R1-8) export.ts …`) never consumes
    // text past the closing bracket.
    const endMatch = /[,，。；\n)）\]】]|[.;](?=\s|$)/.exec(
      remaining.slice(afterHead),
    );
    if (!endMatch) {
      remaining = '';
      break;
    }
    const keepBracket = /^[)）\]】]$/.test(endMatch[0]);
    remaining = remaining.slice(
      afterHead + endMatch.index + (keepBracket ? 0 : endMatch[0].length),
    );
  }
  return out + remaining;
}

function stripTrailingFixNoteClauses(text) {
  // Never drop the first clause (the finding itself); only strip later
  // stand-alone notes like `. Note: R1-8: fixed in legacy.ts.` so their files
  // and ids cannot pollute pairing.
  const parts = text.split(/(?<=[。；\n])|(?<=[.;])(?=\s)/);
  if (parts.length <= 1) return text;
  const kept = [parts[0]];
  for (let i = 1; i < parts.length; i++) {
    const candidate = parts[i].replace(NOTE_PREFIX_RE, '').trim();
    if (candidate && parseIdFixClause(candidate)) continue;
    kept.push(parts[i]);
  }
  return kept.join('');
}

function currentStatement(text, { allowEmpty = false } = {}) {
  let rest = stripInlineReferenceClauses(
    stripParentheticalReferences(
      stripLeadingSeverity(text.replace(/<br\s*\/?>/gi, '\n')),
    ),
  );
  // Strip leading clauses about earlier items (`R1-8 was fixed. …`,
  // `R1-8: fixed last round. …`, `R1-8, R1-9 were fixed. …`,
  // `R1-8 (fixed last round), …`).
  for (;;) {
    const trimmed = rest.replace(/^[\s\-*•—–]+/, '');
    const unwrapped = unwrapLeadingIdMarkup(trimmed);
    const parenLead = PAREN_FIX_LEAD_RE.exec(unwrapped);
    if (
      parenLead &&
      FIX_PREDICATE_AFTER_ID_RE.test(parenLead[1] ?? parenLead[2] ?? '')
    ) {
      rest = unwrapped
        .slice(parenLead[0].length)
        .replace(
          /^(?:[\s,，;；.。:：—–-]+(?:(?:but|however|while|whereas|yet|and)\b|但(?:是)?|不过|然而)?[\s,，:：]*)+/i,
          '',
        );
      continue;
    }
    const parsedLead = parseIdFixClause(trimmed);
    if (!parsedLead) break;
    // A bare comma only ends a lead-in when the predicate is a finite fix clause
    // (`R1-8 was fixed, …`). Without an auxiliary/completion marker the word is
    // an adjective enumerating states — `R1-1: Closed, cancelled, and expired
    // orders …` — and cutting at that comma would erase the finding's own id.
    const finiteFix =
      /^\s*(?:(?:was|were|is|are|has\s+been|have\s+been|already|now)\s+)+/i.test(
        parsedLead.predicateTail,
      ) ||
      /^\s*(?:均已|都已|已经|已|在上一轮|上一轮|上轮|此前|之前|原(?:本)?已)/.test(
        parsedLead.predicateTail,
      );
    LEAD_IN_BOUNDARY_RE.lastIndex = 0;
    let b = LEAD_IN_BOUNDARY_RE.exec(parsedLead.predicateTail);
    while (b && !finiteFix && /^[,，]\s*$/.test(b[0])) {
      b = LEAD_IN_BOUNDARY_RE.exec(parsedLead.predicateTail);
    }
    const nextRest = b
      ? parsedLead.predicateTail.slice(b.index + b[0].length)
      : '';
    // A colon-form clause with nothing after it is the finding itself, never a
    // lead-in — refuse to erase it unless a table cell explicitly allows empty.
    if (nextRest.trim() === '' && parsedLead.hasColon && !allowEmpty) break;
    if (nextRest.trim() === '') return { text: '', id: null };
    rest = nextRest;
  }
  const cleaned = unwrapLeadingIdMarkup(rest.replace(/^[\s\-*•—–]+/, ''));
  const lead = LEADING_LEDGER_ID_RE.exec(cleaned);
  if (lead) {
    const id = lead[1].toLowerCase();
    const afterLead = cleaned.slice(lead[0].length);
    const consumedColon = /[:：]/.test(lead[0]);
    const trailingColon = /^(?:\*\*|__|`|\]|】)*\s*[:：]/.test(afterLead);
    const body =
      consumedColon || trailingColon
        ? stripAfterLeadingId(afterLead, consumedColon && !trailingColon)
        : rest;
    return { text: stripTrailingFixNoteClauses(body), id };
  }
  const finalText = stripTrailingFixNoteClauses(rest);
  // Allow an inline colon-form id inside the first non-parenthetical clause
  // (`Closed orders R1-1: …`) without ever discarding text that precedes it.
  const firstClause = finalText
    .split(/[。；\n]|[.;](?=\s|$)/)[0]
    .replace(PAREN_REF_OR_FIX_RE, ' ');
  for (const m of firstClause.matchAll(BODY_LEDGER_ID_CROSSREF_RE)) {
    const tail = firstClause.slice(m.index + m[0].length);
    if (!/^(?:\*\*|__|`|\]\([^)]*\)|\]|】)*\s*[:：]/.test(tail)) continue;
    const afterColon = tail.replace(
      /^(?:\*\*|__|`|\]\([^)]*\)|\]|】)*\s*[:：](?:\*\*|__|`|\]|】)*\s*/,
      '',
    );
    if (FIX_PREDICATE_AFTER_ID_RE.test(afterColon)) continue;
    return { text: finalText, id: m[0].toLowerCase() };
  }
  return { text: finalText, id: null };
}

const NON_IDENTITY_PROSE_TOKENS = new Set([
  'e.g',
  'i.e',
  'etc',
  'etc.',
  'vs',
  'vs.',
  'node.js',
  'next.js',
  'react.js',
  'vue.js',
  'nuxt.js',
  'true/false',
  'yes/no',
  'and/or',
  'on/off',
  'read/write',
  'input/output',
  'base/head',
  'en/zh',
  'p0/p1',
  'p1/p2',
  'p2/p3',
  'uid/gid',
  'merge-ready',
  'fail-closed',
  'fail-open',
  'utf-8',
  'non-blocking',
  'read-only',
  'end-to-end',
  'in-place',
]);

function isPairingToken(tok) {
  if (!tok) return false;
  const norm = tok.toLowerCase();
  if (GENERIC_SEVERITY_TOKENS.has(norm)) return false;
  if (NON_IDENTITY_PROSE_TOKENS.has(norm)) return false;
  if (/^p[0-9]\s*\/\s*p[0-9]$/.test(norm)) return false;
  // Bare non-blocking severities (`P2`..`P9`) and bare round labels (`R1`,
  // `R2`) never identify a specific defect and must not pair unrelated items.
  if (/^p[2-9]$/.test(norm) || /^r\d+$/.test(norm)) return false;
  if (/^\d+$/.test(norm) || /^#\d+$/.test(norm)) return false;
  // Version numbers (`v0.29`, `v0.29.1`, `v0.29.0-rc1`, `22.12`) are
  // environment metadata, not defect identities.
  if (/^v?\d+(?:\.\d+)+(?:-[0-9a-z.-]+)?$/.test(norm)) return false;
  // A bare commit OID identifies a revision, not a defect: two findings that
  // only share the commit an earlier item was fixed in are still distinct.
  if (/^[0-9a-f]{7,40}$/.test(norm)) return false;
  if (norm.includes('://') || norm.includes('/pull/')) return false;
  if (
    /(?:issuecomment-|discussion_r|pullrequestreview-)\d+|^#r\d{6,}$/.test(norm)
  ) {
    return false;
  }
  return true;
}

function readLeadingLedgerId(text) {
  const cleaned = text
    .replace(/^(?:\*\*|__)*\[([^\]]+)\]\([^)]*\)/, '$1')
    .replace(/^(?:\*\*|__|`|\[|【)+/, '');
  // Prefix-anchored readback aligned with packages/cli/src/commands/review/lib/ledger.ts
  // (`LEDGER_ID_READBACK`): captures only the leading finding identity right
  // after the severity marker, never cross-references later in the body and
  // never prefixes of longer hyphen runs (`R1-1-extra`).
  const match = LEADING_LEDGER_ID_RE.exec(cleaned);
  if (!match) return null;
  return match[1].toLowerCase();
}

function unwrapTableFindingIdCell(cell) {
  const trimmed = normalizeFullwidthSeverity((cell ?? '').trim());
  const linkUnwrapped = trimmed.replace(
    /^(?:\*\*|__)?\[([^\]]+)\]\([^)]*\)(?:\*\*|__)?$/,
    '$1',
  );
  return normalizeTableCellToken(linkUnwrapped);
}

/**
 * Identity is claimed per source, not by one winning column: an explicit
 * `Finding ID` column, a generic `#`/`ID` column and the current id leading a
 * description cell each state something, and two rows are distinct when ANY
 * source they both state disagrees. Description cells always go through
 * `currentStatement` so a lead-in about an earlier item (`R1-8 was fixed. …`)
 * never becomes the row's identity.
 */
function collectFindingIdentity(rawText, tableMeta) {
  if (!tableMeta) {
    const cur = currentStatement(extractDefectBodyForPairing(rawText));
    return {
      leadingFindingId: cur.id,
      pairingFindingId: cur.id,
      identityClaims: cur.id ? { description: cur.id } : {},
      currentText: cur.text,
      ledgerIds: cur.id ? new Set([cur.id]) : new Set(),
      descriptionCells: null,
    };
  }
  const {
    cells = [],
    explicitFindingIdCols = [],
    genericIdCols = [],
    nonIdentityCols = new Set(),
    referenceCols = new Set(),
  } = tableMeta;
  const claims = {};
  // A numbered ID column states the row's item number, exactly as a `1.` list
  // prefix does, so rows `1` and `2` stay distinct even citing the same file.
  const rowOrdinal = (unwrapped) =>
    TABLE_ROW_ORDINAL_RE.test(unwrapped) ? String(Number(unwrapped)) : null;
  for (const c of explicitFindingIdCols) {
    const unwrapped = unwrapTableFindingIdCell(cells[c]);
    const custom =
      EXPLICIT_TABLE_FINDING_ID_TOKEN_RE.test(unwrapped) &&
      !ZERO_OR_NONE_CELL_RE.test(unwrapped) &&
      !GENERIC_SEVERITY_TOKENS.has(unwrapped.toLowerCase())
        ? unwrapped.toLowerCase()
        : null;
    const id =
      readLeadingLedgerId(unwrapped) ?? rowOrdinal(unwrapped) ?? custom;
    if (id) {
      claims.explicit = id;
      break;
    }
  }
  for (const c of genericIdCols) {
    const unwrapped = unwrapTableFindingIdCell(cells[c]);
    const custom =
      GENERIC_ALPHANUM_ID_TOKEN_RE.test(unwrapped) &&
      !NON_ID_SEVERITY_TOKENS.has(unwrapped.toLowerCase())
        ? unwrapped.toLowerCase()
        : null;
    const id =
      readLeadingLedgerId(unwrapped) ?? rowOrdinal(unwrapped) ?? custom;
    if (id) {
      claims.generic = id;
      break;
    }
  }
  // Parse each non-reference cell once. Allow an auxiliary cell (e.g. a Notes
  // column saying only `R1-8 was fixed in legacy.ts.`) to empty out, unless
  // doing so would erase every description cell on the row.
  let parsedCells = cells.map((cell, c) =>
    referenceCols.has(c)
      ? { text: '', id: null }
      : currentStatement(cell ?? '', { allowEmpty: true }),
  );
  const hadRawDesc = cells.some(
    (cell, c) => !nonIdentityCols.has(c) && (cell ?? '').trim() !== '',
  );
  const hasParsedDesc = parsedCells.some(
    (p, c) => !nonIdentityCols.has(c) && p.text.trim() !== '',
  );
  if (hadRawDesc && !hasParsedDesc) {
    parsedCells = cells.map((cell, c) =>
      referenceCols.has(c)
        ? { text: '', id: null }
        : currentStatement(cell ?? '', { allowEmpty: false }),
    );
  }
  const descriptionIds = [];
  for (let c = 0; c < cells.length; c++) {
    if (nonIdentityCols.has(c)) continue;
    const id = parsedCells[c].id;
    if (id) {
      if (!claims.description) claims.description = id;
      descriptionIds.push(id);
    }
  }
  const canonical = [claims.explicit, claims.generic, claims.description].find(
    (id) => id && STANDALONE_LEDGER_ID_RE.test(id),
  );
  // Two languages may name the current id column differently (`Finding ID` vs
  // `编号`), which lands them in different claim kinds; `idColumn` states the
  // row's current identifier whichever kind of column carried it so the two
  // current ids are still compared with each other.
  claims.idColumn = claims.explicit ?? claims.generic ?? null;
  const ledgerIds = new Set(descriptionIds);
  if (canonical) ledgerIds.add(canonical);
  const currentText = parsedCells
    .filter((_, c) => !referenceCols.has(c))
    .map((p) => p.text)
    .join(' | ');
  // A canonical ledger id always pairs. A custom id in an explicit finding-ID
  // column (`BUG-102`) pairs too, so a fold translating only some of the listed
  // items still matches its own item instead of being counted twice. A business
  // identifier in a generic ID column (`acct-42`) states an affected account,
  // not a finding identity, and never pairs.
  return {
    leadingFindingId: canonical ?? null,
    pairingFindingId:
      canonical ??
      (claims.explicit && isPairingToken(claims.explicit)
        ? claims.explicit
        : null),
    identityClaims: claims,
    currentText,
    ledgerIds,
    descriptionCells: tableMeta
      ? tableMeta.cells.filter(
          (cell, c) =>
            !nonIdentityCols.has(c) && String(cell ?? '').trim() !== '',
        )
      : null,
  };
}

function buildFindingRecord(
  rawText,
  { excerptLine = null, tableMeta = null } = {},
) {
  const firstLine = excerptLine ?? rawText.split('\n')[0] ?? rawText;
  const normalizedFirstLine = normalizeFullwidthSeverity(firstLine);
  // R1-5: when a Markdown table row has a dedicated severity cell (from a
  // Severity header or standalone severity cell), read the row's severity from
  // that cell first so a description starting with `Critical: ...` does not
  // override the row's own `P1` cell and mint a duplicate against its mirror.
  let severity = null;
  if (tableMeta?.severityCellIndices && Array.isArray(tableMeta.cells)) {
    for (const idx of tableMeta.severityCellIndices) {
      const cell = normalizeFullwidthSeverity(
        normalizeTableCellToken(tableMeta.cells[idx] ?? ''),
      );
      const cellMatch = /\b(P0|P1|Critical|Blocker)\b/i.exec(cell);
      if (cellMatch) {
        severity = cellMatch[1].toUpperCase();
        break;
      }
    }
  }
  if (severity === null) {
    const severityMatch = /\b(P0|P1|Critical|Blocker)\b/i.exec(
      normalizedFirstLine,
    );
    severity = severityMatch ? severityMatch[1].toUpperCase() : null;
  }
  const numMatch = /^\s*(?:>\s*)*(\d+)[.)]\s+/.exec(normalizedFirstLine);
  const listNumber = numMatch ? Number(numMatch[1]) : null;
  const collected = collectFindingIdentity(rawText, tableMeta);
  const {
    identityClaims,
    leadingFindingId,
    pairingFindingId,
    ledgerIds,
    currentText,
    descriptionCells,
  } = collected;

  // Strip URLs, PR/comment citation tokens, and body ledger cross-references
  // (`R1-1`, `R2-F1`, `F1`, `P-F1`, `R-1`) before collecting pairing tokens so
  // cross-refs like "see R1-1" / "另见 R1-1" never falsely pair two distinct
  // findings. Only the finding's own leading identity participates in pairing.
  const withoutUrls = currentText
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(
      /(?:issuecomment-|discussion_r|pullrequestreview-)\d+|(?<![\w/])#r\d{6,}(?!\d)/gi,
      ' ',
    )
    .replace(BODY_LEDGER_ID_CROSSREF_RE, ' ');

  const tokens = new Set();
  const descriptionTokens = new Set();
  if (pairingFindingId && isPairingToken(pairingFindingId)) {
    tokens.add(pairingFindingId);
  }
  for (const m of withoutUrls.matchAll(/`([^`\n]+)`/g)) {
    const tok = m[1].trim().toLowerCase();
    if (isPairingToken(tok)) {
      tokens.add(tok);
      descriptionTokens.add(tok);
    }
  }
  // Keep explicit path prefixes (`./package.json`, `././a.json`, `../a.ts`,
  // `/a.ts`, `.github/workflows/ci.yml`) and code-shaped tokens (paths with
  // `/`, dotted filenames/members, underscored identifiers, digits) intact,
  // while skipping bare un-backticked pure-letter hyphenated prose compounds
  // like `Retry-After` or `fail-open` so unrelated defects cannot merge on them.
  for (const m of withoutUrls.matchAll(
    /(?<![A-Za-z0-9_./\\-])(?:\.{1,2}\/|\/|\.[A-Za-z0-9_-]+\/)+(?:(?:[A-Za-z0-9._-]*[A-Za-z0-9_-]|\.\.?)\/)*[A-Za-z0-9._-]*[A-Za-z0-9_-]|(?<![A-Za-z0-9_./\\-])[A-Za-z][A-Za-z0-9]*(?:(?:\/(?:\.\.?\/)*|[._/-])[A-Za-z0-9]+)+\b/g,
  )) {
    const tok = m[0].toLowerCase();
    if (/^[a-z]+(?:-[a-z]+)+$/i.test(tok)) continue;
    if (isPairingToken(tok)) {
      tokens.add(tok);
      descriptionTokens.add(tok);
    }
  }
  for (const m of withoutUrls.matchAll(/\b[A-Z]\d+(?:-[A-Z]?\d+)?\b/g)) {
    const tok = m[0].toLowerCase();
    if (isPairingToken(tok)) {
      tokens.add(tok);
      descriptionTokens.add(tok);
    }
  }

  const fileTokens = new Set();
  for (const tok of descriptionTokens) {
    if (CODE_FILE_TOKEN_RE.test(tok)) fileTokens.add(tok);
  }

  return {
    excerpt: compactFindingExcerpt(firstLine),
    severity,
    listNumber,
    tokens,
    descriptionTokens,
    fileTokens,
    ledgerIds,
    leadingFindingId,
    pairingFindingId,
    identityClaims,
    descriptionCells,
  };
}

function sameSubjectToken(a, b) {
  const hasPathA = a.includes('/') || a.includes('\\');
  const hasPathB = b.includes('/') || b.includes('\\');
  const norm = (x) =>
    x
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^(?:\.\/)+/, '')
      .replace(/\/(?:\.\/)+/g, '/');
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  // Only a bare basename (no directory prefix in the original token) may match
  // a spelled-out path (`codec.ts` vs `src/codec.ts` or `./src/codec.ts`). Two
  // tokens that each state a path — including an explicit root path like
  // `./package.json` vs `./packages/cli/package.json` — must match in full.
  if (hasPathA && hasPathB) return false;
  return x.endsWith('/' + y) || y.endsWith('/' + x);
}

function tokenOverlapCount(a, b) {
  let count = 0;
  for (const tok of a) {
    if ([...b].some((other) => sameSubjectToken(tok, other))) count++;
  }
  return count;
}

function specificTokenOverlapCount(a, b) {
  let count = 0;
  for (const tok of a) {
    if (GENERIC_PROJECT_COMMAND_RE.test(tok)) continue;
    if (
      [...b].some(
        (other) =>
          !GENERIC_PROJECT_COMMAND_RE.test(other) &&
          sameSubjectToken(tok, other),
      )
    ) {
      count++;
    }
  }
  return count;
}

function severitiesCompatible(a, b) {
  return (
    a.severity === null || b.severity === null || a.severity === b.severity
  );
}

function findingsExplicitlyConflict(a, b) {
  // Positive-evidence default: two rows that each name technical subjects and
  // share none of them are different findings, even when an id, a prior-item
  // reference or a fix-note commit matches. Recognising "this id is only a
  // historical note" is not required — contradictory descriptions decide it.
  const leftIds = a.ledgerIds ?? new Set();
  const rightIds = b.ledgerIds ?? new Set();
  if (leftIds.size > 0 && rightIds.size > 0) {
    if (leftIds.size !== rightIds.size) return true;
    for (const id of leftIds) if (!rightIds.has(id)) return true;
  }
  const leftFiles = a.fileTokens ?? new Set();
  const rightFiles = b.fileTokens ?? new Set();
  if (
    leftFiles.size > 0 &&
    rightFiles.size > 0 &&
    tokenOverlapCount(leftFiles, rightFiles) === 0
  ) {
    return true;
  }
  const leftDesc = a.descriptionTokens ?? new Set();
  const rightDesc = b.descriptionTokens ?? new Set();
  if (
    leftDesc.size > 0 &&
    rightDesc.size > 0 &&
    tokenOverlapCount(leftDesc, rightDesc) === 0
  ) {
    return true;
  }
  // Even when two rows mention the same file path, if BOTH name non-file
  // technical subjects (e.g. different symbols/functions/flags) and share none
  // of them, they describe two distinct defects on that file — never absorb
  // the fold-only blocker as a translation of the main row.
  const leftNonFile = new Set(
    [...leftDesc].filter((tok) => !CODE_FILE_TOKEN_RE.test(tok)),
  );
  const rightNonFile = new Set(
    [...rightDesc].filter((tok) => !CODE_FILE_TOKEN_RE.test(tok)),
  );
  if (
    leftNonFile.size > 0 &&
    rightNonFile.size > 0 &&
    tokenOverlapCount(leftNonFile, rightNonFile) === 0
  ) {
    return true;
  }
  if (
    a.listNumber !== null &&
    b.listNumber !== null &&
    a.listNumber !== b.listNumber
  ) {
    return true;
  }
  if (
    a.leadingFindingId !== null &&
    b.leadingFindingId !== null &&
    a.leadingFindingId !== b.leadingFindingId
  ) {
    return true;
  }
  for (const source of ['idColumn', 'explicit', 'generic', 'description']) {
    const left = a.identityClaims[source];
    const right = b.identityClaims[source];
    if (!left || !right || left === right) continue;
    // `idColumn` is synthesized as `explicit ?? generic`, so a fold that uses a
    // bare serial `编号` column (1, 2) against an English `Finding ID` column
    // (R1-1, R1-2) is not a disagreement about identity when one side is a bare
    // row ordinal and neither side contradicts an explicit finding ID.
    if (
      source === 'idColumn' &&
      (TABLE_ROW_ORDINAL_RE.test(left) || TABLE_ROW_ORDINAL_RE.test(right)) &&
      ((a.identityClaims.generic &&
        a.identityClaims.generic === b.identityClaims.generic) ||
        (a.descriptionCells !== null &&
          b.descriptionCells !== null &&
          (!a.identityClaims.explicit || !b.identityClaims.explicit)))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function rowsHaveBilingualDescriptionEvidence(a, b) {
  if (a.descriptionCells === null || b.descriptionCells === null) return true;
  if (
    a.leadingFindingId !== null &&
    a.leadingFindingId === b.leadingFindingId
  ) {
    return true;
  }
  const readable = (cells) =>
    cells.some((cell) => {
      const text = String(cell).trim();
      return text.length > 1 && !/^(?:P0|P1|P2|Critical)$/i.test(text);
    });
  return (
    readable(a.descriptionCells) &&
    readable(b.descriptionCells) &&
    [...a.descriptionCells, ...b.descriptionCells].some((cell) =>
      /[\p{Script=Han}]/u.test(String(cell)),
    )
  );
}

function mergeBilingualFindings(mainFindings, translationFindings) {
  if (translationFindings.length === 0) return mainFindings;
  if (mainFindings.length === 0) return translationFindings;

  const matchedMain = new Set();
  const matchedTrans = new Set();

  const nonFileTokenSet = (tokSet) =>
    new Set([...tokSet].filter((tok) => !CODE_FILE_TOKEN_RE.test(tok)));
  const effectivePairingId = (item) => {
    const candidate = item.pairingFindingId ?? item.identityClaims?.idColumn;
    return typeof candidate === 'string' && isPairingToken(candidate)
      ? candidate
      : null;
  };

  // Pass 1: greedy 1-to-1 match by positive identity beyond a bare file path
  // (shared valid finding/ledger ID OR shared non-file technical token), never
  // collapsing distinct defects that happen to mention the same file (R1-5).
  const candidates = [];
  for (let tIdx = 0; tIdx < translationFindings.length; tIdx++) {
    const t = translationFindings[tIdx];
    const tNonFile = nonFileTokenSet(t.tokens);
    const tPairId = effectivePairingId(t);
    for (let mIdx = 0; mIdx < mainFindings.length; mIdx++) {
      const m = mainFindings[mIdx];
      if (!severitiesCompatible(m, t)) continue;
      if (!rowsHaveBilingualDescriptionEvidence(m, t)) continue;
      if (findingsExplicitlyConflict(m, t)) continue;
      const mPairId = effectivePairingId(m);
      const sharesFindingId = mPairId !== null && mPairId === tPairId;
      const mNonFile = nonFileTokenSet(m.tokens);
      const nonFileOverlap = specificTokenOverlapCount(mNonFile, tNonFile);
      const overlap = sharesFindingId
        ? Math.max(1, specificTokenOverlapCount(m.tokens, t.tokens))
        : nonFileOverlap;
      if (overlap > 0) {
        const numBonus =
          m.listNumber !== null && m.listNumber === t.listNumber ? 1 : 0;
        candidates.push({
          mIdx,
          tIdx,
          overlap,
          numBonus,
          dist: Math.abs(mIdx - tIdx),
        });
      }
    }
  }
  candidates.sort(
    (a, b) =>
      b.overlap - a.overlap ||
      b.numBonus - a.numBonus ||
      a.dist - b.dist ||
      a.tIdx - b.tIdx,
  );
  for (const c of candidates) {
    if (matchedMain.has(c.mIdx) || matchedTrans.has(c.tIdx)) continue;
    matchedMain.add(c.mIdx);
    matchedTrans.add(c.tIdx);
  }

  // Pass 2: absorb remaining pure-prose translations ONLY when both lists have
  // identical length (a true N-to-N bilingual mirror) and remaining pairs have
  // no conflicting numbers, IDs, or disjoint technical tokens.
  if (mainFindings.length === translationFindings.length) {
    const remMain = [];
    const remTrans = [];
    for (let i = 0; i < mainFindings.length; i++) {
      if (!matchedMain.has(i)) remMain.push(i);
      if (!matchedTrans.has(i)) remTrans.push(i);
    }
    if (remMain.length === remTrans.length) {
      for (let k = 0; k < remTrans.length; k++) {
        const mIdx = remMain[k];
        const tIdx = remTrans[k];
        const m = mainFindings[mIdx];
        const t = translationFindings[tIdx];
        if (!severitiesCompatible(m, t)) continue;
        if (!rowsHaveBilingualDescriptionEvidence(m, t)) continue;
        if (findingsExplicitlyConflict(m, t)) continue;
        // Positional pairing needs positive identity evidence BEYOND a bare
        // file path — either a shared valid pairing finding ID or a shared
        // non-file technical token (such as a broken command or symbol).
        const mPairId = effectivePairingId(m);
        const tPairId = effectivePairingId(t);
        const sharesFindingId = mPairId !== null && mPairId === tPairId;
        const mNonFile = nonFileTokenSet(m.tokens);
        const tNonFile = nonFileTokenSet(t.tokens);
        const sharesNonFileToken =
          mNonFile.size > 0 &&
          tNonFile.size > 0 &&
          tokenOverlapCount(mNonFile, tNonFile) > 0;
        if (!sharesFindingId && !sharesNonFileToken) {
          continue;
        }
        matchedMain.add(mIdx);
        matchedTrans.add(tIdx);
      }
    }
  }

  const merged = [...mainFindings];
  for (let tIdx = 0; tIdx < translationFindings.length; tIdx++) {
    if (!matchedTrans.has(tIdx)) merged.push(translationFindings[tIdx]);
  }
  return merged;
}

/**
 * Extracts each distinct blocking finding (P0, P1, Critical, Blocker) from a
 * Markdown review/comment body outside fenced code blocks and HTML comments,
 * merging 1-to-1 bilingual translations inside `<details><summary>中文说明</summary>`
 * while preserving any additional or disjoint findings unique to the fold.
 */
export function extractBlockingFindings(body, { verifiedHead = null } = {}) {
  if (typeof body !== 'string' || body.trim() === '') return [];
  const { lines, fenced } = scanMarkdownVisibility(body);
  const {
    mainLines,
    mainFenced,
    translationLines,
    translationFenced,
    translationSectionStates,
    translationFoldIds,
  } = splitTranslationDetailsBlocks(lines, fenced);
  const mainFindings = extractBlockingFindingsFromSection(
    mainLines,
    mainFenced,
    {
      verifiedHead,
    },
  );
  // Each fold is parsed on its own: a heading inside one fold must not decide
  // the section state of the next, which inherits its own enclosing heading.
  const translationFindings = [];
  for (let start = 0; start < translationLines.length; ) {
    const foldId = translationFoldIds[start];
    let end = start;
    while (
      end < translationLines.length &&
      translationFoldIds[end] === foldId
    ) {
      end += 1;
    }
    translationFindings.push(
      ...extractBlockingFindingsFromSection(
        translationLines.slice(start, end),
        translationFenced.slice(start, end),
        {
          verifiedHead,
          inheritedSectionStates: translationSectionStates.slice(start, end),
        },
      ),
    );
    start = end;
  }
  return mergeBilingualFindings(mainFindings, translationFindings).map(
    ({ excerpt }) => ({ excerpt }),
  );
}

export function hasBlockingSeverityTag(body) {
  return extractBlockingFindings(body).length > 0;
}

function isIgnoredTopLevelReviewComment(comment) {
  const author =
    typeof comment?.author === 'string'
      ? comment.author.trim().toLowerCase()
      : '';
  const isAutomation =
    /\[bot\]$/.test(author) ||
    [
      'github-actions',
      'qwen-code-review-bot',
      'qwen-code-dev-bot',
      'qwen-code-ci-bot',
    ].includes(author);
  const body =
    typeof comment?.body === 'string' ? normalizeNewlines(comment.body) : '';
  const rawLines = body.split('\n');
  let cursor = 0;
  let hasVerifyHeader = false;
  while (cursor < rawLines.length) {
    const trimmed = rawLines[cursor].trim();
    if (trimmed === '') {
      cursor++;
      continue;
    }
    if (LEADING_HTML_COMMENT_LINE_RE.test(trimmed)) {
      if (IGNORED_BOT_COMMENT_HEADER.test(trimmed)) {
        if (isAutomation) return true;
        break;
      }
      if (VERIFY_REPORT_HEADER_RE.test(trimmed) && isAutomation) {
        hasVerifyHeader = true;
      }
      cursor++;
      continue;
    }
    break;
  }
  const nonEmptyLines = rawLines
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (nonEmptyLines.length === 0) return true;
  const remainder = rawLines.slice(cursor).join('\n').trimStart();
  const lastLine = nonEmptyLines[nonEmptyLines.length - 1] ?? '';
  const isVerifyReport =
    FOOTER.test(lastLine) ||
    (CI_VERIFY_FOOTER.test(lastLine) && isAutomation) ||
    hasVerifyHeader;
  // Exempt ONLY clean merge-ready / passed-without-findings /verify-pr reports.
  // Inspect visible non-fenced, non-quoted lines across the FULL body (no
  // 2000-char cap): fenced/blockquoted headers, emoji/later non-clean verdicts,
  // blocking table rows, or open blocking defect lines outside Previous
  // findings refuse the exemption.
  if (isVerifyReport) {
    const { lines: visLines, fenced: visFenced } =
      scanMarkdownVisibility(remainder);
    const { states: prevStates } = historySectionStates(visLines, visFenced);
    const tableMask = computeGfmTableLineMask(visLines, visFenced);
    const nonQuotedVisible = [];
    const firstParagraphLines = [];
    let startedParagraph = false;
    for (let idx = 0; idx < visLines.length; idx++) {
      if (visFenced[idx]) {
        if (startedParagraph) break;
        continue;
      }
      const ln = visLines[idx];
      if (ln.trim() === '') {
        if (startedParagraph) break;
        continue;
      }
      startedParagraph = true;
      if (!/^\s*>/.test(ln)) {
        firstParagraphLines.push(stripInlineCodeSpans(ln));
      }
    }
    for (let idx = 0; idx < visLines.length; idx++) {
      if (visFenced[idx]) continue;
      const ln = visLines[idx];
      nonQuotedVisible.push({
        idx,
        line: ln,
        stripped: normalizeFullwidthSeverity(stripInlineCodeSpans(ln)),
        inPrevious: prevStates[idx],
        inTable: tableMask[idx],
      });
    }
    const headlineNonQuoted = firstParagraphLines.join('\n');
    const cleanMergeReadyHeadline =
      /(?:^|[^\w])(?:\*\*|__)?Verdict(?:\*\*|__)?\s*[:：](?:\*\*|__)?\s*(?:\*\*|__)?(?:✅\s*)?merge-ready(?:\*\*|__)?(?=$|[^\w-])/iu.test(
        headlineNonQuoted,
      );
    const cleanCiPassedHeadline =
      /\*\*Sandboxed verification:\s*✅\s*passed\b/i.test(headlineNonQuoted) &&
      !/passed with findings/i.test(headlineNonQuoted);
    if (cleanMergeReadyHeadline || cleanCiPassedHeadline) {
      const hasNonCleanVerdict = nonQuotedVisible.some(({ stripped }) =>
        /(?:^|[^\w])(?:\*\*|__)?Verdict(?:\*\*|__)?\s*[:：](?:\*\*|__)?\s*(?:\*\*|__)?(?:[^\w\s]\s*)*(?:findings|blocked|inconclusive)(?:\*\*|__)?(?=$|[^\w-])/iu.test(
          stripped,
        ),
      );
      // Require a grammatical predicate (`is fixed`, `verified not reproduced`,
      // `: resolved`) rather than an attributive adjective before a noun (`The
      // resolved configuration leaks memory`, `The fixed buffer overflows`).
      // Never short-circuit a line that carries >= 2 unexempted severity tags
      // or a contrastive/compound clause introducing another defect (`R1-1 was
      // fixed, but R2-1 leaks tokens`, `verified fixed, and [P0] auth bypass`).
      const hasCompoundFollowupClause = (stripped) =>
        findUnexemptedBlockingSeverityMatches(stripped, { limit: 2 }).length >=
          2 ||
        /(?:[;；]|(?:(?<![A-Za-z]\.[A-Za-z])\.\s+|。)\S|(?:[,，]\s*|\s+)(?:(?:but|however|while|yet)\b|但|但是|不过|然而)|[,，]\s*and\s+(?:(?:also|still|now)\s+)?(?:(?:\[|【)?(?:P0|P1|Critical|Blocker)|R\d+-|F\d+))/i.test(
          stripped,
        );
      const isResolvedOutcomeLine = (stripped) =>
        !hasCompoundFollowupClause(stripped) &&
        /(?:(?:^|[\s,(:：—–-])(?:(?:is|was|were|are|already|been|verified|confirmed|marked)\s+)+(?:not[- ]reproduced|fixed|resolved|addressed|superseded)\b|(?:[:：—–-]\s*)(?:verified\s+)?(?:not[- ]reproduced|fixed|resolved|addressed|superseded)\b|未复现|已修复|已解决)/i.test(
          stripped,
        ) &&
        !ACTIVE_DEFECT_RE.test(stripped);
      // Benign historical back-references in clean verify reports (`Checked
      // [P1] earlier.`, `Quotes old [P1] finding for context.`).
      const isBenignBackReferenceLine = (stripped) =>
        !hasCompoundFollowupClause(stripped) &&
        /^\s*(?:Checked|Quotes?|Quoted|Referencing|See)\s+(?:old|prior|previous|earlier)?\s*(?:\[|【)?(?:P0(?:\s*\/\s*P1)?|P1|Critical|Blocker)(?:\]|】)?/i.test(
          stripped,
        ) &&
        !ACTIVE_DEFECT_RE.test(stripped);
      const hasBlockingProseDefect = nonQuotedVisible.some(
        ({ idx, line: ln, stripped, inPrevious, inTable }) => {
          if (inPrevious || inTable || isZeroOrNoneBlockingLine(ln)) {
            return false;
          }
          // A blocking section heading (`### Blocking issues`, `### 阻塞问题`)
          // followed by non-empty real items refuses the clean-report exemption.
          if (BLOCKING_SECTION_HEADING_RE.test(stripped)) {
            let nextIdx = idx + 1;
            while (
              nextIdx < visLines.length &&
              !visFenced[nextIdx] &&
              isBlankOrQuoteBlank(visLines[nextIdx])
            ) {
              nextIdx++;
            }
            if (
              nextIdx < visLines.length &&
              !visFenced[nextIdx] &&
              !/^\s*>/.test(visLines[nextIdx]) &&
              !/^\s*#{1,6}\s+/.test(visLines[nextIdx]) &&
              !NONE_ONLY_LINE_RE.test(visLines[nextIdx]) &&
              !EMPTY_BLOCKING_PARAGRAPH_RE.test(visLines[nextIdx]) &&
              !FOOTER.test(visLines[nextIdx].trim()) &&
              !CI_VERIFY_FOOTER.test(visLines[nextIdx].trim())
            ) {
              return true;
            }
            return false;
          }
          if (
            isResolvedOutcomeLine(stripped) ||
            isBenignBackReferenceLine(stripped)
          ) {
            return false;
          }
          const norm = normalizeFullwidthSeverity(ln);
          return (
            LEADING_BACKTICK_BRACKET_TAG_RE.test(norm) ||
            LEADING_FORMATTED_BLOCKING_TAG_RE.test(norm) ||
            LIST_P0_P1_TAG_RE.test(norm) ||
            LEADING_BRACKET_BLOCKING_TAG_RE.test(stripped) ||
            SEVERITY_KV_BLOCKING_TAG_RE.test(stripped) ||
            LEADING_SEVERITY_KV_NO_COLON_RE.test(stripped) ||
            LINE_LEADING_BLOCKING_TAG_RE.test(norm) ||
            findUnexemptedBlockingSeverityMatches(stripped, { limit: 1 })
              .length > 0
          );
        },
      );
      // Also detect active blocking table rows (including blockquoted GFM
      // tables AND carried-forward open blockers under Previous findings;
      // resolved disposition rows like `fixed`/`not reproduced` still yield 0).
      let hasBlockingTableDefect = false;
      for (let idx = 0; idx < visLines.length; idx++) {
        if (!tableMask[idx] || visFenced[idx]) continue;
        let end = idx;
        while (end + 1 < visLines.length && tableMask[end + 1]) end++;
        const tableChunk = visLines
          .slice(idx, end + 1)
          .map((l) => l.replace(/^\s*(?:>\s*)+/, ''))
          .join('\n');
        if (extractBlockingFindings(tableChunk).length > 0) {
          hasBlockingTableDefect = true;
          break;
        }
        idx = end;
      }
      if (
        !hasNonCleanVerdict &&
        !hasBlockingProseDefect &&
        !hasBlockingTableDefect
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts blocking inline threads (all comments, including resolved maintainer
 * blockers so resolving without verification cannot bypass the gate), blocking
 * standing change requests, formal review bodies (COMMENTED/APPROVED/etc.), and
 * maintainer top-level blocking comments from a parsed review-threads.json
 * snapshot. Fails closed on malformed payloads, missing association/issueComments
 * fields, or cross-PR URLs, and reports GraphQL window truncations.
 */
export function extractBlockingReviewItems(
  reviewData,
  { coordinates = null, verifiedHead = null } = {},
) {
  const errors = [];
  const items = [];
  const hardTruncations = [];
  const windowTruncations = [];
  const knownUrls = new Set();
  if (!isPlainObject(reviewData)) {
    return {
      errors: ['--review-threads snapshot must be a JSON object'],
      items,
      hardTruncations,
      windowTruncations,
      knownUrls: [],
    };
  }
  if (!Array.isArray(reviewData.threads)) {
    errors.push('--review-threads snapshot threads must be an array');
  }
  if (!Array.isArray(reviewData.changeRequests)) {
    errors.push('--review-threads snapshot changeRequests must be an array');
  }
  if (!Array.isArray(reviewData.issueComments)) {
    errors.push('--review-threads snapshot issueComments must be an array');
  }
  if (
    reviewData.reviewBodies !== undefined &&
    !Array.isArray(reviewData.reviewBodies)
  ) {
    errors.push('--review-threads snapshot reviewBodies must be an array');
  }
  if (errors.length > 0) {
    return {
      errors,
      items,
      hardTruncations,
      windowTruncations,
      knownUrls: [],
    };
  }

  if (
    typeof reviewData.issueCommentCount === 'number' &&
    reviewData.issueCommentCount > GRAPHQL_WINDOW_LIMIT
  ) {
    const msg = `issueComments truncated (${reviewData.issueCommentCount} total, GraphQL window holds latest ${GRAPHQL_WINDOW_LIMIT})`;
    windowTruncations.push({ kind: 'issueComments', message: msg });
  }
  if (
    typeof reviewData.reviewCount === 'number' &&
    reviewData.reviewCount > GRAPHQL_WINDOW_LIMIT
  ) {
    const bodyCount = Array.isArray(reviewData.reviewBodies)
      ? reviewData.reviewBodies.length
      : 0;
    const msg = `reviews truncated (${reviewData.reviewCount} total, GraphQL window holds latest ${GRAPHQL_WINDOW_LIMIT})`;
    // Only hard-refuse when maintainer review bodies themselves fill the
    // 100-item GraphQL window; excess empty/bot reviews above 100 are disclosed
    // as a warning rather than permanently deadlocking merge-ready.
    if (bodyCount >= GRAPHQL_WINDOW_LIMIT) {
      hardTruncations.push(msg);
    } else {
      windowTruncations.push({ kind: 'reviews', message: msg });
    }
  }

  const seenKeys = new Set();
  const pushFindings = (kind, url, author, body, { resolved = false } = {}) => {
    const findings = extractBlockingFindings(body, { verifiedHead });
    if (findings.length === 0) return false;
    for (let idx = 0; idx < findings.length; idx++) {
      const finding = idx + 1;
      const key = `${url}#finding-${finding}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push({
        kind,
        url,
        finding,
        findingCount: findings.length,
        author: typeof author === 'string' ? author : null,
        resolved,
        excerpt: findings[idx].excerpt,
      });
    }
    return true;
  };

  const requireAssociation = (entry, label) => {
    if (
      typeof entry.association !== 'string' ||
      entry.association.trim() === ''
    ) {
      errors.push(
        `--review-threads ${label} entry is missing required association string`,
      );
      return false;
    }
    return true;
  };
  const requireBody = (entry, label) => {
    if (typeof entry.body !== 'string') {
      errors.push(
        `--review-threads ${label} entry is missing required body string`,
      );
      return false;
    }
    return true;
  };

  const standingChangeRequestUrls = new Set();
  for (const request of reviewData.changeRequests) {
    if (!isPlainObject(request)) {
      errors.push(
        '--review-threads snapshot changeRequests entries must be objects',
      );
      continue;
    }
    const mismatch = coordinatesMismatch(request.url, coordinates);
    if (mismatch) errors.push(mismatch);
    const requestUrl =
      typeof request.url === 'string' ? request.url.trim() : '';
    if (requestUrl !== '') {
      standingChangeRequestUrls.add(requestUrl);
      knownUrls.add(requestUrl);
    }
    if (!requireAssociation(request, 'changeRequests')) continue;
    if (!requireBody(request, 'changeRequests')) continue;
    // Standing CHANGES_REQUESTED reviews are never exempted as top-level bot or
    // clean-verify comments — quoting an old report inside a change request
    // must not silence its blocking findings.
    if (
      MAINTAINER_ASSOCIATIONS.has(request.association) &&
      extractBlockingFindings(request.body, { verifiedHead }).length > 0
    ) {
      if (requestUrl === '') {
        errors.push(
          '--review-threads contains a blocking change request with no url',
        );
      } else {
        pushFindings(
          'change-request',
          requestUrl,
          request.author,
          request.body,
        );
      }
    }
  }

  for (const review of reviewData.reviewBodies ?? []) {
    if (!isPlainObject(review)) {
      errors.push(
        '--review-threads snapshot reviewBodies entries must be objects',
      );
      continue;
    }
    const mismatch = coordinatesMismatch(review.url, coordinates);
    if (mismatch) errors.push(mismatch);
    const reviewUrl = typeof review.url === 'string' ? review.url.trim() : '';
    if (reviewUrl !== '') knownUrls.add(reviewUrl);
    if (!requireAssociation(review, 'reviewBodies')) continue;
    if (!requireBody(review, 'reviewBodies')) continue;
    if (!MAINTAINER_ASSOCIATIONS.has(review.association)) continue;
    // A DISMISSED review is withdrawn by its author: keeping it as an open
    // blocking item would force the round to certify a finding the maintainer
    // took back. The body stays in the snapshot as context only.
    if (
      typeof review.state === 'string' &&
      review.state.trim().toUpperCase() === 'DISMISSED'
    ) {
      continue;
    }
    if (isIgnoredTopLevelReviewComment(review)) continue;
    if (extractBlockingFindings(review.body, { verifiedHead }).length === 0)
      continue;
    if (reviewUrl === '') {
      errors.push(
        '--review-threads contains a blocking review body with no url',
      );
      continue;
    }
    pushFindings('review-body', reviewUrl, review.author, review.body);
  }

  for (const thread of reviewData.threads) {
    if (!isPlainObject(thread) || !Array.isArray(thread.comments)) {
      errors.push(
        '--review-threads snapshot threads entries must be objects with comments arrays',
      );
      continue;
    }
    if (
      typeof thread.commentCount === 'number' &&
      thread.commentCount > thread.comments.length
    ) {
      const firstUrl =
        isPlainObject(thread.comments[0]) &&
        typeof thread.comments[0].url === 'string'
          ? thread.comments[0].url
          : (thread.path ?? 'unknown thread');
      const msg = `review thread ${firstUrl} truncated (${thread.comments.length} of ${thread.commentCount} comments fetched)`;
      hardTruncations.push(msg);
    }
    // R8-2: structural reopen — a resolved thread with ANY later maintainer
    // reply stays OPEN (`resolved: false`). Only a reply-free resolved thread
    // (with no standing CHANGES_REQUESTED review) keeps `resolved: true` and
    // may use `no-defect-claimed`.
    const hasLaterMaintainerReply = (idx) => {
      for (let later = idx + 1; later < thread.comments.length; later++) {
        const reply = thread.comments[later];
        if (
          isPlainObject(reply) &&
          MAINTAINER_ASSOCIATIONS.has(reply.association)
        ) {
          return true;
        }
      }
      return false;
    };
    for (
      let commentIdx = 0;
      commentIdx < thread.comments.length;
      commentIdx++
    ) {
      const comment = thread.comments[commentIdx];
      if (!isPlainObject(comment)) {
        errors.push(
          '--review-threads snapshot thread comments must be objects',
        );
        continue;
      }
      const mismatch = coordinatesMismatch(comment.url, coordinates);
      if (mismatch) errors.push(mismatch);
      const reviewMismatch = coordinatesMismatch(comment.review, coordinates);
      if (reviewMismatch) errors.push(reviewMismatch);
      const commentUrl =
        typeof comment.url === 'string' ? comment.url.trim() : '';
      if (commentUrl !== '') knownUrls.add(commentUrl);
      const commentReviewUrl =
        typeof comment.review === 'string' ? comment.review.trim() : '';
      if (commentReviewUrl !== '') knownUrls.add(commentReviewUrl);
      if (!requireAssociation(comment, 'thread comment')) continue;
      if (!requireBody(comment, 'thread comment')) continue;
      if (!MAINTAINER_ASSOCIATIONS.has(comment.association)) continue;
      if (extractBlockingFindings(comment.body, { verifiedHead }).length === 0)
        continue;
      if (commentUrl === '') {
        errors.push(
          '--review-threads contains a blocking thread comment with no url',
        );
        continue;
      }
      const commentReview =
        typeof comment.review === 'string' ? comment.review.trim() : '';
      // R8-2: A blocking maintainer comment after the thread's opening comment
      // (`commentIdx > 0`) or an opening blocker followed by ANY later
      // maintainer reply stays OPEN regardless of `thread.resolved`, so only
      // fresh `not-reproduced` evidence + published citations can discharge it.
      const resolvedWithoutStandingCr =
        commentIdx === 0 &&
        thread.resolved === true &&
        !hasLaterMaintainerReply(commentIdx) &&
        (commentReview === '' || !standingChangeRequestUrls.has(commentReview));
      pushFindings('thread', commentUrl, comment.author, comment.body, {
        resolved: resolvedWithoutStandingCr,
      });
    }
  }

  for (const comment of reviewData.issueComments) {
    if (!isPlainObject(comment)) {
      errors.push(
        '--review-threads snapshot issueComments entries must be objects',
      );
      continue;
    }
    const mismatch = coordinatesMismatch(comment.url, coordinates);
    if (mismatch) errors.push(mismatch);
    const commentUrl =
      typeof comment.url === 'string' ? comment.url.trim() : '';
    if (commentUrl !== '') knownUrls.add(commentUrl);
    if (!requireAssociation(comment, 'issueComments')) continue;
    if (!requireBody(comment, 'issueComments')) continue;
    if (!MAINTAINER_ASSOCIATIONS.has(comment.association)) continue;
    if (isIgnoredTopLevelReviewComment(comment)) continue;
    if (extractBlockingFindings(comment.body, { verifiedHead }).length === 0)
      continue;
    if (commentUrl === '') {
      errors.push(
        '--review-threads contains a blocking issue comment with no url',
      );
      continue;
    }
    pushFindings('issue-comment', commentUrl, comment.author, comment.body);
  }

  return {
    errors,
    items,
    hardTruncations,
    windowTruncations,
    knownUrls: [...knownUrls],
  };
}

export function checkReviewThreads(
  reviewThreadsText,
  { coordinates = null, verifiedHead = null } = {},
) {
  let parsed;
  try {
    parsed = JSON.parse(reviewThreadsText);
  } catch {
    return {
      errors: ['--review-threads is not valid JSON'],
      items: [],
      hardTruncations: [],
      windowTruncations: [],
      knownUrls: [],
    };
  }
  return extractBlockingReviewItems(parsed, { coordinates, verifiedHead });
}

function reviewUrlTokens(url) {
  const hashIndex = url.indexOf('#');
  const fragment = hashIndex === -1 ? '' : url.slice(hashIndex + 1);
  const digitMatch = /(\d{6,})$/.exec(fragment);
  return {
    url,
    fragment,
    digits: digitMatch ? digitMatch[1] : null,
  };
}

function buildKnownReviewIdSet(knownUrls) {
  const ids = new Set();
  for (const url of knownUrls ?? []) {
    if (typeof url !== 'string') continue;
    const { digits } = reviewUrlTokens(url);
    if (digits) ids.add(digits);
  }
  return ids;
}

function hasTokenWithDigitBoundary(text, token) {
  if (!token) return false;
  let idx = text.indexOf(token);
  while (idx !== -1) {
    const after = text[idx + token.length];
    if (!after || after < '0' || after > '9') return true;
    idx = text.indexOf(token, idx + 1);
  }
  return false;
}

function textMentionsReviewTokens(text, tokens) {
  if (hasTokenWithDigitBoundary(text, tokens.url)) return true;
  if (tokens.fragment && hasTokenWithDigitBoundary(text, tokens.fragment))
    return true;
  if (tokens.digits) {
    return new RegExp(`(?<![0-9])${tokens.digits}(?![0-9])`).test(text);
  }
  return false;
}

function lineMentionsOtherReviewAnchor(line, ownTokens, knownReviewIds = null) {
  const matches = line.match(REVIEW_ANCHOR_TOKEN_RE);
  if (
    matches &&
    matches.some((token) => {
      if (token === ownTokens.fragment) return false;
      const num = /(\d{6,})$/.exec(token)?.[1] ?? null;
      return !ownTokens.digits || num !== ownTokens.digits;
    })
  ) {
    return true;
  }
  // Match bare numeric IDs ONLY against known review IDs from the snapshot (or
  // 10-digit GitHub comment IDs when called standalone with no snapshot), so
  // ordinary dates like `20251129` are never mistaken for foreign anchors.
  if (ownTokens.digits) {
    const idMatches = line.match(
      /(?<![0-9A-Za-z_#/.:-])#?\d{6,}(?![0-9A-Za-z_])/g,
    );
    if (idMatches) {
      for (const raw of idMatches) {
        const num = raw.replace(/^#/, '');
        if (num === ownTokens.digits) continue;
        if (knownReviewIds && knownReviewIds.size > 0) {
          if (knownReviewIds.has(num)) return true;
        } else if (num.length >= 9) {
          return true;
        }
      }
    }
  }
  return false;
}

function parseFindingNumberSpec(spec, intervals) {
  const parts = spec.split(
    /(?:[,、，]\s*(?:and\b|和|与|及|&)|[,、，&+]|\band\b|和|与|及)/i,
  );
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    const rangeMatch =
      /^(?:第\s*|#)?(\d+)\s*[-–—~～]\s*(?:第\s*|#)?(\d+)$/.exec(part);
    if (rangeMatch) {
      const lo = Number(rangeMatch[1]);
      const hi = Number(rangeMatch[2]);
      if (
        Number.isSafeInteger(lo) &&
        Number.isSafeInteger(hi) &&
        lo >= 1 &&
        hi >= lo &&
        hi - lo <= 50
      ) {
        intervals.push([lo, hi]);
      }
      continue;
    }
    const singleMatch = /^(?:第\s*|#)?(\d+)$/.exec(part);
    if (singleMatch) {
      const n = Number(singleMatch[1]);
      if (Number.isSafeInteger(n) && n >= 1) {
        intervals.push([n, n]);
      }
    }
  }
}

function extractReferencedFindingIntervals(text) {
  const intervals = [];
  const patterns = [
    /#finding-(\d+)\b/gi,
    /\b(?:findings?|items?|points?|issues?)\s*#?(\d+(?:\s*(?:[-–—~～]\s*#?\d+|(?:,\s*(?:and\b|&)|[,、&+]|\band\b)\s*#?\d+))*)/gi,
    /第\s*(\d+(?:\s*(?:[-–—~～]\s*第?\s*\d+|(?:[,、，]\s*(?:和|与|及|&)|[,、，&+]|和|与|及)\s*第?\s*\d+))*)\s*(?:项|条|个|点|处|问|题)/g,
    /(?:发现|问题|阻塞项|缺陷)\s*#?(\d+(?:\s*(?:[-–—~～]\s*#?\d+|(?:[,、，]\s*(?:和|与|及|&)|[,、，&+]|和|与|及)\s*#?\d+))*)/g,
    /\(\s*#(\d+(?:\s*(?:[-–—~～]\s*#?\d+|(?:[,、，]\s*(?:and\b|和|与|及|&)|[,、，&+]|\band\b|和|与|及)\s*#?\d+))*)\s*\)/gi,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      parseFindingNumberSpec(m[1], intervals);
    }
  }
  return intervals;
}

function splitTopLevelCommas(text) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '（' || ch === '[') {
      depth++;
      current += ch;
    } else if (ch === ')' || ch === '）' || ch === ']') {
      if (depth > 0) depth--;
      current += ch;
    } else if ((ch === ',' || ch === '，') && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

// Match Markdown links `[label](review-url)` as ONE atomic span so finding
// numbers inside a link label (`[finding 2](urlB)`) bind strictly to that link's
// target URL rather than leaking to a preceding comment anchor. Recognise every
// GitHub review anchor spelling (`#issuecomment-`, `#discussion_r`,
// `#pullrequestreview-`, `/files#r`, `/changes#r`, `/commits/<sha>#r`, optional
// query strings, and standalone 6+-digit `#r<id>`).
const GITHUB_PR_ANCHOR_URL_SOURCE = String.raw`https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:\/(?:files|changes|commits\/[0-9a-f]{7,40}))?(?:\?[^)#\s]*)?#(?:issuecomment-|discussion_r|pullrequestreview-|r)\d+`;
const STRUCTURAL_REVIEW_ANCHOR_SOURCE = String.raw`\[[^\]]*\]\(${GITHUB_PR_ANCHOR_URL_SOURCE}\)|${GITHUB_PR_ANCHOR_URL_SOURCE}|(?:issuecomment-|discussion_r|pullrequestreview-)\d+|(?<![\w/])#r\d{6,}(?!\d)`;

function findReviewAnchorSpans(text, ownTokens, knownReviewIds = null) {
  const spans = [];
  const structuralRe = new RegExp(STRUCTURAL_REVIEW_ANCHOR_SOURCE, 'g');
  for (const m of text.matchAll(structuralRe)) {
    const raw = m[0];
    spans.push({
      start: m.index,
      end: m.index + raw.length,
      isOwn: textMentionsReviewTokens(raw, ownTokens),
    });
  }
  // Add bare numeric review IDs outside structural spans ONLY when they match
  // ownTokens.digits, a known snapshot review ID, or a 9+-digit GitHub ID.
  const bareIdRe = /(?<![0-9A-Za-z_#/.:-])#?\d{6,}(?![0-9A-Za-z_])/g;
  for (const m of text.matchAll(bareIdRe)) {
    const start = m.index;
    const end = start + m[0].length;
    if (spans.some((s) => start >= s.start && end <= s.end)) continue;
    const num = m[0].replace(/^#/, '');
    const isOwn = ownTokens.digits !== null && num === ownTokens.digits;
    const isKnownOther =
      !isOwn &&
      (knownReviewIds && knownReviewIds.size > 0
        ? knownReviewIds.has(num)
        : num.length >= 9);
    if (isOwn || isKnownOther) {
      spans.push({ start, end, isOwn });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

function hasAnyReviewAnchor(text, ownTokens, knownReviewIds = null) {
  return findReviewAnchorSpans(text, ownTokens, knownReviewIds).length > 0;
}

// `\b` cannot hold after a CJK character, so the CJK alternatives must not carry
// it: `第 2、3 项` (space after 第) has to attach forward exactly like `第2、3项`.
const STARTS_NEW_FINDING_PHRASE_RE =
  /^\s*(?:and\s+|&\s*|和\s*|与\s*|及\s*)?(?:\b(?:findings?|items?|points?|issues?)\b|(?:第|发现|问题|阻塞项|缺陷))/i;
// A findings phrase bound to the FOLLOWING anchor by `of` / `见` belongs to that
// anchor, not to the one before it.
const FINDINGS_PHRASE_BOUND_FORWARD_RE = new RegExp(
  String.raw`(?:\b(?:and|&)\s+)?(?:\b(?:findings?|items?|points?|issues?)\b|(?:第|发现|问题|阻塞项|缺陷))[^]*?(?:\bof\b|见|見|参见|參見|另见|另見|参見|另請參見)[^]*?$`,
  'i',
);

function splitTopLevelCommasPreservingAnchors(
  text,
  ownTokens,
  knownReviewIds = null,
) {
  const rawParts = splitTopLevelCommas(text);
  const partHasAnchor = rawParts.map((part) =>
    hasAnyReviewAnchor(part, ownTokens, knownReviewIds),
  );
  const grouped = [];
  let pendingPrefix = '';
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i];
    if (!partHasAnchor[i]) {
      const hasAnchorAhead = partHasAnchor.slice(i + 1).some(Boolean);
      // If a non-anchor comma part begins a fresh findings-first clause (for
      // example `, and findings 1, 2, and 3 of [review B](B)`), attach it
      // forward to the upcoming anchor rather than backward to the prior one.
      if (
        grouped.length === 0 ||
        pendingPrefix !== '' ||
        (hasAnchorAhead && STARTS_NEW_FINDING_PHRASE_RE.test(part))
      ) {
        pendingPrefix = pendingPrefix ? `${pendingPrefix},${part}` : part;
      } else {
        grouped[grouped.length - 1] = `${grouped[grouped.length - 1]},${part}`;
      }
    } else {
      const combined = pendingPrefix ? `${pendingPrefix},${part}` : part;
      pendingPrefix = '';
      grouped.push(combined);
    }
  }
  if (pendingPrefix) {
    if (grouped.length > 0) {
      grouped[grouped.length - 1] =
        `${grouped[grouped.length - 1]},${pendingPrefix}`;
    } else {
      grouped.push(pendingPrefix);
    }
  }
  return grouped;
}

const CLAUSE_PREDICATE_LOOKAHEAD_SOURCE = String.raw`(?=(?:(?:we|this\s+(?:report|round)|the\s+(?:report|round)|it)\s+)?(?:(?:did|does|do|will|can)\s+not|didn['\u2019]t|doesn['\u2019]t|don['\u2019]t|won['\u2019]t|can['\u2019]t|cannot|never|without\s+(?:verifying|checking|testing|covering|addressing|restating|citing|mentioning|referencing|including)|not\s+(?:restate|cite|mention|reference|cover|address|verify|check|test|include|verified|checked|tested|covered|addressed)|verified|checked|tested|covered|addressed|confirmed|reproduced|mentioned|noted|acknowledged|referenced|listed|cited|flagged|deferred|postponed|punted|held\s+off|regarding|omits?|omitted|omitting|skips?|skipped|skipping|ignores?|ignored|ignoring|excludes?|excluded|leaves?\s+out|left\s+out|unverified)\b)`;
const COORDINATED_VERB_CONJUNCTION_RE = new RegExp(
  String.raw`(?:\s+(?:and|but|however|while|whereas|yet)\s+|\s*(?:—|–)\s*|\s+\/\s+|\s+(?=without\s+(?:verifying|checking|testing|covering|addressing|restating|citing|mentioning|referencing|including)\b))${CLAUSE_PREDICATE_LOOKAHEAD_SOURCE}|(?:\s*[,，]\s*|\s*)(?:但|但是|不过|然而|而|并且|且)(?=(?:本轮|本报告|报告|我们)?(?:未|没有|并未|不|跳过|忽略|略过|已验证|已核验|确认))`,
  'i',
);
const INTERVENING_PREDICATE_RE =
  /\b(?:(?:did|does|do|will|can)\s+not|didn['\u2019]t|doesn['\u2019]t|don['\u2019]t|won['\u2019]t|can['\u2019]t|cannot|never|without\s+(?:verifying|checking|testing|covering|addressing|restating|citing|mentioning|referencing|including)|not\s+(?:restate|cite|mention|reference|cover|address|verify|check|test|include|verified|checked|tested|covered|addressed)|verified|checked|tested|covered|addressed|confirmed|reproduced|mentioned|noted|acknowledged|referenced|listed|cited|flagged|deferred|postponed|punted|held\s+off|regarding|omits?|omitted|omitting|skips?|skipped|skipping|ignores?|ignored|ignoring|excludes?|excluded|leaves?\s+out|left\s+out|unverified)\b|(?:未|没有|并未|跳过|忽略|已验证|已核验|确认)/i;

function splitParenthesizedAnchorClauses(segment, ownTokens, knownReviewIds) {
  // Split parenthesized sub-clauses that contain BOTH a review anchor and an
  // independent verb/negation (`Verified A and B (did not verify C)`) so the
  // parenthesized predicate stays attached to its own anchor instead of being
  // dropped or leaking to outer anchors.
  const parts = [];
  let last = 0;
  for (const m of segment.matchAll(/\(([^()]*)\)|（([^（）]*)）/g)) {
    const inner = m[1] ?? m[2] ?? '';
    if (
      hasAnyReviewAnchor(inner, ownTokens, knownReviewIds) &&
      INTERVENING_PREDICATE_RE.test(inner)
    ) {
      if (m.index > last) parts.push(segment.slice(last, m.index));
      parts.push(inner);
      last = m.index + m[0].length;
    }
  }
  if (last === 0) return [segment];
  if (last < segment.length) parts.push(segment.slice(last));
  return parts;
}

function sliceByAnchorSpans(segment, ownTokens, knownReviewIds = null) {
  const spans = findReviewAnchorSpans(segment, ownTokens, knownReviewIds);
  const ownIndices = spans
    .map((span, idx) => (span.isOwn ? idx : -1))
    .filter((idx) => idx !== -1);
  if (ownIndices.length === 0) return segment;
  const firstSpan = spans[0];
  const leadPredicate = segment.slice(0, firstSpan.start);
  const findingsPrecedeAnchors =
    extractReferencedFindingIntervals(leadPredicate).length > 0;
  const kept = [];
  for (const idx of ownIndices) {
    const own = spans[idx];
    // Walk outward past consecutive own spans to find the nearest foreign span.
    let prevOtherIdx = idx - 1;
    while (prevOtherIdx >= 0 && spans[prevOtherIdx].isOwn) prevOtherIdx--;
    let nextOtherIdx = idx + 1;
    while (nextOtherIdx < spans.length && spans[nextOtherIdx].isOwn) {
      nextOtherIdx++;
    }
    const prevOtherEnd = prevOtherIdx >= 0 ? spans[prevOtherIdx].end : 0;
    const nextOtherStart =
      nextOtherIdx < spans.length ? spans[nextOtherIdx].start : segment.length;
    const betweenPrev = segment.slice(prevOtherEnd, own.start);
    // Direction is decided per anchor, not once for the whole segment: a phrase
    // ending in `of`/`见` right before THIS anchor binds to it, even when an
    // earlier anchor opened the sentence (`See [A](A) and findings 1 and 2 of [B](B)`).
    const boundBackward = FINDINGS_PHRASE_BOUND_FORWARD_RE.test(betweenPrev);
    if (findingsPrecedeAnchors || boundBackward) {
      kept.push(segment.slice(prevOtherEnd, own.end));
    } else {
      let forward = segment.slice(own.start, nextOtherStart);
      // `See [A](A) and findings 1 and 2 of [B](B)`: the phrase ends with `of`
      // leading into the next anchor, so it is B's inventory, not A's. Cut the
      // forward slice at the earliest such bound phrase.
      if (nextOtherIdx < spans.length) {
        const phraseRe =
          /(?:\b(?:findings?|items?|points?|issues?)\b|(?:第|发现|问题|阻塞项|缺陷))/gi;
        let cut = -1;
        for (const pm of forward.matchAll(phraseRe)) {
          if (FINDINGS_PHRASE_BOUND_FORWARD_RE.test(forward.slice(pm.index))) {
            cut = pm.index;
            break;
          }
        }
        if (cut > 0) forward = forward.slice(0, cut);
      }
      // Only carry the tail of `betweenPrev` AFTER its last clause separator
      // (`and`, `but`, `—`, `;`, `/` not joining negated verbs, or `(` only
      // when its parenthesized content carries its own predicate) so a
      // completed clause owned by the previous anchor (`<B> findings 1 and 2
      // were verified and <A> ...`) never leaks B's finding numbers onto A,
      // while `did not verify (B)` and `did not check / verify B` keep their
      // negation intact.
      if (
        prevOtherIdx >= 0 &&
        (INTERVENING_PREDICATE_RE.test(betweenPrev) ||
          /\b(?:not|no|never|except|excluding|without|unable|failed)\b|未|没有|并未|无法|未能|除了/i.test(
            betweenPrev,
          ))
      ) {
        let localBetween = betweenPrev;
        const sepRe =
          /(?:\b(?:and|but|however|while|whereas|yet)\b|[—–;；]|\/|\(|（)/gi;
        const seps = [...betweenPrev.matchAll(sepRe)];
        for (let si = seps.length - 1; si >= 0; si--) {
          const sep = seps[si];
          const head = betweenPrev.slice(0, sep.index);
          const tail = betweenPrev.slice(sep.index + sep[0].length);
          const tok = sep[0];
          const tailHasNegation =
            /\b(?:not|no|never|except|excluding|without|unable|failed)\b|未|没有|并未|无法|未能|除了/i.test(
              tail,
            );
          if (tok === '(' || tok === '（') {
            if (INTERVENING_PREDICATE_RE.test(tail) || tailHasNegation) {
              localBetween = tail;
              break;
            }
            continue;
          }
          if (tok === '/') {
            if (
              /(?:not|n['\u2019]t|never)\s+[a-z]+(?:-[a-z]+)?\s*$/i.test(
                head,
              ) ||
              (!INTERVENING_PREDICATE_RE.test(tail) && !tailHasNegation)
            ) {
              continue;
            }
            localBetween = tail;
            break;
          }
          if (
            INTERVENING_PREDICATE_RE.test(tail) ||
            tailHasNegation ||
            INTERVENING_PREDICATE_RE.test(head) ||
            extractReferencedFindingIntervals(head).length > 0
          ) {
            localBetween = tail;
            break;
          }
        }
        kept.push(
          INTERVENING_PREDICATE_RE.test(localBetween) ||
            /\b(?:not|no|never|except|excluding|without|unable|failed)\b|未|没有|并未|无法|未能|除了/i.test(
              localBetween,
            )
            ? `${localBetween}${forward}`
            : forward,
        );
      } else {
        kept.push(leadPredicate ? `${leadPredicate}${forward}` : forward);
      }
    }
  }
  return kept.join(' ');
}

function isolateClauseForReviewAnchor(line, ownTokens, knownReviewIds = null) {
  if (!lineMentionsOtherReviewAnchor(line, ownTokens, knownReviewIds)) {
    return line;
  }
  const sentences = line
    .split(/(?:[;；。！？]+|[!?](?=\s|$)|(?<![A-Za-z]\.[A-Za-z])\.(?=\s+))/)
    .flatMap((s) =>
      splitParenthesizedAnchorClauses(s, ownTokens, knownReviewIds),
    )
    .flatMap((s) => s.split(COORDINATED_VERB_CONJUNCTION_RE));
  const owned = [];
  for (const sentence of sentences) {
    if (!textMentionsReviewTokens(sentence, ownTokens)) continue;
    if (!lineMentionsOtherReviewAnchor(sentence, ownTokens, knownReviewIds)) {
      owned.push(sentence);
      continue;
    }
    const allCommaParts = splitTopLevelCommasPreservingAnchors(
      sentence,
      ownTokens,
      knownReviewIds,
    );
    // Preserve a leading predicate before the first anchor in a comma-listed
    // clause (`We did not verify A, B.`, `Not verified: A, B.`, `本轮未验证 A，B。`)
    // when a subsequent comma item carries no predicate of its own.
    const firstSentenceSpan = findReviewAnchorSpans(
      sentence,
      ownTokens,
      knownReviewIds,
    )[0];
    const sentenceLeadPredicate =
      firstSentenceSpan &&
      extractReferencedFindingIntervals(
        sentence.slice(0, firstSentenceSpan.start),
      ).length === 0
        ? sentence.slice(0, firstSentenceSpan.start)
        : '';
    const commaParts = allCommaParts
      .map((part, partIdx) => {
        if (
          partIdx === 0 ||
          !sentenceLeadPredicate ||
          !textMentionsReviewTokens(part, ownTokens)
        ) {
          return part;
        }
        const firstPartSpan = findReviewAnchorSpans(
          part,
          ownTokens,
          knownReviewIds,
        )[0];
        const beforeAnchor = firstPartSpan
          ? part.slice(0, firstPartSpan.start)
          : part;
        if (
          INTERVENING_PREDICATE_RE.test(beforeAnchor) ||
          /\b(?:not|no|never|except|excluding|without|unable|failed)\b|未|没有|并未|无法|未能|除了/i.test(
            beforeAnchor,
          )
        ) {
          return part;
        }
        return `${sentenceLeadPredicate}${part}`;
      })
      .filter((part) => textMentionsReviewTokens(part, ownTokens));
    const refined =
      commaParts.length > 0
        ? commaParts.map((part) =>
            lineMentionsOtherReviewAnchor(part, ownTokens, knownReviewIds)
              ? sliceByAnchorSpans(part, ownTokens, knownReviewIds)
              : part,
          )
        : [sliceByAnchorSpans(sentence, ownTokens, knownReviewIds)];
    owned.push(...refined);
  }
  return owned.length > 0 ? owned.join(' ') : line;
}

function computeGfmTableLineMask(lines, fenced) {
  const inTable = new Array(lines.length).fill(false);
  for (let i = 0; i + 1 < lines.length; i++) {
    if (fenced[i] || fenced[i + 1] || !lines[i].includes('|')) continue;
    const hdr = splitMarkdownTableRow(lines[i]);
    if (!hdr || !isMarkdownTableSeparator(lines[i + 1], hdr.length)) continue;
    inTable[i] = true;
    inTable[i + 1] = true;
    let r = i + 2;
    while (r < lines.length && !fenced[r] && lines[r].trim() !== '') {
      if (splitMarkdownTableRow(lines[r]) === null) break;
      inTable[r] = true;
      r++;
    }
    i = r - 1;
  }
  return inTable;
}

function setextHeadingLevelAt(lines, idx, tableMask) {
  if (idx < 0 || idx + 1 >= lines.length) return 0;
  if (tableMask[idx] || tableMask[idx + 1]) return 0;
  const unquoted = lines[idx].replace(/^\s*(?:>\s*)+/, '');
  if (
    unquoted.trim() === '' ||
    unquoted.includes('|') ||
    /^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)/.test(unquoted)
  ) {
    return 0;
  }
  const nextUnquoted = lines[idx + 1].replace(/^\s*(?:>\s*)+/, '');
  if (!/^\s*(?:=+|-+)\s*$/.test(nextUnquoted)) return 0;
  const quoteDepth = (raw) =>
    (/^\s*(?:>\s*)+/.exec(raw)?.[0]?.match(/>/g) ?? []).length;
  if (quoteDepth(lines[idx]) !== quoteDepth(lines[idx + 1])) return 0;
  return nextUnquoted.trim()[0] === '=' ? 1 : 2;
}

function isRealThematicBreakAt(lines, idx, tableMask) {
  if (tableMask[idx]) return false;
  if (!THEMATIC_BREAK_LINE_RE.test(lines[idx])) return false;
  return setextHeadingLevelAt(lines, idx - 1, tableMask) === 0;
}

function scopedCitationBlockForLine(
  lines,
  idx,
  ownTokens,
  tableMask,
  knownReviewIds = null,
) {
  const line = lines[idx];
  // 1. Real GFM table row (verified by contiguous separator): keep scope to that row.
  if (tableMask[idx]) {
    return isolateClauseForReviewAnchor(line, ownTokens, knownReviewIds);
  }
  // 2. Same line mentions another review anchor: isolate only this anchor's clause.
  if (lineMentionsOtherReviewAnchor(line, ownTokens, knownReviewIds)) {
    return isolateClauseForReviewAnchor(line, ownTokens, knownReviewIds);
  }
  // 3. Markdown heading (ATX or Setext) naming the comment:
  const headingMatch = /^\s*(#{1,6})\s+/.exec(line);
  const setextLevel = headingMatch
    ? 0
    : setextHeadingLevelAt(lines, idx, tableMask);
  if (headingMatch || setextLevel > 0) {
    const level = headingMatch ? headingMatch[1].length : setextLevel;
    const block = [line];
    const startNext = setextLevel > 0 ? idx + 2 : idx + 1;
    for (let j = startNext; j < lines.length; j++) {
      const next = lines[j];
      const nextHeading = /^\s*(#{1,6})\s+/.exec(next);
      const nextSetext = nextHeading
        ? 0
        : setextHeadingLevelAt(lines, j, tableMask);
      const nextLevel = nextHeading ? nextHeading[1].length : nextSetext;
      // A deeper heading normally stays inside the section, but one that
      // announces its OWN finding numbers opens a sibling finding section and
      // must close this one — otherwise `### Finding 1 of 2 — A` absorbs the
      // `#### Finding 2 of 2` below it and credits A with finding 2.
      if (nextLevel > 0) {
        if (nextLevel <= level) break;
        const nextClaimsNumbers =
          extractReferencedFindingIntervals(next).length > 0;
        const thisClaimsNumbers =
          extractReferencedFindingIntervals(line).length > 0;
        if (
          nextClaimsNumbers &&
          (thisClaimsNumbers ||
            lineMentionsOtherReviewAnchor(next, ownTokens, knownReviewIds))
        ) {
          break;
        }
      }
      if (isRealThematicBreakAt(lines, j, tableMask)) {
        break;
      }
      if (lineMentionsOtherReviewAnchor(next, ownTokens, knownReviewIds)) break;
      block.push(next);
    }
    return block.join('\n');
  }
  // 4. Normal paragraph or list item (never splitting on stray `a|b` outside real tables).
  let start = idx;
  if (!LIST_ITEM_RE.test(line)) {
    while (start > 0) {
      const prev = lines[start - 1];
      if (
        prev.trim() === '' ||
        /^\s*>\s*$/.test(prev) ||
        /^\s*#{1,6}\s+/.test(prev) ||
        setextHeadingLevelAt(lines, start - 1, tableMask) > 0 ||
        setextHeadingLevelAt(lines, start - 2, tableMask) > 0 ||
        tableMask[start - 1] ||
        isRealThematicBreakAt(lines, start - 1, tableMask) ||
        lineMentionsOtherReviewAnchor(prev, ownTokens, knownReviewIds)
      ) {
        break;
      }
      start--;
      if (LIST_ITEM_RE.test(prev)) break;
    }
  }
  const startListMatch = LIST_ITEM_RE.exec(lines[start]);
  const startIndent = startListMatch
    ? lineIndentWidth(startListMatch[1])
    : null;
  let end = idx;
  while (end + 1 < lines.length) {
    const next = lines[end + 1];
    if (
      next.trim() === '' ||
      /^\s*>\s*$/.test(next) ||
      /^\s*#{1,6}\s+/.test(next) ||
      setextHeadingLevelAt(lines, end + 1, tableMask) > 0 ||
      tableMask[end + 1] ||
      isRealThematicBreakAt(lines, end + 1, tableMask) ||
      lineMentionsOtherReviewAnchor(next, ownTokens, knownReviewIds)
    ) {
      break;
    }
    const nextList = LIST_ITEM_RE.exec(next);
    if (nextList) {
      if (
        startIndent !== null &&
        lineIndentWidth(nextList[1]) <= startIndent + 1
      ) {
        break;
      }
    }
    end++;
  }
  const block = lines.slice(start, end + 1);
  // Include an immediately enclosing finding heading (`### Finding 2 of 2\n\nCitation: <url>`)
  // ONLY when nothing but blank lines sits between that heading and this block,
  // so a heading several paragraphs above cannot donate numbers to an unrelated
  // bare URL below.
  for (let h = start - 1; h >= 0; h--) {
    const prev = lines[h];
    if (prev.trim() === '') continue;
    if (lineMentionsOtherReviewAnchor(prev, ownTokens, knownReviewIds)) break;
    if (
      /^\s*#{1,6}\s+/.test(prev) &&
      extractReferencedFindingIntervals(prev).length > 0
    ) {
      block.unshift(prev);
    } else if (
      setextHeadingLevelAt(lines, h - 1, tableMask) > 0 &&
      !lineMentionsOtherReviewAnchor(lines[h - 1], ownTokens, knownReviewIds) &&
      extractReferencedFindingIntervals(lines[h - 1]).length > 0
    ) {
      block.unshift(lines[h - 1]);
    }
    break;
  }
  // If this paragraph introduces a per-finding bullet list (ends with `:` / `：`),
  // include those bullets while they belong to this comment.
  if (
    startIndent === null &&
    /[:：]\s*$/.test(lines[end].trim()) &&
    end + 1 < lines.length
  ) {
    let j = end + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j < lines.length && LIST_ITEM_RE.test(lines[j])) {
      while (j < lines.length) {
        const cur = lines[j];
        if (cur.trim() === '') {
          let peek = j + 1;
          while (peek < lines.length && lines[peek].trim() === '') peek++;
          if (
            peek < lines.length &&
            LIST_ITEM_RE.test(lines[peek]) &&
            !lineMentionsOtherReviewAnchor(
              lines[peek],
              ownTokens,
              knownReviewIds,
            )
          ) {
            j = peek;
            continue;
          }
          break;
        }
        if (
          /^\s*#{1,6}\s+/.test(cur) ||
          setextHeadingLevelAt(lines, j, tableMask) > 0 ||
          isRealThematicBreakAt(lines, j, tableMask) ||
          lineMentionsOtherReviewAnchor(cur, ownTokens, knownReviewIds)
        ) {
          break;
        }
        block.push(cur);
        j++;
      }
    }
  }
  return block.join('\n');
}

const EVASIVE_CITATION_NEGATION_RE =
  /\b(?:timed?\s*out|timeout|blocked\s+by|needs?\s+follow-?up|punt(?:ed|ing)?\s+on|held\s+off\s+on|left\b[^.;\n]{0,40}\bfor\s+later|no\s+time\s+to|ran\s+out\s+of\s+time|in\s+passing|not-(?:(?:yet|actually|really|fully)-)?(?:verified|checked|re-?checked|tested|covered|addressed|cited|mentioned|restated|reviewed|opened|read|inspected|examined|evaluated|measured|executed|run)|untested|unverified|unchecked|unreviewed|unmeasured|out\s+of\s+scope|not\s+applicable|n\/a|todo|tbd|regarding|(?:will|going\s+to|plan(?:s|ning)?\s+to|intend(?:s|ing)?\s+to|should)\s+(?:re-?)?(?:check|verify|test|reproduce|fix|resolve|review|address|cover|audit|probe|inspect)|(?:assume(?:d|s|ing)?|probably|likely|looks?|seems?|appears?)\s+(?:to\s+be\s+)?(?:fixed|resolved|clean|ok|fine|pass(?:ed|ing)?|no\s+(?:defect|bug|issue)|not[- ]reproduc\w*))\b|超时|来不及|留待后续|暂缓|未实测|未测|稍后验证|待验证|不适用/i;

// R1-4 / F8 fail-closed affirmative cue: a citation's OWN sentence (or table
// row / non-hedged parent bullet header) must carry explicit verification,
// measurement, or resolution evidence — never satisfied by link labels like
// `[verified](url)`, negated words (`not verified`, `not-verified`), future
// promises (`will check`), speculative guesses (`assumed fixed`), or an
// unrelated later sentence (`The build ran clean.`).
const AFFIRMATIVE_CITATION_CUE_RE = new RegExp(
  [
    String.raw`(?<!\b(?:not|never|will|should|probably|likely)[\s-]+(?:(?:actually|really|fully|directly|yet|even|ever|truly|be|been|have)[\s-]+){0,2})(?<!n['\u2019]t\s+(?:(?:actually|really|fully|directly|yet|even|ever|truly|be|been|have)\s+){0,2})\b(?:verif(?:y|ied|ies|ying)|confirm(?:ed|s|ing)?|check(?:ed|s|ing)?|re-?check(?:ed|s|ing)?|test(?:ed|s|ing)?|re-?test(?:ed|s|ing)?|prob(?:e|ed|es|ing)|audit(?:ed|s|ing)?|measur(?:e|ed|es|ing)|validat(?:e|ed|es|ing)|exercis(?:e|ed|es|ing)|corroborat(?:e|ed|es|ing)|fix(?:ed|es)?|resolv(?:e|ed|es)|clos(?:e|ed)|address(?:ed|es)|cover(?:ed|s)|discharg(?:e|ed|es)|reproduc(?:e|ed|es)|not[- ]reproduc(?:e|ed)|did\s+not\s+reproduce|unable\s+to\s+reproduce|failed\s+to\s+reproduce|no\s+longer\s+reproduc\w*|pass(?:ed|es)?|ok|green|clean|clear|killed|holds|enforced|guarded|witness(?:ed)?|evidence|no\s+(?:defect|bug|regression|issue)|a\/b|re-?ran|ran|executed)\b`,
    String.raw`(?:已验证|验证|已核验|核验|已核实|核实|已确认|确认|已修复|修复|已解决|解决|已复核|复核|已实测|实测|已测试|测试|已覆盖|覆盖|已关闭|已处理|未复现|不再复现|没有再?复现|通过|正常|无缺陷|无回归|击杀|实证)`,
  ].join('|'),
  'i',
);

function stripNonCueMarkupForAffirmativeCheck(text) {
  // Strip Markdown link labels (`[verified](url)`), bare URLs (`https://...`),
  // and inline code spans so link text, repo names (`test-fix-ok`), or quoted
  // symbols cannot forge an affirmative verification cue.
  return stripInlineCodeSpans(text)
    .replace(/\[[^\]]*\]\((?:[^()\s]|\([^()\s]*\))+\)/g, ' ')
    .replace(/https?:\/\/[^\s)>\]」》】]+/gi, ' ');
}

function isNegatedCitationClause(clause) {
  return (
    NEGATED_CITATION_ACTIVE_RE.test(clause) ||
    NEGATED_CITATION_PASSIVE_RE.test(clause) ||
    EVASIVE_CITATION_NEGATION_RE.test(clause)
  );
}

function parentBulletTextForLine(lines, idx) {
  const curMatch = LIST_ITEM_RE.exec(lines[idx]);
  if (!curMatch) return '';
  let curIndent = lineIndentWidth(curMatch[1]);
  const parents = [];
  for (let j = idx - 1; j >= 0; j--) {
    const raw = lines[j];
    if (raw.trim() === '') continue;
    const m = LIST_ITEM_RE.exec(raw);
    if (m) {
      const prevIndent = lineIndentWidth(m[1]);
      if (prevIndent < curIndent) {
        curIndent = prevIndent;
        const pText = raw.slice(m[0].length).trim();
        if (!isNegatedCitationClause(pText)) parents.push(pText);
      }
      continue;
    }
    const intro = raw.trim();
    if (/[:：]\s*$/.test(intro) && !isNegatedCitationClause(intro)) {
      parents.push(intro);
    }
    break;
  }
  return parents.join('\n');
}

function isNegatedCitationTableRow(line) {
  const cells = splitMarkdownTableRow(line);
  if (!cells || cells.length < 2) return false;
  return cells.some((cell) => {
    const cleaned = normalizeTableCellToken(cell)
      .replace(/(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+/gu, ' ')
      .replace(/\s*(?:\([^)]*\)|（[^）]*）|[—–:-]\s*.*|[.,!。]+)\s*$/g, '')
      .trim();
    return NEGATED_CITATION_TABLE_STATUS_CELL_RE.test(cleaned);
  });
}

const NEGATED_LIST_HEADER_RE =
  /^(?:(?:\*\*|__|#{1,6}\s+)*)(?:(?:did\s+not|didn['\u2019]t|do\s+not|don['\u2019]t|could\s+not|couldn['\u2019]t|cannot|can['\u2019]t|unable\s+to|failed\s+to|not)\s+(?:verify|verified|check|checked|re-?check|re-?checked|test|tested|cover|covered|address|addressed|review|reviewed|inspect|inspected|include|included)\b|(?:unverified|untested|unchecked|unreviewed|omitted|skipped|ignored|deferred|pending|out\s+of\s+scope)\b|(?:本轮|本报告|我们)?(?:未|没有|并未|暂未|无法|未能)(?:验证|核验|核实|复核|覆盖|处理|检查)|(?:待验证|跳过|已跳过|超出范围))/i;

function listIntroNegatesBullet(lines, idx) {
  const curMatch = LIST_ITEM_RE.exec(lines[idx]);
  if (!curMatch) return false;
  let curIndent = lineIndentWidth(curMatch[1]);
  let j = idx - 1;
  while (j >= 0) {
    const raw = lines[j];
    if (raw.trim() === '') {
      j--;
      continue;
    }
    const m = LIST_ITEM_RE.exec(raw);
    if (m) {
      const prevIndent = lineIndentWidth(m[1]);
      if (prevIndent < curIndent) {
        curIndent = prevIndent;
        const parentText = raw.slice(m[0].length).trim();
        if (
          isNegatedCitationClause(parentText) ||
          NEGATED_LIST_HEADER_RE.test(parentText)
        ) {
          return true;
        }
      }
      j--;
      continue;
    }
    const intro = raw.trim();
    if (!/[:：]\s*$/.test(intro)) return false;
    return isNegatedCitationClause(intro) || NEGATED_LIST_HEADER_RE.test(intro);
  }
  return false;
}

// Closed allowlist of genuine platform/OS/runtime/mode caveats (`on Windows`,
// `in legacy mode`, `under root`, `on macOS`, `in CI`). Blanket scope phrases
// (`in the current round`, `against PR #18609`, `in full`, `in our report`,
// `for now`) never match and stay blanket-negated.
const SCOPED_ENV_CAVEAT_RE =
  /\b(?:on|in|under|for|with)\s+(?:(?:the|a|an)\s+)?(?:windows|macos|darwin|linux|ubuntu|debian|ios|android|safari|webkit|firefox|chrome|chromium|edge|arm64|x64|x86|amd64|root|non-root|uid\s*0|docker|podman|bwrap|microvm|vm|firecracker|vfkit|ci|legacy|strict|dark|light|headless|interactive|offline|sandbox(?:ed)?|container|host|local|remote|staging|prod(?:uction)?|mobile|desktop)\b(?:\s+(?:mode|ci|runner|lane|build|env(?:ironment)?|host|container|browsers?|tests?))?/i;

function stripNegatedCitationClauses(block) {
  const sentences = block.split(/(?<=[。；\n])|(?<=[.;])(?=\s)/);
  // If a follow-up sentence in the same block explicitly negates `it`/`them`/
  // `this`/`that` (or bare `本轮未验证`) without narrowing to a specific finding
  // index OR a platform/mode/environment caveat (`Ref #issuecomment-111. We did
  // not verify it in this round.`), the entire citation block is negated.
  const hasBlanketPronounNegation = sentences.some(
    (part) =>
      extractReferencedFindingIntervals(part).length === 0 &&
      !SCOPED_ENV_CAVEAT_RE.test(part) &&
      /(?:\b(?:it|them|this|that|these|those)\b|(?:本轮|本报告|报告|我们)\s*(?:未|没有|并未)(?:验证|核验|覆盖|处理|复核))/i.test(
        part,
      ) &&
      isNegatedCitationClause(part),
  );
  if (hasBlanketPronounNegation) return '';
  return sentences.filter((part) => !isNegatedCitationClause(part)).join('');
}

export function reportMentionsReviewFinding(
  reportText,
  url,
  finding = 1,
  findingCount = 1,
  { knownUrls = null, requireAffirmative = false } = {},
) {
  if (typeof reportText !== 'string' || reportText.trim() === '') return false;
  const { lines, fenced } = scanMarkdownVisibility(reportText);
  // Ignore fenced/indented code blocks and pasted checker diagnostic lines so
  // code examples or echoed gate errors can never satisfy the citation check.
  const filteredLines = lines.map((line, idx) =>
    fenced[idx] || PASTED_CHECKER_ERROR_LINE_RE.test(line) ? '' : line,
  );
  const visible = filteredLines.join('\n');
  const tokens = reviewUrlTokens(url);
  if (!textMentionsReviewTokens(visible, tokens)) return false;

  const knownReviewIds = buildKnownReviewIdSet(knownUrls);
  const tableMask = computeGfmTableLineMask(filteredLines, fenced);
  if (findingCount <= 1) {
    for (let i = 0; i < filteredLines.length; i++) {
      if (!textMentionsReviewTokens(filteredLines[i], tokens)) continue;
      if (
        (tableMask[i] || filteredLines[i].includes('|')) &&
        isNegatedCitationTableRow(filteredLines[i])
      ) {
        continue;
      }
      if (listIntroNegatesBullet(filteredLines, i)) continue;
      const clause = isolateClauseForReviewAnchor(
        filteredLines[i],
        tokens,
        knownReviewIds,
      );
      const positiveClause = stripNegatedCitationClauses(clause);
      if (!textMentionsReviewTokens(positiveClause, tokens)) {
        continue;
      }
      // Also check follow-up sentences in the same non-table paragraph that
      // negate `it`/`this`/`that` without introducing another review anchor,
      // while scoping the affirmative cue strictly to the anchor's OWN clause
      // (plus any non-hedged enclosing parent bullet header) so an unrelated
      // later sentence like `The build ran clean.` cannot credit `Regarding <url>.`.
      if (!tableMask[i]) {
        const block = scopedCitationBlockForLine(
          filteredLines,
          i,
          tokens,
          tableMask,
          knownReviewIds,
        );
        const strippedBlock = stripNegatedCitationClauses(block);
        if (strippedBlock === '') continue;
      }
      const ownCueSource = tableMask[i]
        ? positiveClause
        : `${positiveClause}\n${parentBulletTextForLine(filteredLines, i)}`;
      if (
        !AFFIRMATIVE_CITATION_CUE_RE.test(
          stripNonCueMarkupForAffirmativeCheck(ownCueSource),
        )
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  for (let i = 0; i < filteredLines.length; i++) {
    if (!textMentionsReviewTokens(filteredLines[i], tokens)) continue;
    if (
      (tableMask[i] || filteredLines[i].includes('|')) &&
      isNegatedCitationTableRow(filteredLines[i])
    ) {
      continue;
    }
    if (listIntroNegatesBullet(filteredLines, i)) continue;
    const ownClause = isolateClauseForReviewAnchor(
      filteredLines[i],
      tokens,
      knownReviewIds,
    );
    const positiveOwnClause = stripNegatedCitationClauses(ownClause);
    if (!textMentionsReviewTokens(positiveOwnClause, tokens)) continue;
    const block = scopedCitationBlockForLine(
      filteredLines,
      i,
      tokens,
      tableMask,
      knownReviewIds,
    );
    const positiveBlock = stripNegatedCitationClauses(block);
    const intervals = extractReferencedFindingIntervals(positiveBlock);
    if (intervals.some(([lo, hi]) => finding >= lo && finding <= hi)) {
      if (requireAffirmative) {
        const ownCueSource = tableMask[i]
          ? positiveOwnClause
          : `${positiveOwnClause}\n${parentBulletTextForLine(filteredLines, i)}`;
        if (
          !AFFIRMATIVE_CITATION_CUE_RE.test(
            stripNonCueMarkupForAffirmativeCheck(ownCueSource),
          )
        ) {
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

function checkReviewCoverage(
  reviewCoverage,
  blockingItems,
  {
    verdict = null,
    reportText = null,
    commentText = null,
    knownUrls = null,
    prCommitOids = null,
    hasHostContext = false,
  } = {},
) {
  const errors = [];
  const warnings = [];
  const coverageByKey = new Map();
  const bareUrls = new Set();
  const indexedUrls = new Set();

  if (reviewCoverage !== undefined) {
    if (!Array.isArray(reviewCoverage)) {
      errors.push(
        `assertions.json reviewCoverage must be an array of { url, finding?, status, evidence | reason } entries (${REVIEW_COVERAGE_STATUSES.join(' | ')})`,
      );
    } else {
      for (const entry of reviewCoverage) {
        if (
          !isPlainObject(entry) ||
          typeof entry.url !== 'string' ||
          entry.url.trim() === '' ||
          !REVIEW_COVERAGE_STATUSES.includes(entry.status)
        ) {
          errors.push(
            `assertions.json reviewCoverage entries each need a non-empty url and status of ${REVIEW_COVERAGE_STATUSES.join(' | ')}`,
          );
          continue;
        }
        const url = entry.url.trim();
        let finding = undefined;
        if (entry.finding !== undefined) {
          if (
            !Number.isInteger(entry.finding) ||
            entry.finding < 1 ||
            entry.finding > Number.MAX_SAFE_INTEGER
          ) {
            errors.push(
              `assertions.json reviewCoverage entry for ${url} has invalid finding index (must be a positive integer)`,
            );
            continue;
          }
          finding = entry.finding;
        }
        const entryKey =
          finding !== undefined ? `${url}#finding-${finding}` : url;
        const entryLabel =
          finding !== undefined ? `${url} (finding ${finding})` : url;
        if (coverageByKey.has(entryKey)) {
          errors.push(
            `assertions.json reviewCoverage lists duplicate ${finding !== undefined ? `url+finding ${entryLabel}` : `url ${url}`}`,
          );
          continue;
        }
        if (finding !== undefined) {
          if (bareUrls.has(url)) {
            errors.push(
              `assertions.json reviewCoverage mixes bare and finding-indexed entries for ${url}`,
            );
            continue;
          }
          indexedUrls.add(url);
        } else {
          if (indexedUrls.has(url)) {
            errors.push(
              `assertions.json reviewCoverage mixes bare and finding-indexed entries for ${url}`,
            );
            continue;
          }
          bareUrls.add(url);
        }
        if (
          (entry.status === 'reproduced' ||
            entry.status === 'not-reproduced') &&
          (typeof entry.evidence !== 'string' || entry.evidence.trim() === '')
        ) {
          errors.push(
            `assertions.json reviewCoverage entry for ${entryLabel} (${entry.status}) needs a non-empty evidence string`,
          );
          continue;
        }
        if (
          (entry.status === 'not-measured' ||
            entry.status === 'no-defect-claimed') &&
          (typeof entry.reason !== 'string' || entry.reason.trim() === '')
        ) {
          errors.push(
            `assertions.json reviewCoverage entry for ${entryLabel} (${entry.status}) needs a non-empty reason string`,
          );
          continue;
        }
        coverageByKey.set(entryKey, entry);
        // When blockingItems is null (no snapshot to judge openness), refuse
        // reproduced/not-measured unconditionally under merge-ready; when a
        // snapshot is present, still refuse any reproduced defect unconditionally
        // while scoping not-measured refusal to actual blockingItems below so
        // honest disclosures on closed non-blocking threads do not block merge.
        if (
          verdict === 'merge-ready' &&
          (entry.status === 'reproduced' ||
            (!Array.isArray(blockingItems) && entry.status === 'not-measured'))
        ) {
          errors.push(
            `merge-ready with blocking review item ${entryLabel} marked ${entry.status}: open blocking review findings must be verified not-reproduced before merge-ready`,
          );
        }
      }
    }
  }

  if (Array.isArray(blockingItems)) {
    // No-defect closes a resolved discussion only; it never substitutes for
    // fresh measurements on an open maintainer finding or review body.
    const hasCommentText =
      typeof commentText === 'string' && commentText.trim() !== '';
    for (const item of blockingItems) {
      const findingCount = item.findingCount ?? 1;
      const finding = item.finding ?? 1;
      const entry =
        findingCount > 1
          ? coverageByKey.get(`${item.url}#finding-${finding}`)
          : (coverageByKey.get(`${item.url}#finding-1`) ??
            coverageByKey.get(item.url));
      const findingSuffix =
        findingCount > 1
          ? ` (finding ${finding} of ${findingCount}${item.excerpt ? `: ${JSON.stringify(item.excerpt)}` : ''})`
          : '';
      const entryLabel =
        findingCount > 1 ? `${item.url} (finding ${finding})` : item.url;
      if (!entry) {
        const who = item.author ? ` by ${item.author}` : '';
        const stateLabel = item.resolved
          ? 'resolved blocking'
          : 'open blocking';
        if (verdict === 'merge-ready') {
          errors.push(
            `merge-ready omits ${stateLabel} ${item.kind} ${item.url}${findingSuffix}${who}: verify it on the verified head and record ${findingCount > 1 ? `{ url, finding: ${finding}, status, ... }` : 'it'} in assertions.json reviewCoverage before merge-ready`,
          );
        } else {
          warnings.push(
            `assertions.json reviewCoverage omits ${stateLabel} ${item.kind} ${item.url}${findingSuffix}${who}`,
          );
        }
      } else if (verdict === 'merge-ready') {
        if (entry.status === 'not-measured') {
          errors.push(
            `merge-ready with blocking review item ${entryLabel} marked not-measured: open blocking review findings must be verified not-reproduced before merge-ready`,
          );
        } else if (entry.status === 'no-defect-claimed' && !item.resolved) {
          const who = item.author ? ` by maintainer ${item.author}` : '';
          errors.push(
            `merge-ready cannot dismiss open blocking ${item.kind} ${item.url}${findingSuffix}${who} as no-defect-claimed: verify on the verified head and record not-reproduced with evidence and published citations; resolving another finding is not evidence for this one`,
          );
        } else if (entry.status === 'no-defect-claimed' && item.resolved) {
          // Resolved maintainer blocking threads using `no-defect-claimed` must
          // name a resolving commit (`commit <7-40 hex>` or a full 40-hex OID)
          // in `reason`, or cite the thread in `report.md`. Require at least
          // one digit AND one hex letter so both dates (`20251129`) and pure-
          // letter hex words (`cafebabe`, `defaced`) are rejected; when host
          // `--context` supplies the PR's actual commit list (`prCommitOids`),
          // the cited OID must match a real commit on the PR.
          const reasonText =
            typeof entry.reason === 'string' ? entry.reason : '';
          const citedOids = [];
          for (const m of reasonText.matchAll(
            /(?:\b(?:commit|commits|revision|sha|rev)\b[^.\n]{0,24}\b((?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,39}|(?=[0-9a-f]*[a-f])[0-9a-f]{40})\b|\b((?=[0-9a-f]*[a-f])[0-9a-f]{40})\b)/gi,
          )) {
            const oid = (m[1] ?? m[2] ?? '').toLowerCase();
            if (oid) citedOids.push(oid);
          }
          // R8-2: when running with a bound host --context (including CI
          // publish-lane), fail closed if host PR commits are unavailable so
          // an unrelated hex string cannot silently discharge the thread.
          const hasHostCommitList =
            Array.isArray(prCommitOids) && prCommitOids.length > 0;
          const hasValidCommitOid =
            citedOids.length > 0 &&
            (hasHostCommitList
              ? citedOids.some((cited) =>
                  prCommitOids.some((realOid) => sameCommit(realOid, cited)),
                )
              : !hasHostContext);
          const citedInReport = reportMentionsReviewFinding(
            reportText,
            item.url,
            finding,
            findingCount,
            { knownUrls, requireAffirmative: true },
          );
          if (!hasValidCommitOid && !citedInReport) {
            const prHint =
              citedOids.length > 0 && hasHostCommitList
                ? ` (cited OID ${JSON.stringify(citedOids[0])} does not match any commit in host --context)`
                : citedOids.length > 0 && hasHostContext
                  ? ' (host --context carries no PR commits list to verify the cited OID)'
                  : '';
            errors.push(
              `merge-ready cannot dismiss resolved blocking ${item.kind} ${item.url}${findingSuffix} as no-defect-claimed without a resolving-commit OID (commit <7-40 hex> or 40-hex SHA) in reason or a published citation in report.md${prHint}`,
            );
          }
        } else if (entry.status === 'not-reproduced') {
          const citationHint =
            findingCount > 1
              ? ` (cite both the comment URL/ID and finding ${finding}, e.g. "finding ${finding}" or "第 ${finding} 项")`
              : '';
          if (
            !reportMentionsReviewFinding(
              reportText,
              item.url,
              finding,
              findingCount,
              { knownUrls, requireAffirmative: true },
            )
          ) {
            errors.push(
              `report.md does not reference verified blocking ${item.kind} ${item.url}${findingSuffix} recorded as not-reproduced in assertions.json reviewCoverage${citationHint}`,
            );
          }
          if (
            hasCommentText &&
            !reportMentionsReviewFinding(
              commentText,
              item.url,
              finding,
              findingCount,
              { knownUrls, requireAffirmative: true },
            )
          ) {
            errors.push(
              `comment.md does not reference verified blocking ${item.kind} ${item.url}${findingSuffix} recorded as not-reproduced in assertions.json reviewCoverage${citationHint}`,
            );
          }
        }
      }
    }
  }

  return { errors, warnings };
}

/**
 * Pure check over already-read artifacts. `files` carries raw text or null;
 * `evidence` is the PNG file names under evidence/.
 * `publisherOwnsBoundary` marks the CI entry path, where the publish job
 * writes the declaration after the round finishes: a round's own pre-finish
 * self-check (which a base-pinned skill still instructs) must not see a
 * false error for a file only the later job writes.
 */
const FIDELITY_TOOL_OR_TERM_SOURCE = String.raw`(?:extract[-_/\s]+repack|image\s+derivation|rdump|debugfs|mkfs(?:\.\w+)?|mke2fs|e2fsprogs)`;
// Strip targeted tool-denial phrases (`without <tool>`, `with no <tool>`,
// `no <toolA> [+ <toolB>]`, `not <tool>`) in place BEFORE whole-clause denial
// filtering so honest denials become empty while mixed same-clause claims
// (`Performed extract-repack with no mke2fs.`, `Ran debugfs rdump and
// mkfs.ext4 -d (not mke2fs).`) keep the affirmative tools intact.
const REPORT_FIDELITY_WITHOUT_PHRASE_RE = new RegExp(
  String.raw`(?:\bwithout\s+(?:(?:performing|running|using|executing|invoking|creating|building)\s+)?(?:(?:an?|any|the)\s+)?\`?${FIDELITY_TOOL_OR_TERM_SOURCE}\`?(?:\s*(?:\+|and|or|\/)\s*\`?${FIDELITY_TOOL_OR_TERM_SOURCE}\`?)*|\b(?:(?:with\s+)?no|not(?:\s+an?)?)\s+\`?${FIDELITY_TOOL_OR_TERM_SOURCE}\`?(?:\s*(?:\+|and|or|\/)\s*\`?${FIDELITY_TOOL_OR_TERM_SOURCE}\`?)*)`,
  'gi',
);
const REPORT_FIDELITY_DENIAL_CLAUSE_RE = new RegExp(
  String.raw`(?:\bno\s+(?:transform|derivation|repack|protocol)\s*\([^)]*${FIDELITY_TOOL_OR_TERM_SOURCE}[^)]*\)|\bno\s+(?:image|rootfs|filesystem)\s+(?:was\s+|were\s+)?(?:built|created|made|derived|produced|generated|constructed)\s+(?:with|using|via)\s+${FIDELITY_TOOL_OR_TERM_SOURCE}\b|\b${FIDELITY_TOOL_OR_TERM_SOURCE}\b[^.;\n]{0,40}\b(?:was\s+not|were\s+not|is\s+not|are\s+not|not)\s+(?:performed|used|run|executed|invoked|applicable|needed|built|created|made|produced|declared)\b|\b(?:did\s+not|didn['\u2019]t|does\s+not|doesn['\u2019]t|do\s+not|don['\u2019]t|never|skipped?|omitted?)\s+(?:(?:perform|run|use|execute|invoke|create|build|make|produce|generate|construct)(?:ing)?\s+)?(?:(?:an?|any|the)\s+)?${FIDELITY_TOOL_OR_TERM_SOURCE}\b|\bneither\s+${FIDELITY_TOOL_OR_TERM_SOURCE}\s+nor\b|\b${FIDELITY_TOOL_OR_TERM_SOURCE}\b\s*[:：=—–-]\s*(?:n\/a|none|no|skipped|not\s+applicable|无|不适用|未执行)\b|(?:未|没有|并未|不)(?:执行|进行|使用|做|运行|适用|构建|创建)[^。；;\n]{0,30}${FIDELITY_TOOL_OR_TERM_SOURCE}|${FIDELITY_TOOL_OR_TERM_SOURCE}[^。；;\n]{0,20}(?:不适用|未执行|未使用))`,
  'i',
);
const REPORT_FIDELITY_TABLE_DENIAL_CELL_RE =
  /^(?:\*\*|__|`)?(?:no|none|n\/a|not\s+(?:used|run|performed|applicable|executed|needed)|skipped|omitted|无|否|不适用|未执行|未使用)(?:\*\*|__|`)?\.?$/i;
const REPORT_FIDELITY_TABLE_AFFIRMATIVE_CELL_RE =
  /^(?:\*\*|__|`)?(?:yes|true|used|performed|executed|applied|ran|run|done|pass(?:ed)?|是|已执行|已使用|适用)(?:\*\*|__|`)?\.?$/i;
const REPORT_FIDELITY_USAGE_HEADER_RE =
  /^(?:\*\*|__|`)?(?:used?|usage|status|performed|executed|applied|ran|run|applicable|required|needed|enabled|active|使用|是否使用|状态|执行|适用|是否)(?:\*\*|__|`)?[:：?？]?$/i;
const REPORT_FIDELITY_DOC_LABEL_CONTEXT_RE =
  /(?:\b(?:doc(?:umentation|s)?|wording|schema|label|field|enum|property|option|value|string|name|key|type|comment|spec)\b|文档|措辞|字段|标签|协议名|枚举)/i;
const REPORT_FIDELITY_DOC_EDIT_VERB_RE =
  /(?:\b(?:updat\w*|renam\w*|remov\w*|delet\w*|document\w*|describ\w*|mention\w*|clarif\w*|rewrot\w*|rewrit\w*|edit\w*|format\w*|spell\w*|wording|typo|stay(?:s|ed)?|unchanged|kept)\b|更新|改名|删除|移除|修改|文档|措辞|说明|保持)/i;
const REPORT_FIDELITY_EXEC_VERB_RE =
  /(?:\b(?:perform\w*|ran|run|running|us(?:e|ed|ing)|execut\w*|invok\w*|appli\w*|apply|deriv\w*|repack\w*|reassembl\w*|built|build\w*|exercis\w*|validat\w*|verif(?:y|ied|ying)|check(?:ed|ing)?|test\w*|carr(?:y|ied|ying)\s+out)\b|执行|运行|使用|进行|派生|验证|核验)/i;
const REPORT_FIDELITY_EXPLICIT_CMD_RE =
  /\b(?:mkfs\.ext[234]|mke2fs)\b[^\n]{0,80}\s-d\b|\bdebugfs\b[^\n]{0,80}\s-(?:R|f|w)\b/i;
const REPORT_FIDELITY_PHRASE_RE =
  /\bextract[-_/\s]+repack\b|\bextract(?:ed|ing)?\s+and\s+repack(?:ed|ing)?\b/i;
const REPORT_FIDELITY_EXTRACT_FAMILY_RE = /\b(?:debugfs|e2fsprogs|rdump)\b/i;
const REPORT_FIDELITY_PACK_FAMILY_RE =
  /\b(?:mkfs(?:\.\w+)?|mke2fs|repack\w*|reassembl\w*|rebuild\w*|rebuilt|rootfs\s+image)\b/i;

function reportClaimsFidelityTransform(reportText) {
  if (typeof reportText !== 'string' || reportText.trim() === '') return false;
  const { lines, fenced } = scanMarkdownVisibility(reportText);
  const tableMask = computeGfmTableLineMask(lines, fenced);
  // Map each GFM table data line to its header cells so a denial cell (`No` /
  // `None` / `N/A`) drops the row ONLY when that column states usage/status,
  // NO other usage/status column affirms execution (`Yes`), and NO sibling
  // cell carries an actual command, tool co-occurrence, or execution verb.
  const tableHeaderCellsByLine = new Map();
  for (let i = 0; i < lines.length; i++) {
    if (!tableMask[i]) continue;
    const hdrCells = splitMarkdownTableRow(lines[i]) ?? [];
    let end = i;
    while (end + 1 < lines.length && tableMask[end + 1]) end++;
    for (let r = i + 2; r <= end; r++) {
      tableHeaderCellsByLine.set(r, hdrCells);
    }
    i = end;
  }
  const keptLines = [];
  for (let idx = 0; idx < lines.length; idx++) {
    if (fenced[idx]) {
      keptLines.push('');
      continue;
    }
    const line = lines[idx];
    if (tableMask[idx]) {
      const hdrCells = tableHeaderCellsByLine.get(idx);
      const cells = splitMarkdownTableRow(line);
      if (hdrCells && cells) {
        let hasUsageDenial = false;
        let hasUsageAffirmation = false;
        let hasSiblingCommandOrExec = false;
        for (let colIdx = 0; colIdx < cells.length; colIdx++) {
          const cell = cells[colIdx].trim();
          const isUsageCol = REPORT_FIDELITY_USAGE_HEADER_RE.test(
            (hdrCells[colIdx] ?? '').trim(),
          );
          if (isUsageCol) {
            if (REPORT_FIDELITY_TABLE_DENIAL_CELL_RE.test(cell)) {
              hasUsageDenial = true;
            } else if (REPORT_FIDELITY_TABLE_AFFIRMATIVE_CELL_RE.test(cell)) {
              hasUsageAffirmation = true;
            }
          } else if (
            REPORT_FIDELITY_EXPLICIT_CMD_RE.test(cell) ||
            (REPORT_FIDELITY_EXTRACT_FAMILY_RE.test(cell) &&
              REPORT_FIDELITY_PACK_FAMILY_RE.test(cell)) ||
            (/\b(?:debugfs|e2fsprogs)\b/i.test(cell) &&
              /\brdump\b/i.test(cell)) ||
            (REPORT_FIDELITY_EXEC_VERB_RE.test(
              cell.replace(REPORT_FIDELITY_PHRASE_RE, ' '),
            ) &&
              (REPORT_FIDELITY_EXTRACT_FAMILY_RE.test(cell) ||
                REPORT_FIDELITY_PACK_FAMILY_RE.test(cell) ||
                REPORT_FIDELITY_PHRASE_RE.test(cell)))
          ) {
            hasSiblingCommandOrExec = true;
          }
        }
        if (
          hasUsageDenial &&
          !hasUsageAffirmation &&
          !hasSiblingCommandOrExec
        ) {
          keptLines.push('');
          continue;
        }
      }
    }
    // Split on sentence, concessive (`Although ..., <main>` / `虽然…，…`), and
    // contrastive boundaries (English without comma + CJK without `\b`) so a
    // leading denial drops ONLY the negated clause, never a following claim.
    const rawClauses = line.split(
      /[。；;]+|(?<=[.!?])\s+|\s*(?:[,，]\s*)?\b(?:but|however|while|whereas|instead|yet)\b|\s*(?:,\s*)?\band\s+(?:(?:we|then)\s+)?(?=(?:ran|performed|used|executed|derived|rebuilt|reassembled|applied|invoked)\b)|,\s*(?=(?:we|it|the\s+round)\s+(?:ran|performed|used|executed|derived|rebuilt|reassembled|repacked|applied|invoked)\b)|(?:[，,]\s*|\s*)(?:但是|而是|不过|然而|但)/i,
    );
    const clauses = rawClauses.flatMap((c) =>
      /^\s*(?:(?:although|though|even\s+though)\b|虽然|尽管)/i.test(c)
        ? c.split(/[,，]\s*/)
        : [c],
    );
    const affirmativeClauses = clauses
      .map((clause) => clause.replace(REPORT_FIDELITY_WITHOUT_PHRASE_RE, ' '))
      .filter(
        (clause) =>
          !REPORT_FIDELITY_DENIAL_CLAUSE_RE.test(clause.replace(/`/g, '')),
      )
      .map((clause) => {
        // Strip bare inline-code schema/doc label ONLY when the clause carries
        // both a doc/schema noun AND a closed doc-edit verb with no execution
        // verb — fail closed on every other verb (`exercised`, `validated`, etc.).
        const strippedLabel = clause.replace(
          /`\s*(?:extract[-_/\s]+repack|full-differential-oracle)\s*`/gi,
          ' ',
        );
        if (
          strippedLabel !== clause &&
          REPORT_FIDELITY_DOC_LABEL_CONTEXT_RE.test(strippedLabel) &&
          REPORT_FIDELITY_DOC_EDIT_VERB_RE.test(strippedLabel) &&
          !REPORT_FIDELITY_EXEC_VERB_RE.test(strippedLabel)
        ) {
          return strippedLabel;
        }
        return clause;
      });
    keptLines.push(affirmativeClauses.join(' '));
  }
  const paragraphs = keptLines.join('\n').split(/\n\s*\n/);
  for (const para of paragraphs) {
    if (para.trim() === '') continue;
    // Standalone command-flag invocations (`mkfs.ext4 -d`, `debugfs -R`) count
    // even inside inline code spans.
    if (REPORT_FIDELITY_EXPLICIT_CMD_RE.test(para)) return true;
    if (REPORT_FIDELITY_PHRASE_RE.test(para)) return true;
    // Unordered paragraph co-occurrence: debugfs/e2fsprogs/rdump alongside
    // mkfs/mke2fs/repack/reassemble/rootfs image in EITHER word order, OR
    // debugfs/e2fsprogs alongside rdump.
    if (
      (REPORT_FIDELITY_EXTRACT_FAMILY_RE.test(para) &&
        REPORT_FIDELITY_PACK_FAMILY_RE.test(para)) ||
      (/\b(?:debugfs|e2fsprogs)\b/i.test(para) && /\brdump\b/i.test(para))
    ) {
      return true;
    }
  }
  return false;
}

export const FIDELITY_PROBE_SCHEMA = 'verify-pr-fidelity-probe-v1';

export function checkArtifacts({
  files,
  evidence = [],
  expectedBase = null,
  expectedHead = null,
  publisherOwnsBoundary = false,
  publishLane = false,
  coordinates = null,
  evidenceUnreadable = false,
  unreadableKeys = new Set(),
  executionRecordText = null,
  executionRecordSha256 = null,
  expectedContextSha256 = null,
  requiredExecutionClass = null,
  trustClassification = undefined,
  reviewThreadsText = null,
  expectedReviewSha256 = undefined,
  hasHostContext = false,
  prCommitOids = null,
  fidelityTriggerPaths = undefined,
  fidelityProbeText = null,
}) {
  const errors = [];
  const warnings = [];

  for (const name of ['report.md', 'verdict.txt', 'assertions.json']) {
    const key = name.split('.')[0];
    // An unreadable artifact is reported as unreadable, not also as missing.
    if (unreadableKeys.has(key)) continue;
    const text = files[key];
    if (text === null || text === undefined) {
      errors.push(`${name} is missing`);
    } else if (text.trim() === '') {
      errors.push(`${name} is empty`);
    }
  }

  let verdict = null;
  if (files.verdict && files.verdict.trim() !== '') {
    verdict = files.verdict.trim();
    if (!VERDICTS.includes(verdict)) {
      errors.push(
        `verdict.txt must be exactly one of ${VERDICTS.join(' | ')}; got ${JSON.stringify(verdict)}`,
      );
      verdict = null;
    } else if (files.verdict.trimEnd() !== verdict) {
      warnings.push('verdict.txt has leading whitespace; it must be one word');
    }
  }

  let counts = null;
  let attributions = null;
  let ledgerPresent = false;
  let reviewCoverage = undefined;
  let notCoveredEntries = null;
  let fidelityAxes = null;
  let fidelityAxesMalformed = false;
  let fidelityAxesHead = null;
  let fidelityAxesHeadError = null;
  let transform = null;
  let transformError = null;
  let transformRecord = null;
  let transformRecordError = null;
  if (files.assertions && files.assertions.trim() !== '') {
    let parsed;
    let parsedOk = true;
    try {
      parsed = JSON.parse(files.assertions);
    } catch {
      parsedOk = false;
      errors.push('assertions.json is not valid JSON');
    }
    // JSON.parse('null') succeeds, and the publisher's jq requires
    // type == "object": without this branch a null or array artifact skips
    // every count check and still reads as evidence.
    if (
      parsedOk &&
      (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    ) {
      errors.push(
        'assertions.json must be an object with pass, fail and total',
      );
    } else if (parsedOk) {
      reviewCoverage = parsed.reviewCoverage;
      if (parsed.notCovered !== undefined) {
        if (Array.isArray(parsed.notCovered)) {
          notCoveredEntries = parsed.notCovered;
        } else {
          errors.push(
            'assertions.json notCovered must be an array of { kind, ... } entries',
          );
        }
      }
      if (parsed.fidelityAxes !== undefined) {
        if (Array.isArray(parsed.fidelityAxes)) {
          fidelityAxes = parsed.fidelityAxes;
        } else {
          fidelityAxesMalformed = true;
          errors.push(
            'assertions.json fidelityAxes must be an array of { axis, measured, logicalBytes } entries',
          );
        }
      }
      if (parsed.fidelityAxesHead !== undefined) {
        if (
          typeof parsed.fidelityAxesHead === 'string' &&
          /^[0-9a-f]{7,40}$/i.test(parsed.fidelityAxesHead.trim())
        ) {
          fidelityAxesHead = parsed.fidelityAxesHead.trim();
        } else {
          fidelityAxesHeadError = `assertions.json fidelityAxesHead must be a 7-40 hex commit OID (got ${JSON.stringify(parsed.fidelityAxesHead)})`;
          errors.push(fidelityAxesHeadError);
        }
      }
      if (parsed.transformRecord !== undefined) {
        if (
          !isPlainObject(parsed.transformRecord) ||
          typeof parsed.transformRecord.sourcePath !== 'string' ||
          parsed.transformRecord.sourcePath.trim() === '' ||
          typeof parsed.transformRecord.targetPath !== 'string' ||
          parsed.transformRecord.targetPath.trim() === ''
        ) {
          transformRecordError =
            'assertions.json transformRecord must be { sourcePath, targetPath } with non-empty directory paths';
          errors.push(transformRecordError);
        } else {
          transformRecord = {
            sourcePath: parsed.transformRecord.sourcePath
              .trim()
              .replace(/[\\/]+$/, ''),
            targetPath: parsed.transformRecord.targetPath
              .trim()
              .replace(/[\\/]+$/, ''),
          };
        }
      }
      if (parsed.transform !== undefined) {
        if (
          typeof parsed.transform !== 'string' ||
          parsed.transform.trim() === ''
        ) {
          transformError =
            'assertions.json transform must be a non-empty string when present';
        } else {
          const normalized = parsed.transform
            .trim()
            .toLowerCase()
            .replace(/[\s_]+/g, '-');
          if (
            !['none', 'extract-repack', 'full-differential-oracle'].includes(
              normalized,
            )
          ) {
            transformError = `assertions.json has unknown transform ${JSON.stringify(parsed.transform)}`;
          } else {
            transform = normalized;
          }
        }
      }
      if (transformError) errors.push(transformError);
      const fields = ['pass', 'fail', 'total'];
      const valid = fields.every(
        (field) => Number.isInteger(parsed?.[field]) && parsed[field] >= 0,
      );
      if (!valid) {
        errors.push(
          'assertions.json must carry non-negative integers pass, fail and total',
        );
      } else if (parsed.total === 0) {
        errors.push(
          'assertions.json total is 0: a round with no executed assertion has no structured verdict',
        );
      } else if (parsed.total !== parsed.pass + parsed.fail) {
        errors.push(
          `assertions.json is inconsistent: total ${parsed.total} != pass ${parsed.pass} + fail ${parsed.fail}`,
        );
      } else {
        counts = { pass: parsed.pass, fail: parsed.fail, total: parsed.total };
        const ledger = parsed.failures;
        if (ledger !== undefined) {
          ledgerPresent = true;
          if (!Array.isArray(ledger)) {
            errors.push(
              'assertions.json failures must be an array of { id, attribution } entries',
            );
          } else if (
            ledger.some(
              (entry) =>
                !entry ||
                typeof entry.id !== 'string' ||
                entry.id.trim() === '' ||
                !ATTRIBUTIONS.includes(entry.attribution),
            )
          ) {
            errors.push(
              `assertions.json failures entries each need an id and an attribution of ${ATTRIBUTIONS.join(' | ')}`,
            );
          } else if (ledger.length !== counts.fail) {
            errors.push(
              `assertions.json lists ${ledger.length} failure${ledger.length === 1 ? '' : 's'} but counts fail ${counts.fail}: the ledger and the count must agree`,
            );
          } else {
            attributions = ledger.map((entry) => entry.attribution);
          }
        }
        // Gate counts are the repo's existing tests, kept apart so that
        // pass/fail/total measure what this round wrote. The messages carry
        // no suite name: the publisher forwards error lines to its log.
        const gates = parsed.gates;
        // The safe-integer ceiling keeps parity with the publisher's jq:
        // a JSON literal like 1e309 parses to Infinity here, while jq
        // clamps it to a finite double that would otherwise pass.
        const isCount = (value) =>
          Number.isInteger(value) &&
          value >= 0 &&
          value <= Number.MAX_SAFE_INTEGER;
        // Blank means JSON whitespace only: trim() and jq's \S disagree on
        // U+0085 and U+FEFF.
        const gatesValid =
          Array.isArray(gates) &&
          gates.every(
            (gate) =>
              !!gate &&
              typeof gate.suite === 'string' &&
              /[^ \t\n\r]/.test(gate.suite) &&
              isCount(gate.pass) &&
              isCount(gate.fail) &&
              (gate.skipped === undefined || isCount(gate.skipped)),
          );
        if (gates !== undefined && !gatesValid) {
          errors.push(
            'assertions.json gates must be an array of { suite, pass, fail } entries with non-negative integer counts (skipped optional)',
          );
        }
        // Only recorded results silence the size warning: an empty list, or
        // entries that count nothing, moved no suite out of the counts.
        const gateResults = gatesValid
          ? gates.reduce((sum, gate) => sum + gate.pass + gate.fail, 0)
          : 0;
        if (counts.total > SUITE_SIZED_TOTAL && gateResults === 0) {
          warnings.push(
            `assertions.json counts ${counts.total} assertions and records no gate results: an existing test suite's results belong in gates, not in pass, fail and total`,
          );
        }
      }
    }
  }

  if (verdict === 'merge-ready' && counts && counts.fail > 0) {
    errors.push(
      `merge-ready with ${counts.fail} failed assertion${counts.fail === 1 ? '' : 's'}: expected A/B control reds count as passes, so a real fail contradicts the verdict`,
    );
  }

  // The counting rule the prose taught only halfway: an A/A control proves a
  // red is environmental, and nothing said how to count it afterwards. A round
  // booked the same host red twice — head and its base control — and published
  // `findings` while its own verdict line said neither reason was a PR defect.
  if (counts && counts.fail > 0) {
    const plural = counts.fail === 1 ? '' : 's';
    if (attributions === null && !ledgerPresent) {
      warnings.push(
        `assertions.json carries no failures ledger for ${counts.fail} failed assertion${plural}: add failures[].attribution (${ATTRIBUTIONS.join(' | ')}) so a red the PR did not cause cannot decide the verdict`,
      );
    } else if (
      attributions !== null &&
      !attributions.includes('pr') &&
      (verdict === 'findings' || verdict === 'blocked')
    ) {
      errors.push(
        `${verdict} with ${counts.fail} failed assertion${plural} and none attributed to the PR (${[...new Set(attributions)].join(', ')}): re-encode an A/A-proven environment red as an expected-red pass and move the lost coverage to Not covered, and report a harness fault as inconclusive`,
      );
    }
  }

  if (expectedReviewSha256 === null && verdict === 'merge-ready') {
    errors.push(
      'merge-ready is not allowed when host --context recorded reviewSha256=null (review snapshot fetch failed): re-run prepare to capture review state or degrade verdict to inconclusive',
    );
  }
  // The publish lane is the surface that turns a verdict into a published
  // "verified" claim, so it must never run without the host context that makes
  // the review-coverage rules fire. Other invocations stay advisory.
  if (publishLane && !hasHostContext && verdict === 'merge-ready') {
    errors.push(
      'merge-ready on the publish lane requires a host --context snapshot: without it no review-coverage rule can run, so the round cannot be published as verified',
    );
  }
  if (hasHostContext && expectedReviewSha256 === undefined) {
    const legacyMsg =
      'the bound host --context snapshot predates reviewSha256: re-run verify-pr-prepare.mjs to bind the review snapshot digest';
    warnings.push(legacyMsg);
    if (verdict === 'merge-ready') {
      errors.push(`merge-ready is not allowed because ${legacyMsg}`);
    }
  }
  if (
    typeof expectedReviewSha256 === 'string' &&
    (reviewThreadsText === null || reviewThreadsText === undefined)
  ) {
    if (verdict === 'merge-ready') {
      errors.push(
        'merge-ready requires --review-threads matching reviewSha256 recorded in the bound host --context snapshot',
      );
    } else {
      warnings.push(
        'host --context recorded reviewSha256, but --review-threads was not passed to verify blocking review coverage',
      );
    }
  }

  const readableReportText = unreadableKeys.has('report')
    ? null
    : (files.report ?? null);
  const readableCommentText = unreadableKeys.has('comment')
    ? null
    : (files.comment ?? null);
  if (reviewThreadsText !== null && reviewThreadsText !== undefined) {
    const reviewCheck = checkReviewThreads(reviewThreadsText, {
      coordinates,
      verifiedHead: expectedHead,
    });
    errors.push(...reviewCheck.errors);
    if (reviewCheck.errors.length === 0) {
      if (reviewCheck.hardTruncations.length > 0) {
        const msg = `--review-threads snapshot is truncated (${reviewCheck.hardTruncations.join('; ')}): older review comments outside the GraphQL window cannot be verified mechanically`;
        if (verdict === 'merge-ready') {
          errors.push(
            `merge-ready is not allowed when ${msg}; degrade verdict to inconclusive`,
          );
        } else {
          warnings.push(msg);
        }
      }
      if (reviewCheck.windowTruncations.length > 0) {
        let notCoveredSection = '';
        if (typeof readableReportText === 'string') {
          const { lines: rLines, fenced: rFenced } =
            scanMarkdownVisibility(readableReportText);
          let sectionLevel = 0;
          const captured = [];
          for (let li = 0; li < rLines.length; li++) {
            if (rFenced[li]) continue;
            const ln = rLines[li];
            const hMatch = /^\s*(#{1,6})\s+(.*)$/.exec(ln);
            if (sectionLevel === 0) {
              if (
                hMatch &&
                /(?:\bnot\s+covered\b|未覆盖)/i.test(
                  hMatch[2].replace(/[*_~`]/g, ''),
                )
              ) {
                sectionLevel = hMatch[1].length;
                captured.push(ln);
              } else if (
                // `\b` never holds after a CJK character, so the bold Chinese
                // spelling needs the same non-word lookahead the other
                // CJK-aware matchers use.
                /^\s*\*\*(?:not\s+covered\b|未覆盖(?![\w]))/i.test(ln)
              ) {
                sectionLevel = 7;
                captured.push(ln);
              }
            } else {
              if (hMatch && hMatch[1].length <= sectionLevel) break;
              captured.push(ln);
            }
          }
          notCoveredSection = captured.join('\n');
        }
        const structuredHasKind = (kind) =>
          Array.isArray(notCoveredEntries) &&
          notCoveredEntries.some(
            (e) =>
              e &&
              typeof e === 'object' &&
              e.kind === kind &&
              typeof e.detail === 'string' &&
              e.detail.trim() !== '',
          );
        const proseDisclosesKind = (kind) => {
          if (notCoveredSection === '') return false;
          const subjectRe =
            kind === 'issueComments'
              ? /(?:\b(?:issue\s*comments?|top[- ]level\s+comments?|comments?)\b|评论)/i
              : /(?:\b(?:formal\s+)?reviews?\b|\breview\s+bod(?:y|ies)\b|评审|复评)/i;
          const boundRe = new RegExp(
            `(?:\\b${GRAPHQL_WINDOW_LIMIT}\\b|最新\\s*${GRAPHQL_WINDOW_LIMIT})`,
            'i',
          );
          // Co-occurrence of a subject word and `GRAPHQL_WINDOW_LIMIT` certifies
          // nothing: the entry must also state the TRUNCATION the checker
          // detected, in the same entry, so a bullet about a "100-line fixture"
          // cannot stand in for "104 comments were truncated to the latest 100".
          const truncationRe = new RegExp(
            `(?:truncat\\w*|snapshot\\w*|only\\s+the\\s+latest|latest\\s+${GRAPHQL_WINDOW_LIMIT}|not\\s+(?:been\\s+)?(?:read|fetched|reviewed)|仅|只|快照|截断|未(?:被)?(?:读取|抓取|复核))`,
            'i',
          );
          return notCoveredSection
            .split(/\n\s*\n|\n(?=\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+))/)
            .some(
              (entry) =>
                subjectRe.test(entry) &&
                boundRe.test(entry) &&
                truncationRe.test(entry),
            );
        };
        for (const wt of reviewCheck.windowTruncations) {
          const msg = `--review-threads snapshot is truncated (${wt.message})`;
          warnings.push(msg);
          // Prose co-occurrence certifies nothing: an unrelated "2000-line log"
          // bullet mentions a subject, `100` and `truncation` too. Only the
          // structured entry is authoritative; prose is advisory.
          if (verdict === 'merge-ready' && !structuredHasKind(wt.kind)) {
            errors.push(
              `merge-ready requires { kind: "${wt.kind}", detail } in assertions.json notCovered for the detected window truncation: ${msg}`,
            );
          } else if (
            verdict === 'merge-ready' &&
            !proseDisclosesKind(wt.kind)
          ) {
            warnings.push(
              `the Not covered section does not name the ${wt.kind} window in prose; the structured notCovered entry is what the gate reads`,
            );
          }
        }
      }
      const coverageCheck = checkReviewCoverage(
        reviewCoverage,
        reviewCheck.items,
        {
          verdict,
          reportText: readableReportText,
          commentText: readableCommentText,
          knownUrls: reviewCheck.knownUrls,
          prCommitOids,
          hasHostContext,
        },
      );
      errors.push(...coverageCheck.errors);
      warnings.push(...coverageCheck.warnings);
    }
  } else if (reviewCoverage !== undefined) {
    const coverageCheck = checkReviewCoverage(reviewCoverage, null, {
      verdict,
      reportText: readableReportText,
      commentText: readableCommentText,
      prCommitOids,
      hasHostContext,
    });
    errors.push(...coverageCheck.errors);
    warnings.push(...coverageCheck.warnings);
  }

  errors.push(...checkMutationCoverage(files.mutations).errors);
  let effectiveRequiredClass = requiredExecutionClass;
  if (trustClassification !== undefined) {
    const tcCheck = checkTrustClassification(trustClassification, expectedHead);
    errors.push(...tcCheck.errors);
    if (
      tcCheck.requiredExecutionClass === 'hardware-isolated' ||
      effectiveRequiredClass === null
    ) {
      effectiveRequiredClass = tcCheck.requiredExecutionClass;
    }
  }
  let executionRecord = null;
  let actualExecutionRecordSha256 = null;
  if (executionRecordText !== null && executionRecordText !== undefined) {
    actualExecutionRecordSha256 = createHash('sha256')
      .update(executionRecordText, 'utf8')
      .digest('hex');
    const execCheck = checkExecutionRecord(executionRecordText, {
      expectedBase,
      expectedHead,
      coordinates,
      expectedSha256: executionRecordSha256,
      actualSha256: actualExecutionRecordSha256,
      expectedContextSha256,
      requiredExecutionClass: effectiveRequiredClass,
    });
    errors.push(...execCheck.errors);
    executionRecord = execCheck.record;
    if (
      executionRecord &&
      trustClassification &&
      typeof trustClassification === 'object' &&
      typeof trustClassification.prTrust === 'string' &&
      trustClassification.prTrust &&
      executionRecord.prTrust !== trustClassification.prTrust
    ) {
      errors.push(
        `execution-record.json prTrust (${JSON.stringify(executionRecord.prTrust)}) does not match host trustClassification.prTrust (${JSON.stringify(trustClassification.prTrust)})`,
      );
    }
  }

  if (
    effectiveRequiredClass === 'hardware-isolated' &&
    files.boundary &&
    files.boundary.trim() !== ''
  ) {
    try {
      const b = JSON.parse(files.boundary);
      if (b && typeof b === 'object' && b.mode === 'container') {
        errors.push(
          'boundary.json mode container violates host context requirement executionClass=hardware-isolated',
        );
      }
    } catch {
      // Malformed boundary.json is reported by checkBoundary below.
    }
  }

  const boundaryAbsent =
    files.boundary === null ||
    files.boundary === undefined ||
    files.boundary.trim() === '';
  if (unreadableKeys.has('boundary')) {
    // The declaration itself is unreadable; already reported.
  } else if (publisherOwnsBoundary && boundaryAbsent && !executionRecord) {
    warnings.push(
      'boundary.json is absent on the CI entry path ($QWEN_VERIFY_CONTEXT): the publish job (CI lane) or the host check step (container recipe) writes the declaration before the verdict is trusted',
    );
  } else {
    // An unreadable gate record is reported separately, but it must not
    // suppress the declaration's own defects (R12 deferred). Its gate-missing
    // error would duplicate the unreadable report, so drop that one error.
    const gateUnreadable = unreadableKeys.has('boundaryGate');
    const boundaryErrors = checkBoundary(files.boundary, files.boundaryGate, {
      publishLane,
      coordinates,
      executionRecord,
      executionRecordSha256:
        executionRecordSha256 ?? actualExecutionRecordSha256,
    }).errors.filter(
      (error) =>
        !(gateUnreadable && error.startsWith('boundary-gate.json is missing')),
    );
    // The publisher owns the gate record too: on the CI entry path a
    // round-authored container declaration whose gate run has not happened
    // yet is the same expected gap as an absent declaration, not a refusal
    // the round can clear — the publish job writes its own ci-lane record.
    const gateAbsent =
      files.boundaryGate === null ||
      files.boundaryGate === undefined ||
      files.boundaryGate.trim() === '';
    for (const error of boundaryErrors) {
      if (
        publisherOwnsBoundary &&
        gateAbsent &&
        error.startsWith('boundary-gate.json is missing')
      ) {
        warnings.push(
          'boundary-gate.json is absent on the CI entry path ($QWEN_VERIFY_CONTEXT): the publish job writes its ci-lane record before it trusts the verdict',
        );
      } else {
        errors.push(error);
      }
    }
  }

  // The report's Boundary disclosure is compared against the recorded
  // mode when a usable declaration exists; on the CI entry path the
  // publish job writes it later, so there is nothing to compare yet.
  let boundaryMode = null;
  let boundaryBackend = null;
  if (files.boundary && files.boundary.trim() !== '') {
    try {
      const declared = JSON.parse(files.boundary);
      if (
        declared &&
        typeof declared === 'object' &&
        BOUNDARY_MODES.includes(declared.mode)
      ) {
        boundaryMode = declared.mode;
        boundaryBackend =
          typeof declared.backend === 'string' ? declared.backend : null;
      }
    } catch {
      // checkBoundary already reports the invalid JSON.
    }
  }

  const isHostBackedProviderVm =
    boundaryMode === 'vm' &&
    (boundaryBackend === 'provider-vm' ||
      executionRecord?.backend === 'provider-vm');

  const effectiveHead =
    expectedHead ??
    (FULL_OID_RE.test(executionRecord?.headRefOid ?? '')
      ? executionRecord.headRefOid
      : null);

  // Validate every entry in assertions.json fidelityAxes strictly whenever the
  // array is present: reject non-objects, non-canonical/unknown axis names,
  // duplicate axes (no silent Map overwrite), and empty arrays under merge-ready.
  const declaredAxes = new Map();
  let fidelityAxesEntriesValid = true;
  if (Array.isArray(fidelityAxes)) {
    if (verdict === 'merge-ready' && fidelityAxes.length === 0) {
      fidelityAxesEntriesValid = false;
      errors.push(
        'assertions.json fidelityAxes must not be an empty array: omit it when transform="none" or record all five axes',
      );
    }
    for (const entry of fidelityAxes) {
      if (!isPlainObject(entry)) {
        fidelityAxesEntriesValid = false;
        errors.push(
          'assertions.json fidelityAxes entries must each be an object with { axis, measured, logicalBytes }',
        );
        continue;
      }
      if (
        typeof entry.axis !== 'string' ||
        !FIDELITY_AXES.includes(entry.axis)
      ) {
        fidelityAxesEntriesValid = false;
        errors.push(
          `assertions.json fidelityAxes has invalid axis ${JSON.stringify(entry.axis)}: expected exact identifier (${FIDELITY_AXES.join(' | ')})`,
        );
        continue;
      }
      if (declaredAxes.has(entry.axis)) {
        fidelityAxesEntriesValid = false;
        errors.push(
          `assertions.json fidelityAxes lists duplicate axis ${JSON.stringify(entry.axis)}`,
        );
        continue;
      }
      declaredAxes.set(entry.axis, entry);
    }
  }

  // Root execution (uid=0) skips non-root permission, chown, and ownership-
  // warning paths (`metadata`, and optionally `file-type` / `inode-topology`).
  // `content` is unaffected by root and CANNOT discharge the gate; `sparse-layout`
  // must be measured with real sparse bytes on every lane; and an axis cannot
  // simultaneously be certified `measured: true` and disclosed `kind: "root-only"`.
  const ROOT_AFFECTED_AXES = ['metadata', 'file-type', 'inode-topology'];
  // Enforce mutual exclusion on ANY lane/uid: an axis cannot simultaneously be
  // certified `measured: true` in fidelityAxes and disclosed as `kind: "root-only"`.
  if (verdict === 'merge-ready' && Array.isArray(notCoveredEntries)) {
    for (const e of notCoveredEntries) {
      if (
        isPlainObject(e) &&
        e.kind === 'root-only' &&
        typeof e.axis === 'string' &&
        declaredAxes.get(e.axis)?.measured === true
      ) {
        errors.push(
          `assertions.json contradicts itself: axis ${JSON.stringify(e.axis)} cannot be both measured:true in fidelityAxes and disclosed as kind:"root-only" in notCovered`,
        );
      }
    }
  }
  // Track numeric uid from boundary-gate.json so fidelity-probe.json can be
  // cross-checked against the isolation gate's real kernel uid.
  let boundaryGateUid = null;
  if (
    boundaryMode === 'container' &&
    files.boundaryGate &&
    files.boundaryGate.trim() !== ''
  ) {
    try {
      const parsedGate = JSON.parse(files.boundaryGate);
      if (isPlainObject(parsedGate) && typeof parsedGate.uid === 'number') {
        boundaryGateUid = parsedGate.uid;
      }
      if (isPlainObject(parsedGate) && parsedGate.uid === 0) {
        warnings.push(
          'boundary-gate.json records uid=0 (root) inside the verification container: root bypasses non-root permission, chown, and ownership-warning code paths (such as debugfs rdump ownership warnings); run the container with --user "$(id -u):$(id -g)" or explicitly exercise non-root paths and record any root-only coverage under Not covered',
        );
        const rootOnlyEntries = Array.isArray(notCoveredEntries)
          ? notCoveredEntries.filter(
              (e) => isPlainObject(e) && e.kind === 'root-only',
            )
          : [];
        if (verdict === 'merge-ready') {
          const validRootOnlyAxes = new Set();
          for (const e of rootOnlyEntries) {
            const hasDetail =
              typeof e.detail === 'string' && e.detail.trim() !== '';
            if (
              typeof e.axis !== 'string' ||
              !ROOT_AFFECTED_AXES.includes(e.axis) ||
              !hasDetail
            ) {
              errors.push(
                `assertions.json notCovered root-only entry for axis ${JSON.stringify(e.axis)} is invalid: root-only entries must each carry a root-affected axis (${ROOT_AFFECTED_AXES.join(' | ')}) and a non-empty detail string (content cannot discharge the root-only gate; sparse-layout must be measured on every lane)`,
              );
              continue;
            }
            if (declaredAxes.get(e.axis)?.measured === true) {
              continue;
            }
            validRootOnlyAxes.add(e.axis);
          }
          if (rootOnlyEntries.length === 0) {
            errors.push(
              'merge-ready with boundary-gate.json uid=0 requires { kind: "root-only", axis: "metadata", detail } in assertions.json notCovered for each unmeasured root-affected axis (metadata required; file-type/inode-topology when affected): root skips non-root permission, chown and ownership-warning paths; sparse-layout must be measured with real sparse bytes on every lane',
            );
          } else if (!validRootOnlyAxes.has('metadata')) {
            errors.push(
              'merge-ready with boundary-gate.json uid=0 requires { kind: "root-only", axis: "metadata", detail } in assertions.json notCovered because root unconditionally bypasses non-root ownership and permission paths',
            );
          }
        }
      }
    } catch {
      // Malformed boundary-gate.json is reported by checkBoundary above.
    }
  }

  // R6-1: Every merge-ready round must explicitly declare `transform` in
  // assertions.json ("none" | "extract-repack" | "full-differential-oracle")
  // AND a matching structured `**Transform.** <value>` line in report.md's
  // Methodology section. Host-held `fidelityTriggerPaths` (computed by
  // prepare from the PR git diff, independent of round prose) prevents a
  // transform-touching PR from silently opting out via transform="none".
  if (verdict === 'merge-ready' && !fidelityAxesMalformed) {
    if (transformError === null && transform === null) {
      errors.push(
        'merge-ready requires assertions.json transform ("none" | "extract-repack" | "full-differential-oracle")',
      );
    }
    if (readableReportText !== null) {
      const reportTransform = extractMethodologyTransform(readableReportText);
      if (!reportTransform.present) {
        errors.push(
          'report.md Methodology must include a **Transform.** line declaring none | extract-repack | full-differential-oracle matching assertions.json transform',
        );
      } else if (reportTransform.conflicting) {
        errors.push(
          'report.md Methodology contains conflicting **Transform.** declarations',
        );
      } else if (
        !['none', 'extract-repack', 'full-differential-oracle'].includes(
          reportTransform.normalized,
        )
      ) {
        errors.push(
          `report.md **Transform.** declares unknown transform ${JSON.stringify(reportTransform.raw)}: expected none | extract-repack | full-differential-oracle`,
        );
      } else if (
        transform !== null &&
        reportTransform.normalized !== transform
      ) {
        errors.push(
          `report.md **Transform.** declares "${reportTransform.normalized}" but assertions.json declares transform="${transform}"`,
        );
      }
    }
    if (transform === 'none') {
      // R6-1: fail closed whenever a review-bound host --context cannot supply
      // an array of changed-path triggers (BOTH explicit `null` AND omitted
      // `undefined`), while keeping pre-reviewSha256 legacy snapshots working
      // and preserving single-line reviewSha256=null awk error routing (when
      // expectedReviewSha256 === null, the reviewSha256=null refusal already
      // blocks merge-ready fail-closed).
      if (
        expectedReviewSha256 !== null &&
        (fidelityTriggerPaths === null ||
          (hasHostContext &&
            expectedReviewSha256 !== undefined &&
            !Array.isArray(fidelityTriggerPaths)))
      ) {
        errors.push(
          'host --context could not compute changed paths (fidelityTriggerPaths is missing or null): merge-ready cannot certify transform="none" fail-closed — re-run prepare/publish metadata fetch',
        );
      } else if (
        Array.isArray(fidelityTriggerPaths) &&
        fidelityTriggerPaths.length > 0
      ) {
        errors.push(
          `host --context recorded extract-repack / image-derivation diff paths (${fidelityTriggerPaths.join(', ')}): merge-ready cannot opt out with transform="none" — run five-axis fidelity measurement with transform="extract-repack" or "full-differential-oracle"`,
        );
      }
      if (Array.isArray(fidelityAxes) && fidelityAxes.length > 0) {
        errors.push(
          'assertions.json declares transform="none", but also carries non-empty fidelityAxes',
        );
      } else if (
        readableReportText !== null &&
        reportClaimsFidelityTransform(readableReportText)
      ) {
        warnings.push(
          'assertions.json declares transform="none", but report.md prose mentions extract-repack or image-derivation tooling: confirm no transform occurred or set transform="extract-repack" with five-axis fidelityAxes',
        );
      }
    }
  }

  // Both transform protocols (`extract-repack` and `full-differential-oracle`)
  // prove image fidelity, so neither label may waive the five-axis measurements,
  // head binding (`measuredAt` / `fidelityAxesHead` matching verified head),
  // or independent probe artifact binding (`fidelity-probe.json` / `--fidelity-probe`).
  if (
    verdict === 'merge-ready' &&
    !fidelityAxesMalformed &&
    fidelityAxesEntriesValid &&
    (transform === 'extract-repack' || transform === 'full-differential-oracle')
  ) {
    // R8-1 + deferred 7886: bind transform rounds directly to host/explicit
    // `expectedHead` (never scraping OIDs from free-form report prose).
    const bindingHead = effectiveHead;
    if (bindingHead === null) {
      errors.push(
        `merge-ready on a ${transform} round requires a verified headRefOid in --context (expectedHead) to bind fidelityAxes and --fidelity-probe`,
      );
    }
    const missing = FIDELITY_AXES.filter((axis) => {
      const row = declaredAxes.get(axis);
      if (!row || row.measured !== true) return true;
      if (
        typeof row.logicalBytes !== 'number' ||
        !Number.isSafeInteger(row.logicalBytes) ||
        row.logicalBytes <= 0
      ) {
        return true;
      }
      if (axis !== 'sparse-layout') return false;
      return !(
        row.sparse === true &&
        Number.isSafeInteger(row.sparseBytes) &&
        row.sparseBytes >= 0 &&
        row.sparseBytes < row.logicalBytes
      );
    });
    if (missing.length > 0) {
      errors.push(
        `merge-ready on a ${transform} round requires assertions.json fidelityAxes to measure a real difference on every axis (including sparse-layout); missing or vacuous: ${missing.join(', ')}`,
      );
    }
    if (fidelityAxesHeadError === null) {
      for (const axis of FIDELITY_AXES) {
        const row = declaredAxes.get(axis);
        if (!row) continue;
        const axisHead =
          row.measuredAt !== undefined ? row.measuredAt : fidelityAxesHead;
        if (axisHead === null || axisHead === undefined) {
          errors.push(
            `merge-ready on a ${transform} round requires fidelityAxes axis ${JSON.stringify(axis)} to carry measuredAt (or top-level fidelityAxesHead) bound to the verified head`,
          );
          continue;
        }
        if (
          typeof axisHead !== 'string' ||
          !/^[0-9a-f]{7,40}$/i.test(axisHead.trim())
        ) {
          errors.push(
            `assertions.json fidelityAxes axis ${JSON.stringify(axis)} has invalid measuredAt ${JSON.stringify(axisHead)}: expected 7-40 hex commit OID`,
          );
          continue;
        }
        const trimmedHead = axisHead.trim();
        if (
          fidelityAxesHead !== null &&
          row.measuredAt !== undefined &&
          !sameCommit(fidelityAxesHead, trimmedHead)
        ) {
          errors.push(
            `assertions.json fidelityAxes axis ${JSON.stringify(axis)} measuredAt ${trimmedHead} disagrees with fidelityAxesHead ${fidelityAxesHead}`,
          );
          continue;
        }
        if (bindingHead !== null && !sameCommit(bindingHead, trimmedHead)) {
          errors.push(
            `assertions.json fidelityAxes axis ${JSON.stringify(axis)} is bound to ${trimmedHead}, which does not match verified head ${bindingHead}`,
          );
        }
      }
    }

    // R8-1: Bind every declared axis in fidelityAxes to an independently
    // measured, host-held `--fidelity-probe` artifact (never a round-written
    // file inside the PR-writable artifact directory). Shape-only declarations
    // or a missing host probe fail closed and name the exact failing axis.
    if (transformRecordError === null && transformRecord === null) {
      errors.push(
        `merge-ready on a ${transform} round requires assertions.json transformRecord { sourcePath, targetPath } matching --fidelity-probe sourceRealpath and targetRealpath`,
      );
    }
    const rawProbe =
      typeof fidelityProbeText === 'string' ? fidelityProbeText : null;
    if (rawProbe === null || rawProbe.trim() === '') {
      errors.push(
        `merge-ready on a ${transform} round requires a host-bound --fidelity-probe measurement artifact binding all five axes (${FIDELITY_AXES.join(', ')}): run scripts/verify-pr-fidelity-probe.mjs --source <src> --target <dst> --head <sha> --out <host-path>/fidelity-probe.json and pass --fidelity-probe + --fidelity-probe-sha256`,
      );
    } else {
      let parsedProbe = null;
      try {
        parsedProbe = JSON.parse(rawProbe);
      } catch {
        errors.push('fidelity-probe.json is not valid JSON');
      }
      if (parsedProbe !== null) {
        if (
          !isPlainObject(parsedProbe) ||
          parsedProbe.schema !== FIDELITY_PROBE_SCHEMA
        ) {
          errors.push(
            `fidelity-probe.json schema must be ${JSON.stringify(FIDELITY_PROBE_SCHEMA)}`,
          );
        } else {
          // Verify manifestSha256 over the canonical probe payload.
          const canonicalPayload = {
            schema: parsedProbe.schema,
            headRefOid: parsedProbe.headRefOid,
            uid: parsedProbe.uid,
            sourceRealpath: parsedProbe.sourceRealpath,
            targetRealpath: parsedProbe.targetRealpath,
            axes: parsedProbe.axes,
          };
          const expectedManifestSha = createHash('sha256')
            .update(JSON.stringify(canonicalPayload), 'utf8')
            .digest('hex');
          if (
            typeof parsedProbe.manifestSha256 !== 'string' ||
            parsedProbe.manifestSha256.toLowerCase() !== expectedManifestSha
          ) {
            errors.push(
              'fidelity-probe.json manifestSha256 does not match its payload (probe record was edited or forged)',
            );
          }
          if (
            typeof parsedProbe.headRefOid !== 'string' ||
            !/^[0-9a-f]{7,40}$/i.test(parsedProbe.headRefOid.trim())
          ) {
            errors.push(
              `fidelity-probe.json headRefOid is invalid (${JSON.stringify(parsedProbe.headRefOid)})`,
            );
          } else if (
            bindingHead !== null &&
            !sameCommit(bindingHead, parsedProbe.headRefOid.trim())
          ) {
            errors.push(
              `fidelity-probe.json headRefOid ${parsedProbe.headRefOid.trim()} does not match verified head ${bindingHead}`,
            );
          }
          const srcPath =
            typeof parsedProbe.sourceRealpath === 'string'
              ? parsedProbe.sourceRealpath.trim()
              : '';
          const dstPath =
            typeof parsedProbe.targetRealpath === 'string'
              ? parsedProbe.targetRealpath.trim()
              : '';
          const normSrc = srcPath.replace(/[\\/]+$/, '');
          const normDst = dstPath.replace(/[\\/]+$/, '');
          if (
            !normSrc ||
            !normDst ||
            normSrc === normDst ||
            normDst.startsWith(`${normSrc}/`) ||
            normDst.startsWith(`${normSrc}\\`) ||
            normSrc.startsWith(`${normDst}/`) ||
            normSrc.startsWith(`${normDst}\\`)
          ) {
            errors.push(
              'fidelity-probe.json sourceRealpath and targetRealpath must be distinct non-overlapping directories (validating the extract directory against itself is refused)',
            );
          }
          // R8-1: tie the host probe's sourceRealpath/targetRealpath directly
          // to the round's declared `assertions.json transformRecord` and bind
          // visible `report.md` text (HTML comments stripped) to the probe's
          // `manifestSha256` prefix so a probe run against two unrelated trees
          // cannot certify an unmeasured repack.
          if (
            transformRecordError === null &&
            transformRecord !== null &&
            (normSrc !== transformRecord.sourcePath ||
              normDst !== transformRecord.targetPath)
          ) {
            errors.push(
              `fidelity-probe.json paths (${normSrc} -> ${normDst}) do not match assertions.json transformRecord (${transformRecord.sourcePath} -> ${transformRecord.targetPath})`,
            );
          }
          if (
            readableReportText !== null &&
            typeof parsedProbe.manifestSha256 === 'string' &&
            /^[0-9a-f]{64}$/i.test(parsedProbe.manifestSha256)
          ) {
            const fullManifestSha = parsedProbe.manifestSha256.toLowerCase();
            const visibleReport = scanMarkdownVisibility(readableReportText)
              .lines.join('\n')
              .toLowerCase();
            const hexTokens =
              visibleReport.match(
                /(?<![0-9a-f])[0-9a-f]{12,64}(?![0-9a-f])/g,
              ) ?? [];
            if (!hexTokens.some((tok) => fullManifestSha.startsWith(tok))) {
              errors.push(
                `report.md must cite the host fidelity probe manifestSha256 prefix (${fullManifestSha.slice(0, 12)}) to bind the report to the measured transform`,
              );
            }
          }
          if (boundaryGateUid !== null && parsedProbe.uid !== boundaryGateUid) {
            errors.push(
              `fidelity-probe.json uid (${JSON.stringify(parsedProbe.uid)}) disagrees with boundary-gate.json uid (${boundaryGateUid})`,
            );
          }
          const probeAxes = isPlainObject(parsedProbe.axes)
            ? parsedProbe.axes
            : null;
          for (const axis of FIDELITY_AXES) {
            const pAxis = probeAxes?.[axis];
            if (!isPlainObject(pAxis)) {
              errors.push(
                `fidelity-probe.json is missing measurement binding for axis ${JSON.stringify(axis)}`,
              );
              continue;
            }
            if (pAxis.passed !== true) {
              errors.push(
                `fidelity-probe.json binding failed for axis ${JSON.stringify(axis)}: probe recorded passed=${JSON.stringify(pAxis.passed)}`,
              );
              continue;
            }
            if (pAxis.mismatches !== 0) {
              errors.push(
                `fidelity-probe.json binding failed for axis ${JSON.stringify(axis)}: probe recorded mismatches=${JSON.stringify(pAxis.mismatches)}`,
              );
              continue;
            }
            const declRow = declaredAxes.get(axis);
            if (
              declRow &&
              Number.isSafeInteger(declRow.logicalBytes) &&
              pAxis.logicalBytes !== declRow.logicalBytes
            ) {
              errors.push(
                `fidelity-probe.json axis ${JSON.stringify(axis)} logicalBytes (${pAxis.logicalBytes}) disagrees with assertions.json fidelityAxes (${declRow.logicalBytes})`,
              );
            }
            if (axis === 'file-type') {
              const observedTypes = Array.isArray(pAxis.nonRegularTypesObserved)
                ? pAxis.nonRegularTypesObserved
                : [];
              const missingTypes = Array.isArray(pAxis.missingRequiredTypes)
                ? pAxis.missingRequiredTypes
                : [];
              if (
                observedTypes.length < 1 ||
                !observedTypes.includes('symlink') ||
                (pAxis.fifoSupported !== false &&
                  !observedTypes.includes('fifo')) ||
                missingTypes.length > 0
              ) {
                errors.push(
                  'fidelity-probe.json binding failed for axis "file-type": probe must observe both symlink and fifo (when mkfifo is supported) rather than a symlink-only fixture',
                );
              }
            } else if (axis === 'inode-topology') {
              if (
                !Number.isSafeInteger(pAxis.hardlinkGroupsExpected) ||
                pAxis.hardlinkGroupsExpected < 1 ||
                pAxis.hardlinkGroupsPreserved !==
                  pAxis.hardlinkGroupsExpected ||
                pAxis.hardlinkGroupsUnexpected !== 0
              ) {
                errors.push(
                  'fidelity-probe.json binding failed for axis "inode-topology": probe must bidirectionally preserve at least one hardlink group with zero unexpected merged groups',
                );
              }
            } else if (axis === 'metadata') {
              if (parsedProbe.uid === 0 || boundaryGateUid === 0) {
                errors.push(
                  'fidelity-probe.json binding failed for axis "metadata": probe ran as uid=0 (root), which cannot certify non-root ownership and permission preservation',
                );
              } else if (
                pAxis.xattrsSupported !== true ||
                !Number.isSafeInteger(pAxis.xattrsObservedCount) ||
                pAxis.xattrsObservedCount < 1
              ) {
                errors.push(
                  'fidelity-probe.json binding failed for axis "metadata": probe must verify extended attributes (xattrsSupported=true and >=1 observed xattr)',
                );
              }
            } else if (axis === 'content') {
              if (
                !Number.isSafeInteger(pAxis.filesChecked) ||
                pAxis.filesChecked < 1 ||
                typeof pAxis.sha256Before !== 'string' ||
                typeof pAxis.sha256After !== 'string' ||
                !/^[0-9a-f]{64}$/i.test(pAxis.sha256Before) ||
                !/^[0-9a-f]{64}$/i.test(pAxis.sha256After) ||
                pAxis.sha256Before.toLowerCase() !==
                  pAxis.sha256After.toLowerCase()
              ) {
                errors.push(
                  'fidelity-probe.json binding failed for axis "content": probe must verify matching 64-hex content manifests across >=1 regular file',
                );
              }
            } else if (axis === 'sparse-layout') {
              if (
                !Number.isSafeInteger(pAxis.sparseFilesChecked) ||
                pAxis.sparseFilesChecked < 1 ||
                !Number.isSafeInteger(pAxis.allocatedBytes) ||
                !Number.isSafeInteger(pAxis.logicalBytes) ||
                pAxis.allocatedBytes < 0 ||
                pAxis.allocatedBytes >= pAxis.logicalBytes
              ) {
                errors.push(
                  'fidelity-probe.json binding failed for axis "sparse-layout": probe must measure real sparse allocation (0 <= allocatedBytes < logicalBytes)',
                );
              } else if (
                declRow &&
                Number.isSafeInteger(declRow.sparseBytes) &&
                pAxis.allocatedBytes !== declRow.sparseBytes
              ) {
                errors.push(
                  `fidelity-probe.json axis "sparse-layout" allocatedBytes (${pAxis.allocatedBytes}) disagrees with assertions.json sparseBytes (${declRow.sparseBytes})`,
                );
              }
            }
          }
        }
      }
    }
  }

  // Disclose the coordinate-check downgrade: a waiver/vm whose approval
  // permalink was only shape-checked (no trusted repo/pr coordinates) must
  // not read as "the approval was compared against this PR".
  if (
    !publisherOwnsBoundary &&
    (boundaryMode === 'waived' ||
      (boundaryMode === 'vm' && !isHostBackedProviderVm)) &&
    !coordinates
  ) {
    warnings.push(
      "the waiver's approval target was not compared against this PR: no trusted repo/pr coordinates were available, so only the approval permalink's URL shape was checked",
    );
  }

  if (files.report && files.report.trim() !== '') {
    const report = normalizeNewlines(files.report);
    const lead = report
      .split('\n')
      .filter((line) => line.trim() !== '')
      .slice(0, 10);
    if (verdict && !lead.some((line) => line.includes(verdict))) {
      warnings.push(
        `report.md does not state "${verdict}" in its first 10 non-empty lines`,
      );
    }
    const cited = lead.join('\n').match(/\b[0-9a-f]{40}\b/g) ?? [];
    if (effectiveHead) {
      if (!cited.includes(effectiveHead)) {
        warnings.push(
          `report.md does not name the verified head ${effectiveHead} in its first 10 non-empty lines${cited.length > 0 ? ` (it cites ${cited.length} other OID${cited.length === 1 ? '' : 's'})` : ''}`,
        );
      }
    } else if (cited.length === 0) {
      warnings.push(
        'report.md does not name a 40-character head OID in its first 10 non-empty lines',
      );
    }
    warnings.push(...leadShapeWarnings(report, verdict, 'report.md'));
    warnings.push(...boundaryLineWarnings(report, 'report.md', boundaryMode));
  }

  // comment.md is the exact body a local round posts: report content plus
  // the attribution footer. report.md deliberately carries no footer (both
  // publish paths append it at comment time), so this is the only artifact
  // where the footer's presence is checkable. The workflow assembles its own
  // body and never writes this file, so its absence is not a defect.
  if (files.comment && files.comment.trim() !== '') {
    const comment = normalizeNewlines(files.comment);
    warnings.push(...leadShapeWarnings(comment, verdict, 'comment.md'));
    warnings.push(...boundaryLineWarnings(comment, 'comment.md', boundaryMode));
    const lines = comment.split('\n').filter((line) => line.trim() !== '');
    if (!FOOTER.test(lines[lines.length - 1] ?? '')) {
      warnings.push(
        'comment.md does not end with the attribution footer `_— <model> via Qwen Code /verify-pr (v<version>; skill <12-hex>)_`: append the resolved footer before posting — omit it only when the model cannot be resolved',
      );
    }
  }

  if (evidence.length === 0 && !evidenceUnreadable) {
    warnings.push(
      'evidence/ holds no PNG capture: a table is the claim, a capture is the witness',
    );
  }
  for (const name of evidence) {
    if (!KEBAB_PNG.test(name)) {
      warnings.push(
        `evidence/${name} is not a kebab-case caption; the filename becomes the published caption`,
      );
    }
  }

  return { errors, warnings, counts, verdict };
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  let contextPath = null;
  let contextRoot = null;
  let contextSha = null;
  let executionRecordPath = null;
  let executionRecordSha = null;
  let guardPath = null;
  let guardSha = null;
  let guardMaxAgeSec = DEFAULT_GUARD_MAX_AGE_SEC;
  let guardMaxAgeProvided = false;
  let requireGuard = false;
  let reviewThreadsPath = null;
  let reviewThreadsSha = null;
  let fidelityProbePath = null;
  let fidelityProbeSha = null;
  let publishLane = false;
  const positional = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--context') {
      contextPath = argv[++index];
      if (!contextPath) {
        process.stderr.write(
          `verify-pr check: --context requires a snapshot path\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--context-root') {
      contextRoot = argv[++index];
      if (!contextRoot) {
        process.stderr.write(
          `verify-pr check: --context-root requires a path\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--context-sha256') {
      contextSha = argv[++index];
      if (!contextSha || !/^[0-9a-f]{64}$/.test(contextSha)) {
        process.stderr.write(
          `verify-pr check: --context-sha256 requires the 64-hex digest prepare printed\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--execution-record') {
      executionRecordPath = argv[++index];
      if (!executionRecordPath) {
        process.stderr.write(
          `verify-pr check: --execution-record requires a host execution record path\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--execution-record-sha256') {
      executionRecordSha = argv[++index];
      if (!executionRecordSha || !/^[0-9a-f]{64}$/.test(executionRecordSha)) {
        process.stderr.write(
          `verify-pr check: --execution-record-sha256 requires a 64-hex digest\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--guard') {
      guardPath = argv[++index];
      if (!guardPath) {
        process.stderr.write(
          `verify-pr check: --guard requires a host guard verdict path\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--guard-sha256') {
      guardSha = argv[++index];
      if (!guardSha || !/^[0-9a-f]{64}$/.test(guardSha)) {
        process.stderr.write(
          `verify-pr check: --guard-sha256 requires the 64-hex digest guard printed\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--guard-max-age-sec') {
      const rawMaxAge = argv[++index];
      if (!rawMaxAge || !/^\d+$/.test(rawMaxAge)) {
        process.stderr.write(
          `verify-pr check: --guard-max-age-sec requires an integer between 1 and ${MAX_GUARD_AGE_SEC}\n\n${HELP}`,
        );
        return 2;
      }
      const parsedAge = Number(rawMaxAge);
      if (parsedAge < 1 || parsedAge > MAX_GUARD_AGE_SEC) {
        process.stderr.write(
          `verify-pr check: --guard-max-age-sec requires an integer between 1 and ${MAX_GUARD_AGE_SEC}\n\n${HELP}`,
        );
        return 2;
      }
      guardMaxAgeSec = parsedAge;
      guardMaxAgeProvided = true;
    } else if (arg === '--require-guard') {
      requireGuard = true;
    } else if (arg === '--review-threads') {
      reviewThreadsPath = argv[++index];
      if (!reviewThreadsPath) {
        process.stderr.write(
          `verify-pr check: --review-threads requires a host review snapshot path\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--review-threads-sha256') {
      reviewThreadsSha = argv[++index];
      if (!reviewThreadsSha || !/^[0-9a-f]{64}$/.test(reviewThreadsSha)) {
        process.stderr.write(
          `verify-pr check: --review-threads-sha256 requires the 64-hex digest prepare printed\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--fidelity-probe') {
      fidelityProbePath = argv[++index];
      if (
        !fidelityProbePath ||
        !fidelityProbePath.trim() ||
        fidelityProbePath.trim().startsWith('-')
      ) {
        process.stderr.write(
          `verify-pr check: --fidelity-probe requires a host fidelity-probe.json path\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--fidelity-probe-sha256') {
      fidelityProbeSha = argv[++index];
      if (!fidelityProbeSha || !/^[0-9a-f]{64}$/.test(fidelityProbeSha)) {
        process.stderr.write(
          `verify-pr check: --fidelity-probe-sha256 requires the 64-hex digest fidelity-probe printed\n\n${HELP}`,
        );
        return 2;
      }
    } else if (arg === '--publish-lane') {
      // The CI publish job's flag: honors the ci-lane gate record the job
      // writes itself. An argv claim, not an authenticated identity — a
      // local shell passing it makes an operator claim, not proof.
      publishLane = true;
    } else if (arg.startsWith('-')) {
      process.stderr.write(`verify-pr check: unknown option ${arg}\n\n${HELP}`);
      return 2;
    } else {
      positional.push(arg);
    }
  }
  if (contextSha && !contextPath) {
    process.stderr.write(
      `verify-pr check: --context-sha256 binds a --context snapshot; pass --context too\n\n${HELP}`,
    );
    return 2;
  }
  if (executionRecordSha && !executionRecordPath) {
    process.stderr.write(
      `verify-pr check: --execution-record-sha256 binds an --execution-record file; pass --execution-record too\n\n${HELP}`,
    );
    return 2;
  }
  if (guardSha && !guardPath) {
    process.stderr.write(
      `verify-pr check: --guard-sha256 binds a --guard verdict file; pass --guard too\n\n${HELP}`,
    );
    return 2;
  }
  if (guardMaxAgeProvided && !guardPath) {
    process.stderr.write(
      `verify-pr check: --guard-max-age-sec applies to --guard; pass --guard too\n\n${HELP}`,
    );
    return 2;
  }
  if (reviewThreadsSha && !reviewThreadsPath) {
    process.stderr.write(
      `verify-pr check: --review-threads-sha256 binds a --review-threads snapshot; pass --review-threads too\n\n${HELP}`,
    );
    return 2;
  }
  if (fidelityProbeSha && !fidelityProbePath) {
    process.stderr.write(
      `verify-pr check: --fidelity-probe-sha256 binds a --fidelity-probe file; pass --fidelity-probe too\n\n${HELP}`,
    );
    return 2;
  }
  const dir = positional[0];
  if (!dir || positional.length > 1) {
    process.stderr.write(
      `verify-pr check: exactly one artifact directory is required\n\n${HELP}`,
    );
    return 2;
  }
  if (!existsSync(dir)) {
    process.stderr.write(`verify-pr check: ${dir} does not exist\n`);
    return 1;
  }
  const PATH_SEP_RE = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const TRAILING_PATH_SEP_RE =
    process.platform === 'win32' ? /[\\/]+$/ : /\/+$/;
  const ENDS_WITH_PATH_SEP_RE = process.platform === 'win32' ? /[\\/]$/ : /\/$/;
  const dirTrimmed =
    process.platform === 'win32' && /^[A-Za-z]:[\\/]+$/.test(dir)
      ? `${dir.slice(0, 2)}${sep}`
      : dir.length > 1 && !isFilesystemRoot(dir)
        ? dir.replace(TRAILING_PATH_SEP_RE, '') || dir
        : dir;
  let canonicalDir;
  try {
    canonicalDir = realPath(dirTrimmed);
  } catch (error) {
    process.stderr.write(
      `verify-pr check: could not resolve artifact directory ${dir}: ${error.message}\n`,
    );
    return 1;
  }
  const dirPrNumber = /^pr(\d+)-verify-/i.exec(basename(canonicalDir))?.[1];

  // Walk the raw OS path once without lexically collapsing symlink/.. so we
  // observe: (1) whether any symlink along the path resolved directly to
  // canonicalDir (blocking <symlink>, <symlink>/., <symlink>/evidence/..), and
  // (2) every traversed "tmp" container (case-insensitive on darwin/win32)
  // whose subtree encloses canonicalDir or whose direct symlink child targets
  // canonicalDir.
  const inspectArtifactPath = () => {
    try {
      const roots = new Set([canonicalDir]);
      const canonicalParent = dirname(canonicalDir);
      const normCanonicalDir = normalizeFsPath(canonicalDir);
      const normCanonicalParent = normalizeFsPath(canonicalParent);
      const isTmpName = (p) => normalizeFsPath(basename(p)) === 'tmp';
      const isSystemTmpDir = (p) => {
        const norm = normalizeFsPath(p);
        if (
          norm === '/tmp' ||
          norm === '/private/tmp' ||
          norm === '/var/tmp' ||
          norm === '/private/var/tmp'
        ) {
          return true;
        }
        return isTmpName(p) && isFilesystemRoot(dirname(p));
      };
      let leafSymlink = false;
      let sawVerifyRoundSegment = Boolean(dirPrNumber);

      const splitSegments = (p) => {
        const parsed = parse(p);
        const rest = p.slice(parsed.root.length);
        return {
          root: parsed.root,
          parts: rest.split(PATH_SEP_RE).filter((part) => part !== ''),
        };
      };
      const rawSpec = isAbsolute(dirTrimmed)
        ? splitSegments(dirTrimmed)
        : (() => {
            const cwdSpec = splitSegments(process.cwd());
            const relParts = dirTrimmed
              .split(PATH_SEP_RE)
              .filter((part) => part !== '');
            return {
              root: cwdSpec.root,
              parts: [...cwdSpec.parts, ...relParts],
            };
          })();

      const queue = [...rawSpec.parts];
      let cur = rawSpec.root;
      let linkHops = 0;
      const anchorPaths = [];
      const matchesDirectSystemTmp = (resolved) => {
        const norm = normalizeFsPath(resolved);
        return norm === normCanonicalParent || norm === normCanonicalDir;
      };
      const encloseInnermostTmp = (startPath) => {
        let probe = startPath;
        while (probe && !isFilesystemRoot(probe)) {
          if (isTmpName(probe)) {
            let cloneReal;
            try {
              cloneReal = realPath(dirname(probe));
            } catch {
              return;
            }
            // Skip a "tmp" subdirectory that lives inside canonicalDir itself
            // (e.g. <round>/tmp/..), and continue climbing to the enclosing
            // clone's tmp container.
            if (withinRoot(canonicalDir, cloneReal)) {
              const next = dirname(probe);
              if (next === probe) break;
              probe = next;
              continue;
            }
            if (isSystemTmpDir(probe)) {
              let sysReal;
              try {
                sysReal = realPath(probe);
              } catch {
                return;
              }
              if (matchesDirectSystemTmp(sysReal)) {
                roots.add(parse(sysReal).root);
                roots.add(sysReal);
              }
              return;
            }
            // Non-system "tmp" container (e.g. <clone>/tmp): always enclose its
            // parent clone root (<clone>), even if <clone>/tmp is a symlink to
            // /tmp, /var/tmp, or inside canonicalDir.
            roots.add(cloneReal);
            try {
              const tmpReal = realPath(probe);
              if (!isSystemTmpDir(tmpReal)) {
                roots.add(tmpReal);
              } else if (matchesDirectSystemTmp(tmpReal)) {
                roots.add(parse(tmpReal).root);
                roots.add(tmpReal);
              }
            } catch {
              // Unresolvable symlink target still keeps cloneReal enclosed.
            }
            return;
          }
          const next = dirname(probe);
          if (next === probe) break;
          probe = next;
        }
      };

      while (queue.length > 0) {
        const part = queue.shift();
        if (part === '.') continue;
        if (part === '..') {
          if (isTmpName(cur)) anchorPaths.push(cur);
          cur = dirname(cur);
        } else {
          cur = ENDS_WITH_PATH_SEP_RE.test(cur)
            ? `${cur}${part}`
            : `${cur}${sep}${part}`;
        }
        if (/^pr(\d+)-verify-/i.test(basename(cur))) {
          sawVerifyRoundSegment = true;
        }
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) {
          linkHops += 1;
          if (linkHops > 40) {
            return {
              error: `could not resolve artifact directory ${dir}: too many symlink hops`,
            };
          }
          // Anchor the current path domain at the symlink itself before
          // crossing it; looking up the innermost tmp ancestor from `cur`
          // avoids dead-end decoy/tmp/.. pollution.
          anchorPaths.push(cur);
          try {
            const linkTargetReal = realPath(cur);
            if (withinRoot(canonicalDir, linkTargetReal)) {
              leafSymlink = true;
            }
          } catch {
            // Broken intermediate link will fail below when traversed.
          }
          const target = readlinkSync(cur);
          if (isAbsolute(target)) {
            const targetSpec = splitSegments(target);
            cur = targetSpec.root;
            queue.unshift(...targetSpec.parts);
          } else {
            cur = dirname(cur);
            const relTarget = target.split(PATH_SEP_RE).filter((p) => p !== '');
            queue.unshift(...relTarget);
          }
        }
      }

      if (sawVerifyRoundSegment) {
        encloseInnermostTmp(canonicalDir);
        for (const anchor of anchorPaths) {
          encloseInnermostTmp(anchor);
        }
      }
      return { roots: [...roots], leafSymlink };
    } catch (error) {
      return {
        error: `could not resolve artifact directory ${dir}: ${error.message}`,
      };
    }
  };
  const pathInfo = inspectArtifactPath();
  // A --context-root must resolve to a directory containing the artifact
  // dir; a root no path can be inside would disable the refusal entirely
  // (R15 R14-1). Validate it whenever supplied, not only with --context.
  if (contextRoot) {
    let realRoot;
    try {
      realRoot = realPath(contextRoot);
    } catch {
      process.stderr.write(
        `verify-pr check: --context-root ${contextRoot} must resolve to a directory\n\n${HELP}`,
      );
      return 2;
    }
    // A root of '/' contains every path, so it cannot discriminate the
    // PR-writable tree; it is a usage error, not a trust root (R2-2). Reject
    // it here even without --context, where the in-context refusal below is
    // never reached.
    if (isFilesystemRoot(realRoot)) {
      process.stderr.write(
        `verify-pr check: --context-root ${contextRoot} is a filesystem root, which cannot discriminate the PR-writable tree — pass the PR clone path\n\n${HELP}`,
      );
      return 2;
    }
    if (!withinRoot(realRoot, canonicalDir)) {
      process.stderr.write(
        `verify-pr check: --context-root ${contextRoot} does not contain the artifact directory ${dir}\n\n${HELP}`,
      );
      return 2;
    }
  }

  // Read every artifact from canonicalDir (OS-resolved realpath) rather than
  // lexically-collapsed path.join(dir, ...) so symlink/.. paths never split
  // trust-root derivation from artifact reads.
  const files = {
    report: readIfExists(join(canonicalDir, 'report.md')),
    verdict: readIfExists(join(canonicalDir, 'verdict.txt')),
    assertions: readIfExists(join(canonicalDir, 'assertions.json')),
    mutations: readIfExists(join(canonicalDir, 'mutations.json')),
    comment: readIfExists(join(canonicalDir, 'comment.md')),
    boundary: readIfExists(join(canonicalDir, 'boundary.json')),
    boundaryGate: readIfExists(join(canonicalDir, 'boundary-gate.json')),
  };
  // An unreadable artifact is a refusal, not an absent one: a damaged
  // mutations.json must not silently drop its coverage check.
  const ARTIFACT_NAMES = {
    report: 'report.md',
    verdict: 'verdict.txt',
    assertions: 'assertions.json',
    mutations: 'mutations.json',
    comment: 'comment.md',
    boundary: 'boundary.json',
    boundaryGate: 'boundary-gate.json',
  };
  const unreadableErrors = [];
  const unreadableKeys = new Set();
  for (const [key, name] of Object.entries(ARTIFACT_NAMES)) {
    if (files[key] === UNREADABLE) {
      unreadableErrors.push(
        `${name} is unreadable (a directory, non-regular file, or permission-denied file is not an absent artifact)`,
      );
      // Keep the key out of the "is missing" branch downstream: the file is
      // present but unreadable, and telling the author to write a file that
      // is already there conflates the two cases the sentinel separates.
      unreadableKeys.add(key);
      files[key] = null;
    }
  }
  const evidenceDir = join(canonicalDir, 'evidence');
  let evidence = [];
  let evidenceUnreadable = false;
  if (existsSync(evidenceDir)) {
    // A PR-writable path named evidence may be a regular file or
    // unreadable: that is a refusal like the other artifacts, not a
    // crash out of the CLI.
    try {
      evidence = readdirSync(evidenceDir).filter((name) =>
        name.toLowerCase().endsWith('.png'),
      );
    } catch {
      evidenceUnreadable = true;
      unreadableErrors.push(
        'evidence/ is unreadable (a directory, non-regular file, or permission-denied file is not an absent artifact)',
      );
    }
  }

  // With the round's own snapshot, the report
  // has to cite the head it verified — not merely some 40-hex token, which a
  // base OID satisfies. A snapshot that exists but cannot be read is reported
  // rather than silently downgrading the check.
  let expectedHead = null;
  let snapshotWarning = null;
  let snapshotPath = null;
  // The waiver's approval permalink is checked against the round's
  // coordinates ONLY when they come from the host-held --context snapshot:
  // the artifact directory is writable by the PR code the round executed,
  // so its own context.json must not supply the coordinates that judge its
  // waiver. Without a trusted snapshot only the URL shape is checkable.
  const coordinatesFrom = (snapshot) => {
    const repoMatch =
      typeof snapshot?.repo === 'string'
        ? /^([\w.-]+)\/([\w.-]+)$/.exec(snapshot.repo)
        : null;
    const pr =
      Number.isInteger(snapshot?.pr) && snapshot.pr > 0 ? snapshot.pr : null;
    // The number must come from the trusted snapshot, never the artifact
    // directory's basename: the round controls that name, so a fallback to
    // it would let the round satisfy "this PR" by naming its directory after
    // the PR whose comment it cites.
    const number =
      pr ??
      (Number.isInteger(snapshot?.number) && snapshot.number > 0
        ? snapshot.number
        : null);
    return repoMatch && number
      ? { owner: repoMatch[1], repo: repoMatch[2], number }
      : null;
  };
  const deriveTrustRoots = () => {
    if (contextRoot) {
      try {
        return { roots: [realPath(contextRoot)] };
      } catch (error) {
        return {
          error: `could not resolve --context-root ${contextRoot}: ${error.message}`,
        };
      }
    }
    if (pathInfo.error) return { error: pathInfo.error };
    return { roots: pathInfo.roots };
  };
  let coordinates = null;
  let trustedSnapshot = null;
  let contextDigestVerified = false;
  let expectedBase = null;
  let hostContextSha256 = null;
  let requiredExecutionClass = null;
  let trustClassification = undefined;
  let expectedReviewSha256 = undefined;
  if (contextPath) {
    // A host-held snapshot: the PR clone is mounted read-write, so the round
    // can write ANY path inside it — the artifact dir AND the
    // tmp/verify-context sibling prepare prints. Refuse a --context whose
    // REAL path lands anywhere in the clone's worktree (a lexical prefix of
    // the round dir misses both a symlink and the sibling), and read through
    // the same lstat guard so a FIFO/symlink refuses instead of hanging or
    // being followed (R12-1).
    let realContext;
    try {
      realContext = realPath(contextPath);
    } catch {
      realContext = resolve(contextPath);
    }
    // The trust root must come from the HOST, never from git state inside
    // the PR-writable tree: the round controls that state (it can `git init`
    // the artifact dir or damage .git), so deriving the root from it lets
    // the round judge its own waiver (R14-1). The host passes the PR clone
    // path via --context-root, which must resolve to a directory containing
    // the artifact dir (a root no path can be inside would disable the
    // refusal). Without the flag, fall back to a root derived from the
    // artifact dir's own path — which prepare (host-side) fixed, not the
    // round: a pr<n>-verify-<ts> dir under tmp/ lives in the read-write clone,
    // so the writable root is the CLONE root (the tmp container's parent),
    // covering a snapshot planted anywhere in the clone, not just under tmp/
    // (R15 R14-1); a plain fixture dir is its own root. Both sides are
    // real-path resolved so a symlinked dir (macOS TMPDIR) compares
    // consistently.
    // --context-root was validated above (contains the artifact dir). The
    // fallback root is the clone root for a pr<n>-verify-<ts> dir under tmp/
    // (the tmp container's parent), or the dir itself for a plain fixture.
    const derivedRoots = deriveTrustRoots();
    if (derivedRoots.error) {
      process.stderr.write(`verify-pr check: ${derivedRoots.error}\n`);
      return 1;
    }
    const matchedRoot =
      derivedRoots.roots.find((root) => isFilesystemRoot(root)) ??
      derivedRoots.roots.find((root) => withinRoot(root, realContext)) ??
      null;
    const insideByPath = matchedRoot !== null;
    // A hard link gives a PR-writable file a second name outside the trust
    // root; realpath cannot see the source name, but a freshly written host
    // copy has exactly one link, so a link count above one means the context
    // shares an inode with another name the round may control (R17-1). This
    // needs no walk of the PR-writable tree, so an unreadable subdirectory or
    // a source outside the artifact dir cannot hide the alias (R1-1, R1-2).
    // Only check when the path test did not already refuse.
    let contextIsAlias = false;
    let contextLinks = 0;
    if (!insideByPath) {
      try {
        const ctxStat = statSync(realContext);
        if (ctxStat.isFile()) {
          contextLinks = ctxStat.nlink;
          contextIsAlias = ctxStat.nlink !== 1;
        }
      } catch {
        // A missing/unreadable context is reported by the head-OID check below.
      }
    }
    if (insideByPath || contextIsAlias) {
      // One sentence per cause: for an alias or a '/' trust root the path is
      // demonstrably outside the worktree, so the path-inside wording would
      // be false and its remedy unreachable (R1-4).
      let reason;
      if (contextIsAlias) {
        reason = `--context ${contextPath} is a hard link (${contextLinks} names) to a file the round can write; copy it instead of linking it, so the coordinates judging the waiver come from a host-held copy the round never saw`;
      } else if (isFilesystemRoot(matchedRoot)) {
        // Only the derived root reaches here: an explicit filesystem-root
        // --context-root is already a usage error at the containment gate
        // (R2-2). The artifact dir sits directly under root-level tmp/ and no
        // PR clone can contain it, so the remedy is to move it, not to pass
        // --context-root (which would only trade this refusal for a containment
        // error, R1-4).
        reason = `--context ${contextPath} cannot be trusted: the artifact dir sits directly under a root-level tmp/, so the derived trust root is '${matchedRoot}', which contains every path — move the artifact dir out of root-level tmp/ (no PR clone can contain it)`;
      } else {
        reason = `--context must not point inside the PR-writable worktree (${contextPath}): it cannot judge its own waiver — pass a host-held copy the round never saw`;
      }
      process.stderr.write(`verify-pr check: ${reason}\n`);
      return 1;
    }
    const snapshotText = readIfExists(contextPath);
    // Content binding (R2-1): the digest prepare computed host-side is the
    // provenance proof. A path outside the root and a single link can both be
    // arranged by the round, but the bytes prepare wrote cannot be forged
    // without matching this digest. Refuse on mismatch or an unverifiable read.
    if (contextSha) {
      if (snapshotText === null || snapshotText === UNREADABLE) {
        process.stderr.write(
          `verify-pr check: --context ${contextPath} is missing or unreadable; cannot verify it against --context-sha256\n`,
        );
        return 1;
      }
      const actualSha = createHash('sha256')
        .update(snapshotText, 'utf8')
        .digest('hex');
      if (actualSha !== contextSha) {
        process.stderr.write(
          `verify-pr check: --context ${contextPath} does not match --context-sha256 (the snapshot prepare wrote); it was modified or is not the host-held copy — re-copy it from the prepare context\n`,
        );
        return 1;
      }
      contextDigestVerified = true;
    } else {
      // Disclose that provenance was never bound, rather than letting a clean
      // path/link check read as proof the host wrote the snapshot (deferred).
      snapshotWarning = `--context ${contextPath} has no --context-sha256 binding; provenance rests on the path/link checks alone — pass the digest prepare printed to bind the snapshot's bytes`;
    }
    if (snapshotText !== null && snapshotText !== UNREADABLE) {
      hostContextSha256 = createHash('sha256')
        .update(snapshotText, 'utf8')
        .digest('hex');
      try {
        const snapshot = JSON.parse(snapshotText);
        if (/^[0-9a-f]{40}$/.test(snapshot?.baseRefOid ?? '')) {
          expectedBase = snapshot.baseRefOid;
        }
        if (/^[0-9a-f]{40}$/.test(snapshot?.headRefOid ?? '')) {
          expectedHead = snapshot.headRefOid;
          snapshotPath = contextPath;
        }
        // Every non-publish-lane review-bound host snapshot comes from prepare
        // and must carry trustClassification; extra decorative fields must not
        // disable the execution-class gate. CI --publish-lane writes a 4-field
        // live review context after authorize already enforced trust routing.
        if (
          !publishLane &&
          snapshot &&
          typeof snapshot === 'object' &&
          !Array.isArray(snapshot) &&
          snapshot.reviewSha256 !== undefined &&
          snapshot.trustClassification === undefined
        ) {
          process.stderr.write(
            `verify-pr check: --context ${contextPath} carries reviewSha256 without trustClassification; pass the full prepare host snapshot or include the validated classification\n`,
          );
          return 1;
        }
        trustedSnapshot = snapshot;
        coordinates = coordinatesFrom(snapshot);
        const tc = snapshot?.trustClassification;
        if (tc !== undefined) {
          trustClassification = tc;
          const tcCheck = checkTrustClassification(tc, expectedHead);
          if (tcCheck.errors.length > 0) {
            process.stderr.write(
              `verify-pr check: --context ${contextPath} has invalid trustClassification: ${tcCheck.errors.join('; ')}\n`,
            );
            return 1;
          }
          requiredExecutionClass = tcCheck.requiredExecutionClass;
        }
        if (snapshot?.reviewSha256 !== undefined) {
          if (
            snapshot.reviewSha256 !== null &&
            (typeof snapshot.reviewSha256 !== 'string' ||
              !/^[0-9a-f]{64}$/.test(snapshot.reviewSha256))
          ) {
            process.stderr.write(
              `verify-pr check: --context ${contextPath} has invalid reviewSha256 (must be a 64-hex digest or null)\n`,
            );
            return 1;
          }
          expectedReviewSha256 = snapshot.reviewSha256;
        }
      } catch {
        // Reported below; never falls back to the writable artifact copy.
      }
    }
    if (!expectedHead) {
      process.stderr.write(
        `verify-pr check: --context ${contextPath} is missing, unreadable, or carries no valid head OID\n`,
      );
      return 1;
    }
  } else {
    // The eighth read from the PR-writable directory gets the same lstat
    // guard as the other seven: a planted FIFO at context.json must refuse
    // with a warning, not block open(2) forever (R11-3).
    snapshotPath = join(canonicalDir, 'context.json');
    let snapshotText = readIfExists(snapshotPath);
    if (snapshotText === null && dirPrNumber) {
      snapshotPath = join(
        dirname(canonicalDir),
        'verify-context',
        `pr${dirPrNumber}.json`,
      );
      snapshotText = readIfExists(snapshotPath);
    }
    if (snapshotText === UNREADABLE) {
      snapshotWarning = `snapshot ${snapshotPath} is unreadable; the head-OID check fell back to presence-only`;
    } else if (snapshotText !== null) {
      try {
        const snapshot = JSON.parse(snapshotText);
        if (/^[0-9a-f]{40}$/.test(snapshot?.headRefOid ?? '')) {
          expectedHead = snapshot.headRefOid;
        } else {
          snapshotWarning = `snapshot ${snapshotPath} has no valid head OID; the head-OID check fell back to presence-only`;
        }
        // No coordinates from the artifact's own context.json: it is
        // PR-writable, so it cannot be the input that judges the waiver.
      } catch {
        snapshotWarning = `snapshot ${snapshotPath} is unreadable; the head-OID check fell back to presence-only`;
      }
    }
  }

  let executionRecordText = null;
  let executionRecordWarning = null;
  if (executionRecordPath) {
    let realExecRecord;
    try {
      realExecRecord = realPath(executionRecordPath);
    } catch {
      realExecRecord = resolve(executionRecordPath);
    }
    const execDerivedRoots = deriveTrustRoots();
    if (execDerivedRoots.error) {
      process.stderr.write(`verify-pr check: ${execDerivedRoots.error}\n`);
      return 1;
    }
    const execMatchedRoot =
      execDerivedRoots.roots.find((root) => isFilesystemRoot(root)) ??
      execDerivedRoots.roots.find((root) => withinRoot(root, realExecRecord)) ??
      null;
    const execInsideByPath = execMatchedRoot !== null;
    let execIsAlias = false;
    let execLinks = 0;
    if (!execInsideByPath) {
      try {
        const execStat = statSync(realExecRecord);
        if (execStat.isFile()) {
          execLinks = execStat.nlink;
          execIsAlias = execStat.nlink !== 1;
        }
      } catch {
        // Missing/unreadable record is refused below.
      }
    }
    if (execInsideByPath || execIsAlias) {
      let reason;
      if (execIsAlias) {
        reason = `--execution-record ${executionRecordPath} is a hard link (${execLinks} names); copy it into launcher-owned storage instead of linking it`;
      } else if (isFilesystemRoot(execMatchedRoot)) {
        reason = `--execution-record ${executionRecordPath} cannot be trusted under root-level trust root '${execMatchedRoot}'`;
      } else {
        reason = `--execution-record must not point inside the PR-writable worktree (${executionRecordPath}): pass a host-held launcher record outside the artifact tree`;
      }
      process.stderr.write(`verify-pr check: ${reason}\n`);
      return 1;
    }
    const rawExec = readIfExists(executionRecordPath);
    if (rawExec === null || rawExec === UNREADABLE) {
      process.stderr.write(
        `verify-pr check: --execution-record ${executionRecordPath} is missing or unreadable (symlinks, directories, FIFOs, and oversized files are refused)\n`,
      );
      return 1;
    }
    if (executionRecordSha) {
      const actualExecSha = createHash('sha256')
        .update(rawExec, 'utf8')
        .digest('hex');
      if (actualExecSha !== executionRecordSha) {
        process.stderr.write(
          `verify-pr check: --execution-record ${executionRecordPath} does not match --execution-record-sha256\n`,
        );
        return 1;
      }
    } else {
      executionRecordWarning = `--execution-record ${executionRecordPath} has no --execution-record-sha256 binding; pass the host digest to bind its bytes`;
    }
    executionRecordText = rawExec;
  }

  // Refuse a guest-planted execution-record.json inside the PR-writable artifact dir (D5/D9).
  // Only ENOENT confirms absence; EACCES/ENOTDIR must fail closed.
  const plantedExecRecordPath = join(canonicalDir, 'execution-record.json');
  try {
    lstatSync(plantedExecRecordPath);
    unreadableErrors.push(
      'execution-record.json must not reside inside the PR-writable artifact directory: pass the host-held record via --execution-record',
    );
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      unreadableErrors.push(
        `could not verify absence of planted execution-record.json (${error?.code ?? 'error'})`,
      );
    }
  }

  // Refuse a guest-planted guard-verdict.json inside the PR-writable artifact dir.
  // Only ENOENT confirms absence; EACCES/ENOTDIR must fail closed.
  const plantedGuardPath = join(canonicalDir, 'guard-verdict.json');
  try {
    lstatSync(plantedGuardPath);
    unreadableErrors.push(
      'guard-verdict.json must not reside inside the PR-writable artifact directory: pass the host-held verdict via --guard',
    );
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      unreadableErrors.push(
        `could not verify absence of planted guard-verdict.json (${error?.code ?? 'error'})`,
      );
    }
  }

  let guardText = null;
  let guardWarning = null;
  const guardErrors = [];
  if (guardPath) {
    let realGuard;
    try {
      realGuard = realPath(guardPath);
    } catch {
      realGuard = resolve(guardPath);
    }
    const guardDerivedRoots = deriveTrustRoots();
    if (guardDerivedRoots.error) {
      process.stderr.write(`verify-pr check: ${guardDerivedRoots.error}\n`);
      return 1;
    }
    const guardMatchedRoot =
      guardDerivedRoots.roots.find((root) => isFilesystemRoot(root)) ??
      guardDerivedRoots.roots.find((root) => withinRoot(root, realGuard)) ??
      null;
    const guardInsideByPath = guardMatchedRoot !== null;
    let guardIsAlias = false;
    let guardLinks = 0;
    if (!guardInsideByPath) {
      try {
        const guardStat = statSync(realGuard);
        if (guardStat.isFile()) {
          guardLinks = guardStat.nlink;
          guardIsAlias = guardStat.nlink !== 1;
        }
      } catch {
        // Missing/unreadable verdict is refused below.
      }
    }
    if (guardInsideByPath || guardIsAlias) {
      let reason;
      if (guardIsAlias) {
        reason = `--guard ${guardPath} is a hard link (${guardLinks} names); write the verdict into host-held storage instead of linking it`;
      } else if (isFilesystemRoot(guardMatchedRoot)) {
        reason = `--guard ${guardPath} cannot be trusted under root-level trust root '${guardMatchedRoot}'`;
      } else {
        reason = `--guard must not point inside the PR-writable worktree (${guardPath}): pass a host-held guard verdict outside the artifact tree`;
      }
      process.stderr.write(`verify-pr check: ${reason}\n`);
      return 1;
    }
    const rawGuard = readIfExists(guardPath);
    if (rawGuard === null || rawGuard === UNREADABLE) {
      process.stderr.write(
        `verify-pr check: --guard ${guardPath} is missing or unreadable (symlinks, directories, FIFOs, and oversized files are refused)\n`,
      );
      return 1;
    }
    if (guardSha) {
      const actualGuardSha = createHash('sha256')
        .update(rawGuard, 'utf8')
        .digest('hex');
      if (actualGuardSha !== guardSha) {
        process.stderr.write(
          `verify-pr check: --guard ${guardPath} does not match --guard-sha256\n`,
        );
        return 1;
      }
    } else if (requireGuard) {
      guardErrors.push(
        '--require-guard requires --guard-sha256 to bind the host guard verdict bytes',
      );
    } else {
      guardWarning = `--guard ${guardPath} has no --guard-sha256 binding; pass the host digest guard printed to bind its bytes`;
    }
    guardText = rawGuard;
  } else if (requireGuard) {
    guardErrors.push(
      '--require-guard requires a host-held --guard verdict and matching --guard-sha256 produced by verify-pr-guard.mjs --compare --out before posting',
    );
  }

  // Refuse a guest-planted review-threads.json inside the PR-writable artifact dir.
  const reviewThreadsErrors = [];
  const plantedReviewThreadsPath = join(canonicalDir, 'review-threads.json');
  try {
    lstatSync(plantedReviewThreadsPath);
    reviewThreadsErrors.push(
      'review-threads.json must not reside inside the PR-writable artifact directory: pass the host-held review snapshot via --review-threads',
    );
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      reviewThreadsErrors.push(
        `could not verify absence of planted review-threads.json (${error?.code ?? 'error'})`,
      );
    }
  }

  let reviewThreadsText = null;
  let reviewThreadsWarning = null;
  if (reviewThreadsPath) {
    let realReviewThreads;
    try {
      realReviewThreads = realPath(reviewThreadsPath);
    } catch {
      realReviewThreads = resolve(reviewThreadsPath);
    }
    const reviewDerivedRoots = deriveTrustRoots();
    if (reviewDerivedRoots.error) {
      process.stderr.write(`verify-pr check: ${reviewDerivedRoots.error}\n`);
      return 1;
    }
    const reviewMatchedRoot =
      reviewDerivedRoots.roots.find((root) => isFilesystemRoot(root)) ??
      reviewDerivedRoots.roots.find((root) =>
        withinRoot(root, realReviewThreads),
      ) ??
      null;
    const reviewInsideByPath = reviewMatchedRoot !== null;
    let reviewIsAlias = false;
    let reviewLinks = 0;
    if (!reviewInsideByPath) {
      try {
        const reviewStat = statSync(realReviewThreads);
        if (reviewStat.isFile()) {
          reviewLinks = reviewStat.nlink;
          reviewIsAlias = reviewStat.nlink !== 1;
        }
      } catch {
        // Missing/unreadable review snapshot is refused below.
      }
    }
    if (reviewInsideByPath || reviewIsAlias) {
      let reason;
      if (reviewIsAlias) {
        reason = `--review-threads ${reviewThreadsPath} is a hard link (${reviewLinks} names); copy the snapshot into host-held storage instead of linking it`;
      } else if (isFilesystemRoot(reviewMatchedRoot)) {
        reason = `--review-threads ${reviewThreadsPath} cannot be trusted under root-level trust root '${reviewMatchedRoot}'`;
      } else {
        reason = `--review-threads must not point inside the PR-writable worktree (${reviewThreadsPath}): pass a host-held review snapshot outside the artifact tree`;
      }
      process.stderr.write(`verify-pr check: ${reason}\n`);
      return 1;
    }
    const rawReviewThreads = readIfExists(reviewThreadsPath);
    if (rawReviewThreads === null || rawReviewThreads === UNREADABLE) {
      process.stderr.write(
        `verify-pr check: --review-threads ${reviewThreadsPath} is missing or unreadable (symlinks, directories, FIFOs, and oversized files are refused)\n`,
      );
      return 1;
    }
    const actualReviewSha = createHash('sha256')
      .update(rawReviewThreads, 'utf8')
      .digest('hex');
    if (reviewThreadsSha) {
      if (actualReviewSha !== reviewThreadsSha) {
        process.stderr.write(
          `verify-pr check: --review-threads ${reviewThreadsPath} does not match --review-threads-sha256\n`,
        );
        return 1;
      }
    } else if (requireGuard) {
      reviewThreadsErrors.push(
        '--require-guard requires --review-threads-sha256 when --review-threads is passed',
      );
    } else if (
      !(
        typeof expectedReviewSha256 === 'string' &&
        actualReviewSha === expectedReviewSha256
      )
    ) {
      reviewThreadsWarning = `--review-threads ${reviewThreadsPath} has no --review-threads-sha256 binding; pass the host digest prepare printed to bind its bytes`;
    }
    if (!contextPath) {
      reviewThreadsErrors.push(
        '--review-threads requires a bound host --context snapshot carrying reviewSha256 so another PR or empty snapshot cannot be substituted',
      );
    } else if (expectedReviewSha256 === undefined) {
      reviewThreadsErrors.push(
        `--review-threads requires host --context ${contextPath} to carry reviewSha256 (re-run current verify-pr-prepare.mjs to bind the review snapshot digest)`,
      );
    } else if (expectedReviewSha256 === null) {
      reviewThreadsErrors.push(
        `--review-threads ${reviewThreadsPath} was provided, but the bound host --context snapshot recorded reviewSha256=null (no review snapshot was captured by prepare): re-run prepare to bind a fresh review snapshot for this PR`,
      );
    } else if (
      typeof expectedReviewSha256 === 'string' &&
      actualReviewSha !== expectedReviewSha256
    ) {
      reviewThreadsErrors.push(
        `--review-threads ${reviewThreadsPath} does not match reviewSha256 recorded in the bound host --context snapshot (cross-PR or stale review snapshot)`,
      );
    }
    reviewThreadsText = rawReviewThreads;
  } else if (requireGuard && typeof expectedReviewSha256 === 'string') {
    reviewThreadsErrors.push(
      '--require-guard requires --review-threads matching reviewSha256 recorded in the bound host --context snapshot',
    );
  }

  let fidelityProbeText = null;
  let fidelityProbeWarning = null;
  const fidelityProbeErrors = [];
  // R8-1: Unconditionally refuse a planted `fidelity-probe.json` inside the
  // PR-writable artifact directory (exact same host-trust boundary as
  // `review-threads.json`), regardless of whether --fidelity-probe was passed.
  const plantedProbePath = join(canonicalDir, 'fidelity-probe.json');
  try {
    lstatSync(plantedProbePath);
    fidelityProbeErrors.push(
      'fidelity-probe.json must not reside inside the PR-writable artifact directory; pass a host-held --fidelity-probe + --fidelity-probe-sha256 outside the artifact tree',
    );
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      fidelityProbeErrors.push(
        `could not verify absence of planted fidelity-probe.json (${error?.code ?? 'error'})`,
      );
    }
  }
  if (fidelityProbePath) {
    let realProbe;
    try {
      realProbe = realPath(fidelityProbePath);
    } catch {
      realProbe = resolve(fidelityProbePath);
    }
    const probeDerivedRoots = deriveTrustRoots();
    if (probeDerivedRoots.error) {
      process.stderr.write(`verify-pr check: ${probeDerivedRoots.error}\n`);
      return 1;
    }
    const probeMatchedRoot =
      probeDerivedRoots.roots.find((root) => isFilesystemRoot(root)) ??
      probeDerivedRoots.roots.find((root) => withinRoot(root, realProbe)) ??
      null;
    const probeInsideByPath = probeMatchedRoot !== null;
    let probeIsAlias = false;
    let probeLinks = 0;
    if (!probeInsideByPath) {
      try {
        const probeStat = statSync(realProbe);
        if (probeStat.isFile()) {
          probeLinks = probeStat.nlink;
          probeIsAlias = probeStat.nlink !== 1;
        }
      } catch {
        // Missing/unreadable probe is refused below.
      }
    }
    if (probeInsideByPath || probeIsAlias) {
      let reason;
      if (probeIsAlias) {
        reason = `--fidelity-probe ${fidelityProbePath} is a hard link (${probeLinks} names); copy the probe into host-held storage instead of linking it`;
      } else if (isFilesystemRoot(probeMatchedRoot)) {
        reason = `--fidelity-probe ${fidelityProbePath} cannot be trusted under root-level trust root '${probeMatchedRoot}'`;
      } else {
        reason = `--fidelity-probe must not point inside the PR-writable worktree (${fidelityProbePath}): pass a host-held probe record outside the artifact tree`;
      }
      process.stderr.write(`verify-pr check: ${reason}\n`);
      return 1;
    }
    const rawProbeFile = readIfExists(fidelityProbePath);
    if (rawProbeFile === null || rawProbeFile === UNREADABLE) {
      process.stderr.write(
        `verify-pr check: --fidelity-probe ${fidelityProbePath} is missing or unreadable (symlinks, directories, FIFOs, and oversized files are refused)\n`,
      );
      return 1;
    }
    if (fidelityProbeSha) {
      const actualProbeSha = createHash('sha256')
        .update(rawProbeFile, 'utf8')
        .digest('hex');
      if (actualProbeSha !== fidelityProbeSha) {
        process.stderr.write(
          `verify-pr check: --fidelity-probe ${fidelityProbePath} does not match --fidelity-probe-sha256\n`,
        );
        return 1;
      }
    } else if (requireGuard || publishLane) {
      fidelityProbeErrors.push(
        '--fidelity-probe requires --fidelity-probe-sha256 when --require-guard or --publish-lane is active',
      );
    } else {
      fidelityProbeWarning = `--fidelity-probe ${fidelityProbePath} has no --fidelity-probe-sha256 binding; pass the digest fidelity-probe printed to bind its bytes`;
    }
    fidelityProbeText = rawProbeFile;
  }

  let prCommitOids = null;
  let fidelityTriggerPaths = undefined;
  if (isPlainObject(trustedSnapshot)) {
    const oids = new Set();
    if (Array.isArray(trustedSnapshot.commits)) {
      for (const c of trustedSnapshot.commits) {
        const oid =
          typeof c === 'string'
            ? c.trim()
            : isPlainObject(c) && typeof c.oid === 'string'
              ? c.oid.trim()
              : '';
        if (/^[0-9a-f]{7,40}$/i.test(oid)) oids.add(oid.toLowerCase());
      }
    }
    if (oids.size > 0) {
      if (expectedHead) oids.add(expectedHead.toLowerCase());
      prCommitOids = [...oids];
    }
    if (trustedSnapshot.fidelityTriggerPaths === null) {
      fidelityTriggerPaths = null;
    } else if (Array.isArray(trustedSnapshot.fidelityTriggerPaths)) {
      const validPaths = trustedSnapshot.fidelityTriggerPaths.filter(
        (p) => typeof p === 'string' && p.trim() !== '',
      );
      fidelityTriggerPaths = validPaths;
    }
  }

  // The CI entry path is defined by $QWEN_VERIFY_CONTEXT; there the publish
  // job owns the declaration, so an absent boundary.json is a warning for
  // the round's own pre-finish self-check, not an error it cannot clear.
  const publisherOwnsBoundary = !!process.env.QWEN_VERIFY_CONTEXT;
  const result = checkArtifacts({
    files,
    evidence,
    expectedBase,
    expectedHead,
    publisherOwnsBoundary,
    publishLane,
    coordinates,
    evidenceUnreadable,
    unreadableKeys,
    executionRecordText,
    executionRecordSha256: executionRecordSha,
    expectedContextSha256: contextSha ?? hostContextSha256,
    requiredExecutionClass,
    trustClassification,
    reviewThreadsText,
    expectedReviewSha256,
    hasHostContext: Boolean(contextPath),
    prCommitOids,
    fidelityTriggerPaths,
    fidelityProbeText,
  });
  let executionMode = null;
  try {
    const parsedBoundary = JSON.parse(files.boundary ?? '');
    if (
      parsedBoundary?.mode === 'waived' ||
      (parsedBoundary?.mode === 'vm' &&
        parsedBoundary?.backend !== 'provider-vm')
    ) {
      executionMode = parsedBoundary.mode;
    }
  } catch {
    // The artifact-shape check reports malformed declarations.
  }
  if (contextPath && executionMode && !coordinates) {
    result.errors.push(
      `boundary.json mode ${executionMode} needs trusted repo and positive PR coordinates in --context (a valid owner/repo slug and pr/number); neither the artifact basename nor artifact context.json can supply missing identity`,
    );
  }
  if (contextPath && coordinates) {
    const preflightBound = trustedSnapshot?.executionApproval !== undefined;
    if (preflightBound) {
      const artifactContextText = readIfExists(
        join(canonicalDir, 'context.json'),
      );
      let artifactCoordinates = null;
      if (artifactContextText !== null && artifactContextText !== UNREADABLE) {
        try {
          const artifactSnapshot = JSON.parse(artifactContextText);
          artifactCoordinates = coordinatesFrom({
            repo: artifactSnapshot?.repo,
            pr: artifactSnapshot?.pr,
          });
        } catch {
          // An unusable artifact-only context supplies no trusted coordinates.
        }
      }
      if (!artifactCoordinates) {
        result.errors.push(
          'artifact context.json must provide the same repo and PR coordinates as the host-held execution approval; a missing, unreadable, malformed, or coordinate-free artifact context cannot witness the PR round',
        );
      } else if (
        artifactCoordinates.owner.toLowerCase() !==
          coordinates.owner.toLowerCase() ||
        artifactCoordinates.repo.toLowerCase() !==
          coordinates.repo.toLowerCase() ||
        artifactCoordinates.number !== coordinates.number
      ) {
        result.errors.push(
          `artifact context.json identifies another repository or PR (${artifactCoordinates.owner}/${artifactCoordinates.repo}#${artifactCoordinates.number}), which conflicts with the trusted host snapshot for ${coordinates.owner}/${coordinates.repo}#${coordinates.number}; the artifact context is only a consistency witness, not an independent source of approval`,
        );
      }
    }
    let realArtifactDirectory = false;
    try {
      const rootStat = lstatSync(dirTrimmed);
      realArtifactDirectory =
        !pathInfo.error &&
        !pathInfo.leafSymlink &&
        rootStat.isDirectory() &&
        !rootStat.isSymbolicLink();
    } catch {
      // The real-directory refusal below also covers an unreadable root.
    }
    if (!realArtifactDirectory) {
      result.errors.push(
        `artifact directory ${dir} must be a real directory, not a symbolic link or other non-directory, when --context supplies trusted PR coordinates; pass the resolved artifact directory path`,
      );
    } else if (preflightBound && !dirPrNumber) {
      result.errors.push(
        `artifact directory ${basename(canonicalDir)} does not name a PR in prepare's pr<N>-verify-* form; a host-held execution approval cannot be assigned to an unrelated round directory`,
      );
    } else if (dirPrNumber && Number(dirPrNumber) !== coordinates.number) {
      result.errors.push(
        `artifact directory ${basename(canonicalDir)} names PR ${dirPrNumber}, but the trusted host snapshot is for ${coordinates.owner}/${coordinates.repo}#${coordinates.number}; a host-held approval cannot be replayed into another PR's round directory`,
      );
    }
  }
  result.errors.push(
    ...executionApprovalErrors(files.boundary, trustedSnapshot, {
      contextProvided: !!contextPath,
      contextDigestVerified,
      boundaryUnreadable: unreadableKeys.has('boundary'),
    }),
  );
  // The container nonce corroboration (R16-1) needs the round dir to scan the
  // battery's logs, so it lives here rather than in checkArtifacts. It runs
  // UNCONDITIONALLY: the exemption is the RECORD, not a flag — containerNonceErrors
  // returns [] for the ci-lane record the publish job writes and for non-container
  // modes, so neither the --publish-lane flag (R1-7) nor $QWEN_VERIFY_CONTEXT
  // (R2-7) can switch the binding off for a require-isolation container claim.
  // publisherOwnsBoundary still governs the absent-declaration tolerance in
  // checkArtifacts; it does not exempt the nonce binding.
  result.errors.push(
    ...containerNonceErrors(files.boundary, files.boundaryGate, canonicalDir),
  );
  if (
    requireGuard &&
    (!contextPath || !contextDigestVerified || !coordinates || !expectedHead)
  ) {
    guardErrors.push(
      '--require-guard requires a digest-bound host --context snapshot (--context and --context-sha256 with repo, pr, and headRefOid) so the guard verdict cannot be replayed from another PR or head',
    );
  }
  if (guardText !== null) {
    guardErrors.push(
      ...checkGuardVerdict(guardText, {
        expectedHead,
        coordinates,
        maxAgeSec: guardMaxAgeSec,
      }),
    );
  }
  result.errors.push(...guardErrors);
  result.errors.push(...reviewThreadsErrors);
  result.errors.push(...fidelityProbeErrors);
  result.errors.unshift(...unreadableErrors);
  if (fidelityProbeWarning) result.warnings.unshift(fidelityProbeWarning);
  if (reviewThreadsWarning) result.warnings.unshift(reviewThreadsWarning);
  if (guardWarning) result.warnings.unshift(guardWarning);
  if (executionRecordWarning) result.warnings.unshift(executionRecordWarning);
  if (snapshotWarning) result.warnings.unshift(snapshotWarning);
  const lines = [`verify-pr check: ${dir}`];
  if (expectedHead) lines.push(`  head source: ${snapshotPath}`);
  for (const warning of result.warnings) lines.push(`  warn  ${warning}`);
  for (const error of result.errors) lines.push(`  error ${error}`);
  const counts = result.counts
    ? `${result.counts.pass} passed · ${result.counts.fail} failed · ${result.counts.total} total`
    : 'no usable assertion counts';
  lines.push(
    `  ${result.errors.length === 0 ? 'ok' : 'failed'}: verdict=${result.verdict ?? 'none'} (${counts})`,
  );
  process.stdout.write(`${lines.join('\n')}\n`);
  return result.errors.length === 0 ? 0 : 1;
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
