import { useState, type ReactNode } from 'react';
import { ChevronRightIcon } from 'lucide-react';
import styles from './TokenUsagePanel.module.css';

export const BOARD_STATE_KEY = 'qwen-code-web-shell-usage-boards';

/** Open until the user says otherwise. */
export const DEFAULT_OPEN_BOARDS = ['speed', 'tokens'];

export function readOpenBoards(): string[] {
  try {
    const stored: unknown = JSON.parse(
      window.localStorage.getItem(BOARD_STATE_KEY) ?? 'null',
    );
    return Array.isArray(stored) ? stored.map(String) : DEFAULT_OPEN_BOARDS;
  } catch {
    return DEFAULT_OPEN_BOARDS;
  }
}

/** A collapsible board; its summary stays readable while closed. */
export function UsageSection({
  id,
  title,
  summary,
  lazy,
  defaultOpen,
  children,
}: {
  id: string;
  title: string;
  summary: ReactNode;
  /** Render the body only while open, for content that measures itself. */
  lazy?: boolean;
  defaultOpen?: boolean;
  children: ReactNode | ((open: boolean) => ReactNode);
}) {
  const [open, setOpen] = useState(
    () => defaultOpen ?? readOpenBoards().includes(id),
  );
  const content = typeof children === 'function' ? children(open) : children;
  return (
    <details
      className={styles.section}
      data-testid={`token-usage-${id}`}
      open={open}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        const next = event.currentTarget.open;
        if (next === open) return;
        setOpen(next);
        try {
          const others = readOpenBoards().filter((board) => board !== id);
          window.localStorage.setItem(
            BOARD_STATE_KEY,
            JSON.stringify(next ? [...others, id] : others),
          );
        } catch {
          // The board still opens; it just is not remembered.
        }
      }}
    >
      <summary className={styles.sectionHeader}>
        <h3 className={styles.sectionTitle}>{title}</h3>
        <span className={styles.sectionSummary}>{summary}</span>
        <ChevronRightIcon
          className={styles.collapseIcon}
          size={14}
          aria-hidden="true"
        />
      </summary>
      <div className={styles.sectionBody}>{(open || !lazy) && content}</div>
    </details>
  );
}
