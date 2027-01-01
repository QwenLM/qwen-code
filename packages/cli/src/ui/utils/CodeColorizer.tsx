/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Text, Box } from 'ink';
import type {
  Root,
  Element,
  Text as HastText,
  ElementContent,
  RootContent,
} from 'hast';
import { themeManager } from '../themes/theme-manager.js';
import type { Theme } from '../themes/theme.js';
import {
  MaxSizedBox,
  MINIMUM_MAX_HEIGHT,
} from '../components/shared/MaxSizedBox.js';
import type { LoadedSettings } from '../../config/settings.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  getLowlightInstance,
  isLowlightCoolingDown,
  loadLowlight,
  type Lowlight,
} from './lowlightLoader.js';

const debugLogger = createDebugLogger('CODE_COLORIZER');

// Regex for structural box-drawing characters that are strong indicators of
// ASCII art/diagrams. These characters (│ ├ └ ┌ ┐ ┘ ┬ ┴ ┼) almost never
// appear in real code — their presence is a reliable signal of diagram content.
const STRUCTURAL_BOX_RE = /[│├└┌┐┘┬┴┼]/;

// Regex for detecting high ratio of CJK characters (for Chinese text blocks).
const CJK_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/g; // CJK Unified + Extension A

/**
 * Heuristic: detect lines that are unlikely to be real code and would confuse
 * `lowlight.highlightAuto()`. Box-drawing characters in unlabeled code blocks
 * (e.g., ASCII art timelines, diagrams) can trigger unexpected language
 * grammars and produce anomalous HAST trees that crash the renderer.
 *
 * Detection strategy:
 * 1. Any structural box-drawing char (│ ├ └ ┌ etc.) → almost certainly a diagram
 * 2. High CJK ratio (>30%) → Chinese text block that confuses auto-detection
 *
 * Returns `true` if the line should skip `highlightAuto` and render as plain text.
 */
export function looksLikeDiagramOrArt(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;

  // Strategy 1: Structural box-drawing characters are a strong signal.
  // These characters (│ ├ └ ┌ ┐ ┘ ┬ ┴ ┼) almost never appear in real code.
  if (STRUCTURAL_BOX_RE.test(trimmed)) {
    return true;
  }

  // Strategy 2: High CJK ratio indicates a Chinese text block.
  const cjkMatches = trimmed.match(CJK_RE) || [];
  const totalChars = trimmed.replace(/\s/g, '').length;
  if (totalChars > 0 && cjkMatches.length / totalChars > 0.3) {
    return true;
  }

  return false;
}

// Lowlight is heavy (~1.5 MB bundled, ~36–60 ms V8 parse). It's loaded lazily
// from `./lowlightLoader.js` via dynamic import so it lives in a separate
// esbuild chunk that's only parsed once a code block actually needs
// highlighting. To avoid leaving code blocks committed to ink's append-only
// <Static> region as plain text for the rest of the session, AppContainer
// fires `loadLowlight()` from a mount effect — in steady state the import
// is already resolved by the time any colorize call lands. The fallback
// below still handles the brief window before resolution and any
// permanent-failure path (latched inside lowlightLoader).

function renderHastNode(
  node: Root | Element | HastText | RootContent,
  theme: Theme,
  inheritedColor: string | undefined,
): React.ReactNode {
  if (node.type === 'text') {
    // Use the color passed down from parent element, or the theme's default.
    const color = inheritedColor || theme.defaultColor;
    return <Text color={color}>{node.value}</Text>;
  }

  // Handle Element Nodes: Determine color and pass it down, don't wrap
  if (node.type === 'element') {
    const nodeClasses: string[] =
      (node.properties?.['className'] as string[]) || [];
    let elementColor: string | undefined = undefined;

    // Find color defined specifically for this element's class
    for (let i = nodeClasses.length - 1; i >= 0; i--) {
      const color = theme.getInkColor(nodeClasses[i]);
      if (color) {
        elementColor = color;
        break;
      }
    }

    // Determine the color to pass down: Use this element's specific color
    // if found; otherwise, continue passing down the already inherited color.
    const colorToPassDown = elementColor || inheritedColor;

    // Recursively render children, passing the determined color down
    // Ensure child type matches expected HAST structure (ElementContent is common)
    const children = node.children?.map(
      (child: ElementContent, index: number) => (
        <React.Fragment key={index}>
          {renderHastNode(child, theme, colorToPassDown)}
        </React.Fragment>
      ),
    );

    // Element nodes now only group children; color is applied by Text nodes.
    // Use a React Fragment to avoid adding unnecessary elements.
    return <React.Fragment>{children}</React.Fragment>;
  }

  // Handle Root Node: Start recursion with initially inherited color
  if (node.type === 'root') {
    // Check if children array is empty - this happens when lowlight can't detect language – fall back to plain text
    if (!node.children || node.children.length === 0) {
      return null;
    }

    // Pass down the initial inheritedColor (likely undefined from the top call)
    // Ensure child type matches expected HAST structure (RootContent is common)
    return node.children?.map((child: RootContent, index: number) => (
      <React.Fragment key={index}>
        {renderHastNode(child, theme, inheritedColor)}
      </React.Fragment>
    ));
  }

  // Handle unknown or unsupported node types
  return null;
}

/**
 * Fires the lazy `loadLowlight()` once if the instance isn't ready yet and
 * we aren't inside the loader's failure cooldown. Returns the current
 * instance (which may still be `null` if the load is in flight or cooling
 * down). Centralising this here lets callers kick the load off-the-hot-path
 * — `colorizeCode` fires once per block, not once per rendered line, which
 * matters in the failure case: when the load is permanently broken, the
 * loader rejects synchronously and a per-line trigger would emit hundreds
 * of duplicate debug-log entries per code block.
 */
function ensureLowlightLoading(): Lowlight | null {
  const ll = getLowlightInstance();
  if (ll) return ll;
  if (!isLowlightCoolingDown()) {
    void loadLowlight().catch((err) => {
      debugLogger.error('[CodeColorizer] failed to load lowlight:', err);
    });
  }
  return null;
}

const MAX_LINE_HIGHLIGHT_CACHE_ENTRIES = 1000;
const lineHighlightCacheByLowlight = new WeakMap<
  Lowlight,
  WeakMap<Theme, Map<string, React.ReactNode>>
>();

function highlightAndRenderLine(
  line: string,
  language: string | null,
  theme: Theme,
  lowlight: Lowlight | null,
  useGlobalCache = true,
): React.ReactNode {
  // Until lowlight resolves (or after a permanent failure), fall back to a
  // plain-text rendering of the line. The next React render of the
  // surrounding subtree will pick up the highlighted version on success.
  if (!lowlight) {
    return line;
  }

  // When language is unspecified (null), skip highlightAuto for lines that
  // look like diagrams or ASCII art. Box-drawing + CJK + arrow characters
  // can confuse lowlight's auto-detection, producing anomalous HAST trees
  // that crash the renderer during React commit phase (Yoga layout).
  if (!language && looksLikeDiagramOrArt(line)) {
    return line;
  }

  const cacheable = useGlobalCache && line.length <= 512;
  let themeCaches: WeakMap<Theme, Map<string, React.ReactNode>> | undefined;
  let lineCache: Map<string, React.ReactNode> | undefined;
  const cacheKey = cacheable ? `${language ?? ''}\0${line}` : '';
  if (cacheable) {
    themeCaches = lineHighlightCacheByLowlight.get(lowlight);
    lineCache = themeCaches?.get(theme);
    const cached = lineCache?.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
  }

  try {
    const getHighlightedLine = () =>
      !language || !lowlight.registered(language)
        ? lowlight.highlightAuto(line)
        : lowlight.highlight(language, line);

    const renderedNode = renderHastNode(getHighlightedLine(), theme, undefined);
    const result = renderedNode !== null ? renderedNode : line;
    if (cacheable) {
      if (!themeCaches) {
        themeCaches = new WeakMap();
        lineHighlightCacheByLowlight.set(lowlight, themeCaches);
      }
      if (!lineCache) {
        lineCache = new Map();
        themeCaches.set(theme, lineCache);
      } else if (lineCache.size >= MAX_LINE_HIGHLIGHT_CACHE_ENTRIES) {
        const oldestKey = lineCache.keys().next().value;
        if (oldestKey !== undefined) lineCache.delete(oldestKey);
      }
      lineCache.set(cacheKey, result);
    }
    return result;
  } catch (_error) {
    return line;
  }
}

export function colorizeLine(
  line: string,
  language: string | null,
  theme?: Theme,
): React.ReactNode {
  const activeTheme = theme || themeManager.getActiveTheme();
  return highlightAndRenderLine(
    line,
    language,
    activeTheme,
    ensureLowlightLoading(),
  );
}

/**
 * Renders syntax-highlighted code for Ink applications using a selected theme.
 *
 * @param code The code string to highlight.
 * @param language The language identifier (e.g., 'javascript', 'css', 'html')
 * @param availableHeight Optional cap on rendered rows (older lines are clipped).
 * @param maxWidth Optional cap on rendered width.
 * @param options Presentation overrides:
 *   - `theme` — theme to use (defaults to the active theme)
 *   - `settings` — loaded settings (drives showLineNumbers)
 *   - `tabWidth` — spaces per tab, default 4
 *   - `startLineNumber` — the number shown for the first line, default 1. Lets a
 *     code block that was split across streaming commits (see splitFencedMarkdown)
 *     continue its gutter numbering instead of restarting at 1.
 * @returns A React.ReactNode containing Ink <Text> elements for the highlighted code.
 */
export interface ColorizeCodeOptions {
  theme?: Theme;
  settings?: LoadedSettings;
  tabWidth?: number;
  startLineNumber?: number;
  highlightCache?: CodeHighlightCache;
}

export interface CodeHighlightCache {
  context?: {
    theme: Theme;
    language: string | null;
    lowlight: Lowlight | null;
  };
  lines: Map<string, React.ReactNode>;
}

export function colorizeCode(
  code: string,
  language: string | null,
  availableHeight?: number,
  maxWidth?: number,
  options: ColorizeCodeOptions = {},
): React.ReactNode {
  const {
    theme,
    settings,
    tabWidth = 4,
    startLineNumber = 1,
    highlightCache,
  } = options;
  const firstLineNumber = Math.max(1, Math.trunc(startLineNumber));
  const codeToHighlight = code
    .replace(/\n$/, '')
    .replace(/\t/g, ' '.repeat(tabWidth));
  const activeTheme = theme || themeManager.getActiveTheme();
  const showLineNumbers = settings?.merged.ui?.showLineNumbers ?? true;
  // Resolve the loader state once per block, not once per line. Triggers the
  // lazy import on first use; subsequent renders pick up the highlighted
  // output once the chunk lands. Hoisting this out of the per-line render
  // loop also collapses duplicate failure logs to one per block.
  const lowlight = ensureLowlightLoading();

  try {
    // Render the HAST tree using the adapted theme
    // Apply the theme's default foreground color to the top-level Text element
    let lines = codeToHighlight.split('\n');
    // Pad to the widest gutter number, accounting for a non-1 start offset.
    const padWidth = String(lines.length + firstLineNumber - 1).length;

    let hiddenLinesCount = 0;

    // Optimization to avoid highlighting lines that cannot possibly be displayed.
    if (availableHeight !== undefined) {
      availableHeight = Math.max(availableHeight, MINIMUM_MAX_HEIGHT);
      if (lines.length > availableHeight) {
        const sliceIndex = lines.length - availableHeight;
        hiddenLinesCount = sliceIndex;
        lines = lines.slice(sliceIndex);
      }
    }

    const previousHighlights =
      highlightCache?.context?.theme === activeTheme &&
      highlightCache.context.language === language &&
      highlightCache.context.lowlight === lowlight
        ? highlightCache.lines
        : undefined;
    const nextHighlights = highlightCache
      ? new Map<string, React.ReactNode>()
      : undefined;
    const renderedLines = lines.map((line, index) => {
      const contentToRender = previousHighlights?.has(line)
        ? previousHighlights.get(line)
        : highlightAndRenderLine(
            line,
            language,
            activeTheme,
            lowlight,
            !highlightCache,
          );
      // Retry fallback text on a later render if highlighting failed transiently.
      if (typeof contentToRender !== 'string') {
        nextHighlights?.set(line, contentToRender);
      }

      return (
        <Box key={index}>
          {showLineNumbers && (
            <Text color={activeTheme.colors.Gray} selectable={false}>
              {`${String(index + firstLineNumber + hiddenLinesCount).padStart(
                padWidth,
                ' ',
              )} `}
            </Text>
          )}
          <Text color={activeTheme.defaultColor} wrap="wrap">
            {contentToRender}
          </Text>
        </Box>
      );
    });
    if (highlightCache && nextHighlights) {
      highlightCache.context = { theme: activeTheme, language, lowlight };
      highlightCache.lines = nextHighlights;
    }

    return (
      <MaxSizedBox
        maxHeight={availableHeight}
        maxWidth={maxWidth}
        additionalHiddenLinesCount={hiddenLinesCount}
        overflowDirection="top"
      >
        {renderedLines}
      </MaxSizedBox>
    );
  } catch (error) {
    debugLogger.error(
      `[colorizeCode] Error highlighting code for language "${language}":`,
      error,
    );
    // Fall back to plain text with default color on error
    // Also display line numbers in fallback
    const lines = codeToHighlight.split('\n');
    const padWidth = String(lines.length + firstLineNumber - 1).length;
    return (
      <MaxSizedBox
        maxHeight={availableHeight}
        maxWidth={maxWidth}
        overflowDirection="top"
      >
        {lines.map((line, index) => (
          <Box key={index}>
            {showLineNumbers && (
              <Text color={activeTheme.defaultColor} selectable={false}>
                {`${String(index + firstLineNumber).padStart(padWidth, ' ')} `}
              </Text>
            )}
            <Text color={activeTheme.colors.Gray}>{line}</Text>
          </Box>
        ))}
      </MaxSizedBox>
    );
  }
}
