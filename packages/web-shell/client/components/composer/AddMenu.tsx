import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import {
  ArrowLeftIcon,
  AudioLinesIcon,
  BlocksIcon,
  CameraIcon,
  FileTextIcon,
  GitBranchIcon,
  HexagonIcon,
  HistoryIcon,
  ImageIcon,
  Link2Icon,
  MessageCircleIcon,
  MessageCircleQuestionIcon,
  PaperclipIcon,
  PlugIcon,
  PlusIcon,
  SlashIcon,
  SparklesIcon,
  TerminalIcon,
  UploadIcon,
  XIcon,
} from 'lucide-react';
import { useI18n, type WebShellLanguage } from '../../i18n';
import { PromptLinkManagerContext } from '../../config/standalone';
import type { CommandInfo } from '../../adapters/types';
import { DataFileHint } from './DataFileHint';
import {
  getSlashCommandCompletionResult,
  type SkillInfo,
} from '../../completions/slashCompletion';
import type { CommandDisplayCategoryOrder } from '../../utils/commandDisplay';
import type {
  WebShellAtProvider,
  WebShellComposerTag,
} from '../../customization';
import {
  createBuiltinProviderCache,
  createComposerTagForItem,
  createExtensionProvider,
  createFileProvider,
  createMcpResourcesProvider,
  createSessionProvider,
  escapeAtReferenceText,
  EXTENSIONS_PROVIDER_ID,
  FILE_PROVIDER_ID,
  sanitizeInsertText,
} from '../../hooks/useAtMentionSources';
import type {
  AtMentionItem,
  AtMentionWorkspaceActions,
  BuiltinProviderCache,
} from '../../hooks/useAtMentionSources';
import { ModeIcon } from '../ModeIcon';
import {
  getWorkflowModeControlState,
  type WorkflowModeControlOptions,
} from '../workflow-mode-control-state';
import { Button } from '../ui/button';
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '../ui/drawer';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import styles from '../ChatEditor.module.css';
import menuStyles from './AddMenu.module.css';

export interface AddMenuProps {
  disabled?: boolean;
  availabilityKey: string;
  workspaceClient?: object;
  directFilePicker?: boolean;
  addFileAvailable: boolean;
  imagesOnly?: boolean;
  uploadAvailable: boolean;
  uploadLimit?: number;
  onAddFiles: (files: File[], destination: 'attach' | 'upload') => void;
  onFilePickerCancel: () => void;
  onInsertReference: (tag: WebShellComposerTag) => void;
  onPrependSkill: (invocation: string) => void;
  getWorkspaceActions: () => AtMentionWorkspaceActions | undefined;
  skills: readonly SkillInfo[];
  onSkillsOpenChange?: (open: boolean) => void;
  skillsLoading?: boolean;
  skillsLoadError?: boolean;
  skillsLoaded?: boolean;
  /**
   * Plan is chosen rarely, so its entry lives here rather than on the toolbar.
   * Omitted when the host has not enabled Plan.
   */
  plan?: AddMenuPlanControl;
  workflow?: WorkflowModeControlOptions;
  swarm?: boolean;
  btw?: { onSelect: () => void; disabledReason?: string };
  shell?: {
    active: boolean;
    onToggle: () => void;
  };
  onHistory?: () => void;
  mobileActions?: {
    commands: readonly CommandInfo[];
    categoryOrder?: CommandDisplayCategoryOrder;
    onHistory: () => void;
    onToggleShell: () => void;
    shellMode: boolean;
    shellEnabled?: boolean;
    onLiveVoice?: () => void;
    /** Runs synchronously inside the tap gesture before the drawer closes. */
    onPrepareLiveVoice?: () => void;
  };
  commandsOnly?: boolean;
  simpleMode?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export interface AddMenuPlanControl {
  checked: boolean;
  /** Mode controls are busy; the row says so, as no row is disabled silently. */
  disabled?: boolean;
  onToggle: () => void;
}

type MobilePage =
  | 'root'
  | 'files'
  | 'sessions'
  | 'extensions'
  | 'mcp'
  | 'skills'
  | 'commands';

const ADD_MENU_SEARCH_DEBOUNCE_MS = 150;
const ACTION_ROW_CLASS =
  'min-h-[52px] gap-[10px] rounded-[10px] p-[6px] font-normal';

const PROMPT_LINK_MENU_COPY: Record<
  WebShellLanguage,
  { readonly label: string; readonly description: string }
> = {
  en: {
    label: 'Prompt links',
    description: 'Share a tracked draft link or check usage',
  },
  'zh-CN': {
    label: '提示词链接',
    description: '生成可追踪分享链接或查看使用状态',
  },
  'zh-TW': {
    label: '提示詞連結',
    description: '產生可追蹤分享連結或查看使用狀態',
  },
  ru: {
    label: 'Ссылки на запросы',
    description: 'Поделиться ссылкой или проверить статус',
  },
  ar: {
    label: 'روابط الطلبات',
    description: 'مشاركة رابط قابل للتتبع أو متابعة الاستخدام',
  },
  ja: {
    label: 'プロンプトリンク',
    description: '追跡可能な共有リンクを作成または使用状況を確認',
  },
};

function ActionContent({
  icon,
  label,
  description,
  descriptionId,
}: {
  icon: ReactNode;
  label: string;
  description?: string;
  descriptionId?: string;
}) {
  return (
    <>
      <span className={menuStyles.iconTile} aria-hidden="true">
        {icon}
      </span>
      <span className={menuStyles.actionText}>
        <span className={menuStyles.actionLabel}>{label}</span>
        {description && (
          <span id={descriptionId} className={menuStyles.description}>
            {description}
          </span>
        )}
      </span>
    </>
  );
}

function PlanIndicator({ checked }: { checked: boolean }) {
  // Keep the menu row as the only interactive control.
  return (
    <span
      className={menuStyles.toggleTrack}
      data-checked={checked}
      aria-hidden="true"
    >
      <span className={menuStyles.toggleThumb} />
    </span>
  );
}

function SearchableProviderSubmenu({
  provider,
  onInsertReference,
  placeholder,
  testIdPrefix,
  allowDirectories = false,
  emptyMessage,
  autoFocusSearch = false,
  mobile = false,
}: {
  provider: WebShellAtProvider;
  onInsertReference: (tag: WebShellComposerTag) => void;
  placeholder?: string;
  testIdPrefix: string;
  allowDirectories?: boolean;
  emptyMessage?: string;
  autoFocusSearch?: boolean;
  mobile?: boolean;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<readonly AtMentionItem[]>([]);
  const [searched, setSearched] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestRef = useRef<{ id: number; abort: AbortController | null }>({
    id: 0,
    abort: null,
  });
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const state = requestRef.current;
    state.abort?.abort();
    setSearched(false);
    setFailed(false);
    const requestId = ++state.id;
    const abort = new AbortController();
    state.abort = abort;
    const timer = setTimeout(
      () => {
        void provider
          .search({ query, signal: abort.signal })
          .then((results) => {
            if (abort.signal.aborted || requestId !== requestRef.current.id) {
              return;
            }
            // Only built-in providers are wired here; they emit
            // AtMentionItem, which the WebShellAtProvider interface widens
            // to WebShellAtItem. Drill-in and upload items carry no
            // insertText, which is what makes them non-pickable here.
            const mentionItems = results as readonly AtMentionItem[];
            setItems(
              mentionItems.filter(
                (item) =>
                  Boolean(item.insertText) ||
                  (allowDirectories && item.kind === 'directory'),
              ),
            );
            setSearched(true);
          })
          .catch(() => {
            if (abort.signal.aborted || requestId !== requestRef.current.id) {
              return;
            }
            setItems([]);
            setSearched(true);
            setFailed(true);
          });
      },
      query ? ADD_MENU_SEARCH_DEBOUNCE_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [allowDirectories, provider, query]);

  useEffect(() => () => requestRef.current.abort?.abort(), []);
  useEffect(() => {
    if (autoFocusSearch) inputRef.current?.focus();
  }, [autoFocusSearch]);

  const pick = (item: AtMentionItem) => {
    if (item.kind === 'directory' && item.targetPath) {
      setQuery(`${item.targetPath}/`);
      setSearched(false);
      setFailed(false);
      return;
    }
    const insert = item.insertText ?? '';
    if (!insert) return;
    const tag = createComposerTagForItem(provider.id, item, insert);
    if (tag) {
      onInsertReference(tag);
    }
  };

  return (
    <div
      className={
        mobile
          ? 'flex w-full flex-col gap-2'
          : 'flex w-52 max-w-[min(calc(100vw-1rem),var(--radix-dropdown-menu-content-available-width))] flex-col gap-1 p-1 sm:w-72'
      }
    >
      {placeholder ? (
        <input
          ref={inputRef}
          value={query}
          placeholder={placeholder}
          aria-label={placeholder}
          autoCapitalize={mobile ? 'off' : undefined}
          autoCorrect={mobile ? 'off' : undefined}
          spellCheck={mobile ? false : undefined}
          enterKeyHint={mobile ? 'search' : undefined}
          data-testid={`${testIdPrefix}-search`}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            // Radix typeahead would move focus to the first matching result.
            if (!mobile && event.key.length === 1) event.stopPropagation();
          }}
          className={
            mobile
              ? 'h-11 rounded-md border bg-background px-3 text-base outline-none'
              : 'h-7 rounded-md border bg-background px-2 text-sm outline-none'
          }
        />
      ) : null}
      {failed ? (
        <div className="px-1.5 py-1 text-xs text-destructive">
          {t('composerAdd.loadError')}
        </div>
      ) : !searched ? (
        <div className="px-1.5 py-1 text-xs text-muted-foreground">
          {t('common.loading')}
        </div>
      ) : items.length === 0 ? (
        <div
          className="px-1.5 py-1 text-xs text-muted-foreground"
          data-testid={`${testIdPrefix}-none`}
        >
          {emptyMessage ?? t('composerAdd.noResults')}
        </div>
      ) : (
        <div className="max-h-64 overflow-y-auto">
          {items.map((item) => {
            const content = (
              <span className="flex min-w-0 flex-col">
                <span
                  className={mobile ? '[overflow-wrap:anywhere]' : 'truncate'}
                >
                  {item.label}
                </span>
                {(provider.id === EXTENSIONS_PROVIDER_ID
                  ? item.detail
                  : item.description) && provider.id !== FILE_PROVIDER_ID ? (
                  <span
                    className="truncate text-xs text-muted-foreground"
                    title={
                      provider.id === EXTENSIONS_PROVIDER_ID
                        ? item.detail
                        : item.description
                    }
                  >
                    {provider.id === EXTENSIONS_PROVIDER_ID
                      ? item.detail
                      : item.description}
                  </span>
                ) : null}
              </span>
            );
            return mobile ? (
              <Button
                key={item.id}
                variant="ghost"
                className="h-auto min-h-11 w-full justify-start whitespace-normal text-start"
                data-testid={`${testIdPrefix}-item`}
                onClick={() => pick(item)}
              >
                {content}
              </Button>
            ) : (
              <DropdownMenuItem
                key={item.id}
                data-testid={`${testIdPrefix}-item`}
                onSelect={(event) => {
                  if (item.kind === 'directory') event.preventDefault();
                  pick(item);
                }}
              >
                {content}
              </DropdownMenuItem>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function AddMenu({
  disabled,
  availabilityKey,
  workspaceClient,
  directFilePicker = false,
  addFileAvailable,
  imagesOnly,
  uploadAvailable,
  uploadLimit,
  onAddFiles,
  onFilePickerCancel,
  onInsertReference,
  onPrependSkill,
  getWorkspaceActions,
  skills,
  onSkillsOpenChange,
  skillsLoading,
  skillsLoadError,
  skillsLoaded = false,
  plan,
  workflow,
  swarm,
  btw,
  shell,
  onHistory,
  mobileActions,
  commandsOnly = false,
  simpleMode = false,
  onOpenChange,
}: AddMenuProps) {
  const { t, language } = useI18n();
  const openPromptLinksManager = useContext(PromptLinkManagerContext);
  const promptLinkMenuCopy = PROMPT_LINK_MENU_COPY[language];
  const workflowDescriptionId = useId();
  const actionDescriptionId = useId();
  const workflowControl = workflow
    ? getWorkflowModeControlState(workflow, language)
    : null;
  const [open, setOpen] = useState(false);
  const [skillsSubmenuOpen, setSkillsSubmenuOpen] = useState(false);
  const [page, setPage] = useState<MobilePage>('root');
  const [commandQuery, setCommandQuery] = useState('');
  const [referenceSearchAutoFocus, setReferenceSearchAutoFocus] =
    useState(false);
  const [mobileScrollEl, setMobileScrollEl] = useState<HTMLDivElement | null>(
    null,
  );
  const [mobileScrollHasMore, setMobileScrollHasMore] = useState(false);
  const [fileInputGeneration, setFileInputGeneration] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const filePickerPendingRef = useRef(false);
  const availabilityKeyRef = useRef(availabilityKey);
  const workspaceClientRef = useRef(workspaceClient);
  const fileDestinationRef = useRef<'attach' | 'upload'>('attach');
  const pendingCloseActionRef = useRef<(() => void) | null>(null);
  const cacheRef = useRef<BuiltinProviderCache>(createBuiltinProviderCache());
  const getCache = useCallback(() => cacheRef.current, []);

  useEffect(() => {
    const input = fileInputRef.current;
    if (!input) return;
    const handleCancel = () => {
      filePickerPendingRef.current = false;
      onFilePickerCancel();
    };
    input.addEventListener('cancel', handleCancel);
    return () => input.removeEventListener('cancel', handleCancel);
  }, [fileInputGeneration, onFilePickerCancel]);

  useEffect(() => {
    if (
      availabilityKeyRef.current === availabilityKey &&
      workspaceClientRef.current === workspaceClient
    ) {
      return;
    }
    availabilityKeyRef.current = availabilityKey;
    workspaceClientRef.current = workspaceClient;
    const restoreFocus = open || filePickerPendingRef.current;
    filePickerPendingRef.current = false;
    cacheRef.current = createBuiltinProviderCache();
    setOpen(false);
    pendingCloseActionRef.current = null;
    setPage('root');
    setReferenceSearchAutoFocus(false);
    setFileInputGeneration((generation) => generation + 1);
    if (restoreFocus) onFilePickerCancel();
  }, [availabilityKey, workspaceClient, onFilePickerCancel, open]);

  // Availability is recomputed on every open so the menu reflects the
  // current workspace without subscribing to it.
  const availability = useMemo(() => {
    const actions = open ? getWorkspaceActions() : undefined;
    return {
      referenceFile: Boolean(actions?.globWorkspace ?? actions?.listDirectory),
      sessions: Boolean(actions?.listSessionReferences),
      extensions: Boolean(actions?.loadExtensionsStatus),
      mcp: Boolean(actions?.loadMcpStatus),
      skills: Boolean(onSkillsOpenChange) || skills.length > 0,
    };
  }, [open, getWorkspaceActions, onSkillsOpenChange, skills.length]);
  const showMobileFiles =
    !disabled &&
    !mobileActions?.shellMode &&
    (addFileAvailable || uploadAvailable);
  const fileHint = (
    <DataFileHint
      attach={addFileAvailable && !imagesOnly}
      uploadLimit={uploadAvailable ? uploadLimit : undefined}
    />
  );
  const anyAvailable =
    addFileAvailable ||
    uploadAvailable ||
    (!directFilePicker && availability.referenceFile) ||
    availability.sessions ||
    availability.extensions ||
    availability.mcp ||
    availability.skills;
  const shellModeActive = mobileActions
    ? mobileActions.shellMode
    : Boolean(shell?.active);

  const referenceFileProvider = useMemo(
    () =>
      createFileProvider(
        getWorkspaceActions,
        () => '.',
        getCache,
        '',
        '',
        () => null,
        true,
      ),
    [getWorkspaceActions, getCache],
  );

  const extensionsProvider = useMemo(
    () => createExtensionProvider(getWorkspaceActions, getCache, '', ''),
    [getWorkspaceActions, getCache],
  );

  const sessionsProvider = useMemo(
    () => createSessionProvider(getWorkspaceActions, getCache, '', ''),
    [getWorkspaceActions, getCache],
  );

  const mcpProvider = useMemo(() => {
    const base = createMcpResourcesProvider(
      getWorkspaceActions,
      getCache,
      '',
      '',
      (count) => t('mcp.resourceCount', { count }),
    );
    return {
      ...base,
      // ponytail: MCP stops at the server level. The Web Shell backend
      // ignores resource-level references, so servers that expose resources
      // are coerced to plain server inserts instead of a dead drill-in
      // (design doc, Constraint #1). Upgrade path: end-to-end resource refs.
      async search(params: Parameters<(typeof base)['search']>[0]) {
        const results = await base.search(params);
        return (results as readonly AtMentionItem[]).map((item) => {
          if (item.kind !== 'mcp-server' || !item.serverName) return item;
          const safeName = sanitizeInsertText(item.serverName);
          return {
            ...item,
            id: `mcp-server-ref:${item.serverName}`,
            kind: 'insert',
            insertText: `@mcp:${escapeAtReferenceText(safeName)} `,
          };
        });
      },
    };
  }, [getWorkspaceActions, getCache, t]);

  const handleSkillsSubmenuOpenChange = (nextOpen: boolean) => {
    setSkillsSubmenuOpen(nextOpen);
    onSkillsOpenChange?.(nextOpen);
  };

  useEffect(() => {
    if (!open) {
      setSkillsSubmenuOpen(false);
      onSkillsOpenChange?.(false);
    }
    return () => onSkillsOpenChange?.(false);
  }, [open, onSkillsOpenChange]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      // A closed drawer no longer swallows pointer events, so the trigger can
      // be tapped again during the exit animation — before onCloseAutoFocus
      // has run the chosen action. Run it here instead of dropping it.
      const pendingAction = pendingCloseActionRef.current;
      cacheRef.current = createBuiltinProviderCache();
      pendingCloseActionRef.current = null;
      setPage(commandsOnly ? 'commands' : 'root');
      setCommandQuery('');
      pendingAction?.();
    }
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    const destination = fileDestinationRef.current;
    filePickerPendingRef.current = false;
    event.target.value = '';
    if (
      files.length > 0 &&
      (destination === 'attach' ? addFileAvailable : uploadAvailable)
    ) {
      onAddFiles(files, destination);
    }
  };

  const pickFiles = (destination: 'attach' | 'upload') => {
    fileDestinationRef.current = destination;
    filePickerPendingRef.current = true;
    fileInputRef.current?.click();
  };

  const pickMobileFiles = (kind: 'photos' | 'camera' | 'attach' | 'upload') => {
    const input = fileInputRef.current;
    if (!input) return;
    input.accept = kind === 'photos' || kind === 'camera' ? 'image/*' : '';
    input.multiple = kind !== 'camera';
    if (kind === 'camera') input.setAttribute('capture', 'environment');
    else input.removeAttribute('capture');
    pickFiles(kind === 'upload' ? 'upload' : 'attach');
    setOpen(false);
  };

  const insertReference = (tag: WebShellComposerTag) => {
    pendingCloseActionRef.current = () => onInsertReference(tag);
    setOpen(false);
  };

  const prependSkill = (invocation: string) => {
    pendingCloseActionRef.current = () => onPrependSkill(invocation);
    setOpen(false);
  };

  const closeAndRun = (action: () => void) => {
    pendingCloseActionRef.current = action;
    setOpen(false);
  };

  const swarmAction = swarm && !disabled && !commandsOnly && (
    <>
      <ActionContent
        icon={<HexagonIcon />}
        label={t('swarm.command.start')}
        description={t('swarm.command.description')}
      />
      <span className="text-xs text-muted-foreground">/swarm</span>
    </>
  );

  const matchingCommands = useMemo(() => {
    if (!mobileActions || mobileActions.shellMode) return [];
    const query = commandQuery.trim().replace(/^\/+/, '');
    const commands = [...mobileActions.commands];
    const text = `/${query}`;
    const result = getSlashCommandCompletionResult(
      text,
      text.length,
      commands,
      [...skills],
      language,
      t,
      mobileActions.categoryOrder,
      true,
    );
    if (result?.items.length || !query) return result?.items ?? [];
    const descriptionMatches = commands.filter((command) =>
      command.description.toLowerCase().includes(query.toLowerCase()),
    );
    return (
      getSlashCommandCompletionResult(
        '/',
        1,
        descriptionMatches,
        [...skills],
        language,
        t,
        mobileActions.categoryOrder,
        true,
      )?.items ?? []
    );
  }, [commandQuery, mobileActions, skills, language, t]);
  const pageLabels: Record<MobilePage, string> = {
    root: t('composerAdd.trigger'),
    files: t('composerAdd.referenceFile.label'),
    sessions: t('at.category.sessions'),
    extensions: t('composerAdd.extensions.label'),
    mcp: t('composerAdd.mcp.label'),
    skills: t('composerAdd.skills.label'),
    commands: t('composerMobile.commands'),
  };
  const pageDescriptions = {
    files: t('composerAdd.referenceFile.description'),
    sessions: t('at.category.sessions.description'),
    extensions: t('composerAdd.extensions.description'),
    mcp: t('composerAdd.mcp.description'),
    skills: t('composerAdd.skills.description'),
  };
  const mobileRowClass =
    'h-auto min-h-11 w-full justify-start whitespace-normal text-start';
  const mobileQuickTileClass = `${mobileRowClass} ${menuStyles.mobileQuickTile}`;

  useLayoutEffect(() => {
    if (mobileScrollEl) mobileScrollEl.scrollTop = 0;
  }, [mobileScrollEl, page]);

  useLayoutEffect(() => {
    if (!mobileActions || !open || !mobileScrollEl) {
      setMobileScrollHasMore(false);
      return undefined;
    }
    const updateOverflow = () => {
      const hasMore =
        mobileScrollEl.scrollHeight -
          mobileScrollEl.scrollTop -
          mobileScrollEl.clientHeight >
        2;
      setMobileScrollHasMore((current) =>
        current === hasMore ? current : hasMore,
      );
    };
    updateOverflow();
    mobileScrollEl.addEventListener('scroll', updateOverflow, {
      passive: true,
    });
    const resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(updateOverflow);
    resizeObserver?.observe(mobileScrollEl);
    for (const child of Array.from(mobileScrollEl.children)) {
      resizeObserver?.observe(child);
    }
    return () => {
      mobileScrollEl.removeEventListener('scroll', updateOverflow);
      resizeObserver?.disconnect();
    };
  }, [
    mobileActions,
    open,
    mobileScrollEl,
    page,
    disabled,
    simpleMode,
    addFileAvailable,
    uploadAvailable,
    availability,
    workflowControl,
    plan,
    swarm,
    btw,
    mobileActions?.onLiveVoice,
    skills.length,
    matchingCommands.length,
  ]);

  return (
    <>
      {mobileActions ? (
        <Drawer
          open={open}
          onOpenChange={handleOpenChange}
          shouldScaleBackground={false}
        >
          <DrawerTrigger asChild>
            <button
              type="button"
              className={`${styles.toolBtn} ${styles.addMenuBtn}`}
              disabled={disabled && (!workflowControl || shellModeActive)}
              aria-label={
                commandsOnly
                  ? t('composerMobile.commands')
                  : t('composerAdd.trigger')
              }
              data-testid="composer-add-menu-trigger"
              onClick={(event) => event.stopPropagation()}
            >
              {commandsOnly ? <SlashIcon size={18} /> : <PlusIcon size={18} />}
            </button>
          </DrawerTrigger>
          <DrawerContent
            aria-describedby={undefined}
            data-web-shell-mobile-add-menu
            className="pb-[max(1rem,env(safe-area-inset-bottom))]"
            onClick={(event) => event.stopPropagation()}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => {
              const action = pendingCloseActionRef.current;
              pendingCloseActionRef.current = null;
              if (action) {
                event.preventDefault();
                action();
              }
            }}
          >
            <div className="flex items-center gap-2 px-3 py-2">
              {page !== 'root' && !commandsOnly && (
                <Button
                  variant="ghost"
                  className="size-11"
                  aria-label={t('common.back')}
                  onClick={() => {
                    setPage('root');
                    onSkillsOpenChange?.(false);
                  }}
                >
                  <ArrowLeftIcon className="rtl:-scale-x-100" />
                </Button>
              )}
              <DrawerTitle className="flex-1">{pageLabels[page]}</DrawerTitle>
              <Button
                variant="ghost"
                className="size-11"
                aria-label={t('common.close')}
                onClick={() => setOpen(false)}
              >
                <XIcon />
              </Button>
            </div>
            <div
              className={menuStyles.mobileScrollFrame}
              data-web-shell-mobile-add-menu-scroll-more={
                mobileScrollHasMore ? 'true' : undefined
              }
            >
              <div
                ref={setMobileScrollEl}
                className="min-h-0 overflow-y-auto px-3"
                data-vaul-no-drag
                data-web-shell-mobile-add-menu-scroll
              >
                {page === 'root' && (
                  <div className="flex flex-col gap-1">
                    {!disabled &&
                      simpleMode &&
                      !anyAvailable &&
                      !workflowControl &&
                      !mobileActions.shellMode && (
                        <div
                          className="p-3 text-muted-foreground"
                          data-testid="composer-add-menu-empty"
                        >
                          {t('composerAdd.emptyState')}
                        </div>
                      )}
                    {!disabled &&
                      !simpleMode &&
                      !mobileActions.shellMode &&
                      mobileActions.onLiveVoice && (
                        <Button
                          variant="ghost"
                          data-testid="composer-add-menu-live-voice"
                          className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                          onClick={() => {
                            mobileActions.onPrepareLiveVoice?.();
                            closeAndRun(mobileActions.onLiveVoice!);
                          }}
                        >
                          <ActionContent
                            icon={<AudioLinesIcon />}
                            label={t('live.open')}
                          />
                        </Button>
                      )}
                    {showMobileFiles && (
                      <div
                        className={menuStyles.mobileQuickGrid}
                        data-web-shell-mobile-add-menu-quick-grid
                      >
                        {addFileAvailable && (
                          <>
                            <Button
                              variant="ghost"
                              className={mobileQuickTileClass}
                              onClick={() => pickMobileFiles('photos')}
                            >
                              <ActionContent
                                icon={<ImageIcon />}
                                label={t('composerMobile.photos')}
                              />
                            </Button>
                            <Button
                              variant="ghost"
                              className={mobileQuickTileClass}
                              onClick={() => pickMobileFiles('camera')}
                            >
                              <ActionContent
                                icon={<CameraIcon />}
                                label={t('composerMobile.camera')}
                              />
                            </Button>
                            {!imagesOnly && (
                              <Button
                                variant="ghost"
                                className={mobileQuickTileClass}
                                onClick={() => pickMobileFiles('attach')}
                              >
                                <ActionContent
                                  icon={<PaperclipIcon />}
                                  label={t(
                                    directFilePicker
                                      ? 'composerAdd.file.label'
                                      : 'composerMobile.files',
                                  )}
                                />
                              </Button>
                            )}
                          </>
                        )}
                        {uploadAvailable &&
                          (!directFilePicker || !addFileAvailable) && (
                            <Button
                              variant="ghost"
                              className={mobileQuickTileClass}
                              onClick={() => pickMobileFiles('upload')}
                            >
                              <ActionContent
                                icon={<UploadIcon />}
                                label={t('composer.dropChoice.upload')}
                              />
                            </Button>
                          )}
                      </div>
                    )}
                    {showMobileFiles && !directFilePicker && fileHint}
                    {(
                      [
                        [
                          'files',
                          !directFilePicker &&
                            availability.referenceFile &&
                            !mobileActions.shellMode,
                          FileTextIcon,
                        ],
                        [
                          'sessions',
                          availability.sessions && !mobileActions.shellMode,
                          HistoryIcon,
                        ],
                        [
                          'extensions',
                          availability.extensions && !mobileActions.shellMode,
                          BlocksIcon,
                        ],
                        [
                          'mcp',
                          availability.mcp && !mobileActions.shellMode,
                          PlugIcon,
                        ],
                        [
                          'skills',
                          availability.skills && !mobileActions.shellMode,
                          SparklesIcon,
                        ],
                      ] as const
                    )
                      .filter(([, available]) => !disabled && available)
                      .map(([id, , Icon]) => (
                        <Button
                          key={id}
                          data-testid={`composer-add-menu-${id === 'files' ? 'reference-file' : id}`}
                          variant="ghost"
                          className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                          aria-label={pageLabels[id]}
                          aria-describedby={`${actionDescriptionId}-${id}`}
                          onClick={() => {
                            setPage(id);
                            if (id === 'skills') onSkillsOpenChange?.(true);
                          }}
                        >
                          <ActionContent
                            icon={<Icon />}
                            label={pageLabels[id]}
                            description={pageDescriptions[id]}
                            descriptionId={`${actionDescriptionId}-${id}`}
                          />
                        </Button>
                      ))}
                    {!disabled && (!simpleMode || mobileActions.shellMode) && (
                      <>
                        <div
                          className={`my-1 border-t ${menuStyles.mobileSeparator}`}
                        />
                        {!mobileActions.shellMode &&
                          mobileActions.commands.length > 0 && (
                            <Button
                              variant="ghost"
                              className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                              onClick={() => setPage('commands')}
                            >
                              <ActionContent
                                icon={<SlashIcon />}
                                label={t('composerMobile.commands')}
                              />
                            </Button>
                          )}
                        <Button
                          variant="ghost"
                          className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                          onClick={() => closeAndRun(mobileActions.onHistory)}
                        >
                          <ActionContent
                            icon={<HistoryIcon />}
                            label={t('composerMobile.history')}
                          />
                        </Button>
                        {mobileActions.shellEnabled !== false && (
                          <Button
                            variant="ghost"
                            className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                            aria-label={t(
                              mobileActions.shellMode
                                ? 'composerAdd.shell.exitLabel'
                                : 'composerAdd.shell.label',
                            )}
                            aria-describedby={`${actionDescriptionId}-shell`}
                            aria-pressed={mobileActions.shellMode}
                            data-testid="composer-add-menu-shell"
                            onClick={() =>
                              closeAndRun(mobileActions.onToggleShell)
                            }
                          >
                            <ActionContent
                              icon={<TerminalIcon />}
                              label={t(
                                mobileActions.shellMode
                                  ? 'composerAdd.shell.exitLabel'
                                  : 'composerAdd.shell.label',
                              )}
                              description={t('composerAdd.shell.description')}
                              descriptionId={`${actionDescriptionId}-shell`}
                            />
                          </Button>
                        )}
                      </>
                    )}
                    {!disabled &&
                      !mobileActions.shellMode &&
                      openPromptLinksManager &&
                      !simpleMode && (
                        <Button
                          variant="ghost"
                          className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                          data-testid="composer-add-menu-prompt-links"
                          onClick={() => closeAndRun(openPromptLinksManager)}
                        >
                          <ActionContent
                            icon={<Link2Icon />}
                            label={promptLinkMenuCopy.label}
                            description={promptLinkMenuCopy.description}
                          />
                        </Button>
                      )}
                    {swarmAction && (
                      <Button
                        variant="ghost"
                        className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                        data-testid="composer-add-menu-swarm"
                        onClick={() => prependSkill('/swarm')}
                      >
                        {swarmAction}
                      </Button>
                    )}
                    {!disabled &&
                      !mobileActions.shellMode &&
                      btw &&
                      !simpleMode && (
                        <Button
                          variant="ghost"
                          className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                          disabled={Boolean(btw.disabledReason)}
                          data-testid="composer-add-menu-btw"
                          onClick={() => closeAndRun(btw.onSelect)}
                        >
                          <span
                            className={menuStyles.iconTile}
                            aria-hidden="true"
                          >
                            <MessageCircleQuestionIcon />
                          </span>
                          <span className={menuStyles.actionText}>
                            <span className={menuStyles.actionLabel}>
                              {t('composerAdd.btw.label')}
                            </span>
                            <span className={menuStyles.description}>
                              {btw.disabledReason ??
                                t('composerAdd.btw.description')}
                            </span>
                          </span>
                          <span className="text-xs text-muted-foreground">
                            /btw
                          </span>
                        </Button>
                      )}
                    {!disabled &&
                      !mobileActions.shellMode &&
                      plan &&
                      !simpleMode && (
                        <Button
                          variant="ghost"
                          className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                          aria-label={t('composerAdd.plan.label')}
                          aria-describedby={`${actionDescriptionId}-plan${plan.disabled ? '-busy' : ''}`}
                          aria-pressed={plan.checked}
                          disabled={plan.disabled}
                          data-testid="composer-add-menu-plan"
                          onClick={() => closeAndRun(plan.onToggle)}
                        >
                          <ActionContent
                            icon={<ModeIcon mode="plan" />}
                            label={t('composerAdd.plan.label')}
                            description={t('composerAdd.plan.description')}
                            descriptionId={`${actionDescriptionId}-plan`}
                          />
                          {plan.disabled && (
                            <span
                              id={`${actionDescriptionId}-plan-busy`}
                              className="text-xs text-muted-foreground"
                            >
                              {t('composerAdd.plan.busy')}
                            </span>
                          )}
                          <PlanIndicator checked={plan.checked} />
                        </Button>
                      )}
                    {workflowControl && !mobileActions.shellMode && (
                      <Button
                        variant="ghost"
                        className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                        aria-label={workflowControl.messages.label}
                        aria-describedby={workflowDescriptionId}
                        title={workflowControl.description}
                        aria-pressed={Boolean(workflowControl.mode?.requested)}
                        aria-busy={workflowControl.pending || undefined}
                        disabled={workflowControl.disabled}
                        data-testid="composer-add-menu-workflow"
                        data-workflow-state={workflowControl.status}
                        onClick={() =>
                          closeAndRun(() =>
                            workflow?.onWorkflowModeChange?.(
                              !workflowControl.mode?.requested,
                            ),
                          )
                        }
                      >
                        <span
                          className={menuStyles.iconTile}
                          aria-hidden="true"
                        >
                          <GitBranchIcon />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-start">
                          <span className={menuStyles.actionLabel}>
                            {t('workflow.title')}
                            {workflowControl.mode?.requested ? ' ✓' : ''}
                          </span>
                          <span id={workflowDescriptionId} className="sr-only">
                            {workflowControl.description}
                          </span>
                        </span>
                      </Button>
                    )}
                  </div>
                )}
                {(page === 'files' ||
                  page === 'sessions' ||
                  page === 'extensions' ||
                  page === 'mcp') && (
                  <SearchableProviderSubmenu
                    key={page}
                    mobile
                    provider={
                      page === 'files'
                        ? referenceFileProvider
                        : page === 'sessions'
                          ? sessionsProvider
                          : page === 'extensions'
                            ? extensionsProvider
                            : mcpProvider
                    }
                    onInsertReference={insertReference}
                    allowDirectories={page === 'files'}
                    placeholder={
                      page === 'files'
                        ? t('composerAdd.referenceFile.searchPlaceholder')
                        : page === 'sessions'
                          ? t('sidebar.searchPlaceholder')
                          : undefined
                    }
                    emptyMessage={
                      page === 'extensions'
                        ? t('composerAdd.extensions.empty')
                        : page === 'mcp'
                          ? t('composerAdd.mcp.empty')
                          : undefined
                    }
                    testIdPrefix={`composer-add-menu-${page === 'files' ? 'reference-file' : page}`}
                  />
                )}
                {page === 'skills' && !mobileActions.shellMode && (
                  <>
                    {(skillsLoading ||
                      skillsLoadError ||
                      (skillsLoaded && skills.length === 0)) && (
                      <div role="status" className="p-3 text-muted-foreground">
                        {t(
                          skillsLoading
                            ? 'skills.loading'
                            : skillsLoadError
                              ? 'composerAdd.loadError'
                              : 'composerAdd.noResults',
                        )}
                      </div>
                    )}
                    {skills.map((skill) => (
                      <Button
                        key={skill.name}
                        data-testid="composer-add-menu-skills-item"
                        variant="ghost"
                        className={mobileRowClass}
                        onClick={() => prependSkill(`/${skill.name}`)}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span>/{skill.name}</span>
                          <span className="text-xs text-muted-foreground">
                            {skill.description}
                          </span>
                        </span>
                      </Button>
                    ))}
                  </>
                )}
                {page === 'commands' && (
                  <div className="flex min-h-0 flex-col">
                    <input
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      enterKeyHint="search"
                      className="sticky top-0 z-10 shrink-0 mb-2 h-11 w-full rounded-md border bg-background px-3 text-base"
                      value={commandQuery}
                      aria-label={t('composerMobile.searchCommands')}
                      placeholder={t('composerMobile.searchCommands')}
                      onChange={(event) => setCommandQuery(event.target.value)}
                    />
                    {matchingCommands.length === 0 && (
                      <div role="status" className="p-3 text-muted-foreground">
                        {t('composerAdd.noResults')}
                      </div>
                    )}
                    {matchingCommands.map((command) => (
                      <Button
                        key={command.id}
                        variant="ghost"
                        className={mobileRowClass}
                        onClick={() => prependSkill(command.apply.trimEnd())}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span>{command.label}</span>
                          {command.argumentHint && (
                            <span className="text-xs text-muted-foreground">
                              {command.argumentHint}
                            </span>
                          )}
                          {command.section && (
                            <span className="text-xs text-muted-foreground">
                              {command.section}
                            </span>
                          )}
                          <span className="text-xs text-muted-foreground">
                            {command.detail}
                          </span>
                        </span>
                      </Button>
                    ))}
                  </div>
                )}
              </div>
              {mobileScrollHasMore && (
                <div
                  aria-hidden="true"
                  className={menuStyles.mobileScrollFade}
                  data-web-shell-mobile-add-menu-scroll-fade
                />
              )}
            </div>
          </DrawerContent>
        </Drawer>
      ) : (
        <DropdownMenu modal={false} open={open} onOpenChange={handleOpenChange}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={`${styles.toolBtn} ${styles.addMenuBtn}`}
              disabled={disabled && (!workflowControl || shellModeActive)}
              aria-label={t('composerAdd.trigger')}
              data-testid="composer-add-menu-trigger"
              onClick={(event) => event.stopPropagation()}
            >
              <span className={styles.toolBtnIcon}>
                <PlusIcon size={14} strokeWidth={2} />
              </span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            side="top"
            sideOffset={6}
            className="w-[320px] max-w-[calc(100vw-1rem)] p-[6px] sm:w-max sm:min-w-[320px] sm:max-w-[384px]"
            onClick={(event) => event.stopPropagation()}
            onFocusOutside={(event) => {
              // Preparing the Skills session moves focus to the composer.
              // Keep the menu the user is waiting on open until the catalog
              // arrives; Escape and pointer interaction still close it.
              if (skillsSubmenuOpen && skillsLoading) event.preventDefault();
            }}
            onCloseAutoFocus={(event) => {
              const pendingCloseAction = pendingCloseActionRef.current;
              pendingCloseActionRef.current = null;
              if (pendingCloseAction) {
                event.preventDefault();
                pendingCloseAction();
              }
            }}
          >
            {disabled ? null : !anyAvailable ? (
              !swarmAction &&
              (simpleMode || !btw) &&
              (simpleMode || !openPromptLinksManager) &&
              !onHistory &&
              !workflowControl &&
              !(shell && !simpleMode) &&
              !shellModeActive && (
                <DropdownMenuLabel data-testid="composer-add-menu-empty">
                  {t('composerAdd.emptyState')}
                </DropdownMenuLabel>
              )
            ) : shellModeActive ? null : (
              <>
                {imagesOnly && !uploadAvailable ? (
                  <DropdownMenuItem
                    className={ACTION_ROW_CLASS}
                    onSelect={() => pickFiles('attach')}
                  >
                    <ActionContent
                      icon={<ImageIcon />}
                      label={t('composerMobile.photos')}
                    />
                  </DropdownMenuItem>
                ) : directFilePicker &&
                  (addFileAvailable || uploadAvailable) ? (
                  <DropdownMenuItem
                    className={menuStyles.desktopRow}
                    data-testid="composer-add-menu-file"
                    onSelect={() =>
                      pickFiles(addFileAvailable ? 'attach' : 'upload')
                    }
                  >
                    <ActionContent
                      icon={<PaperclipIcon />}
                      label={t('composerAdd.file.label')}
                    />
                  </DropdownMenuItem>
                ) : addFileAvailable || uploadAvailable ? (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger
                      className={menuStyles.desktopRow}
                      data-testid="composer-add-menu-file"
                      aria-label={t('composerAdd.file.label')}
                      aria-describedby={`${actionDescriptionId}-file`}
                    >
                      <ActionContent
                        icon={<PaperclipIcon />}
                        label={t('composerAdd.file.label')}
                        description={
                          addFileAvailable && uploadAvailable
                            ? t('composerAdd.file.description')
                            : t(
                                addFileAvailable
                                  ? 'composer.dropChoice.reference'
                                  : 'composer.dropChoice.upload',
                              )
                        }
                        descriptionId={`${actionDescriptionId}-file`}
                      />
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent
                      collisionPadding={8}
                      className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 max-w-[min(calc(100vw-1rem),var(--radix-dropdown-menu-content-available-width))] overflow-y-auto sm:w-72"
                    >
                      <DropdownMenuItem
                        disabled={!addFileAvailable}
                        data-testid="composer-add-menu-file-attach"
                        onSelect={() => pickFiles('attach')}
                      >
                        {addFileAvailable
                          ? t('composer.dropChoice.reference')
                          : t('composerAdd.file.attachDisabled')}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!uploadAvailable}
                        data-testid="composer-add-menu-file-upload"
                        onSelect={() => pickFiles('upload')}
                      >
                        {uploadAvailable
                          ? t('composer.dropChoice.upload')
                          : t('composerAdd.file.uploadDisabled')}
                      </DropdownMenuItem>
                      {fileHint}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                ) : null}
                {!directFilePicker && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger
                      className={menuStyles.desktopRow}
                      aria-label={pageLabels.files}
                      aria-describedby={`${actionDescriptionId}-files`}
                      disabled={!availability.referenceFile}
                      data-testid="composer-add-menu-reference-file"
                      onPointerMove={() => setReferenceSearchAutoFocus(false)}
                      onClick={() => setReferenceSearchAutoFocus(true)}
                    >
                      <ActionContent
                        icon={<FileTextIcon />}
                        label={pageLabels.files}
                        description={pageDescriptions.files}
                        descriptionId={`${actionDescriptionId}-files`}
                      />
                      {!availability.referenceFile ? (
                        <span className="text-xs text-muted-foreground">
                          {t('composerAdd.unavailable')}
                        </span>
                      ) : null}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent
                      collisionPadding={8}
                      className="max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto p-0"
                    >
                      <SearchableProviderSubmenu
                        provider={referenceFileProvider}
                        onInsertReference={insertReference}
                        placeholder={t(
                          'composerAdd.referenceFile.searchPlaceholder',
                        )}
                        testIdPrefix="composer-add-menu-reference-file"
                        allowDirectories
                        autoFocusSearch={referenceSearchAutoFocus}
                      />
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                {availability.sessions && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger
                      className={menuStyles.desktopRow}
                      aria-label={pageLabels.sessions}
                      aria-describedby={`${actionDescriptionId}-sessions`}
                      data-testid="composer-add-menu-sessions"
                      onPointerMove={() => setReferenceSearchAutoFocus(false)}
                      onPointerLeave={(event) => {
                        // A direct move into a left-opening submenu can miss
                        // Radix's pointer grace area and close the results.
                        const next = event.relatedTarget;
                        if (
                          next instanceof Element &&
                          next.closest('[role="menu"]')?.id ===
                            event.currentTarget.getAttribute('aria-controls')
                        ) {
                          event.preventDefault();
                        }
                      }}
                      onClick={() => setReferenceSearchAutoFocus(true)}
                    >
                      <ActionContent
                        icon={<MessageCircleIcon />}
                        label={pageLabels.sessions}
                        description={pageDescriptions.sessions}
                        descriptionId={`${actionDescriptionId}-sessions`}
                      />
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent
                      collisionPadding={8}
                      className="max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto p-0"
                    >
                      <SearchableProviderSubmenu
                        provider={sessionsProvider}
                        onInsertReference={insertReference}
                        placeholder={t('sidebar.searchPlaceholder')}
                        testIdPrefix="composer-add-menu-sessions"
                        autoFocusSearch={referenceSearchAutoFocus}
                      />
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    className={menuStyles.desktopRow}
                    aria-label={pageLabels.extensions}
                    aria-describedby={`${actionDescriptionId}-extensions`}
                    disabled={!availability.extensions}
                    data-testid="composer-add-menu-extensions"
                  >
                    <ActionContent
                      icon={<BlocksIcon />}
                      label={pageLabels.extensions}
                      description={pageDescriptions.extensions}
                      descriptionId={`${actionDescriptionId}-extensions`}
                    />
                    {!availability.extensions ? (
                      <span className="text-xs text-muted-foreground">
                        {t('composerAdd.unavailable')}
                      </span>
                    ) : null}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent
                    collisionPadding={8}
                    className="max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto p-0"
                  >
                    <SearchableProviderSubmenu
                      provider={extensionsProvider}
                      onInsertReference={insertReference}
                      testIdPrefix="composer-add-menu-extensions"
                      emptyMessage={t('composerAdd.extensions.empty')}
                    />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    className={menuStyles.desktopRow}
                    aria-label={pageLabels.mcp}
                    aria-describedby={`${actionDescriptionId}-mcp`}
                    disabled={!availability.mcp}
                    data-testid="composer-add-menu-mcp"
                  >
                    <ActionContent
                      icon={<PlugIcon />}
                      label={pageLabels.mcp}
                      description={pageDescriptions.mcp}
                      descriptionId={`${actionDescriptionId}-mcp`}
                    />
                    {!availability.mcp ? (
                      <span className="text-xs text-muted-foreground">
                        {t('composerAdd.unavailable')}
                      </span>
                    ) : null}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent
                    collisionPadding={8}
                    className="max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto p-0"
                  >
                    <SearchableProviderSubmenu
                      provider={mcpProvider}
                      onInsertReference={insertReference}
                      testIdPrefix="composer-add-menu-mcp"
                      emptyMessage={t('composerAdd.mcp.empty')}
                    />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub
                  open={skillsSubmenuOpen}
                  onOpenChange={handleSkillsSubmenuOpenChange}
                >
                  <DropdownMenuSubTrigger
                    className={menuStyles.desktopRow}
                    aria-label={pageLabels.skills}
                    aria-describedby={`${actionDescriptionId}-skills`}
                    disabled={!availability.skills}
                    data-testid="composer-add-menu-skills"
                  >
                    <ActionContent
                      icon={<SparklesIcon />}
                      label={pageLabels.skills}
                      description={pageDescriptions.skills}
                      descriptionId={`${actionDescriptionId}-skills`}
                    />
                    {!availability.skills ? (
                      <span className="text-xs text-muted-foreground">
                        {t('composerAdd.unavailable')}
                      </span>
                    ) : null}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent
                    collisionPadding={8}
                    className="max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] w-52 max-w-[calc(100vw-1rem)] overflow-y-auto sm:max-h-80 sm:w-80"
                  >
                    {(skillsLoading ||
                      skillsLoadError ||
                      (skillsLoaded && skills.length === 0)) && (
                      <div
                        role="status"
                        className="px-2 py-1.5 text-xs text-muted-foreground"
                      >
                        {t(
                          skillsLoading
                            ? 'skills.loading'
                            : skillsLoadError
                              ? 'composerAdd.loadError'
                              : 'composerAdd.noResults',
                        )}
                      </div>
                    )}
                    {skills.map((skill) => {
                      const invocation = `/${skill.name}`;
                      return (
                        <DropdownMenuItem
                          key={skill.name}
                          data-testid="composer-add-menu-skills-item"
                          onSelect={() => prependSkill(invocation)}
                        >
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate">{invocation}</span>
                            {skill.description ? (
                              <span className="hidden truncate text-xs text-muted-foreground sm:block">
                                {skill.description}
                              </span>
                            ) : null}
                          </span>
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </>
            )}
            {swarmAction && (
              <DropdownMenuItem
                className={menuStyles.desktopRow}
                data-testid="composer-add-menu-swarm"
                onSelect={() => prependSkill('/swarm')}
              >
                {swarmAction}
              </DropdownMenuItem>
            )}
            {!disabled && btw && !simpleMode && !shellModeActive ? (
              <>
                <DropdownMenuSeparator className={menuStyles.separator} />
                <DropdownMenuItem
                  className={menuStyles.desktopRow}
                  disabled={Boolean(btw.disabledReason)}
                  data-testid="composer-add-menu-btw"
                  onSelect={() => closeAndRun(btw.onSelect)}
                >
                  <span className={menuStyles.iconTile} aria-hidden="true">
                    <MessageCircleQuestionIcon />
                  </span>
                  <span className={menuStyles.actionText}>
                    <span className={menuStyles.actionLabel}>
                      {t('composerAdd.btw.label')}
                    </span>
                    <span className={menuStyles.description}>
                      {btw.disabledReason ?? t('composerAdd.btw.description')}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">/btw</span>
                </DropdownMenuItem>
              </>
            ) : null}
            {!disabled && shell && (!simpleMode || shellModeActive) ? (
              <>
                {((anyAvailable && !shellModeActive) ||
                  (!simpleMode && Boolean(btw) && !shellModeActive)) && (
                  <DropdownMenuSeparator className={menuStyles.separator} />
                )}
                <DropdownMenuCheckboxItem
                  className={`${menuStyles.desktopRow} ${menuStyles.planRow}`}
                  checked={shellModeActive}
                  aria-label={t(
                    shellModeActive
                      ? 'composerAdd.shell.exitLabel'
                      : 'composerAdd.shell.label',
                  )}
                  aria-describedby={`${actionDescriptionId}-shell`}
                  data-testid="composer-add-menu-shell"
                  onSelect={() => closeAndRun(shell.onToggle)}
                >
                  <ActionContent
                    icon={<TerminalIcon />}
                    label={t(
                      shellModeActive
                        ? 'composerAdd.shell.exitLabel'
                        : 'composerAdd.shell.label',
                    )}
                    description={t('composerAdd.shell.description')}
                    descriptionId={`${actionDescriptionId}-shell`}
                  />
                  {shellModeActive ? (
                    <PlanIndicator checked />
                  ) : (
                    <span className="text-xs text-muted-foreground">!</span>
                  )}
                </DropdownMenuCheckboxItem>
              </>
            ) : null}
            {!disabled && onHistory ? (
              <>
                {((anyAvailable && !shellModeActive) ||
                  (!simpleMode && Boolean(btw) && !shellModeActive) ||
                  (Boolean(shell) && (!simpleMode || shellModeActive))) && (
                  <DropdownMenuSeparator className={menuStyles.separator} />
                )}
                <DropdownMenuItem
                  className={menuStyles.desktopRow}
                  data-testid="composer-add-menu-history"
                  onSelect={() => closeAndRun(onHistory)}
                >
                  <span className={menuStyles.iconTile} aria-hidden="true">
                    <HistoryIcon />
                  </span>
                  <span className={menuStyles.actionText}>
                    <span className={menuStyles.actionLabel}>
                      {t('composerMobile.history')}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">Ctrl+R</span>
                </DropdownMenuItem>
              </>
            ) : null}
            {!disabled &&
            openPromptLinksManager &&
            !simpleMode &&
            !shellModeActive ? (
              <>
                {(anyAvailable ||
                  (!simpleMode && Boolean(btw)) ||
                  Boolean(onHistory)) && (
                  <DropdownMenuSeparator className={menuStyles.separator} />
                )}
                <DropdownMenuItem
                  className={ACTION_ROW_CLASS}
                  data-testid="composer-add-menu-prompt-links"
                  onSelect={() => closeAndRun(openPromptLinksManager)}
                >
                  <ActionContent
                    icon={<Link2Icon />}
                    label={promptLinkMenuCopy.label}
                    description={promptLinkMenuCopy.description}
                  />
                </DropdownMenuItem>
              </>
            ) : null}
            {!disabled && plan && !simpleMode && !shellModeActive ? (
              <>
                <DropdownMenuSeparator className={menuStyles.separator} />
                <DropdownMenuCheckboxItem
                  className={`${menuStyles.desktopRow} ${menuStyles.planRow}`}
                  checked={plan.checked}
                  disabled={plan.disabled}
                  data-testid="composer-add-menu-plan"
                  onSelect={() => closeAndRun(plan.onToggle)}
                >
                  <ActionContent
                    icon={<ModeIcon mode="plan" />}
                    label={t('composerAdd.plan.label')}
                    description={t('composerAdd.plan.description')}
                  />
                  {plan.disabled ? (
                    <span className="text-xs text-muted-foreground">
                      {t('composerAdd.plan.busy')}
                    </span>
                  ) : null}
                  <PlanIndicator checked={plan.checked} />
                </DropdownMenuCheckboxItem>
              </>
            ) : null}
            {workflowControl && !shellModeActive && (
              <>
                {!disabled && (
                  <DropdownMenuSeparator className={menuStyles.separator} />
                )}
                <DropdownMenuCheckboxItem
                  className={menuStyles.desktopRow}
                  checked={Boolean(workflowControl.mode?.requested)}
                  disabled={workflowControl.disabled}
                  aria-label={workflowControl.messages.label}
                  aria-describedby={workflowDescriptionId}
                  title={workflowControl.description}
                  aria-busy={workflowControl.pending || undefined}
                  data-testid="composer-add-menu-workflow"
                  data-workflow-state={workflowControl.status}
                  onSelect={() =>
                    closeAndRun(() =>
                      workflow?.onWorkflowModeChange?.(
                        !workflowControl.mode?.requested,
                      ),
                    )
                  }
                >
                  <span className={menuStyles.iconTile} aria-hidden="true">
                    <GitBranchIcon />
                  </span>
                  <span className={menuStyles.actionText}>
                    <span className="truncate">{t('workflow.title')}</span>
                    <span
                      className={`hidden sm:block ${menuStyles.description}`}
                      aria-hidden="true"
                      data-workflow-summary
                    >
                      {workflowControl.summary}
                    </span>
                    <span id={workflowDescriptionId} className="sr-only">
                      {workflowControl.description}
                    </span>
                  </span>
                </DropdownMenuCheckboxItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <input
        key={fileInputGeneration}
        ref={fileInputRef}
        type="file"
        accept={imagesOnly ? 'image/*' : undefined}
        multiple
        hidden
        onChange={handleFileInputChange}
      />
    </>
  );
}
