import {
  useEffect,
  useState,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { FolderClosedIcon, FolderOpenIcon } from 'lucide-react';
import {
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from '../components/sidebar/workspaceExpansion';
import { SessionList } from '../components/sidebar/SessionList';
import styles from '../components/sidebar/WorkspaceSection.module.css';
import { ShowMoreButton, type ShowMoreButtonProps } from './ShowMoreButton';

export interface WorkspaceGroupProps {
  /** Expansion preference key; the host scopes it (provider/origin prefix). */
  storageKey: string;
  /** Controlled base expansion; omit to let the group persist it itself. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Expand without persisting whenever this becomes true. */
  revealWhen?: boolean;
  /** Re-run the reveal while revealWhen stays true (e.g. selection moves). */
  revealKey?: string;
  /** Force the body open while searching, without persisting. */
  searchActive?: boolean;
  /**
   * Header open state (aria-expanded, folder icon, renderHeader argument)
   * when it differs from the body's — e.g. a temporarily collapsed host
   * section whose body stays mounted but hidden.
   */
  headerOpen?: boolean;
  disabled?: boolean;
  hideHeader?: boolean;
  label?: string;
  labelTitle?: string;
  renderHeader?: (open: boolean) => ReactNode;
  headerActions?: ReactNode;
  headerRowProps?: HTMLAttributes<HTMLDivElement> & {
    [key: `data-${string}`]: string | undefined;
  };
  dragHandleProps?: Pick<
    HTMLAttributes<HTMLButtonElement>,
    'draggable' | 'onDragStart' | 'onDragEnd'
  >;
  sectionProps?: HTMLAttributes<HTMLDivElement> & {
    [key: `data-${string}`]: string | undefined;
  };
  /** Wraps only the header row (e.g. a details tooltip trigger). */
  wrapHeader?: (headerRow: ReactElement) => ReactNode;
  renderBody?: boolean;
  /** Keep the body mounted but hidden (display: none). */
  bodyHidden?: boolean;
  listRef?: Ref<HTMLDivElement>;
  listScope?: string | null;
  isEmpty?: boolean;
  emptyLabel?: string;
  /** Replaces the standard empty paragraph (e.g. a large icon empty state). */
  emptyNode?: ReactNode;
  showMore?: ShowMoreButtonProps;
  /** Optional footer slot rendered after `showMore` inside the session list. */
  footer?: ReactNode;
  children?: ReactNode;
}

/**
 * Neutral workspace group view shared by the daemon sidebar and the managed
 * navigation: folder header with expand/collapse persistence, search-forced
 * opening, session body, empty state and the show-more affordance. Session
 * rows, data loading, errors and permissions stay with the host via children
 * and slots.
 */
export function WorkspaceGroup({
  storageKey,
  expanded,
  onExpandedChange,
  revealWhen = false,
  revealKey,
  searchActive = false,
  headerOpen,
  disabled = false,
  hideHeader = false,
  label,
  labelTitle,
  renderHeader,
  headerActions,
  headerRowProps,
  dragHandleProps,
  sectionProps,
  wrapHeader,
  renderBody = true,
  bodyHidden = false,
  listRef,
  listScope = null,
  isEmpty = false,
  emptyLabel,
  emptyNode,
  showMore,
  footer,
  children,
}: WorkspaceGroupProps) {
  const [internalExpanded, setInternalExpanded] = useState(() =>
    readWorkspaceExpanded(storageKey),
  );
  const baseExpanded = expanded ?? internalExpanded;
  const open = baseExpanded || searchActive;
  const headerExpanded = headerOpen ?? open;

  useEffect(() => {
    if (revealWhen) setInternalExpanded(true);
  }, [revealWhen, revealKey]);

  const toggleExpanded = () => {
    if (disabled) return;
    const next = !baseExpanded;
    if (expanded === undefined) {
      setInternalExpanded(next);
      writeWorkspaceExpanded(storageKey, next);
    }
    onExpandedChange?.(next);
  };

  const { className: headerRowClassName, ...headerRowRest } =
    headerRowProps ?? {};
  const { className: sectionClassName, ...sectionRest } = sectionProps ?? {};
  const Icon = headerExpanded ? FolderOpenIcon : FolderClosedIcon;
  const headerRow = (
    <div
      className={[
        styles.headerRow,
        disabled && styles.headerDisabled,
        headerRowClassName,
      ]
        .filter(Boolean)
        .join(' ')}
      {...headerRowRest}
    >
      <button
        className={styles.header}
        type="button"
        disabled={disabled}
        aria-expanded={headerExpanded}
        onClick={toggleExpanded}
        {...dragHandleProps}
      >
        {renderHeader ? (
          renderHeader(headerExpanded)
        ) : (
          <>
            <Icon size={14} strokeWidth={1.4} aria-hidden="true" />
            <span className={styles.name} title={labelTitle}>
              {label}
            </span>
          </>
        )}
      </button>
      {headerActions}
    </div>
  );

  return (
    <div
      className={[styles.section, sectionClassName].filter(Boolean).join(' ')}
      {...sectionRest}
    >
      {hideHeader ? null : wrapHeader ? wrapHeader(headerRow) : headerRow}
      {renderBody && open && !disabled && (
        <SessionList
          ref={listRef}
          scope={listScope}
          className={styles.sessions}
          style={bodyHidden ? { display: 'none' } : undefined}
        >
          {children}
          {isEmpty &&
            (emptyNode ??
              (emptyLabel !== undefined ? (
                <div className={styles.empty}>{emptyLabel}</div>
              ) : null))}
          {showMore && <ShowMoreButton {...showMore} />}
          {footer}
        </SessionList>
      )}
    </div>
  );
}
