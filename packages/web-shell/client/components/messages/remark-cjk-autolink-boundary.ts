const SPACE_CODE = 32;

// Mirrors packages/cli/src/ui/utils/osc8.ts BARE_URL_BREAK_CHARACTERS plus
// U+3000 ideographic space: CJK / full-width punctuation that prose routinely
// glues onto bare URLs without whitespace, while preserving CJK ideographs and
// word-forming marks (`々`, `〆`, `〇`) for valid IRIs.
export function isCjkUrlBreakCode(code: number | null): code is number {
  if (code === null || code < 0x3000) return false;
  return (
    (code >= 0x3000 && code <= 0x3004) ||
    (code >= 0x3008 && code <= 0x3020) ||
    (code >= 0x302e && code <= 0x3030) ||
    (code >= 0x3036 && code <= 0x3037) ||
    (code >= 0x303d && code <= 0x303f) ||
    (code >= 0xfe10 && code <= 0xfe1f) ||
    (code >= 0xfe30 && code <= 0xfe32) ||
    (code >= 0xfe35 && code <= 0xfe6f) ||
    (code >= 0xff01 && code <= 0xff0f) ||
    (code >= 0xff1a && code <= 0xff20) ||
    (code >= 0xff3b && code <= 0xff40) ||
    (code >= 0xff5b && code <= 0xff65)
  );
}

type MicromarkState = (code: number | null) => MicromarkState | undefined;

interface MicromarkEffects {
  attempt: (
    construct: unknown,
    returnState: MicromarkState,
    bogusState?: MicromarkState,
  ) => MicromarkState;
  check: (
    construct: unknown,
    returnState: MicromarkState,
    bogusState?: MicromarkState,
  ) => MicromarkState;
  [key: string]: unknown;
}

type MicromarkTokenizer = (
  this: unknown,
  effects: MicromarkEffects,
  ok: MicromarkState,
  nok: MicromarkState,
) => MicromarkState;

interface MicromarkConstruct {
  name?: string;
  tokenize?: MicromarkTokenizer;
  [key: string]: unknown;
}

interface MicromarkExtension {
  text?: Record<number, MicromarkConstruct | MicromarkConstruct[] | undefined>;
  [key: string]: unknown;
}

interface MdastPoint {
  offset?: number;
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdastNode[];
  position?: {
    start?: MdastPoint;
    end?: MdastPoint;
  };
}

interface ProcessorLike {
  data: () => unknown;
}

const AUTOLINK_START_CODES = [72, 104, 87, 119] as const;
const WRAPPED_CONSTRUCTS = new WeakMap<
  MicromarkConstruct,
  MicromarkConstruct
>();
const SIMPLE_TRAILING_ASCII = new Set([...'!"\',.:;<>?*_~']);
const PAIRED_CLOSERS: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
};

function isConstruct(value: unknown): value is MicromarkConstruct {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as MicromarkConstruct).tokenize === 'function'
  );
}

function wrapConstructValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => wrapConstructValue(item));
  }
  if (!isConstruct(value) || typeof value.tokenize !== 'function') {
    return value;
  }
  const cached = WRAPPED_CONSTRUCTS.get(value);
  if (cached) return cached;
  const wrapped: MicromarkConstruct = {
    ...value,
    tokenize: wrapAutolinkTokenizer(value.tokenize),
  };
  WRAPPED_CONSTRUCTS.set(value, wrapped);
  WRAPPED_CONSTRUCTS.set(wrapped, wrapped);
  return wrapped;
}

function wrapAutolinkTokenizer(
  origTokenize: MicromarkTokenizer,
): MicromarkTokenizer {
  return function wrappedAutolinkTokenize(
    this: unknown,
    effects: MicromarkEffects,
    ok: MicromarkState,
    nok: MicromarkState,
  ): MicromarkState {
    let pendingBreakCode: number | undefined;
    let settled = false;
    let delegating = false;

    const restore = (code: number | null): number | null => {
      const restored =
        code === SPACE_CODE && pendingBreakCode !== undefined
          ? pendingBreakCode
          : code;
      pendingBreakCode = undefined;
      return restored;
    };

    const settle = (cb: MicromarkState): MicromarkState => {
      return (code: number | null) => {
        const restored = restore(code);
        settled = true;
        return cb(restored);
      };
    };

    const wrapState = (
      state: MicromarkState | undefined,
    ): MicromarkState | undefined => {
      if (typeof state !== 'function') return state;
      return function proxiedState(code: number | null) {
        if (settled) return state(code);
        delegating = false;
        if (isCjkUrlBreakCode(code)) {
          pendingBreakCode = code;
          const next = state(SPACE_CODE);
          return settled || delegating ? next : wrapState(next);
        }
        pendingBreakCode = undefined;
        const next = state(code);
        return settled || delegating ? next : wrapState(next);
      };
    };

    const wrappedEffects: MicromarkEffects = {
      ...effects,
      attempt(construct, returnState, bogusState) {
        const start = effects.attempt(
          wrapConstructValue(construct),
          wrapState(returnState) as MicromarkState,
          wrapState(bogusState),
        );
        return (code: number | null) => {
          delegating = true;
          return start(restore(code));
        };
      },
      check(construct, returnState, bogusState) {
        const start = effects.check(
          wrapConstructValue(construct),
          wrapState(returnState) as MicromarkState,
          wrapState(bogusState),
        );
        return (code: number | null) => {
          delegating = true;
          return start(restore(code));
        };
      },
    };

    return wrapState(
      origTokenize.call(this, wrappedEffects, settle(ok), settle(nok)),
    ) as MicromarkState;
  };
}

function patchMicromarkExtensions(extensions: unknown[]): void {
  for (let i = 0; i < extensions.length; i++) {
    const ext = extensions[i] as MicromarkExtension | undefined;
    if (!ext || typeof ext !== 'object' || !ext.text) continue;
    let clonedText:
      | Record<number, MicromarkConstruct | MicromarkConstruct[] | undefined>
      | undefined;
    for (const code of AUTOLINK_START_CODES) {
      const entry = ext.text[code];
      if (!entry) continue;
      const list = Array.isArray(entry) ? entry : [entry];
      let changed = false;
      const nextList = list.map((construct) => {
        if (
          construct &&
          (construct.name === 'protocolAutolink' ||
            construct.name === 'wwwAutolink') &&
          typeof construct.tokenize === 'function'
        ) {
          const wrapped = wrapConstructValue(construct) as MicromarkConstruct;
          if (wrapped !== construct) changed = true;
          return wrapped;
        }
        return construct;
      });
      if (changed) {
        clonedText ??= { ...ext.text };
        clonedText[code] = Array.isArray(entry) ? nextList : nextList[0];
      }
    }
    if (clonedText) {
      extensions[i] = { ...ext, text: clonedText };
    }
  }
}

function findFirstCjkUrlBreak(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (isCjkUrlBreakCode(text.charCodeAt(i))) return i;
  }
  return -1;
}

function trimGfmTrailingAscii(url: string): [head: string, trimmed: string] {
  const excess: Record<string, number> = {};
  for (const [closer, opener] of Object.entries(PAIRED_CLOSERS)) {
    let openCount = 0;
    let closeCount = 0;
    for (let i = 0; i < url.length; i++) {
      const ch = url.charAt(i);
      if (ch === opener) openCount++;
      else if (ch === closer) closeCount++;
    }
    excess[closer] = closeCount - openCount;
  }

  let end = url.length;
  while (end > 0) {
    const ch = url.charAt(end - 1);
    if (Object.hasOwn(excess, ch)) {
      if (excess[ch] <= 0) break;
      excess[ch]--;
      end--;
      continue;
    }
    if (ch === ';') {
      let entityStart = end - 2;
      while (entityStart >= 0) {
        const c = url.charCodeAt(entityStart);
        if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) break;
        entityStart--;
      }
      if (
        entityStart >= 0 &&
        entityStart < end - 2 &&
        url.charAt(entityStart) === '&'
      ) {
        end = entityStart;
        continue;
      }
      end--;
      continue;
    }
    if (SIMPLE_TRAILING_ASCII.has(ch)) {
      end--;
      continue;
    }
    break;
  }
  return [url.slice(0, end), url.slice(end)];
}

function isValidTrimmedAutolink(head: string, isWww: boolean): boolean {
  if (isWww) {
    return /^www\.[^\s/?#.]+\.[^\s/?#]/i.test(head);
  }
  return /^https?:\/\/[^\s/?#]/i.test(head);
}

function trimBareAutolinkInTree(node: MdastNode): void {
  const children = node.children;
  if (!Array.isArray(children)) return;

  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type !== 'link') {
      trimBareAutolinkInTree(child);
      continue;
    }

    if (
      child.title != null ||
      !Array.isArray(child.children) ||
      child.children.length !== 1 ||
      child.children[0]?.type !== 'text' ||
      typeof child.children[0].value !== 'string' ||
      typeof child.url !== 'string'
    ) {
      continue;
    }

    const label = child.children[0].value;
    const isHttp = /^https?:\/\//i.test(label) && child.url === label;
    const isWww = /^www\./i.test(label) && child.url === `http://${label}`;
    if (!isHttp && !isWww) continue;

    // Bare GFM autolinks have either exact-length source spans (from micromark)
    // or no position (synthesized by mdast-util-gfm-autolink-literal). Explicit
    // `[url](url)` and `<url>` links have strictly longer spans and stay intact.
    const startOffset = child.position?.start?.offset;
    const endOffset = child.position?.end?.offset;
    if (
      startOffset !== undefined &&
      endOffset !== undefined &&
      endOffset - startOffset !== label.length
    ) {
      continue;
    }

    const breakIndex = findFirstCjkUrlBreak(label);
    if (breakIndex === -1) continue;

    const [head, trimmedAscii] = trimGfmTrailingAscii(
      label.slice(0, breakIndex),
    );
    const tail = trimmedAscii + label.slice(breakIndex);
    if (!isValidTrimmedAutolink(head, isWww)) {
      children[i] = { type: 'text', value: label };
      continue;
    }

    child.url = isWww ? `http://${head}` : head;
    child.children[0].value = head;
    children.splice(i + 1, 0, { type: 'text', value: tail });
    i++;
  }
}

/**
 * Stops GFM bare autolink literals (`http(s)://...` and `www....`) before CJK
 * and full-width punctuation such as `（`, `）`, `，`, `。`, `【`, `「`.
 *
 * Works at two layers:
 * 1. Wraps `remark-gfm`'s micromark autolink tokenizers (and their nested
 *    `domain` / `path` / `trail` sub-constructs) so inline syntax right after
 *    the CJK boundary (e.g. ``https://x.com（`OPEN`）`` or
 *    `**https://x.com**（说明）`) continues to parse normally.
 * 2. Applies an mdast fallback pass for autolinks synthesized by
 *    `mdast-util-gfm-autolink-literal`'s post-parse regex (e.g.
 *    `（www.example.com）`) and as a safeguard if micromark internals change.
 */
export function remarkCjkAutolinkBoundary(this: ProcessorLike) {
  const data = this.data() as { micromarkExtensions?: unknown[] } | undefined;
  const micromarkExtensions = data?.micromarkExtensions;
  if (Array.isArray(micromarkExtensions)) {
    patchMicromarkExtensions(micromarkExtensions);
  }
  return (tree: MdastNode) => {
    trimBareAutolinkInTree(tree);
  };
}
