import {
  forwardRef,
  type ClipboardEvent,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { measureSessionTitleScroll } from '../components/sidebar/sessionTitleScroll';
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

function copyTitleSelection(event: ClipboardEvent<HTMLSpanElement>) {
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const title = event.currentTarget.querySelector('[data-desktop-title]');
  if (!title || !title.contains(range.commonAncestorContainer)) return;
  // Native copy inserts a line break between the two flex items.
  event.clipboardData.setData('text/plain', range.toString());
  event.preventDefault();
}

export function SessionTitle({
  label,
  desktop = false,
  snippet,
}: {
  label: string;
  desktop?: boolean;
  snippet?: string;
}) {
  const suffixMatch = desktop
    ? / (?:· ([\p{L}\p{N}_-]{1,10}|\d{2}-\d{2} \d{2}:\d{2})|(#\d{1,10}|S\d{1,3}\.\d{1,3}))$/u.exec(
        label,
      )
    : null;
  // `$` can match before a trailing line break; only split at the true end so
  // the original label (including whitespace) is preserved.
  const suffix =
    suffixMatch && suffixMatch.index + suffixMatch[0].length === label.length
      ? suffixMatch
      : null;
  return (
    <span
      className={styles.sessionText}
      data-web-shell-session-title
      onCopy={suffix ? copyTitleSelection : undefined}
    >
      <span
        className={styles.sessionTextInner}
        data-desktop-title={desktop || undefined}
      >
        {suffix && suffix.index > 0 ? (
          <>
            <span>{label.slice(0, suffix.index)}</span>
            <span>
              {suffix[1] ? ' · ' : ' '}
              <bdi dir={suffix[1] ? 'auto' : 'ltr'}>
                {suffix[1] ?? suffix[2]}
              </bdi>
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
