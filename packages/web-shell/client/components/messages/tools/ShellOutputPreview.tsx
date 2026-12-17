import { useState } from 'react';
import type { ACPToolCall } from '../../../adapters/types';
import { useIsLargeScreen } from '../../../hooks/useIsLargeScreen';
import { MODEL_SHEET_QUERY } from '../../../hooks/useIsTouchComposer';
import { useI18n } from '../../../i18n';
import { isShellResultDisplay } from '../../../utils/shell-result-display';
import { Button } from '../../ui/button';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '../../ui/drawer';
import {
  extractText,
  hasRecordedOutput,
  isActiveToolStatus,
  sanitizeControlChars,
} from '../toolFormatting';
import { isShellFrame } from './shellLiveOutput';
import { ShellHeading, ShellToolOutput } from './ShellToolOutput';
import chrome from './ToolChrome.module.css';
import styles from './ShellOutputPreview.module.css';

const tailLimit = 4096;
const escapeLookbackLimit = 8192;
/* eslint-disable no-control-regex */
const STRING_CONTROL_OPENER_RE =
  /\x1b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f]/;
const ESCAPE_START_RE = /[\x1b\u0090\u0098\u009b\u009d\u009e\u009f]/g;
/* eslint-enable no-control-regex */

type PreviewTail = {
  text: string;
  partialHead: boolean;
  hasSource: boolean;
};

const emptyTail: PreviewTail = {
  text: '',
  partialHead: false,
  hasSource: false,
};

function isLineBreak(code: number) {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

function isCsiBodyByte(code: number) {
  return code >= 0x20 && code <= 0x3f;
}

function isCsiFinalByte(code: number) {
  return code >= 0x40 && code <= 0x7e;
}

function isEscIntermediate(code: number) {
  return code >= 0x20 && code <= 0x2f;
}

function isEscFinal(code: number) {
  return code >= 0x30 && code <= 0x7e;
}

function csiEnd(text: string, from: number) {
  let i = from;
  while (i < text.length && isCsiBodyByte(text.charCodeAt(i))) i++;
  if (i < text.length && isCsiFinalByte(text.charCodeAt(i))) i++;
  return i;
}

function stringControlEnd(text: string, from: number, allowBel: boolean) {
  let i = from;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (allowBel && code === 0x07) return i + 1;
    if (code === 0x9c) return i + 1;
    if (code === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    i++;
  }
  return i;
}

function escapeEnd(text: string, index: number) {
  const code = text.charCodeAt(index);
  if (code === 0x1b) {
    const next = text.charCodeAt(index + 1);
    if (next === 0x5b) return csiEnd(text, index + 2);
    if (next === 0x5d) return stringControlEnd(text, index + 2, true);
    if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
      return stringControlEnd(text, index + 2, false);
    }
    let i = index + 1;
    while (i < text.length && isEscIntermediate(text.charCodeAt(i))) i++;
    if (i < text.length && isEscFinal(text.charCodeAt(i))) i++;
    return i;
  }
  if (code === 0x9b) return csiEnd(text, index + 1);
  if (code === 0x9d) return stringControlEnd(text, index + 1, true);
  if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
    return stringControlEnd(text, index + 1, false);
  }
  return index;
}

function isEscapeStart(code: number) {
  return (
    code === 0x1b ||
    code === 0x9b ||
    code === 0x9d ||
    code === 0x90 ||
    code === 0x98 ||
    code === 0x9e ||
    code === 0x9f
  );
}

function stripEscapes(text: string) {
  let out = '';
  let last = 0;
  for (let i = 0; i < text.length; ) {
    if (isEscapeStart(text.charCodeAt(i))) {
      const end = escapeEnd(text, i);
      out += text.slice(last, i);
      i = end;
      last = end;
    } else {
      i++;
    }
  }
  return last < text.length ? out + text.slice(last) : out;
}

function skipCsiContinuation(text: string, start: number) {
  let end = start;
  while (end < text.length && isCsiBodyByte(text.charCodeAt(end))) end++;
  if (end < text.length && isCsiFinalByte(text.charCodeAt(end))) end++;
  return end;
}

function findStringControlEnd(text: string, start: number) {
  const lower = Math.max(0, start - escapeLookbackLimit);
  for (let p = start - 1; p >= lower; p--) {
    const code = text.charCodeAt(p);
    if (code === 0x07 || code === 0x9c) return -1;
    if (code === 0x1b && text.charCodeAt(p + 1) === 0x5c) return -1;
    if (
      code === 0x9d ||
      code === 0x90 ||
      code === 0x98 ||
      code === 0x9e ||
      code === 0x9f
    ) {
      const end = escapeEnd(text, p);
      return end > start ? end : -1;
    }
    if (code === 0x1b) {
      const next = text.charCodeAt(p + 1);
      if (
        next === 0x5d ||
        next === 0x50 ||
        next === 0x58 ||
        next === 0x5e ||
        next === 0x5f
      ) {
        const end = escapeEnd(text, p);
        return end > start ? end : -1;
      }
    }
  }
  return -1;
}

function forwardEscapeSpanEnd(text: string, start: number) {
  let i = 0;
  while (i < start) {
    ESCAPE_START_RE.lastIndex = i;
    const match = ESCAPE_START_RE.exec(text);
    if (!match || match.index >= start) return -1;
    i = match.index;
    const end = escapeEnd(text, i);
    if (end > start) return end;
    i = end > i ? end : i + 1;
  }
  return -1;
}

function partialEscapeStart(text: string, start: number) {
  const before = text.charCodeAt(start - 1);
  if (isEscapeStart(before)) {
    const end = escapeEnd(text, start - 1);
    if (end > start) return end;
  }
  let opener = start - 1;
  let scanned = 0;
  while (opener >= 0 && scanned < escapeLookbackLimit) {
    if (!isCsiBodyByte(text.charCodeAt(opener))) break;
    opener--;
    scanned++;
  }
  if (scanned >= escapeLookbackLimit) {
    return skipCsiContinuation(text, start);
  }
  if (opener >= 0) {
    const code = text.charCodeAt(opener);
    if (code === 0x5b && opener >= 1 && text.charCodeAt(opener - 1) === 0x1b) {
      return escapeEnd(text, opener - 1);
    }
    if (code === 0x9b) return escapeEnd(text, opener);
  }
  opener = start - 1;
  scanned = 0;
  while (opener >= 0 && scanned < escapeLookbackLimit) {
    if (!isEscIntermediate(text.charCodeAt(opener))) break;
    opener--;
    scanned++;
  }
  if (opener >= 0 && text.charCodeAt(opener) === 0x1b) {
    const end = escapeEnd(text, opener);
    if (end > start) return end;
  }
  const stringEnd = findStringControlEnd(text, start);
  if (stringEnd > start) return stringEnd;
  if (STRING_CONTROL_OPENER_RE.test(text)) {
    const forwardEnd = forwardEscapeSpanEnd(text, start);
    if (forwardEnd > start) return forwardEnd;
  }
  return start;
}

function droppedLineHasVisibleText(text: string, from: number) {
  const stop = Math.max(0, from - escapeLookbackLimit);
  let lineStart = from;
  while (lineStart > stop) {
    if (isLineBreak(text.charCodeAt(lineStart - 1))) break;
    lineStart--;
  }
  if (
    lineStart === stop &&
    stop > 0 &&
    !isLineBreak(text.charCodeAt(stop - 1))
  ) {
    return true;
  }
  return stripEscapes(text.slice(lineStart, from)).length > 0;
}

function liveTail(lines: unknown[]): PreviewTail {
  const parts: string[] = [];
  let left = tailLimit;
  // Count empty lines and tokens too: a frame can contain no printable text.
  let budget = 512;
  let cutInLine = false;
  for (let i = lines.length - 1; i >= 0 && left && budget > 0; i--) {
    const line = lines[i];
    if (!Array.isArray(line)) return emptyTail;
    for (let j = line.length - 1; j >= 0; j--) {
      if (!left || budget <= 0) {
        cutInLine = true;
        break;
      }
      const token: unknown = line[j];
      if (
        !token ||
        typeof token !== 'object' ||
        !('text' in token) ||
        typeof token.text !== 'string'
      )
        return emptyTail;
      let cut = token.text.length > left ? token.text.length - left : 0;
      if (cut > 0) {
        const code = token.text.charCodeAt(cut);
        if (code >= 0xdc00 && code <= 0xdfff) cut++;
        cutInLine = true;
      }
      const text = token.text.slice(cut);
      parts.push(text);
      left -= text.length;
      budget--;
    }
    if (left && i) {
      parts.push('\n');
      left--;
      budget--;
    }
  }
  const joined = parts.reverse().join('');
  let start = 0;
  while (start < joined.length) {
    const code = joined.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start++;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = joined.charCodeAt(start + 1);
      if (low >= 0xdc00 && low <= 0xdfff) break;
      start++;
      continue;
    }
    break;
  }
  const cleaned = start ? joined.slice(start) : joined;
  const visible = stripEscapes(cleaned);
  if (!visible) {
    return { text: '', partialHead: false, hasSource: joined.length > 0 };
  }
  return {
    text: visible,
    partialHead: cutInLine && !isLineBreak(joined.charCodeAt(start)),
    hasSource: true,
  };
}

function previewTail(tool: ACPToolCall, active: boolean): PreviewTail | null {
  const raw = tool.rawOutput;
  if (typeof raw === 'string') return tailWindow(raw);
  if (
    raw &&
    typeof raw === 'object' &&
    'type' in raw &&
    raw.type === 'shell_result'
  ) {
    return 'text' in raw && typeof raw.text === 'string'
      ? tailWindow(raw.text)
      : null;
  }
  const text = extractText(tool);
  if (!text && active && raw && typeof raw === 'object') {
    return isShellFrame(raw) ? liveTail(raw.ansiOutput) : null;
  }
  return tailWindow(text ?? '');
}

function tailWindow(text: string): PreviewTail {
  if (!text) return emptyTail;
  let start = Math.max(0, text.length - tailLimit);
  if (start > 0) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start++;
  }
  const from = start > 0 ? partialEscapeStart(text, start) : 0;
  const visible = from < text.length ? stripEscapes(text.slice(from)) : '';
  if (!visible) {
    return { text: '', partialHead: false, hasSource: true };
  }
  const partialHead =
    start > 0 &&
    !isLineBreak(text.charCodeAt(from)) &&
    droppedLineHasVisibleText(text, from);
  return { text: visible, partialHead, hasSource: true };
}

function renderLine(line: string, partial: boolean) {
  const fragments: string[] = [];
  const widths: number[] = [];
  let width = 0;
  for (const ch of line) {
    const safe = sanitizeControlChars(ch);
    const count = safe === ch ? 1 : safe.length;
    fragments.push(safe);
    widths.push(count);
    width += count;
  }
  const full = fragments.join('');
  if (partial) {
    if (width <= 159) return '…' + full;
  } else if (width <= 160) {
    return full;
  }
  let takenWidth = 0;
  const taken: string[] = [];
  for (let i = fragments.length - 1; i >= 0; i--) {
    if (takenWidth + widths[i]! > 159) break;
    taken.push(fragments[i]!);
    takenWidth += widths[i]!;
  }
  return '…' + taken.reverse().join('');
}

function latest(tail: PreviewTail, count: number) {
  const splitLines = tail.text
    .split(/[\r\n\u2028\u2029]/)
    .map((line) => line.trim());
  const cutLineSurvives = splitLines.length > 0 && splitLines[0] !== '';
  const lines = splitLines.filter(Boolean);
  const startIndex = Math.max(0, lines.length - count);
  return lines
    .slice(startIndex)
    .map((line, index) =>
      renderLine(
        line,
        tail.partialHead && cutLineSurvives && startIndex === 0 && index === 0,
      ),
    );
}

export function ShellOutputPreview({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const mobile = useIsLargeScreen(MODEL_SHEET_QUERY);
  const [inline, setInline] = useState(false);
  const active = isActiveToolStatus(tool.status);
  const result =
    !active && isShellResultDisplay(tool.rawOutput) ? tool.rawOutput : null;
  const tail = result ? tailWindow(result.output) : previewTail(tool, active);
  const lines = tail ? latest(tail, 3) : [];
  const errorTail = result?.error ? tailWindow(result.error) : null;
  const error = errorTail ? latest(errorTail, 1)[0] : undefined;
  const label = t('runningCommands.output.show');
  const details = <ShellToolOutput tool={tool} />;
  return (
    <div data-shell-preview className={chrome.expandedCard}>
      {(!inline || mobile) && (
        <>
          <ShellHeading tool={tool} result={result} />
          <div className={styles.tail}>
            {result?.exitCode != null &&
              !tool.wasCancelled &&
              result.outcome === 'completed' &&
              !result.signal &&
              !result.error &&
              tool.status !== 'failed' && (
                <div>
                  {t('shell.result.exitCode')}: {result.exitCode}
                </div>
              )}
            {!!result?.signal && (
              <div className={chrome.shellFailure}>
                {t('shell.result.signal')}: {result.signal}
              </div>
            )}
            {error && (
              <div className={styles.error} dir="ltr">
                {error}
              </div>
            )}
            {lines.length
              ? lines.map((line, i) => (
                  <div dir="ltr" key={i}>
                    {line}
                  </div>
                ))
              : t(
                  !tail || tail.hasSource
                    ? 'runningCommands.output.unavailable'
                    : active
                      ? 'shell.result.waiting'
                      : hasRecordedOutput(tool)
                        ? 'shell.result.empty'
                        : 'shell.result.unavailable',
                )}
            {result?.truncated && <div>{t('shell.result.truncated')}</div>}
          </div>
        </>
      )}
      {mobile ? (
        <Drawer>
          <DrawerTrigger asChild>
            <Button type="button" variant="ghost" className={styles.toggle}>
              {label}
            </Button>
          </DrawerTrigger>
          <DrawerContent aria-describedby={undefined}>
            <div className={styles.header}>
              <DrawerTitle>{label}</DrawerTitle>
              <DrawerClose asChild>
                <Button type="button" variant="ghost">
                  {t('common.close')}
                </Button>
              </DrawerClose>
            </div>
            <div data-vaul-no-drag className={styles.sheet}>
              {details}
            </div>
          </DrawerContent>
        </Drawer>
      ) : (
        <>
          <Button
            type="button"
            variant="ghost"
            className={styles.toggle}
            aria-expanded={inline}
            onClick={() => setInline(!inline)}
          >
            {inline ? t('runningCommands.output.hide') : label}
          </Button>
          {inline && details}
        </>
      )}
    </div>
  );
}
