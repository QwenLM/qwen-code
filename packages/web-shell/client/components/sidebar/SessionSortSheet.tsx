/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  ListFilterIcon,
  RotateCcwIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer';
import {
  SESSION_VIEW_OPTIONS,
  restoreSessionDisplayDefaults,
  type SessionGroupBy,
  type SessionSort,
  type SessionView,
  type WorkspaceFilter,
} from './session-display-options';

export interface WorkspaceFilterOption {
  value: WorkspaceFilter;
  label: string;
  ariaLabel: string;
  title: string;
  execution?: 'remote-worker' | 'local';
  content: ReactNode;
}

const SHEET_Z_CLASS =
  'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+2)] data-[state=closed]:z-[calc(var(--web-shell-dialog-backdrop-z-index,50)-1)] data-[state=closed]:pointer-events-none';

const OPTION_ROW_CLASS =
  'flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-start text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export interface SessionSortSheetProps {
  view?: SessionView;
  onViewChange?: (view: SessionView) => void;
  value: SessionSort;
  onChange: (value: SessionSort) => void;
  workspaceValue: WorkspaceFilter;
  onWorkspaceChange: (value: WorkspaceFilter) => void;
  groupValue: SessionGroupBy;
  onGroupChange: (value: SessionGroupBy) => void;
  groupEnabled: boolean;
  workspaceOptions: readonly WorkspaceFilterOption[];
  sortEnabled?: boolean;
  recencyEnabled?: boolean;
  questionEnabled?: boolean;
  createdAtEnabled?: boolean;
  detailed: boolean;
  onDetailedChange: (next: boolean) => void;
  foldWorking?: boolean;
  onFoldWorkingChange?: (next: boolean) => void;
  currentWorkspaceLabel: string;
  triggerClassName: string;
}

export function SessionSortSheet({
  view = 'workspace',
  onViewChange,
  value,
  onChange,
  workspaceValue,
  onWorkspaceChange,
  groupValue,
  onGroupChange,
  groupEnabled,
  workspaceOptions,
  sortEnabled = true,
  recencyEnabled = false,
  questionEnabled = true,
  createdAtEnabled = false,
  detailed,
  onDetailedChange,
  foldWorking = false,
  onFoldWorkingChange,
  currentWorkspaceLabel,
  triggerClassName,
}: SessionSortSheetProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<'root' | 'workspace'>('root');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setPage('root');
    }
  };

  function radioGroup<T extends string>(
    label: string,
    options: readonly (readonly [T, string])[],
    selected: T,
    onSelect: (next: T) => void,
  ) {
    return (
      <div className="flex flex-col gap-0.5" role="group" aria-label={label}>
        <div className="px-3 pb-1 text-xs font-medium text-muted-foreground">
          {label}
        </div>
        {options.map(([option, key]) => (
          <button
            key={option}
            type="button"
            role="menuitemradio"
            aria-checked={selected === option}
            className={OPTION_ROW_CLASS}
            onClick={() => {
              onSelect(option);
              handleOpenChange(false);
            }}
          >
            <span className="min-w-0 flex-1 truncate">{t(key)}</span>
            {selected === option && (
              <CheckIcon
                className="size-4 shrink-0 text-primary"
                aria-hidden="true"
              />
            )}
          </button>
        ))}
      </div>
    );
  }

  const prevPageRef = useRef(page);
  useEffect(() => {
    const previous = prevPageRef.current;
    prevPageRef.current = page;
    if (!open || previous === page) return;
    // Drilling into the workspace sub-page unmounts the focused trigger; move
    // focus into the new page so keyboard/AT users don't drop to document.body.
    const scroll = contentRef.current?.querySelector<HTMLElement>(
      '[data-web-shell-session-sort-sheet-scroll]',
    );
    const target = scroll?.querySelector<HTMLElement>(
      'button, [href], [tabindex]:not([tabindex="-1"])',
    );
    (target ?? contentRef.current)?.focus({ preventScroll: true });
  }, [page, open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-label={t('sidebar.sessionDisplay')}
        title={t('sidebar.sessionDisplay')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => handleOpenChange(true)}
      >
        <ListFilterIcon size={18} strokeWidth={1.5} />
      </button>
      <Drawer
        open={open}
        onOpenChange={handleOpenChange}
        shouldScaleBackground={false}
      >
        <DrawerContent
          ref={contentRef}
          tabIndex={-1}
          aria-describedby={undefined}
          data-web-shell-session-action-sheet=""
          data-web-shell-session-sort-sheet=""
          overlayProps={{ className: SHEET_Z_CLASS }}
          style={{ touchAction: 'pan-y' }}
          className={`${SHEET_Z_CLASS} max-h-[85dvh] pb-[max(1rem,env(safe-area-inset-bottom))] outline-none sm:mx-auto sm:max-w-md sm:rounded-t-2xl`}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus({ preventScroll: true });
          }}
        >
          <div className="flex items-start gap-2 px-3 pt-1 pb-2">
            {page === 'workspace' && (
              <Button
                type="button"
                variant="ghost"
                className="size-11 shrink-0"
                aria-label={t('common.back')}
                onClick={() => setPage('root')}
              >
                <ArrowLeftIcon className="rtl:-scale-x-100" />
              </Button>
            )}
            <DrawerTitle className="min-w-0 flex-1 self-center truncate text-base font-medium leading-snug">
              {page === 'workspace'
                ? t('sidebar.workspaceFilter')
                : t('sidebar.sessionDisplay')}
            </DrawerTitle>
            <Button
              type="button"
              variant="ghost"
              className="size-11 shrink-0"
              aria-label={t('common.close')}
              onClick={() => handleOpenChange(false)}
            >
              <XIcon />
            </Button>
          </div>
          <div
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-2 touch-pan-y"
            data-vaul-no-drag=""
            data-web-shell-session-sort-sheet-scroll=""
          >
            {page === 'root' ? (
              <div className="flex flex-col gap-3" role="menu">
                {onViewChange &&
                  radioGroup(
                    t('sidebar.viewBy'),
                    SESSION_VIEW_OPTIONS,
                    view,
                    onViewChange,
                  )}
                {view === 'workspace' &&
                  groupEnabled &&
                  radioGroup(
                    t('sidebar.groupBy'),
                    [
                      ['workspace', 'sidebar.groupWorkspace'],
                      ['activityDate', 'sidebar.groupActivityDate'],
                    ],
                    groupValue,
                    onGroupChange,
                  )}

                {view === 'workspace' && sortEnabled && (
                  <div
                    className="flex flex-col gap-0.5"
                    role="group"
                    aria-label={t('sidebar.sortBy')}
                  >
                    <div className="px-3 pb-1 text-xs font-medium text-muted-foreground">
                      {t('sidebar.sortBy')}
                    </div>
                    {recencyEnabled && (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={value === 'recencyAt'}
                        className={OPTION_ROW_CLASS}
                        onClick={() => {
                          onChange('recencyAt');
                          handleOpenChange(false);
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {t('sidebar.recentSessions')}
                        </span>
                        {value === 'recencyAt' && (
                          <CheckIcon
                            className="size-4 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={value === 'updatedAt'}
                      className={OPTION_ROW_CLASS}
                      onClick={() => {
                        onChange('updatedAt');
                        handleOpenChange(false);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {t('sidebar.sortActivity')}
                      </span>
                      {value === 'updatedAt' && (
                        <CheckIcon
                          className="size-4 shrink-0 text-primary"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                    {createdAtEnabled && (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={value === 'createdAt'}
                        className={OPTION_ROW_CLASS}
                        onClick={() => {
                          onChange('createdAt');
                          handleOpenChange(false);
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {t('sidebar.sortCreated')}
                        </span>
                        {value === 'createdAt' && (
                          <CheckIcon
                            className="size-4 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    )}
                    {questionEnabled && (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={value === 'lastUserPromptAt'}
                        className={OPTION_ROW_CLASS}
                        onClick={() => {
                          onChange('lastUserPromptAt');
                          handleOpenChange(false);
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {t('sidebar.sortQuestion')}
                        </span>
                        {value === 'lastUserPromptAt' && (
                          <CheckIcon
                            className="size-4 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    )}
                  </div>
                )}

                <div
                  className="flex flex-col gap-0.5"
                  role="group"
                  aria-label={t('sidebar.rowLayout')}
                >
                  <div className="px-3 pb-1 text-xs font-medium text-muted-foreground">
                    {t('sidebar.rowLayout')}
                  </div>
                  {(
                    [
                      [false, t('sidebar.compactRows')],
                      [true, t('sidebar.detailedRows')],
                    ] as const
                  ).map(([optionValue, label]) => {
                    const checked = detailed === optionValue;
                    return (
                      <button
                        key={label}
                        type="button"
                        role="menuitemradio"
                        aria-checked={checked}
                        className={OPTION_ROW_CLASS}
                        onClick={() => {
                          onDetailedChange(optionValue);
                          handleOpenChange(false);
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate">{label}</span>
                        {checked && (
                          <CheckIcon
                            className="size-4 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                {onFoldWorkingChange && (
                  <div className="border-t border-border/60 pt-2">
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={foldWorking}
                      className={OPTION_ROW_CLASS}
                      onClick={() => {
                        onFoldWorkingChange(!foldWorking);
                        handleOpenChange(false);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {t('sidebar.foldWorking')}
                      </span>
                      {foldWorking && (
                        <CheckIcon
                          className="size-4 shrink-0 text-primary"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  </div>
                )}

                <div className="border-t border-border/60 pt-2">
                  <button
                    type="button"
                    role="menuitem"
                    className={OPTION_ROW_CLASS}
                    data-web-shell-session-sort-workspace-trigger=""
                    onClick={() => setPage('workspace')}
                  >
                    <span className="shrink-0">
                      {t('sidebar.workspaceFilter')}
                    </span>
                    <span
                      className="ms-auto min-w-0 truncate text-muted-foreground"
                      title={currentWorkspaceLabel}
                    >
                      {currentWorkspaceLabel}
                    </span>
                    <ChevronRightIcon
                      className="size-4 shrink-0 text-muted-foreground rtl:-scale-x-100"
                      aria-hidden="true"
                    />
                  </button>
                </div>

                <div className="border-t border-border/60 pt-2">
                  <button
                    type="button"
                    role="menuitem"
                    className={OPTION_ROW_CLASS}
                    onClick={() => {
                      restoreSessionDisplayDefaults({
                        onViewChange,
                        onGroupChange,
                        onWorkspaceChange,
                        onChange,
                        onDetailedChange,
                        onFoldWorkingChange,
                        recencyEnabled,
                      });
                      handleOpenChange(false);
                    }}
                  >
                    <RotateCcwIcon
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {t('sidebar.restoreDefaults')}
                    </span>
                  </button>
                </div>
              </div>
            ) : (
              <div
                className="flex flex-col gap-0.5"
                role="menu"
                aria-label={t('sidebar.workspaceFilter')}
              >
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={workspaceValue === 'all'}
                  className={OPTION_ROW_CLASS}
                  onClick={() => {
                    onWorkspaceChange('all');
                    handleOpenChange(false);
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {t('sidebar.filterAll')}
                  </span>
                  {workspaceValue === 'all' && (
                    <CheckIcon
                      className="size-4 shrink-0 text-primary"
                      aria-hidden="true"
                    />
                  )}
                </button>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={workspaceValue === 'standalone'}
                  className={OPTION_ROW_CLASS}
                  onClick={() => {
                    onWorkspaceChange('standalone');
                    handleOpenChange(false);
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {t('sidebar.noWorkspace')}
                  </span>
                  {workspaceValue === 'standalone' && (
                    <CheckIcon
                      className="size-4 shrink-0 text-primary"
                      aria-hidden="true"
                    />
                  )}
                </button>
                {workspaceOptions.length > 0 && (
                  <div className="my-1 border-t border-border/60" />
                )}
                {workspaceOptions.map((option) => {
                  const checked = workspaceValue === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      aria-label={option.ariaLabel}
                      title={option.title}
                      data-workspace-execution={option.execution}
                      className={OPTION_ROW_CLASS}
                      onClick={() => {
                        onWorkspaceChange(option.value);
                        handleOpenChange(false);
                      }}
                    >
                      {option.content}
                      {checked && (
                        <CheckIcon
                          className="size-4 shrink-0 text-primary"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );
}
