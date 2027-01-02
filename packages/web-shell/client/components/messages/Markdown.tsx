import {
  createContext,
  createElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ComponentProps,
} from 'react';
import { useTheme, usePresetId } from '../../themeContext';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import type { Components, Options, ExtraProps } from 'react-markdown';
import { isMarkdownFenceClosed } from '@datafe-open/markdown-chart';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import type { Root, RootContent } from 'hast';
import {
  getCachedHtml,
  getCodeHighlighter,
  highlightToHtmlSync,
  isTooLargeToHighlight,
} from './codeHighlighter';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import {
  useWebShellCustomization,
  type MarkdownTableMode,
  type MarkdownContentSource,
} from '../../customization';
import { ErrorBoundary } from '../ErrorBoundary';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import {
  indexLargeTable,
  PagedMarkdownTable,
  TableImageFailures,
} from './PagedMarkdownTable';
import { FootnoteSection, FootnoteSup } from './FootnoteCard';
import { rehypeFootnoteCards } from './rehype-footnote-cards';
import { sanitizeControlChars } from './toolFormatting';
import { remarkCjkAutolinkBoundary } from './remark-cjk-autolink-boundary';
import { isSessionHref, useSessionLinkOpener } from './session-link';
import {
  resolveImageProxyTarget,
  useImageProxyConfig,
} from './image-proxy-auth';
import {
  parseGitHubPrUrl,
  shouldInterceptPrLinkClick,
  usePrLinkOpener,
} from '../pr-panel/pr-link';
import {
  WebShellMarkdownChartProvider,
  createWebShellMarkdownChartPre,
  resolveAssistantMarkdownChart,
} from './MarkdownChartRenderer';
import styles from './Markdown.module.css';

interface MarkdownProps {
  content: string;
  source?: MarkdownContentSource;
  /**
   * True while the message is still streaming in. Used to defer expensive,
   * per-chunk rendering (Mermaid diagrams and Shiki syntax highlighting) until
   * the content settles, avoiding flicker and wasted re-tokenization.
   */
  isStreaming?: boolean;
  tableMode?: MarkdownTableMode;
  /**
   * Renders the document inert: links become non-interactive labels and
   * images are dropped in favour of their alt text. Use for model-supplied
   * Markdown on render-only surfaces (approval dialogs) where a link or
   * image must not fire navigation or a network request.
   */
  inert?: boolean;
}

// Keep the cost of repeatedly parsing a growing stream bounded. Short streams
// retain live Markdown; large ones settle into full Markdown once at the end.
const STREAMING_MARKDOWN_PARSE_LIMIT = 32_000;

const SUPPORTED_LANGUAGES = new Set([
  'javascript',
  'typescript',
  'python',
  'rust',
  'go',
  'java',
  'c',
  'cpp',
  'csharp',
  'fsharp',
  'ruby',
  'php',
  'swift',
  'kotlin',
  'scala',
  // `shell` and `zsh` are intentionally absent: LANGUAGE_ALIASES maps them to
  // `bash`, which resolveFenceLanguage applies before this membership check.
  'bash',
  'fish',
  'powershell',
  'sql',
  'html',
  'css',
  'scss',
  'json',
  'yaml',
  'toml',
  'xml',
  'markdown',
  'dockerfile',
  'graphql',
  'lua',
  'r',
  'matlab',
  'perl',
  'haskell',
  'elixir',
  'erlang',
  'clojure',
  'dart',
  'vue',
  'svelte',
  'astro',
  'tsx',
  'jsx',
  'diff',
]);

// Common fence aliases → Shiki's canonical language id. This keeps shorthand
// tags like ```ts and punctuation tags like ```c++ highlighted under the
// language ids Shiki actually supports.
const LANGUAGE_ALIASES: Record<string, string> = {
  'c++': 'cpp',
  'c#': 'csharp',
  'f#': 'fsharp',
  ts: 'typescript',
  js: 'javascript',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  kt: 'kotlin',
  cs: 'csharp',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  yml: 'yaml',
  md: 'markdown',
  golang: 'go',
  ps1: 'powershell',
  docker: 'dockerfile',
};

export interface ResolvedFenceLanguage {
  /** What the user typed, in its original case, shown in the code-block header. */
  label: string;
  /** Canonical language id (aliases resolved); also used to detect mermaid. */
  lang: string;
  /** A supported Shiki language id, or 'text' when unsupported (no highlight). */
  resolvedLang: string;
}

export function resolveFenceLanguage(
  rawLang: string | undefined,
): ResolvedFenceLanguage {
  const normalized = (rawLang || '').toLowerCase();
  // `Object.hasOwn` guard: a bracket read like `LANGUAGE_ALIASES['__proto__']`
  // would otherwise return an inherited prototype value (an object/function),
  // violating the `lang: string` contract.
  const lang = Object.hasOwn(LANGUAGE_ALIASES, normalized)
    ? LANGUAGE_ALIASES[normalized]
    : normalized;
  const resolvedLang = SUPPORTED_LANGUAGES.has(lang) ? lang : 'text';
  // Header label preserves the original case (` ```TypeScript ` shows
  // "TypeScript", not "typescript"); alias resolution uses the lowercased form.
  return { label: (rawLang || '').trim() || 'text', lang, resolvedLang };
}

const SAFE_HREF_SCHEMES = /^(https?:|mailto:)/i;
const SAFE_IMAGE_DATA_URI = /^data:image\/(png|jpeg|gif|webp|bmp);base64,/i;
const SAFE_DOCUMENT_IMAGE_DATA_URI =
  /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]*={0,2}$/i;

export function isSafeHref(url: string | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return SAFE_HREF_SCHEMES.test(trimmed);
}

export function isSafeImageSrc(
  url: string | undefined,
  documentMode = false,
): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (documentMode) return SAFE_DOCUMENT_IMAGE_DATA_URI.test(trimmed);
  if (trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  if (SAFE_IMAGE_DATA_URI.test(trimmed)) return true;
  return SAFE_HREF_SCHEMES.test(trimmed);
}

// Track last initialized theme to avoid redundant mermaid.initialize() calls.
// mermaid.initialize() is idempotent but runs per-block; with N diagrams in a
// transcript this saves N-1 redundant calls per render cycle.
let lastMermaidConfigKey: string | undefined;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let mermaidRenderId = 0;
const MAX_MERMAID_TEXT_CHARS = 50_000;
const MAX_MERMAID_EDGES = 500;
const MERMAID_RENDER_TIMEOUT_MS = 10_000;
// Must match `.mermaidZoomWrapper`'s padding in Markdown.module.css: the canvas
// height is set from the diagram's own height plus this both sides.
const MERMAID_CANVAS_PADDING_PX = 16;

function MermaidBlock({ code }: { code: string }) {
  const { t } = useI18n();
  const appTheme = useTheme();
  // Document mode no longer reaches this component: since #11091 CodeBlock
  // renders a mermaid fence as a plain <pre> there, so the export bundle can
  // drop mermaid entirely. The render limits below were never about the export
  // format though — they are about rendering a transcript the viewer did not
  // author and cannot interrupt, which is equally true of readonly replay.
  const untrustedMode = useTranscriptRenderMode() !== 'interactive';
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'diagram' | 'code'>('diagram');
  const [copied, flashCopied] = useCopiedFlash();
  const [zoom, setZoom] = useState(1);
  const [isDragging, setIsDragging] = useState(false);
  // The canvas is the viewport: panning moves its scroll position, so a drag
  // and the scrollbar are one mechanism, and the reachable range is the one the
  // browser already reports for the scaled diagram.
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [isPanned, setIsPanned] = useState(false);
  // Whether the diagram reaches past the canvas, i.e. whether dragging it has
  // anywhere to go.
  const [canPan, setCanPan] = useState(false);
  // The box the zoom scales, and the height the canvas is held at so that
  // zooming never reflows the transcript. Both are read off the rendered svg.
  const [diagramBox, setDiagramBox] = useState<{
    stageWidth: number;
    canvasHeight: number;
  } | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    startLeft: number;
    startTop: number;
  } | null>(null);
  const mermaidTheme = appTheme === 'light' ? 'default' : 'dark';

  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 3;
  const ZOOM_STEP = 0.25;

  const handleZoomIn = () => {
    setZoom((z) => Math.min(ZOOM_MAX, Math.round((z + ZOOM_STEP) * 100) / 100));
  };
  const handleZoomOut = () => {
    setZoom((z) => Math.max(ZOOM_MIN, Math.round((z - ZOOM_STEP) * 100) / 100));
  };
  const resetZoomAndPan = useCallback(() => {
    dragRef.current = null;
    setIsDragging(false);
    setZoom(1);
    const viewport = viewportRef.current;
    if (viewport) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
    setIsPanned(false);
  }, []);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    e.preventDefault();
    setIsDragging(true);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startLeft: viewport.scrollLeft,
      startTop: viewport.scrollTop,
    };
  }, []);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const { scrollLeft, scrollTop } = e.currentTarget;
    setIsPanned(scrollLeft !== 0 || scrollTop !== 0);
  }, []);

  const syncViewport = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    setCanPan(
      viewport.scrollWidth > viewport.clientWidth ||
        viewport.scrollHeight > viewport.clientHeight,
    );
    setIsPanned(viewport.scrollLeft !== 0 || viewport.scrollTop !== 0);
  }, []);

  // Mermaid sizes every diagram it renders in a `viewBox`, and that is the size
  // it designed: the box the zoom scales, and the height the canvas keeps.
  // Outside `flowchart` — where this component asks for `useMaxWidth: false` —
  // mermaid also marks the svg `width="100%"`, so those diagrams shrink to the
  // canvas instead of sitting at their design size. Measuring them here is what
  // keeps both cases working: a `fit-content` box cannot resolve that percentage
  // and falls back to the 300x150 default object size.
  const measureDiagram = useCallback(() => {
    const viewport = viewportRef.current;
    const svgEl = stageRef.current?.querySelector('svg');
    if (!viewport || !svgEl) return;
    const [, , boxWidth, boxHeight] = (svgEl.getAttribute('viewBox') ?? '')
      .split(/[\s,]+/)
      .map(Number);
    const declaredWidth = (svgEl.getAttribute('width') ?? '').trim();
    const declaredHeight = Number.parseFloat(
      svgEl.getAttribute('height') ?? '',
    );
    const hasViewBox = boxWidth > 0 && boxHeight > 0;
    const width = hasViewBox ? boxWidth : Number.parseFloat(declaredWidth);
    const height = hasViewBox ? boxHeight : declaredHeight;
    if (!(width > 0) || !(height > 0)) {
      setDiagramBox(null);
      return;
    }
    const available = viewport.clientWidth - MERMAID_CANVAS_PADDING_PX * 2;
    const stageWidth =
      declaredWidth.endsWith('%') && available > 0
        ? Math.min(width, available)
        : width;
    // A classic (space-taking) scrollbar would otherwise be taken out of the
    // height the canvas is held at, and hide the bottom of a diagram that
    // exactly fills it. Overlay scrollbars measure zero.
    const scrollbar = Math.max(
      0,
      viewport.offsetHeight - viewport.clientHeight,
    );
    setDiagramBox({
      stageWidth,
      canvasHeight:
        (stageWidth * height) / width +
        MERMAID_CANVAS_PADDING_PX * 2 +
        scrollbar,
    });
  }, []);

  useEffect(() => {
    if (!isDragging) return;

    const onMouseMove = (e: MouseEvent) => {
      const viewport = viewportRef.current;
      const drag = dragRef.current;
      if (!viewport || !drag) return;
      // Grab semantics: the diagram follows the pointer, so the scroll position
      // moves against it. The browser clamps at both ends, which is what keeps
      // the leading edge of an over-wide diagram reachable.
      viewport.scrollLeft = drag.startLeft - (e.clientX - drag.startX);
      viewport.scrollTop = drag.startTop - (e.clientY - drag.startY);
      // Scroll events arrive asynchronously, so report the position the browser
      // just settled on (assignments are clamped) instead of waiting for one.
      setIsPanned(viewport.scrollLeft !== 0 || viewport.scrollTop !== 0);
    };

    const onMouseUp = () => {
      dragRef.current = null;
      setIsDragging(false);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onMouseUp);
    };
  }, [isDragging]);

  useEffect(() => {
    resetZoomAndPan();
  }, [code, resetZoomAndPan]);

  // Both the box and the drag affordance follow the rendered diagram, so they are
  // re-read when it arrives, when the zoom changes (a diagram can reach past the
  // canvas at one zoom and not another), and when the view is remounted.
  useLayoutEffect(() => {
    measureDiagram();
    syncViewport();
  }, [svg, zoom, viewMode, measureDiagram, syncViewport]);

  // A narrower column changes both a `width="100%"` diagram's size and whether
  // there is anything to pan, without either of those React values changing.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new ResizeObserver(() => {
      measureDiagram();
      syncViewport();
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [svg, viewMode, measureDiagram, syncViewport]);

  useEffect(() => {
    let cancelled = false;
    setSvg(null);
    setError(null);
    const timer = setTimeout(() => {
      import('mermaid')
        .then(async (mod) => {
          if (cancelled) return;
          const mermaid = mod.default;
          const configKey = `${mermaidTheme}:${untrustedMode ? 'hardened' : 'runtime'}`;
          const render = mermaidRenderQueue.then(async () => {
            if (cancelled) throw new Error('Mermaid render skipped');
            if (lastMermaidConfigKey !== configKey) {
              mermaid.initialize({
                startOnLoad: false,
                theme: mermaidTheme,
                securityLevel: 'strict',
                suppressErrorRendering: true,
                ...(untrustedMode
                  ? {
                      maxTextSize: MAX_MERMAID_TEXT_CHARS,
                      maxEdges: MAX_MERMAID_EDGES,
                    }
                  : {}),
                flowchart: {
                  wrappingWidth: 300,
                  useMaxWidth: false,
                },
              });
              lastMermaidConfigKey = configKey;
            }
            const id = `mermaid-${++mermaidRenderId}`;
            if (!untrustedMode) return mermaid.render(id, code.trim());
            let timeoutId: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                mermaid.render(id, code.trim()),
                new Promise<never>((_resolve, reject) => {
                  timeoutId = setTimeout(
                    () => reject(new Error('Mermaid render timed out')),
                    MERMAID_RENDER_TIMEOUT_MS,
                  );
                }),
              ]);
            } finally {
              if (timeoutId !== undefined) clearTimeout(timeoutId);
            }
          });
          mermaidRenderQueue = render.then(
            () => undefined,
            () => undefined,
          );
          const { svg } = await render;
          // No additional sanitization needed: securityLevel:'strict' uses
          // DOMPurify internally to sanitize SVG output.
          if (!cancelled) setSvg(svg);
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            setError(
              error instanceof Error ? error.message : 'Mermaid render failed',
            );
          }
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [code, untrustedMode, mermaidTheme]);

  const handleCopy = () => {
    void writeClipboardText(code)
      .then(() => {
        flashCopied();
      })
      .catch(warnClipboardWriteFailure);
  };

  if (error) {
    return (
      <div className={styles.codeBlock} data-selection-code-language="mermaid">
        <div className={styles.codeBlockHeader} data-selection-copy-ignore>
          <span className={styles.codeBlockLang}>
            {t('mermaid.errorLabel')}
          </span>
        </div>
        <pre
          className={`${styles.codeBlockContent} ${styles.codeBlockPlain}`}
          dir="auto"
        >
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div className={styles.codeBlock} data-selection-code-language="mermaid">
      <div className={styles.codeBlockHeader} data-selection-copy-ignore>
        <span className={styles.codeBlockLang}>{t('mermaid.label')}</span>
        <span className={styles.mermaidActions}>
          {viewMode === 'diagram' && (
            <>
              <button
                className={styles.codeBlockCopy}
                onClick={handleZoomOut}
                title={t('mermaid.zoomOut')}
                disabled={zoom <= ZOOM_MIN}
              >
                {t('mermaid.zoomOut')}
              </button>
              <button
                className={styles.codeBlockCopy}
                onClick={resetZoomAndPan}
                title={t('mermaid.zoomReset')}
                disabled={zoom === 1 && !isPanned}
              >
                {t('mermaid.zoomReset')}
              </button>
              <button
                className={styles.codeBlockCopy}
                onClick={handleZoomIn}
                title={t('mermaid.zoomIn')}
                disabled={zoom >= ZOOM_MAX}
              >
                {t('mermaid.zoomIn')}
              </button>
            </>
          )}
          <button
            className={styles.codeBlockCopy}
            onClick={() =>
              setViewMode(viewMode === 'diagram' ? 'code' : 'diagram')
            }
          >
            {viewMode === 'diagram'
              ? t('mermaid.viewCode')
              : t('mermaid.viewDiagram')}
          </button>
          <button className={styles.codeBlockCopy} onClick={handleCopy}>
            {copied ? t('code.copied') : t('code.copy')}
          </button>
        </span>
      </div>
      {viewMode === 'code' ? (
        <pre
          className={`${styles.codeBlockContent} ${styles.codeBlockPlain}`}
          dir="auto"
        >
          <code>{code}</code>
        </pre>
      ) : !svg ? (
        <div
          className={`${styles.mermaidBlock} ${styles.mermaidLoading} ${styles.mermaidInline}`}
          data-selection-copy-ignore
          data-selection-copy-gesture
        >
          <span>{t('mermaid.rendering')}</span>
        </div>
      ) : (
        <div
          className={`${styles.mermaidZoomWrapper} ${canPan ? styles.mermaidPannable : ''} ${
            canPan && isDragging ? styles.mermaidDragging : ''
          }`}
          ref={viewportRef}
          data-selection-copy-ignore
          data-selection-copy-gesture
          style={diagramBox ? { height: diagramBox.canvasHeight } : undefined}
          onMouseDown={handleMouseDown}
          onDoubleClick={resetZoomAndPan}
          onScroll={handleScroll}
        >
          <div
            className={`${styles.mermaidBlock} ${styles.mermaidStage}`}
            ref={stageRef}
            style={{
              ...(diagramBox ? { width: diagramBox.stageWidth } : {}),
              // `zoom` rather than a transform: it resizes the layout, so the
              // scroll range follows the scaled diagram. Scaling by transform
              // leaves Chrome computing that range from the full-size box, which
              // lets a zoomed-out diagram be scrolled off its own canvas.
              ...(zoom === 1 ? {} : { zoom }),
            }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      )}
    </div>
  );
}

function CodeBlock({
  className,
  children,
  isStreaming,
}: {
  className?: string;
  children: string;
  isStreaming?: boolean;
}) {
  const { t } = useI18n();
  const appTheme = useTheme();
  const documentMode = useTranscriptRenderMode() === 'document';
  const inert = useContext(MarkdownInertContext);
  const [html, setHtml] = useState<string | null>(null);
  const [copied, flashCopied] = useCopiedFlash();
  const [highlightTarget, setHighlightTarget] = useState<HTMLDivElement | null>(
    null,
  );
  const [readyTarget, setReadyTarget] = useState<HTMLDivElement | null>(null);

  const { label, lang, resolvedLang } = resolveFenceLanguage(
    extractRawFenceLanguage(className),
  );
  const code = String(children).replace(/\n$/, '');
  const presetId = usePresetId();
  const shikiTheme =
    appTheme === 'light' ? 'github-light-default' : 'github-dark-default';

  const canHighlight =
    !documentMode &&
    !isStreaming &&
    lang !== 'mermaid' &&
    resolvedLang !== 'text';

  useEffect(() => {
    if (!canHighlight || !highlightTarget || readyTarget === highlightTarget) {
      return;
    }
    const root = highlightTarget.closest('[data-web-shell-message-list]');
    // Outside the scrollable transcript (e.g. a standalone Markdown surface),
    // keep eager highlighting. An explicit root expands the chat viewport,
    // rather than expanding the page viewport around a clipped chat.
    if (!root || typeof IntersectionObserver !== 'function') {
      setReadyTarget(highlightTarget);
      return;
    }
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (active && entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          setReadyTarget(highlightTarget);
        }
      },
      { root, rootMargin: '200px 0px' },
    );
    observer.observe(highlightTarget);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [canHighlight, highlightTarget, readyTarget]);

  useEffect(() => {
    if (
      !canHighlight ||
      !highlightTarget ||
      readyTarget !== highlightTarget ||
      isTooLargeToHighlight(code)
    ) {
      setHtml(null);
      return;
    }

    // Already-highlighted exact code/lang/theme (settled re-render, or a block
    // that re-mounted): return it synchronously without needing the highlighter.
    const cached = getCachedHtml(code, resolvedLang, shikiTheme, presetId);
    if (cached !== null) {
      setHtml(cached);
      return;
    }

    const warmHtml = highlightToHtmlSync(
      code,
      resolvedLang,
      shikiTheme,
      true,
      presetId,
    );
    if (warmHtml !== null) {
      setHtml(warmHtml);
      return;
    }

    // Cold path: the grammar isn't loaded yet. Drop any HTML still held from a
    // previous `code` (e.g. this reused CodeBlock instance just switched to a
    // not-yet-loaded language on regeneration) so we render the current code as
    // plain text — not the prior block's stale highlight — until the load
    // resolves. Then re-check cancellation *before* the synchronous tokenization
    // so a superseded settled block does not run codeToHtml.
    setHtml(null);
    let cancelled = false;
    getCodeHighlighter(resolvedLang)
      .then(() => {
        if (cancelled) return;
        const cold = highlightToHtmlSync(
          code,
          resolvedLang,
          shikiTheme,
          true,
          presetId,
        );
        if (cold !== null) setHtml(cold);
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn(
          '[web-shell] highlight failed for lang=%s',
          resolvedLang,
          err,
        );
        setHtml(null);
      });

    return () => {
      cancelled = true;
    };
  }, [
    canHighlight,
    code,
    highlightTarget,
    readyTarget,
    resolvedLang,
    presetId,
    shikiTheme,
  ]);

  const handleCopy = () => {
    void writeClipboardText(code)
      .then(() => {
        flashCopied();
      })
      .catch(warnClipboardWriteFailure);
  };

  // In document mode a mermaid fence falls through to the plain <pre> below,
  // holding its own source: the same degradation this component already applies
  // to syntax highlighting there, and what lets the export bundle drop mermaid
  // and its graph dependencies (#11091). Inert (approval) renders degrade the
  // same way: mermaid's image shape assigns img.src from the diagram source
  // before any sanitization, so the diagram must not mount from a
  // model-supplied fence — the source stays visible as the text being approved.
  if (lang === 'mermaid' && !isStreaming && !documentMode && !inert) {
    return <MermaidBlock code={code} />;
  }

  return (
    <div
      className={styles.codeBlock}
      data-selection-code-language={lang}
      ref={canHighlight ? setHighlightTarget : undefined}
    >
      <div className={styles.codeBlockHeader} data-selection-copy-ignore>
        <span className={styles.codeBlockLang}>{label}</span>
        <button className={styles.codeBlockCopy} onClick={handleCopy}>
          {copied ? t('code.copied') : t('code.copy')}
        </button>
      </div>
      {!documentMode && !isStreaming && html !== null ? (
        <div
          className={styles.codeBlockContent}
          dir="auto"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre
          className={`${styles.codeBlockContent} ${styles.codeBlockPlain}`}
          dir="auto"
        >
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

function extractRawFenceLanguage(className: string | undefined): string {
  const token = className?.match(/(?:^|\s)language-([^\s]+)/)?.[1] ?? '';
  const match = token.match(/^([\w+.#-]+)/);
  if (!match) return '';
  const language = match[1] ?? '';
  const nextChar = token[language.length];
  return !nextChar || nextChar === '{' || nextChar === ':' ? language : '';
}

function InlineCode({ children }: { children: ReactNode }) {
  return (
    <code className={styles.inlineCode} dir="auto">
      {children}
    </code>
  );
}

// Carries the streaming flag to CodeBlock via context instead of a closure, so
// the `code` renderer below can be a single stable reference. Toggling
// isStreaming then no longer changes the `code` element type, so React reuses
// the same CodeBlock instance across the streaming→settled transition
// (preserving its highlighted `html` state) instead of remounting it.
const IsStreamingContext = createContext(false);

function PlainMarkdownTable({ children }: { children?: ReactNode }) {
  const isStreaming = useContext(IsStreamingContext);
  const interactive = useTranscriptRenderMode() === 'interactive';
  const wrapper = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = wrapper.current;
    if (
      !el ||
      isStreaming ||
      !interactive ||
      typeof ResizeObserver === 'undefined' ||
      !window.CSS?.supports('content-visibility', 'auto')
    ) {
      return;
    }
    // A guessed placeholder would move the transcript when history loads.
    // Wait for the first real size before skipping offscreen table cells.
    const observer = new ResizeObserver(([entry]) => {
      const height = entry.contentRect.height;
      if (!height) return;
      observer.disconnect();
      el.style.containIntrinsicBlockSize = `auto ${height}px`;
      el.style.contentVisibility = 'auto';
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      el.style.removeProperty('contain-intrinsic-block-size');
      el.style.removeProperty('content-visibility');
    };
  }, [interactive, isStreaming]);
  return (
    <div ref={wrapper} className={styles.tableWrapper}>
      <table
        className={
          isStreaming
            ? `${styles.table} ${styles.tableStreaming}`
            : styles.table
        }
        data-streaming-table={isStreaming ? 'true' : undefined}
      >
        {children}
      </table>
    </div>
  );
}
const MarkdownSourceContext = createContext<MarkdownContentSource | undefined>(
  undefined,
);
const MarkdownDocumentContext = createContext<string | undefined>(undefined);
// Inert rendering (approval dialogs): links render as labels, images as alt
// text, so model-supplied Markdown cannot trigger navigation or requests.
// Exported for the footnote card: its preview portaled out of the markdown
// tree must degrade the same way, or a footnote's source link and image stay
// live inside the approval dialog.
export const MarkdownInertContext = createContext(false);

// Inert (render-only) surfaces must not show decoded control characters:
// the markdown parser decodes character references (`&#8238;` → U+202E,
// including named references like `&RLO;`) after any source-level
// sanitization, so rewrite the decoded text nodes to the same visible
// escapes `sanitizeControlChars` produces everywhere else. Code spans and
// fences are skipped: the parser does not decode references inside them,
// and the approver must see the plan source verbatim.
function neutralizeInertControlText(node: RootContent): void {
  if (node.type !== 'element' && node.type !== 'text') return;
  if (node.type === 'element') {
    if (node.tagName === 'code' || node.tagName === 'pre') return;
    for (const child of node.children) neutralizeInertControlText(child);
    return;
  }
  const safe = sanitizeControlChars(node.value);
  if (safe !== node.value) node.value = safe;
}

function rehypeNeutralizeInertControls() {
  return (tree: Root): void => {
    for (const child of tree.children) neutralizeInertControlText(child);
  };
}

interface PositionedCodeNode {
  readonly position?: {
    readonly start: { readonly offset?: number };
    readonly end: { readonly offset?: number };
  };
}

function isIncompleteTailFence(
  document: string | undefined,
  node: PositionedCodeNode | undefined,
  isStreaming: boolean,
): boolean {
  if (!isStreaming || document === undefined) return false;
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  if (start === undefined || end === undefined) return false;
  return (
    !isMarkdownFenceClosed(document.slice(start, end)) &&
    document.slice(end).trim().length === 0
  );
}

function MarkdownCode({
  className,
  children,
  node,
}: {
  className?: string;
  children?: ReactNode;
  node?: PositionedCodeNode;
}) {
  const isStreaming = useContext(IsStreamingContext);
  const document = useContext(MarkdownDocumentContext);
  const isBlock =
    className?.startsWith('language-') ||
    (typeof children === 'string' && children.includes('\n'));

  if (isBlock) {
    return (
      <MarkdownFencedCode
        className={className}
        isStreaming={isStreaming}
        isIncomplete={isIncompleteTailFence(document, node, isStreaming)}
      >
        {children}
      </MarkdownFencedCode>
    );
  }
  return <InlineCode>{children}</InlineCode>;
}

function MarkdownFencedCode({
  className,
  children,
  isStreaming,
  isIncomplete,
}: {
  className?: string;
  children?: ReactNode;
  isStreaming?: boolean;
  isIncomplete?: boolean;
}) {
  const source = useContext(MarkdownSourceContext);
  const appTheme = useTheme();
  const { markdown } = useWebShellCustomization();
  const rawCode = String(children);
  const code = rawCode.replace(/\n$/, '');
  const fallback = (
    <CodeBlock className={className} isStreaming={isStreaming}>
      {rawCode}
    </CodeBlock>
  );
  const language = extractRawFenceLanguage(className);
  const { resolvedLang: resolvedLanguage } = resolveFenceLanguage(language);
  const canUseCustomRenderer = !!source && !!className && !!language;

  if (canUseCustomRenderer) {
    try {
      const custom = markdown?.renderCodeBlock?.({
        language,
        resolvedLanguage,
        className,
        code,
        isStreaming: !!isStreaming,
        isIncomplete: !!isIncomplete,
        source,
        theme: appTheme,
      });
      if (custom != null && typeof custom !== 'boolean') {
        return (
          <ErrorBoundary
            fallback={fallback}
            label={`custom code block component render (lang=${language})`}
            resetKeys={[
              language,
              source,
              appTheme,
              isStreaming ? 'streaming' : 'settled',
              isIncomplete ? 'incomplete' : 'complete',
              code,
            ]}
          >
            {custom}
          </ErrorBoundary>
        );
      }
    } catch (error) {
      console.error(
        '[web-shell] custom code block renderer call failed (lang=%s):',
        language,
        error,
      );
    }
  }

  return fallback;
}

function MarkdownPre({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

/**
 * react-markdown sanitizes every href through `defaultUrlTransform`, which
 * allows only `http(s)`, `irc(s)`, `mailto` and `xmpp` and rewrites everything
 * else to `''`. Without this, `qwen-session://<id>` and
 * `qwen-remote-session://` links never reach {@link MarkdownLink} with their
 * scheme intact, the interception below is dead code, and the link renders as
 * an inert anchor.
 *
 * Letting the schemes through is safe: `MarkdownLink` never puts them in the
 * DOM. It renders `href="#"` and opens the session through the app shell, so
 * nothing navigates to such a URL — and an unknown scheme is inert anyway.
 * Every other href keeps the default sanitizer.
 */
export function markdownUrlTransform(
  url: string,
  documentMode = false,
): string {
  if (documentMode && SAFE_DOCUMENT_IMAGE_DATA_URI.test(url.trim())) {
    return url;
  }
  return isSessionHref(url) ? url : defaultUrlTransform(url);
}

function MarkdownLink({
  href,
  children,
  node,
  id,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: ComponentProps<'a'> & ExtraProps) {
  const renderMode = useTranscriptRenderMode();
  const openExternalLink = useExternalLinkOpener();
  const openSessionHref = useSessionLinkOpener();
  const inert = useContext(MarkdownInertContext);
  const openPrLink = usePrLinkOpener();
  if (inert) {
    return <span className={styles.link}>{children}</span>;
  }
  const footnote =
    node?.properties.dataFootnoteRef !== undefined ||
    node?.properties.dataFootnoteBackref !== undefined;
  if (footnote && href?.startsWith('#')) {
    return (
      <a
        id={id}
        href={href}
        className={styles.link}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        data-footnote-ref={
          node?.properties.dataFootnoteRef !== undefined ? '' : undefined
        }
        data-footnote-backref={
          node?.properties.dataFootnoteBackref !== undefined ? '' : undefined
        }
        onClick={(event) => {
          const root = event.currentTarget.getRootNode() as
            | Document
            | ShadowRoot;
          const target = root.getElementById(href.slice(1));
          if (!target) return;
          event.preventDefault();
          target.scrollIntoView({ block: 'nearest' });
          if (!target.hasAttribute('tabindex') && target.tagName !== 'BUTTON')
            target.tabIndex = -1;
          target.focus({ preventScroll: true });
        }}
      >
        {children}
      </a>
    );
  }
  // Session links open through the app shell, never as a URL.
  if (href && isSessionHref(href)) {
    if (renderMode !== 'interactive') {
      return <span className={styles.link}>{children}</span>;
    }
    return (
      <a
        href="#"
        role="button"
        className={styles.link}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openSessionHref(href);
        }}
      >
        {children}
      </a>
    );
  }
  const safeHref = isSafeHref(href) ? href : undefined;
  const parsedPr =
    renderMode === 'interactive' && safeHref && openPrLink
      ? parseGitHubPrUrl(safeHref)
      : null;
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className={styles.link}
      onClick={(event) => {
        if (
          parsedPr &&
          openPrLink &&
          shouldInterceptPrLinkClick(event) &&
          openPrLink({
            prNumber: parsedPr.number,
            prUrl: parsedPr.url,
            repo: parsedPr.repoSlug,
            section: parsedPr.section,
            ...(parsedPr.fragment ? { fragment: parsedPr.fragment } : {}),
          })
        ) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        openExternalLink(event, safeHref);
      }}
    >
      {children}
    </a>
  );
}

// Display-layer heuristic only: isSafeImageSrc is a shared security gate
// whose same-origin consumers (e.g. /images/logo.png) must keep passing, so
// local-path detection lives here and onError covers whatever it misses.
const LOCAL_FILE_PATH =
  /^(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|tmp|var|opt|private|Volumes|mnt|media|srv)\/)/;

export function isLocalFilePath(src: string | undefined): boolean {
  return !!src && LOCAL_FILE_PATH.test(src.trim());
}

// micromark percent-encodes markdown destinations, so spaces and non-ASCII
// arrive encoded; the chip must show a path the reader can actually use.
function safeDecodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type ProxiedBlobState =
  | { key: string; kind: 'loaded'; objectUrl: string }
  | { key: string; kind: 'failed' };

function tableImageText(src: string, alt: string, failed = false) {
  if (isLocalFilePath(src)) return safeDecodePath(src);
  if (!failed && isSafeImageSrc(src)) return '';
  return alt || (/^data:/i.test(src) ? '' : src);
}

function MarkdownImage({
  src,
  alt,
  node,
}: { src?: string; alt?: string } & ExtraProps) {
  const renderMode = useTranscriptRenderMode();
  const proxyConfig = useImageProxyConfig();
  const { t } = useI18n();
  const failures = useContext(TableImageFailures);
  const [failedSrc, setFailedSrc] = useState<string>();
  const inert = useContext(MarkdownInertContext);
  const [blobState, setBlobState] = useState<ProxiedBlobState>();
  const documentMode = renderMode === 'document';
  const localPath = isLocalFilePath(src);
  // Live interactive chat served by the daemon cannot load remote images
  // directly because its CSP is `img-src 'self' data: blob:`. Relay them
  // through the daemon's /image-proxy. Embedded readonly hosts do not serve
  // /image-proxy and do not carry that CSP, so leave readonly URLs untouched.
  // Inert (approval) renders never fetch: a model-supplied plan image must
  // not trigger a network request, and its alt text replaces the img below.
  const proxied =
    !inert &&
    renderMode === 'interactive' &&
    !localPath &&
    !!src &&
    /^https?:\/\//i.test(src);
  const proxyTarget = proxied
    ? resolveImageProxyTarget(src, proxyConfig)
    : undefined;
  const proxyToken = proxyTarget?.token;
  const proxyRequestUrl = proxyTarget?.requestUrl;
  const customFetch = proxyTarget?.fetch;
  const fetchAsBlob = Boolean(proxyTarget?.fetchAsBlob);
  const fetchKey =
    fetchAsBlob && proxyRequestUrl
      ? `${proxyRequestUrl}\0${proxyToken ?? ''}`
      : undefined;

  useEffect(() => {
    if (!fetchAsBlob || !proxyRequestUrl || !fetchKey) return;
    if (
      (!customFetch && typeof globalThis.fetch !== 'function') ||
      typeof URL.createObjectURL !== 'function'
    ) {
      setBlobState({ key: fetchKey, kind: 'failed' });
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    let createdObjectUrl: string | undefined;
    const headers = new Headers();
    if (proxyToken) {
      headers.set('Authorization', `Bearer ${proxyToken}`);
    }
    const fetchInit: RequestInit = {
      headers,
      credentials: 'same-origin',
      signal: controller.signal,
    };
    void (async () => {
      try {
        const response = customFetch
          ? await customFetch(proxyRequestUrl, fetchInit)
          : await globalThis.fetch(proxyRequestUrl, fetchInit);
        if (!response.ok) {
          throw new Error(`image-proxy status ${response.status}`);
        }
        const contentType = (response.headers?.get?.('content-type') ?? '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (contentType && !contentType.startsWith('image/')) {
          throw new Error(`unexpected image-proxy content-type ${contentType}`);
        }
        const blob = await response.blob();
        if (cancelled || controller.signal.aborted) return;
        const objectUrl = URL.createObjectURL(blob);
        if (cancelled || controller.signal.aborted) {
          if (typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(objectUrl);
          }
          return;
        }
        createdObjectUrl = objectUrl;
        setFailedSrc(undefined);
        setBlobState({ key: fetchKey, kind: 'loaded', objectUrl });
      } catch {
        if (cancelled || controller.signal.aborted) return;
        setBlobState({ key: fetchKey, kind: 'failed' });
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      if (createdObjectUrl) {
        const revoked = createdObjectUrl;
        setBlobState((prev) =>
          prev?.kind === 'loaded' && prev.objectUrl === revoked
            ? undefined
            : prev,
        );
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(revoked);
        }
      }
    };
  }, [customFetch, fetchAsBlob, fetchKey, proxyRequestUrl, proxyToken]);

  if (inert) {
    return alt ? <span>{alt}</span> : null;
  }

  const activeBlobState =
    fetchAsBlob && blobState?.key === fetchKey ? blobState : undefined;
  const safeSrc = proxied
    ? fetchAsBlob
      ? activeBlobState?.kind === 'loaded'
        ? activeBlobState.objectUrl
        : undefined
      : proxyRequestUrl
    : !localPath && isSafeImageSrc(src, documentMode)
      ? src
      : undefined;

  const failed =
    activeBlobState?.kind === 'failed' || (safeSrc && failedSrc === safeSrc);
  // Map the page-local Markdown position back to the original image, independent of URL encoding.
  const offset = node?.position?.start.offset;
  const position =
    failures && offset !== undefined
      ? offset + (offset >= failures.headerLength ? failures.shift : 0)
      : undefined;
  const remembered =
    position !== undefined &&
    failures?.failed.has(position) &&
    activeBlobState?.kind !== 'loaded';
  const loading = fetchAsBlob && !activeBlobState && !remembered;
  const fallback = localPath || !safeSrc || failed || remembered;
  const fallbackText =
    fallback && !loading
      ? (documentMode ? alt : tableImageText(src ?? '', alt ?? '', true)) ||
        t('common.failedToLoad')
      : undefined;
  useLayoutEffect(() => {
    if (!failures || position === undefined) return;
    failures.record(position, fallbackText);
  }, [failures, position, fallbackText]);
  if (loading) {
    const loadingText = alt || t('common.loading');
    return (
      <span
        className={styles.imageLoading}
        role="img"
        aria-label={loadingText}
        aria-busy="true"
        data-markdown-image-alt={alt || ''}
        data-markdown-image-src={src}
      >
        {loadingText}
      </span>
    );
  }

  if (fallbackText !== undefined) {
    // The export builder rewrites remote images upstream, but urlTransform
    // passes https through and hidden copy sources render raw markdown in
    // document mode, so the chip itself must never echo src there. data:
    // URIs would dump a base64 blob into the chat in any mode. Only local
    // paths are decoded: percent-escapes in a URL are part of the resource
    // identity, so decoding them would display a different resource.
    const text = fallbackText;
    // plainText reads the alt attribute the way it reads img.alt, so reply
    // copy extraction keeps its pre-fallback semantics (empty alt stays empty
    // and the raw-markdown fallback still fires); the turndown rule reads the
    // src attribute to rebuild the image reference for selection markdown
    // copy. The src attribute is document-mode-gated like displaySrc. The
    // accessible name keeps the alt description the replaced img exposed.
    return (
      <span
        className={styles.imageFallback}
        role="img"
        aria-label={alt || text}
        data-markdown-image-alt={alt || ''}
        data-markdown-image-src={documentMode ? undefined : src}
      >
        {text}
      </span>
    );
  }
  // Document mode keeps the img even when the payload is undecodable: the
  // transcript-document browser gate pins src preservation for approved
  // data URIs, so the onError degradation only applies to live chat.
  return (
    <img
      src={safeSrc}
      alt={alt || ''}
      className={styles.image}
      data-markdown-image-src={documentMode ? undefined : src}
      onError={documentMode ? undefined : () => setFailedSrc(safeSrc)}
    />
  );
}

function DocumentMarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const { t } = useI18n();
  const localPath = isLocalFilePath(src);
  const safeSrc = !localPath && isSafeImageSrc(src, true) ? src : undefined;
  if (localPath || !safeSrc) {
    const text = alt || t('common.failedToLoad');
    return (
      <span
        className={styles.imageFallback}
        role="img"
        aria-label={alt || text}
        data-markdown-image-alt={alt || ''}
      >
        {text}
      </span>
    );
  }
  return <img src={safeSrc} alt={alt || ''} className={styles.image} />;
}

/**
 * Throttles a rapidly changing value (like a streaming string) to prevent
 * O(n²) re-parsing of the entire Markdown AST on every token.
 */
function useThrottledValue(
  value: string,
  isStreaming: boolean | undefined,
  intervalMs: number = 80,
): string {
  const [throttled, setThrottled] = useState(value);
  const throttledRef = useRef(throttled);
  throttledRef.current = throttled;
  const lastRunRef = useRef(0);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!isStreaming) {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      // Flush immediately when streaming stops
      if (throttledRef.current !== value) {
        setThrottled(value);
      }
      return;
    }

    const now = Date.now();
    const elapsed = now - lastRunRef.current;

    if (elapsed >= intervalMs) {
      lastRunRef.current = now;
      setThrottled(valueRef.current);
    } else if (!timeoutRef.current) {
      timeoutRef.current = setTimeout(() => {
        lastRunRef.current = Date.now();
        timeoutRef.current = null;
        setThrottled(valueRef.current);
      }, intervalMs - elapsed);
    }
  }, [value, isStreaming, intervalMs]);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, []);

  if (!isStreaming) return value;

  // Bypass throttle for non-monotonic changes
  if (
    typeof value === 'string' &&
    typeof throttled === 'string' &&
    !value.startsWith(throttled)
  ) {
    return value;
  }

  return throttled;
}

// The HTML export always renders basic tables. Its final bundle can drop
// enhanced tables even though the public transcript entry also supports them.
declare const __QWEN_HTML_EXPORT__: true | undefined;

// `code`/`pre`/`a`/`img` are stable references; only `table` is created per
// call (it closes over tableMode/tableResetKey). Recreating the components
// object for a table reset therefore never changes the `code` element type, so
// code blocks are not remounted.
function createComponents(
  tableMode: MarkdownTableMode = 'basic',
  tableResetKey = '',
): Components {
  return {
    code: MarkdownCode,
    pre: MarkdownPre,
    a: MarkdownLink,
    img:
      typeof __QWEN_HTML_EXPORT__ === 'undefined'
        ? MarkdownImage
        : DocumentMarkdownImage,
    sup: FootnoteSup,
    section: FootnoteSection,
    table({ children }: { children?: ReactNode }) {
      if (
        typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
        tableMode === 'advanced'
      ) {
        const fallback = <PlainMarkdownTable>{children}</PlainMarkdownTable>;
        return (
          <ErrorBoundary
            fallback={fallback}
            label="enhanced markdown table"
            resetKeys={[tableResetKey]}
          >
            <EnhancedMarkdownTable fallback={fallback}>
              {children}
            </EnhancedMarkdownTable>
          </ErrorBoundary>
        );
      }
      return <PlainMarkdownTable>{children}</PlainMarkdownTable>;
    },
  };
}

const COMPONENTS_DEFAULT = createComponents();

/**
 * Isolated memoized renderer. This ensures react-markdown ONLY re-parses
 * when the throttled content or plugin references actually change.
 */
const MemoizedMarkdownRenderer = memo(function MemoizedMarkdownRenderer({
  content,
  components,
  remarkPlugins,
  rehypePlugins,
  urlTransform,
}: {
  content: string;
  components: Options['components'];
  remarkPlugins: Options['remarkPlugins'];
  rehypePlugins: Options['rehypePlugins'];
  urlTransform: Options['urlTransform'];
}) {
  return (
    <ReactMarkdown
      components={components}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={urlTransform}
    >
      {content}
    </ReactMarkdown>
  );
});

export const Markdown = memo(function Markdown({
  content,
  source,
  isStreaming,
  tableMode,
  inert,
}: MarkdownProps) {
  const { markdown, markdownTableMode } = useWebShellCustomization();
  const theme = useTheme();
  const renderMode = useTranscriptRenderMode();
  const documentMode = renderMode === 'document';
  const footnotePrefix = `footnote-${useId()}-`;
  const sourceMarkdown = source ? markdown : undefined;

  const throttledContent = useThrottledValue(content ?? '', isStreaming);
  const renderStreamingPlainText =
    isStreaming === true &&
    throttledContent.length > STREAMING_MARKDOWN_PARSE_LIMIT;
  const renderedContent = useMemo(
    () =>
      throttledContent && source && sourceMarkdown?.transformMarkdown
        ? sourceMarkdown.transformMarkdown(throttledContent, {
            source,
            isStreaming: isStreaming === true,
          })
        : throttledContent,
    [source, sourceMarkdown, throttledContent, isStreaming],
  );

  const effectiveTableMode = isStreaming
    ? 'basic'
    : (tableMode ?? markdownTableMode ?? 'basic');

  // Memoize components so references stay stable during throttle window
  const components = useMemo(() => {
    if (effectiveTableMode === 'advanced') {
      return createComponents('advanced', renderedContent);
    }
    return COMPONENTS_DEFAULT;
  }, [effectiveTableMode, renderedContent]);

  const sourceComponents = sourceMarkdown?.components;
  const inlineFootnoteIcon = sourceMarkdown?.getInlineFootnoteIcon;
  const mountFootnotePreview = sourceMarkdown?.mountFootnotePreview;
  const renderedComponents = useMemo(() => {
    if (!sourceComponents && !inlineFootnoteIcon && !mountFootnotePreview)
      return components;
    const rendered = {
      ...components,
      ...sourceComponents,
      ...(effectiveTableMode === 'advanced' ? { table: components.table } : {}),
    };
    const SourceLink = sourceComponents?.a;
    if (sourceComponents) {
      rendered.a = (props) => {
        const footnote =
          props.node?.properties.dataFootnoteRef !== undefined ||
          props.node?.properties.dataFootnoteBackref !== undefined;
        if (footnote || !SourceLink) return <MarkdownLink {...props} />;
        if (typeof SourceLink !== 'string')
          return createElement(SourceLink, props);
        const { node: _node, ...elementProps } = props;
        return createElement(SourceLink, elementProps);
      };
    }
    if (!sourceComponents?.sup) {
      rendered.sup = (props) => (
        <FootnoteSup
          {...props}
          linkComponent={SourceLink}
          iconResolver={inlineFootnoteIcon}
          mountPreview={mountFootnotePreview}
        />
      );
      rendered.section = (props) => (
        <FootnoteSection
          {...props}
          sectionComponent={sourceComponents?.section}
        />
      );
    }
    return rendered;
  }, [
    components,
    effectiveTableMode,
    sourceComponents,
    inlineFootnoteIcon,
    mountFootnotePreview,
  ]);
  const chart =
    source === 'assistant'
      ? resolveAssistantMarkdownChart(sourceMarkdown, documentMode)
      : undefined;
  const chartPre = useMemo(
    () =>
      chart
        ? createWebShellMarkdownChartPre(chart.registry, {
            chartClassName: chart.chartClassName,
            chartStyle: { minHeight: 360, ...chart.chartStyle },
          })
        : undefined,
    [chart],
  );
  const componentsWithCharts = useMemo(
    () =>
      chartPre
        ? {
            ...renderedComponents,
            pre: chartPre,
          }
        : renderedComponents,
    [chartPre, renderedComponents],
  );

  // Memoize plugins so their array references remain stable.
  const remarkPlugins = useMemo(() => {
    return sourceMarkdown?.remarkPlugins
      ? [
          remarkGfm,
          remarkCjkAutolinkBoundary,
          remarkMath,
          remarkCjkFriendly,
          ...sourceMarkdown.remarkPlugins,
        ]
      : [remarkGfm, remarkCjkAutolinkBoundary, remarkMath, remarkCjkFriendly];
  }, [sourceMarkdown?.remarkPlugins]);

  const rehypePlugins = useMemo(() => {
    const plugins: NonNullable<Options['rehypePlugins']> = [
      rehypeKatex,
      ...(sourceMarkdown?.rehypePlugins ?? []),
      [
        rehypeFootnoteCards,
        {
          prefix: footnotePrefix,
          group: !documentMode && !sourceComponents?.sup,
          safeHref: isSafeHref,
          safeImage: isSafeImageSrc,
          transformUrl: markdownUrlTransform,
        },
      ],
    ];
    if (inert) plugins.push(rehypeNeutralizeInertControls);
    return plugins;
  }, [
    sourceMarkdown?.rehypePlugins,
    footnotePrefix,
    documentMode,
    sourceComponents?.sup,
    inert,
  ]);
  const urlTransform = useMemo(
    () => (url: string) => markdownUrlTransform(url, documentMode),
    [documentMode],
  );

  const paged = useMemo(
    () =>
      typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
      renderMode === 'interactive' &&
      source === 'assistant' &&
      !sourceMarkdown
        ? indexLargeTable(
            renderedContent,
            !!isStreaming,
            effectiveTableMode === 'advanced',
          )
        : undefined,
    [
      renderMode,
      source,
      sourceMarkdown,
      renderedContent,
      isStreaming,
      effectiveTableMode,
    ],
  );
  if (!content) return null;

  if (renderStreamingPlainText && !paged) {
    return (
      <div
        className={source !== 'thinking' ? styles.content : undefined}
        data-markdown-source={source}
        dir="auto"
        data-markdown-streaming-plain-text="true"
      >
        <pre className={styles.streamingPlainText}>{renderedContent}</pre>
      </div>
    );
  }

  const render = (text: string) =>
    paged && isStreaming && text.length > STREAMING_MARKDOWN_PARSE_LIMIT ? (
      <pre
        data-markdown-streaming-plain-text="true"
        className={styles.streamingPlainText}
      >
        {text}
      </pre>
    ) : (
      <MemoizedMarkdownRenderer
        content={text}
        components={paged ? COMPONENTS_DEFAULT : componentsWithCharts}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={urlTransform}
      />
    );
  const renderedMarkdown =
    typeof __QWEN_HTML_EXPORT__ === 'undefined' && paged ? (
      <PagedMarkdownTable
        table={paged}
        streaming={!!isStreaming}
        imageText={tableImageText}
      >
        {render}
      </PagedMarkdownTable>
    ) : (
      render(renderedContent)
    );
  const chartAwareMarkdown = chart ? (
    <WebShellMarkdownChartProvider
      customization={chart}
      source={renderedContent}
      streaming={!!isStreaming}
      theme={theme}
    >
      {renderedMarkdown}
    </WebShellMarkdownChartProvider>
  ) : (
    renderedMarkdown
  );

  return (
    <div
      className={source !== 'thinking' ? styles.content : undefined}
      data-markdown-source={source}
      dir="auto"
    >
      <MarkdownInertContext.Provider value={!!inert}>
        <IsStreamingContext.Provider value={!!isStreaming}>
          <MarkdownSourceContext.Provider value={source}>
            <MarkdownDocumentContext.Provider value={renderedContent}>
              {chartAwareMarkdown}
            </MarkdownDocumentContext.Provider>
          </MarkdownSourceContext.Provider>
        </IsStreamingContext.Provider>
      </MarkdownInertContext.Provider>
    </div>
  );
});
