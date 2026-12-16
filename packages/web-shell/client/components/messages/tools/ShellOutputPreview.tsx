import { useState } from 'react';
import type { ACPToolCall } from '../../../adapters/types';
import { useIsLargeScreen } from '../../../hooks/useIsLargeScreen';
import { MODEL_SHEET_QUERY } from '../../../hooks/useIsTouchComposer';
import { useI18n } from '../../../i18n';
import { parseAnsi } from '../../../utils/ansi';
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

function liveTail(lines: unknown[]) {
  const parts: string[] = [];
  let left = tailLimit;
  // Count empty lines and tokens too: a frame can contain no printable text.
  let budget = 512;
  for (let i = lines.length - 1; i >= 0 && left && budget > 0; i--) {
    const line = lines[i];
    if (!Array.isArray(line)) return '';
    for (let j = line.length - 1; j >= 0 && left && budget > 0; j--) {
      const token: unknown = line[j];
      if (
        !token ||
        typeof token !== 'object' ||
        !('text' in token) ||
        typeof token.text !== 'string'
      )
        return '';
      let cut = token.text.length > left ? token.text.length - left : 0;
      if (cut > 0) {
        const code = token.text.charCodeAt(cut);
        if (code >= 0xdc00 && code <= 0xdfff) cut++;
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
  return start ? joined.slice(start) : joined;
}

function previewText(tool: ACPToolCall, active: boolean) {
  const raw = tool.rawOutput;
  if (typeof raw === 'string') return raw;
  if (
    raw &&
    typeof raw === 'object' &&
    'type' in raw &&
    raw.type === 'shell_result'
  ) {
    return 'text' in raw && typeof raw.text === 'string' ? raw.text : null;
  }
  const text = extractText(tool);
  if (!text && active && raw && typeof raw === 'object') {
    return isShellFrame(raw) ? liveTail(raw.ansiOutput) : null;
  }
  return text ?? '';
}

function tailWindow(text: string) {
  let start = Math.max(0, text.length - tailLimit);
  if (
    start > 0 &&
    text.charCodeAt(start) >= 0xdc00 &&
    text.charCodeAt(start) <= 0xdfff
  ) {
    start++;
  }
  let from = start;
  if (start > 0) {
    let opener = start - 1;
    while (opener >= 0 && /[0-9;]/.test(text[opener])) opener--;
    let sequenceStart = -1;
    if (opener >= 1 && text[opener] === '[' && text[opener - 1] === '\x1b') {
      sequenceStart = opener - 1;
    } else if (opener >= 0 && text.startsWith('\x1b[', opener)) {
      sequenceStart = opener;
    }
    if (sequenceStart >= 0) {
      let end = text[start] === '[' ? start + 1 : start;
      while (end < text.length && /[0-9;]/.test(text[end])) end++;
      if (text[end] === 'm') {
        from = sequenceStart;
      } else {
        from = end;
      }
    }
  }
  const parsed = parseAnsi(text.slice(from))
    .map((segment) => segment.text)
    .join('');
  if (parsed.length <= tailLimit) return parsed;
  let cut = parsed.length - tailLimit;
  if (parsed.charCodeAt(cut) >= 0xdc00 && parsed.charCodeAt(cut) <= 0xdfff) {
    cut++;
  }
  return parsed.slice(cut);
}

function latest(text: string, count: number) {
  return tailWindow(text)
    .split(/[\r\n\u2028\u2029]/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-count)
    .map((line) => {
      const chars = Array.from(sanitizeControlChars(line));
      return chars.length > 160
        ? '…' + chars.slice(-159).join('')
        : chars.join('');
    });
}

export function ShellOutputPreview({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const mobile = useIsLargeScreen(MODEL_SHEET_QUERY);
  const [inline, setInline] = useState(false);
  const active = isActiveToolStatus(tool.status);
  const result =
    !active && isShellResultDisplay(tool.rawOutput) ? tool.rawOutput : null;
  const text = result?.output ?? previewText(tool, active);
  const lines = latest(text ?? '', 3);
  const error = result?.error && latest(result.error, 1)[0];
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
                  text !== ''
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
