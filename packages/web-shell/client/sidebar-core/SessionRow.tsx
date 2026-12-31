import {
  forwardRef,
  type ClipboardEvent,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { measureSessionTitleScroll } from '../components/sidebar/sessionTitleScroll';
import { SCHEDULED_TASK_RUN_TIME_SUFFIX } from '../components/sidebar/scheduled-task-session-groups';
import styles from '../components/sidebar/WebShellSidebar.module.css';

interface SessionRowProps extends HTMLAttributes<HTMLDivElement> {
  active: boolean;
  running: boolean;
  status: ReactNode;
  scrollTitle?: boolean;
  pending?: boolean;
}

export const SessionRow = forwardRef<HTMLDivElement, SessionRowProps>(
  function SessionRow(
    {
      active,
      running,
      status,
      pending = false,
      scrollTitle = !pending,
      className,
      children,
      onMouseEnter,
      onFocus,
      ...props
    },
    ref,
  ) {
    return (
      <div
        {...props}
        ref={ref}
        role={pending ? 'status' : 'button'}
        aria-disabled={pending || props['aria-disabled']}
        tabIndex={pending ? undefined : 0}
        aria-current={active ? 'page' : undefined}
        className={[
          styles.sessionRow,
          active && styles.currentSession,
          running && styles.runningSession,
          className,
        ]
          .filter(Boolean)
          .join(' ')}
        onMouseEnter={(event) => {
          if (scrollTitle) measureSessionTitleScroll(event.currentTarget);
          onMouseEnter?.(event);
        }}
        onFocus={(event) => {
          if (scrollTitle) measureSessionTitleScroll(event.currentTarget);
          onFocus?.(event);
        }}
      >
        <span className={styles.sessionStatusSlot}>{status}</span>
        {children}
      </div>
    );
  },
);

function rangeTextWithin(
  ownerDocument: Document,
  range: Range,
  node: Node,
): string | null {
  if (!range.intersectsNode(node)) return null;
  const intersection = range.cloneRange();
  const nodeRange = ownerDocument.createRange();
  nodeRange.selectNodeContents(node);
  if (intersection.compareBoundaryPoints(Range.START_TO_START, nodeRange) < 0) {
    intersection.setStart(nodeRange.startContainer, nodeRange.startOffset);
  }
  if (intersection.compareBoundaryPoints(Range.END_TO_END, nodeRange) > 0) {
    intersection.setEnd(nodeRange.endContainer, nodeRange.endOffset);
  }
  return intersection.toString();
}

function selectedTitleRange(outer: HTMLElement): Range | null {
  const root = outer.getRootNode();
  const shadowRoot = root instanceof ShadowRoot ? root : undefined;
  const shadowSelection = shadowRoot
    ? ((
        shadowRoot as ShadowRoot & {
          getSelection?: () => Selection | null;
        }
      ).getSelection?.() ?? null)
    : null;
  const selection = shadowSelection ?? outer.ownerDocument.getSelection();
  if (!selection) return null;
  if (shadowRoot) {
    const composed = (
      selection as Selection & {
        getComposedRanges?: (options: {
          shadowRoots: ShadowRoot[];
        }) => StaticRange[];
      }
    ).getComposedRanges?.({ shadowRoots: [shadowRoot] })[0];
    if (composed && !composed.collapsed) {
      const range = outer.ownerDocument.createRange();
      range.setStart(composed.startContainer, composed.startOffset);
      range.setEnd(composed.endContainer, composed.endOffset);
      return range;
    }
  }
  if (selection.rangeCount !== 1 || selection.isCollapsed) return null;
  return selection.getRangeAt(0);
}

function copyTitleSelection(event: ClipboardEvent<HTMLSpanElement>) {
  const outer = event.currentTarget;
  const range = selectedTitleRange(outer);
  if (!range) return;
  const title = outer.querySelector('[data-desktop-title]');
  if (!title) return;
  if (
    !outer.contains(range.startContainer) ||
    !outer.contains(range.endContainer)
  ) {
    return;
  }
  if (title.contains(range.commonAncestorContainer)) {
    // Native copy inserts a line break between the two flex items.
    event.clipboardData.setData('text/plain', range.toString());
    event.preventDefault();
    return;
  }
  const titleText = rangeTextWithin(outer.ownerDocument, range, title);
  const snippet = Array.from(outer.children).find((child) => child !== title);
  const snippetText = snippet
    ? rangeTextWithin(outer.ownerDocument, range, snippet)
    : null;
  const text =
    titleText && snippetText
      ? `${titleText}\n${snippetText}`
      : titleText || snippetText;
  if (!text) return;
  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
}

interface TitleSuffixMatch {
  index: number;
  separator: ' · ' | ' ';
  token: string;
  tokenDir: 'auto' | 'ltr';
}

function matchTitleSuffix(
  label: string,
  desktop: boolean,
): TitleSuffixMatch | null {
  if (!desktop) return null;
  const stamp = SCHEDULED_TASK_RUN_TIME_SUFFIX.exec(label);
  if (stamp && stamp.index > 0) {
    return {
      index: stamp.index,
      separator: ' · ',
      token: stamp[1],
      tokenDir: 'auto',
    };
  }
  const match =
    / (?:· ([A-Za-z0-9_.\-/]{1,24}|[\p{L}\p{N}_.\-/]{1,10})|(#\d{1,10}|S\d{1,3}\.\d{1,3}))$/u.exec(
      label,
    );
  if (!match || match.index <= 0) return null;
  const tag = match[1];
  return {
    index: match.index,
    separator: tag ? ' · ' : ' ',
    token: tag ?? match[2],
    tokenDir: tag ? 'auto' : 'ltr',
  };
}

export function SessionTitle({
  label,
  desktop = false,
  srPrefix,
  snippet,
}: {
  label: string;
  desktop?: boolean;
  /** Text the surrounding list already shows, kept for screen readers. */
  srPrefix?: string;
  snippet?: string;
}) {
  const suffix = matchTitleSuffix(label, desktop);
  return (
    <span
      className={styles.sessionText}
      data-web-shell-session-title
      onCopy={suffix ? copyTitleSelection : undefined}
    >
      <span
        className={styles.sessionTextInner}
        dir={desktop && !srPrefix ? 'auto' : undefined}
        data-desktop-title={desktop || undefined}
        data-title-suffix={suffix ? '' : undefined}
      >
        {srPrefix && <span className="sr-only">{srPrefix}</span>}
        {suffix ? (
          <>
            <span>{label.slice(0, suffix.index)}</span>
            <span>
              {suffix.separator}
              <bdi dir={suffix.tokenDir}>{suffix.token}</bdi>
            </span>
          </>
        ) : (
          label
        )}
      </span>
      {snippet && (
        <span className={styles.sessionSearchSnippet}>{snippet}</span>
      )}
    </span>
  );
}
