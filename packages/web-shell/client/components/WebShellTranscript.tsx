import { getSourceEntries } from './sources/sourceEntries';
import '../styles/globals.css';
import 'katex/dist/katex.min.css';
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';
import type {
  DaemonSessionArtifact,
  DaemonTranscriptBlock,
  SessionSource,
  DaemonSessionAttachmentReference,
} from '@qwen-code/sdk/daemon';
import { CompactModeContext, TodoContextsProvider } from '../WebShellContexts';
import type {
  WebShellPlugin,
  WebShellSlotRegistry,
} from '../plugins/slot-registry';
import { WebShellSlotProvider } from '../plugins/WebShellSlotProvider';
import {
  WebShellCustomizationProvider,
  type AssistantTurnFooterRenderer,
  type WebShellArtifactCustomization,
  type ComposerTagRenderer,
  type MarkdownTableMode,
  type ToolHeaderExtraRenderer,
  type UserMessageContentParser,
  type UserMessageContentRenderer,
  type WebShellComposerTagIconMap,
  type WebShellMarkdownCustomization,
  type WebShellSource,
  type WebShellSourceReference,
  type WebShellSourceIconResolver,
} from '../customization';
import { ErrorBoundary } from './ErrorBoundary';
import { MessageList } from './MessageList';
import { DaemonStatusCardsContext } from './messages/daemon-status-cards-context';
import { TRANSCRIPT_STATUS_CARD_RENDERERS } from './messages/daemon-status-cards';
import { RootErrorFallback } from './RootErrorFallback';
import {
  browserLanguage,
  I18nProvider,
  languageDirection,
  normalizeLanguage,
  useTranslator,
  type WebShellLanguage,
} from '../i18n';
import { transcriptBlocksToLocalizedMessages } from '../adapters/localizedMessages';
import { WebShellPortalRootContext } from '../portalRoot';
import { computeTodoDetails, computeTodoTimeline } from '../utils/todos';
import { useShallowMemo } from '../hooks/useShallowMemo';
import {
  ThemeProvider,
  WebShellThemeId,
  type WebShellTheme,
} from '../themeContext';
import {
  resolvePreset,
  syncPortalPreset,
  type WebShellThemePresets,
} from '../themes/presets';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
} from '../transcriptRenderMode';
import styles from '../App.module.css';
import { McpAppHostContext } from '../mcpAppHostContext';

const DEFAULT_CHAT_MAX_WIDTH = 1000;
const CHAT_SHELL_HORIZONTAL_PADDING = 40;

export interface WebShellTranscriptProps {
  blocks: readonly DaemonTranscriptBlock[];
  renderMode?: 'readonly' | 'document';
  theme?: WebShellTheme;
  themePresets?: WebShellThemePresets;
  language?:
    | 'en'
    | 'zh-CN'
    | 'zh'
    | 'zh-cn'
    | 'zh-TW'
    | 'zh-tw'
    | 'zh-HK'
    | 'zh-hk'
    | 'zh-Hant'
    | 'zh-hant'
    | 'zh-MO'
    | 'zh-mo'
    | 'ru'
    | 'ru-ru'
    | 'ar'
    | 'ar-sa'
    | 'ja'
    | 'ja-jp';
  className?: string;
  style?: CSSProperties;
  chatMaxWidth?: number;
  workspaceCwd?: string;
  compactThinking?: boolean;
  documentExpanded?: boolean;
  collapseCompletedTurns?: boolean;
  markdownTableMode?: MarkdownTableMode;
  virtualScrollThreshold?: number;
  /** Extra transcript rows to render on each side of the viewport when virtualized. Defaults to 15. */
  overscan?: number;
  markdown?: WebShellMarkdownCustomization;
  sourceSessionId?: string;
  sources?: readonly SessionSource[];
  sourceAttachments?: readonly DaemonSessionAttachmentReference[];
  sourceReferences?: readonly WebShellSourceReference[];
  getAssistantSourcesIcon?: WebShellSourceIconResolver;
  onSourceOpen?: (source: WebShellSource) => void;
  composerTagIcons?: WebShellComposerTagIconMap;
  renderToolHeaderExtra?: ToolHeaderExtraRenderer;
  artifact?: WebShellArtifactCustomization;
  /**
   * Artifacts keyed by the ID of the transcript block that starts each turn.
   * Reuse the map while its contents are unchanged and pass a new map for updates.
   */
  turnArtifacts?: ReadonlyMap<string, readonly DaemonSessionArtifact[]>;
  parseUserMessageContent?: UserMessageContentParser;
  renderUserMessageContent?: UserMessageContentRenderer;
  renderComposerTag?: ComposerTagRenderer;
  renderComposerTagTooltip?: ComposerTagRenderer;
  renderAssistantTurnFooter?: AssistantTurnFooterRenderer;
  mcpAppBaseUrl?: string;
  /** Declarative UI slot plugins mounted for this transcript instance. */
  plugins?: readonly WebShellPlugin[];
  /** Imperative UI slot registry shared with this transcript instance. */
  slotRegistry?: WebShellSlotRegistry;
}

function resolveLanguage(
  language: WebShellTranscriptProps['language'],
): WebShellLanguage {
  if (language !== undefined) return normalizeLanguage(language);
  if (typeof window === 'undefined') return 'en';
  const params = new URLSearchParams(window.location.search);
  const explicit = params.get('language') ?? params.get('lang');
  return explicit ? normalizeLanguage(explicit) : browserLanguage();
}

function getChatWidthStyle(chatMaxWidth: number | undefined): CSSProperties {
  const width =
    typeof chatMaxWidth === 'number' &&
    Number.isFinite(chatMaxWidth) &&
    chatMaxWidth > 0
      ? chatMaxWidth
      : DEFAULT_CHAT_MAX_WIDTH;
  const contentWidth = `${width}px`;
  // Reserve timeline gutters where they fit without over-shrinking phone layouts.
  const responsiveContentWidth = `min(${contentWidth}, clamp(440px, 85cqw, calc(100cqw - 128px)))`;
  const regularShellWidth = `calc(${contentWidth} + ${CHAT_SHELL_HORIZONTAL_PADDING}px)`;
  const shellWidth = `calc(${responsiveContentWidth} + ${CHAT_SHELL_HORIZONTAL_PADDING}px)`;
  return {
    '--chat-regular-content-width': contentWidth,
    '--chat-regular-shell-width': regularShellWidth,
    '--chat-content-width': contentWidth,
    '--chat-responsive-content-width': responsiveContentWidth,
    '--chat-shell-width': shellWidth,
  } as CSSProperties;
}

function WebShellTranscriptContent({
  blocks,
  renderMode = 'readonly',
  theme = WebShellThemeId.Dark,
  themePresets,
  language,
  className,
  style,
  chatMaxWidth,
  workspaceCwd = '',
  compactThinking = false,
  documentExpanded = true,
  collapseCompletedTurns,
  markdownTableMode = 'basic',
  virtualScrollThreshold,
  overscan,
  markdown,
  sourceSessionId,
  sources,
  sourceAttachments,
  sourceReferences,
  getAssistantSourcesIcon,
  onSourceOpen,
  composerTagIcons,
  artifact: artifactProp,
  turnArtifacts,
  renderToolHeaderExtra,
  parseUserMessageContent,
  renderUserMessageContent,
  renderComposerTag,
  renderComposerTagTooltip,
  renderAssistantTurnFooter,
  mcpAppBaseUrl,
  plugins,
  slotRegistry,
}: WebShellTranscriptProps): ReactElement {
  const documentMode = renderMode === 'document';
  const effectiveCollapseCompletedTurns =
    !documentMode && (collapseCompletedTurns ?? true);
  const effectiveMarkdownTableMode = documentMode ? 'basic' : markdownTableMode;
  const resolvedLanguage = resolveLanguage(language);
  const artifact = useShallowMemo(artifactProp);
  const t = useTranslator(resolvedLanguage);
  const messages = useMemo(
    () => transcriptBlocksToLocalizedMessages(blocks, t, documentMode),
    [blocks, documentMode, t],
  );
  const sourceEntries = useMemo(
    () => getSourceEntries(sources ?? [], sourceAttachments ?? []),
    [sources, sourceAttachments],
  );
  const todoDetails = useMemo(() => computeTodoDetails(messages), [messages]);
  const todoTimeline = useMemo(() => computeTodoTimeline(messages), [messages]);
  const customization = useMemo(
    () => ({
      artifact,
      composerTagIcons,
      renderToolHeaderExtra,
      parseUserMessageContent,
      renderUserMessageContent,
      renderComposerTag,
      renderComposerTagTooltip,
      renderAssistantTurnFooter,
      compactThinking,
      collapseCompletedTurns: effectiveCollapseCompletedTurns,
      markdownTableMode: effectiveMarkdownTableMode,
      overscan,
      markdown,
      sourceReferences,
      getAssistantSourcesIcon,
    }),
    [
      artifact,
      effectiveCollapseCompletedTurns,
      compactThinking,
      composerTagIcons,
      markdown,
      sourceReferences,
      getAssistantSourcesIcon,
      effectiveMarkdownTableMode,
      overscan,
      parseUserMessageContent,
      renderAssistantTurnFooter,
      renderComposerTag,
      renderComposerTagTooltip,
      renderToolHeaderExtra,
      renderUserMessageContent,
    ],
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const portalVariableNamesRef = useRef<Set<string>>(new Set());
  const rootClassName = [
    styles.app,
    styles.appChat,
    theme === WebShellThemeId.Light ? styles.themeLight : styles.themeDark,
    theme === WebShellThemeId.Dark ? 'dark' : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ');
  const presetId = resolvePreset(theme, themePresets?.[theme]);
  const rootStyle = useMemo(
    () => ({
      colorScheme: theme,
      ...style,
      ...getChatWidthStyle(chatMaxWidth),
    }),
    [chatMaxWidth, style, theme],
  );

  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.createElement('div');
    root.dataset.webShellPortalRoot = '';
    root.dataset.webShellShadcn = '';
    document.body.appendChild(root);
    setPortalRoot(root);
    return () => {
      root.remove();
      setPortalRoot(null);
    };
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !portalRoot) return;
    let frameId: number | null = null;
    const syncVariables = () => {
      frameId = null;
      const computedStyle = getComputedStyle(root);
      const nextNames = new Set<string>();
      portalRoot.dataset.webShellShadcn = '';
      syncPortalPreset(portalRoot, presetId);
      portalRoot.lang = resolvedLanguage;
      portalRoot.dir = languageDirection(resolvedLanguage);
      for (let index = 0; index < computedStyle.length; index += 1) {
        const name = computedStyle[index];
        if (!name.startsWith('--')) continue;
        nextNames.add(name);
        portalRoot.style.setProperty(
          name,
          computedStyle.getPropertyValue(name),
        );
      }
      for (const name of portalVariableNamesRef.current) {
        if (!nextNames.has(name)) portalRoot.style.removeProperty(name);
      }
      portalVariableNamesRef.current = nextNames;
    };
    const scheduleSync = () => {
      if (frameId === null) frameId = requestAnimationFrame(syncVariables);
    };
    syncVariables();
    const observer = new MutationObserver(scheduleSync);
    let element: HTMLElement | null = root;
    while (element) {
      observer.observe(element, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'lang', 'dir'],
      });
      element = element.parentElement;
    }
    window.addEventListener('resize', scheduleSync);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', scheduleSync);
      if (frameId !== null) cancelAnimationFrame(frameId);
    };
  }, [portalRoot, resolvedLanguage, rootClassName, rootStyle, presetId]);

  return (
    <ThemeProvider value={theme} themePresets={themePresets}>
      <I18nProvider language={resolvedLanguage}>
        <McpAppHostContext.Provider value={mcpAppBaseUrl}>
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <TranscriptRenderModeProvider value={renderMode}>
              <TranscriptDocumentExpandedProvider value={documentExpanded}>
                <WebShellSlotProvider plugins={plugins} registry={slotRegistry}>
                  <WebShellCustomizationProvider value={customization}>
                    <TodoContextsProvider
                      timeline={todoTimeline}
                      details={todoDetails}
                    >
                      <DaemonStatusCardsContext.Provider
                        value={TRANSCRIPT_STATUS_CARD_RENDERERS}
                      >
                        {/* Embedded read-only transcript API (not the main chat):
                        keep tool groups unmerged so hosts see the full record,
                        independent of the main app's always-on compact view. */}
                        <CompactModeContext.Provider value={false}>
                          <div
                            ref={rootRef}
                            className={rootClassName}
                            style={rootStyle}
                            data-web-shell-root
                            data-web-shell-preset={presetId}
                            data-web-shell-shadcn
                            data-transcript-render-mode={renderMode}
                            data-document-expanded={
                              documentMode
                                ? String(documentExpanded)
                                : undefined
                            }
                            lang={resolvedLanguage}
                            dir={languageDirection(resolvedLanguage)}
                          >
                            <div
                              className={`${styles.content} ${styles.contentHasMessages}`}
                            >
                              <MessageList
                                messages={messages}
                                sourceSessionId={sourceSessionId}
                                turnArtifacts={
                                  documentMode ? undefined : turnArtifacts
                                }
                                sourceEntries={
                                  documentMode ? undefined : sourceEntries
                                }
                                onSourceOpen={onSourceOpen}
                                pendingApproval={null}
                                isResponding={false}
                                workspaceCwd={workspaceCwd}
                                virtualScrollThreshold={
                                  documentMode
                                    ? Number.MAX_SAFE_INTEGER
                                    : virtualScrollThreshold
                                }
                                hideSessionTimeline={documentMode}
                              />
                            </div>
                          </div>
                        </CompactModeContext.Provider>
                      </DaemonStatusCardsContext.Provider>
                    </TodoContextsProvider>
                  </WebShellCustomizationProvider>
                </WebShellSlotProvider>
              </TranscriptDocumentExpandedProvider>
            </TranscriptRenderModeProvider>
          </WebShellPortalRootContext.Provider>
        </McpAppHostContext.Provider>
      </I18nProvider>
    </ThemeProvider>
  );
}

export function WebShellTranscript(
  props: WebShellTranscriptProps,
): ReactElement {
  const language = resolveLanguage(props.language);
  return (
    <ErrorBoundary
      label="web-shell-transcript-root"
      resetKeys={[props.blocks, language]}
      fallback={(error, reset) => (
        <RootErrorFallback error={error} onRetry={reset} language={language} />
      )}
    >
      <WebShellTranscriptContent {...props} />
    </ErrorBoundary>
  );
}
