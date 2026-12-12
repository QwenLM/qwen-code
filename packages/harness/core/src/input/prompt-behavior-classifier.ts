/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Privacy-preserving prompt behaviour classification.
 *
 * The raw prompt is classified in memory and must never be included in the
 * telemetry payload. The three signals are intentionally independent.
 */

/**
 * Rule-set generation, and the only key downstream analysis has by which to
 * separate a rule upgrade from a real shift in user behaviour — bump it
 * whenever the patterns below change. Never encode a client or product version
 * here; that is already reported as `service_version`.
 */
export const PROMPT_BEHAVIOR_CLASSIFIER_VERSION = 'prompt_behavior_v5';

export interface PromptBehaviorClassification {
  isNegative: boolean;
  isKeepGoing: boolean;
  isWakeup: boolean;
  classifierVersion: typeof PROMPT_BEHAVIOR_CLASSIFIER_VERSION;
}

const EN_NEGATIVE_RE =
  /\b(wtf|wth|ffs|omfg|shit(ty|tiest)?|dumbass|horrible|awful|piss(ed|ing)? off|piece of (shit|crap|junk)|what the (fuck|hell)|fucking? (broken|useless|terrible|awful|horrible)|fuck you|screw (this|you)|so frustrating|this sucks|damn it)\b/;

// Only strip a small set of conversational lead-ins, never arbitrary context:
// e.g. "首先你理解错了" is a correction, "如果你理解错了" is conditional.
const CORRECTION_LEAD_IN_RE = /^(?:首先|但是|不过|不過|等一下|等会|等會)[，,：:\s]*/u;

// Mild corrections need an explicit opening complaint, not a generic bug report.
const CORRECTION_RES = [
  /^(?:(?:不对|不對)[，,。！!\s]*)?你(?:这次|這次|又)?(?:理解|搞|弄|改|写|寫|算)?(?:错|錯)了(?:[，,。！!？?\s]|$)/u,
  /^(?:不对|不對|不是这样的|不是這樣的|不是这个意思|不是這個意思)(?:[，,。！!？?\s]|$)/u,
  /^(?:这|這)(?:不是我(?:要的|想要的)|不符合我的(?:要求|需求)|没有按我的要求|沒有按我的要求)(?:[，,。！!？?\s]|$)/u,
  /^(?:还是|還是|仍然|依然)(?:没有|沒有|没|沒)(?:解决|解決|修好|改好|生效)(?:[，,。！!？?\s]|$)/u,
  /^(?:(?:你|你这次|你這次)(?:的)?)?(?:改动|改動|修改)(?:的)?(?:范围|範圍|文件)?太多了(?:[，,。！!？?\s]|$)/u,
  /^你(?:没有|沒有|没|沒)(?:按|按照)(?:我(?:的)?|之前的)(?:要求|意思|需求)(?:[，,。！!？?\s]|$)/u,
  /^你(?:确定|確定)(?:都|已经|已經)?(?:改好|修好|完成)了[吗嗎][，,？?\s]+(?![^。！？!?\n]{0,80}(?:如果|假如|假设|假設))[^。！？!?\n]{0,80}(?:怎么|怎麼)(?:还|還)(?:是一样|是一樣|没改|沒改|没变|沒變)/u,
  /^(?:太乱了|太亂了|还是没懂|還是沒懂)[，,。！!\s]+[^。！？!?\n]{0,40}(?:不要|别|別)(?:堆砌术语|堆砌術語|一次性回答我这么多|一次性回答我這麼多)/u,
  /^(?:no[,!]?\s+)?(?:that(?:'s| is)|this(?:'s| is)|you(?:'re| are))\s+(?:still\s+)?(?:wrong|incorrect)(?:[,.!?\s]|$)/u,
  /^(?:you misunderstood(?:\s+(?:me|my (?:request|requirements?)))?|(?:that|this)(?:'s| is) not what i (?:asked for|wanted)|(?:that|this|it) still (?:doesn't|does not) work)(?:[,.!?\s]|$)/u,
] as const;

const ZH_NEGATIVE_RES = [
  /^(?:怎么|怎麼)?(?:还|還)(?:没|沒)(?:有)?(?:做好|弄好|改好|修好|处理好|處理好|完成)(?:吗|嗎|呢)?[？?！!。]*$/,
  /(?:还是|還是|依然|仍然|又|怎么还|怎麼還|怎么又|怎麼又)\s*(?:不对|不對|错了|錯了|错的|錯的|没改对|沒改對|没修好|沒修好|没解决|沒解決|有问题|有問題)/,
  /越(?:改|修|写|寫)越(?:差|糟|乱|亂|错|錯)/,
  /(?:完全|根本)\s*(?:不对|不對|错了|錯了|没用|沒用|不能用|没改对|沒改對|没修好|沒修好|没解决|沒解決)/,
  /(?:什么|什麼|这是什么|這是什麼)\s*(?:垃圾|破玩意|鬼东西|鬼東西)/,
  /(?:太|真)\s*(?:垃圾|离谱|離譜|差劲|差勁|糟糕|无语|無語)(?:了)?/,
  /你(?:到底)?\s*(?:会不会|會不會|能不能)\s*(?:改|修|写|寫|做)/,
  /(?:别|別)(?:再)?\s*(?:瞎改|乱改|亂改|胡说|胡說|瞎编|瞎編)/,
  /又\s*(?:搞错|搞錯|写错|寫錯|改错|改錯|理解错|理解錯)(?:了)?/,
  /(?:他妈的|他媽的|妈的|媽的|傻逼|智障|脑残|腦殘)/,
] as const;

const ZH_KEEP_GOING_PROMPTS = new Set([
  '继续',
  '继续吧',
  '继续做',
  '继续执行',
  '继续处理',
  '继续修改',
  '继续改',
  '继续修',
  '继续完成',
  '接着做',
  '接着来',
  '接着继续',
  '接着处理',
  '接着修改',
  '接着改',
  '接着修',
  '往下做',
  '往下继续',
  '往下执行',
]);

const WAKEUP_PROMPTS = new Set([
  'ping',
  'u there',
  'you there',
  'are you there',
  'r u there',
  'u here',
  'you here',
  'are you here',
  'you back',
  'are you back',
  'u back',
  'anyone there',
  'anybody there',
  'still there',
  'you still there',
  'are you still there',
  'still working',
  'you still working',
  'are you still working',
  'you stuck',
  'are you stuck',
  'u stuck',
  '喂',
  '在吗',
  '在嘛',
  '在嗎',
  '还在吗',
  '還在嗎',
  '你在吗',
  '你在嗎',
  '你还在吗',
  '你還在嗎',
  '在不在',
  '你在不在',
  '还在不在',
  '還在不在',
  '人呢',
  '你人呢',
  '还在工作吗',
  '還在工作嗎',
  '还在处理吗',
  '還在處理嗎',
  '还在跑吗',
  '還在跑嗎',
  '卡住了吗',
  '卡住了嗎',
  '是不是卡住了',
  '没反应了吗',
  '沒反應了嗎',
  '怎么没反应',
  '怎麼沒反應',
  'もしもし',
  'おい',
  'おーい',
  'いますか',
  '여보세요',
  '야',
  '있어요',
  'hola',
  'oye',
  'estás ahí',
  'estas ahi',
  'sigues ahí',
  'sigues ahi',
  'oi',
  'olá',
  'ola',
  'alô',
  'alo',
  'tá aí',
  'ta ai',
  'está aí',
  'esta ai',
  'allo',
  'allô',
  'salut',
  'coucou',
  "t'es là",
  "t'es la",
  'tu es là',
  'tu es la',
  'hallo',
  'bist du da',
  'noch da',
  'привет',
  'эй',
  'алло',
  'ты тут',
  'ciao',
  'ehi',
  'ci sei',
]);

/** Traditional → simplified characters used by the short-prompt tables. */
const ZH_SIMPLIFIED_CHARS: Record<string, string> = {
  繼: '继',
  續: '续',
  著: '着',
  執: '执',
  處: '处',
  請: '请',
  煩: '烦',
  來: '来',
};

/** Longest prompt still treated as a short conversational signal. */
/**
 * Keep-going is a short conversational instruction, not an arbitrary phrase
 * occurrence: the clause must be the whole imperative, so negated or
 * descriptive text such as "don't go on about this" cannot match.
 */
const EN_KEEP_GOING_CLAUSE_RE =
  /^(?:(?:please|just)\s+)?(?:continue|keep going|go on)(?:\s+and\b.*)?$/u;
/** Anchored so trailing punctuation inside normal text is not a wakeup. */
const WAKEUP_PUNCTUATION_RE = /^(?:[?？]+|\.{2,}|…+)$/u;
const CLAUSE_SEPARATOR_RE = /[.!?;,]+/u;

const SHORT_PROMPT_MAX_LENGTH = 40;

/**
 * Upper bound on the text every pattern below is run over. Frustration is
 * expressed in short messages, while a prompt can carry a pasted log or file
 * dump — without this, each such paste would be copied twice (trim +
 * lowercase) and scanned by all negative patterns on the turn-start
 * path.
 */
const SCAN_MAX_LENGTH = 2000;

/** Derived from the mapping above so the two can never drift apart. */
const ZH_SIMPLIFIED_RE = new RegExp(
  `[${Object.keys(ZH_SIMPLIFIED_CHARS).join('')}]`,
  'gu',
);

function toSimplifiedCompact(text: string): string {
  return text
    .replace(/\s+/gu, '')
    .replace(/[。！!]+$/u, '')
    .replace(ZH_SIMPLIFIED_RE, (char) => ZH_SIMPLIFIED_CHARS[char]!);
}

function matchesNegative(lower: string): boolean {
  const correction = lower.replace(CORRECTION_LEAD_IN_RE, '');
  return (
    EN_NEGATIVE_RE.test(lower) ||
    ZH_NEGATIVE_RES.some((pattern) => pattern.test(lower)) ||
    CORRECTION_RES.some((pattern) => pattern.test(correction))
  );
}

function matchesKeepGoing(lower: string): boolean {
  // The tables only hold short phrases, so skip normalizing long prompts.
  if (lower.length > SHORT_PROMPT_MAX_LENGTH) return false;
  if (
    lower
      .split(CLAUSE_SEPARATOR_RE)
      .some((clause) => EN_KEEP_GOING_CLAUSE_RE.test(clause.trim()))
  ) {
    return true;
  }

  const compactZh = toSimplifiedCompact(lower).replace(
    /^(?:请你|请|麻烦)/u,
    '',
  );
  return ZH_KEEP_GOING_PROMPTS.has(compactZh);
}

function matchesWakeup(trimmed: string): boolean {
  if (trimmed.length > SHORT_PROMPT_MAX_LENGTH) return false;
  if (WAKEUP_PUNCTUATION_RE.test(trimmed)) return true;

  const normalized = trimmed
    .replace(/^[¿¡]+/, '')
    .replace(/[?!.¿¡？！。…]+$/, '')
    .replaceAll('’', "'")
    .trim()
    .toLowerCase();
  return (
    /^(?:hi+|hello+|he+y+|yo+)$/.test(normalized) ||
    WAKEUP_PROMPTS.has(normalized)
  );
}

export function classifyPromptBehavior(
  text: string,
): PromptBehaviorClassification {
  const trimmed = (
    text.length > SCAN_MAX_LENGTH ? text.slice(0, SCAN_MAX_LENGTH) : text
  ).trim();
  const lower = trimmed.toLowerCase();
  return {
    isNegative: matchesNegative(lower),
    isKeepGoing: matchesKeepGoing(lower),
    isWakeup: matchesWakeup(trimmed),
    classifierVersion: PROMPT_BEHAVIOR_CLASSIFIER_VERSION,
  };
}
