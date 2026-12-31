import { forwardRef, type HTMLAttributes, type ReactNode } from 'react';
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

export function SessionTitle({
  label,
  srPrefix,
  snippet,
}: {
  label: string;
  /** Text the surrounding list already shows, kept for screen readers. */
  srPrefix?: string;
  snippet?: string;
}) {
  return (
    <span className={styles.sessionText} data-web-shell-session-title>
      <span className={styles.sessionTextInner}>
        {srPrefix && <span className="sr-only">{srPrefix}</span>}
        {label}
      </span>
      {snippet && (
        <span className={styles.sessionSearchSnippet}>{snippet}</span>
      )}
    </span>
  );
}
