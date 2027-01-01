import {
  Fragment,
  createElement,
  isValidElement,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  ChartRendererRegistry,
  normalizeFenceLanguage,
  type JsonPrimitive,
  type JsonValue,
  type MarkdownChartLabelOverrides,
} from '@datafe-open/markdown-chart';
import {
  createEChartsRenderer,
  type CreateEChartsRendererOptions,
  type LoadedEChartsRuntime,
  type ResolveDataRef,
} from '@datafe-open/markdown-chart-echarts';
import {
  MarkdownChartBlock,
  MarkdownChartProvider,
  createMarkdownChartComponents,
  isRegisteredChartLanguage,
} from '@datafe-open/markdown-chart-react';
import type { Components } from 'react-markdown';
import type {
  CodeBlockRenderer,
  WebShellCodeBlockRenderInfo,
  WebShellMarkdownChartCustomization,
  WebShellMarkdownCustomization,
} from '../../customization';
import { useI18n } from '../../i18n';
import type { WebShellTheme } from '../../themeContext';

export const ECHARTS_FULLDATA_LANGUAGE = 'echarts-fulldata';

const DATA_REF_TIMEOUT_MS = 30_000;
const SUPPORTED_DATA_REF_PREFIXES = ['artifact://', 'session-file://'];
const WINDOWS_DRIVE_SEGMENT_PATTERN = /^[a-z]:/i;

export type DatasetCell = JsonPrimitive;

export interface EchartsFullDataOption {
  readonly [key: string]: JsonValue | undefined;
}

export interface EchartsInstance {
  setOption(
    option: EchartsFullDataOption,
    opts?: { readonly notMerge?: boolean },
  ): void;
  resize(): void;
  dispose(): void;
}

export interface EchartsRuntime {
  init(element: HTMLElement, theme?: string): EchartsInstance;
}

export type EchartsRuntimeLoader = () =>
  | EchartsRuntime
  | Promise<EchartsRuntime>;

export interface EchartsFullDataResolvedDataset {
  readonly dimensions: string[];
  readonly source: DatasetCell[][];
}

export interface EchartsFullDataRefMeta {
  readonly dimensions: string[];
  readonly format: 'csv' | 'json';
}

export type EchartsFullDataRefResolver = (
  ref: string,
  meta: EchartsFullDataRefMeta,
) => EchartsFullDataResolvedDataset | Promise<EchartsFullDataResolvedDataset>;

export interface EchartsFullDataBlockProps {
  readonly option?: EchartsFullDataOption;
  readonly parseError?: string;
  readonly isStreaming?: boolean;
  readonly theme: WebShellTheme;
  readonly loadEcharts?: EchartsRuntimeLoader;
}

export interface EchartsFullDataRendererOptions {
  readonly loadEcharts?: EchartsRuntimeLoader;
  readonly resolveDataRef?: EchartsFullDataRefResolver;
}

export function createMarkdownChartRegistry(
  options: CreateEChartsRendererOptions = {},
): ChartRendererRegistry {
  const {
    resolveDataRef,
    validateDataRef = isSupportedLegacyDataRef,
    ...rendererOptions
  } = options;
  const usesDefaultDataRefValidation = options.validateDataRef === undefined;
  const boundedResolveDataRef: ResolveDataRef | undefined = resolveDataRef
    ? async (ref, context) => {
        const resolvedRef = usesDefaultDataRefValidation
          ? normalizeSupportedDataRef(ref)
          : ref;
        if (!resolvedRef) {
          throw new Error('Chart data reference is not supported.');
        }
        return withTimeout(
          Promise.resolve(resolveDataRef(resolvedRef, context)),
          'Chart data reference resolution',
        );
      }
    : undefined;
  return new ChartRendererRegistry().register(
    createEChartsRenderer({
      ...rendererOptions,
      resolveDataRef: boundedResolveDataRef,
      validateDataRef,
    }),
  );
}

export const DEFAULT_WEB_SHELL_MARKDOWN_CHART: WebShellMarkdownChartCustomization =
  {
    registry: createMarkdownChartRegistry(),
  };

export type ChartLanguageRegistry = Pick<ChartRendererRegistry, 'has'>;

export function resolveChartRegistry(
  registry: ChartLanguageRegistry | null | undefined,
): ChartLanguageRegistry | null {
  return registry === undefined
    ? DEFAULT_WEB_SHELL_MARKDOWN_CHART.registry
    : registry;
}

export function resolveAssistantChartRegistry(
  markdown: WebShellMarkdownCustomization | undefined,
  documentMode: boolean,
): ChartLanguageRegistry | null {
  return (
    resolveAssistantMarkdownChart(markdown, documentMode)?.registry ?? null
  );
}

export function hasAssistantChartBlock(
  content: string | undefined,
  chartRegistry?: ChartLanguageRegistry | null,
): boolean {
  // The transcript entry's only consumer renders with `renderMode="document"`,
  // where `resolveAssistantMarkdownChart` yields no chart customization, so
  // every caller passes a null registry and this already returned false. The
  // guard keeps the fence scanner out of that bundle's byte budget.
  if (import.meta.env.MODE === 'transcript') return false;
  return hasRenderedChartBlock(content, resolveChartRegistry(chartRegistry));
}

export function resolveAssistantMarkdownChart(
  markdown: WebShellMarkdownCustomization | undefined,
  documentMode: boolean,
): WebShellMarkdownChartCustomization | undefined {
  if (documentMode || markdown?.components?.code || markdown?.components?.pre) {
    return undefined;
  }
  return (
    markdown?.chart ??
    (markdown?.renderCodeBlock ? undefined : DEFAULT_WEB_SHELL_MARKDOWN_CHART)
  );
}

const MARKDOWN_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MARKDOWN_BLOCKQUOTE_MARKER = /^ {0,3}>[ \t]?/;

function stripBlockquotePrefix(line: string): {
  readonly depth: number;
  readonly content: string;
} {
  let depth = 0;
  let content = line;
  while (true) {
    const marker = MARKDOWN_BLOCKQUOTE_MARKER.exec(content)?.[0];
    if (!marker) break;
    depth += 1;
    content = content.slice(marker.length);
  }
  return { depth, content };
}

function stripExactBlockquoteDepth(
  line: string,
  depth: number,
): string | undefined {
  let content = line;
  for (let i = 0; i < depth; i += 1) {
    const marker = MARKDOWN_BLOCKQUOTE_MARKER.exec(content)?.[0];
    if (!marker) return undefined;
    content = content.slice(marker.length);
  }
  return content;
}

function isClosingFenceLine(
  trimmedStart: string,
  markerChar: '`' | '~',
  markerLength: number,
): boolean {
  let i = 0;
  while (i < trimmedStart.length && trimmedStart[i] === markerChar) {
    i += 1;
  }
  if (i < markerLength) return false;
  while (i < trimmedStart.length) {
    const ch = trimmedStart[i];
    if (ch !== ' ' && ch !== '\t') return false;
    i += 1;
  }
  return true;
}

export function hasRenderedChartBlock(
  content: string | undefined,
  registry: ChartLanguageRegistry | null | undefined,
): boolean {
  if (
    !registry ||
    !content ||
    (!content.includes('```') && !content.includes('~~~'))
  ) {
    return false;
  }

  let open:
    | {
        readonly markerChar: '`' | '~';
        readonly markerLength: number;
        readonly blockquoteDepth: number;
        readonly isChart: boolean;
        hasBody: boolean;
      }
    | undefined;

  let lineStart = 0;
  while (lineStart <= content.length) {
    const newline = content.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    let line = content.slice(lineStart, lineEnd);
    if (line.endsWith('\r')) line = line.slice(0, -1);

    if (open) {
      const inner = stripExactBlockquoteDepth(line, open.blockquoteDepth);
      if (inner === undefined) {
        open = undefined;
      } else {
        const trimmedStart = inner.replace(/^ {0,3}/, '');
        if (
          trimmedStart.length >= open.markerLength &&
          isClosingFenceLine(trimmedStart, open.markerChar, open.markerLength)
        ) {
          if (open.isChart && open.hasBody) return true;
          open = undefined;
          if (newline === -1) break;
          lineStart = newline + 1;
          continue;
        }
        if (inner.trim().length > 0) {
          open.hasBody = true;
        }
        if (newline === -1) break;
        lineStart = newline + 1;
        continue;
      }
    }

    const { depth, content: stripped } = stripBlockquotePrefix(line);
    const opening = MARKDOWN_FENCE_OPEN.exec(stripped);
    if (opening) {
      const marker = opening[1]!;
      const info = opening[2]!;
      const markerChar = marker[0] as '`' | '~';
      if (markerChar !== '`' || !info.includes('`')) {
        const language = normalizeFenceLanguage(info);
        open = {
          markerChar,
          markerLength: marker.length,
          blockquoteDepth: depth,
          isChart:
            language.length > 0 &&
            isRegisteredChartLanguage(language, registry),
          hasBody: false,
        };
      }
    }

    if (newline === -1) break;
    lineStart = newline + 1;
  }

  return false;
}

interface ChartPreChildProps {
  readonly className?: string;
  readonly children?: ReactNode;
}

export function createWebShellMarkdownChartPre(
  registry: ChartRendererRegistry,
  options: {
    readonly chartClassName?: string;
    readonly chartStyle?: CSSProperties;
  } = {},
): NonNullable<Components['pre']> {
  const sharedPre = createMarkdownChartComponents(options).pre;
  if (!sharedPre) {
    throw new Error(
      'markdown-chart React adapter did not provide a pre renderer',
    );
  }
  return function WebShellMarkdownChartPre({ children, ...props }) {
    if (isValidElement<ChartPreChildProps>(children)) {
      const code = children;
      const match = /(?:^|\s)language-([^\s]+)/.exec(
        code.props.className ?? '',
      );
      const language = match?.[1]?.toLowerCase();
      if (language && isRegisteredChartLanguage(language, registry)) {
        return createElement(sharedPre, props, children);
      }
    }
    return createElement(Fragment, null, children);
  };
}

export function WebShellMarkdownChartProvider({
  customization,
  source,
  streaming,
  theme,
  children,
}: {
  readonly customization: WebShellMarkdownChartCustomization;
  readonly source: string;
  readonly streaming: boolean;
  readonly theme: WebShellTheme;
  readonly children: ReactNode;
}): ReactElement {
  const labels = useWebShellMarkdownChartLabels(customization.labels);
  const { t } = useI18n();
  return (
    <MarkdownChartProvider
      registry={customization.registry}
      source={source}
      streaming={streaming}
      theme={theme}
      loadingLabel={customization.loadingLabel ?? t('echartsChart.rendering')}
      labels={labels}
      onError={customization.onError ?? reportMarkdownChartError}
    >
      {children}
    </MarkdownChartProvider>
  );
}

function useWebShellMarkdownChartLabels(
  overrides?: MarkdownChartLabelOverrides,
): MarkdownChartLabelOverrides {
  const { t } = useI18n();
  return useMemo<MarkdownChartLabelOverrides>(
    () => ({
      chartUnavailable: t('echartsChart.renderFailed'),
      viewMode: t('echartsChart.viewMode'),
      chart: t('echartsChart.chart'),
      data: t('echartsChart.data'),
      showChart: t('echartsChart.showChart'),
      showData: t('echartsChart.showData'),
      noData: t('echartsChart.noData'),
      nodes: t('echartsChart.nodes'),
      links: t('echartsChart.links'),
      name: t('echartsChart.name'),
      category: t('echartsChart.category'),
      id: t('echartsChart.id'),
      source: t('echartsChart.source'),
      target: t('echartsChart.target'),
      value: t('echartsChart.value'),
      depth: t('echartsChart.depth'),
      path: t('echartsChart.path'),
      idPath: t('echartsChart.idPath'),
      subtreeTotal: t('echartsChart.subtreeTotal'),
      tableNotice: ({ visibleRows, totalRows, visibleColumns, totalColumns }) =>
        t('echartsChart.tableNotice', {
          visibleRows,
          totalRows,
          visibleColumns,
          totalColumns,
          omittedRows: totalRows - visibleRows,
          omittedColumns: totalColumns - visibleColumns,
        }),
      ...overrides,
    }),
    [overrides, t],
  );
}

function hasWhitespaceOrControl(value: string): boolean {
  return (
    /\s/.test(value) ||
    Array.from(value).some((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && (codePoint <= 31 || codePoint === 127);
    })
  );
}

function normalizeSupportedDataRef(ref: string): string | undefined {
  if (ref.trim() !== ref || !ref || hasWhitespaceOrControl(ref)) {
    return undefined;
  }
  const lower = ref.toLowerCase();
  const prefix = SUPPORTED_DATA_REF_PREFIXES.find((candidate) =>
    lower.startsWith(candidate),
  );
  if (!prefix) {
    return undefined;
  }
  const rawPath = ref.slice(prefix.length);
  if (!rawPath || /[?#\\]/.test(rawPath)) {
    return undefined;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  if (/[%?#\\]/.test(decodedPath) || hasWhitespaceOrControl(decodedPath)) {
    return undefined;
  }
  const segments = decodedPath.split('/');
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === '.' ||
        segment === '..' ||
        WINDOWS_DRIVE_SEGMENT_PATTERN.test(segment),
    )
  ) {
    return undefined;
  }
  return `${prefix}${segments.join('/')}`;
}

function isSupportedLegacyDataRef(ref: string): boolean {
  return normalizeSupportedDataRef(ref) !== undefined;
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = globalThis.setTimeout(
      () => reject(new Error(`${label} timed out.`)),
      DATA_REF_TIMEOUT_MS,
    );
    promise
      .then(resolve, reject)
      .finally(() => globalThis.clearTimeout(timeout));
  });
}

function adaptLegacyRuntimeLoader(
  loadEcharts: EchartsRuntimeLoader | undefined,
): CreateEChartsRendererOptions['loadECharts'] {
  if (!loadEcharts) {
    return async () => {
      throw new Error('Chart runtime is unavailable.');
    };
  }
  return async () => {
    const runtime = await withTimeout(
      Promise.resolve().then(loadEcharts),
      'Chart runtime load',
    );
    return {
      init(container: HTMLElement, theme?: string | object | null) {
        return runtime.init(
          container,
          typeof theme === 'string' ? theme : undefined,
        );
      },
    } as LoadedEChartsRuntime;
  };
}

function adaptLegacyDataResolver(
  resolveDataRef: EchartsFullDataRefResolver | undefined,
): ResolveDataRef | undefined {
  if (!resolveDataRef) {
    return undefined;
  }
  let cached:
    | {
        readonly key: string;
        readonly dataset: EchartsFullDataResolvedDataset;
      }
    | undefined;
  return async (ref, context) => {
    if (!context.dimensions || !context.format) {
      throw new Error('Chart data reference metadata is incomplete.');
    }
    const normalizedRef = normalizeSupportedDataRef(ref);
    if (!normalizedRef) {
      throw new Error('Chart data reference is not supported.');
    }
    const key = JSON.stringify([
      normalizedRef,
      context.format,
      context.dimensions,
    ]);
    if (cached?.key === key) {
      return cached.dataset;
    }
    const resolved = await resolveDataRef(normalizedRef, {
      dimensions: [...context.dimensions],
      format: context.format,
    });
    const dataset = {
      dimensions: resolved.dimensions,
      source: resolved.source,
    };
    cached = { key, dataset };
    return dataset;
  };
}

function createLegacyRegistry(
  options: EchartsFullDataRendererOptions,
): ChartRendererRegistry {
  return createMarkdownChartRegistry({
    loadECharts: adaptLegacyRuntimeLoader(options.loadEcharts),
    resolveDataRef: adaptLegacyDataResolver(options.resolveDataRef),
    validateDataRef: isSupportedLegacyDataRef,
  });
}

function normalizeLegacyEchartsSource(source: string): {
  readonly language: string;
  readonly source: string;
} {
  try {
    const parsed = JSON.parse(source) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      !('version' in parsed && 'data' in parsed && 'option' in parsed)
    ) {
      return {
        language: 'markdown-chart',
        source: JSON.stringify({
          version: 1,
          renderer: 'echarts',
          spec: parsed,
        }),
      };
    }
  } catch {
    // Let the shared strict parser produce the user-facing error.
  }
  return { language: ECHARTS_FULLDATA_LANGUAGE, source };
}

function reportMarkdownChartError(error: unknown): void {
  console.error('[web-shell] markdown-chart render failed:', error);
}

function MarkdownChartCodeBlock({
  registry,
  language,
  source,
  streaming,
  theme,
}: {
  readonly registry: ChartRendererRegistry;
  readonly language: string;
  readonly source: string;
  readonly streaming: boolean;
  readonly theme: WebShellTheme;
}): ReactElement {
  const { t } = useI18n();
  const labels = useWebShellMarkdownChartLabels();
  return (
    <MarkdownChartProvider
      registry={registry}
      theme={theme}
      streaming={streaming}
      loadingLabel={t('echartsChart.rendering')}
      labels={labels}
      onError={reportMarkdownChartError}
    >
      <MarkdownChartBlock
        language={language}
        source={source}
        streaming={streaming}
        style={{ minHeight: 360 }}
      />
    </MarkdownChartProvider>
  );
}

function LegacyMarkdownChartCodeBlock({
  options,
  language,
  source,
  streaming,
  theme,
}: {
  readonly options: EchartsFullDataRendererOptions;
  readonly language: string;
  readonly source: string;
  readonly streaming: boolean;
  readonly theme: WebShellTheme;
}): ReactElement {
  const registry = useMemo(() => createLegacyRegistry(options), [options]);
  return (
    <MarkdownChartCodeBlock
      registry={registry}
      language={language}
      source={source}
      streaming={streaming}
      theme={theme}
    />
  );
}

/**
 * @deprecated Configure `markdown.chart.registry` with
 * `createMarkdownChartRegistry` instead.
 */
export function createEchartsFullDataRenderer(
  options: EchartsFullDataRendererOptions = {},
): CodeBlockRenderer {
  return function renderEchartsFullDataBlock(
    info: WebShellCodeBlockRenderInfo,
  ) {
    if (
      info.source !== 'assistant' ||
      info.language.toLowerCase() !== ECHARTS_FULLDATA_LANGUAGE
    ) {
      return undefined;
    }
    const normalized = info.isIncomplete
      ? { language: ECHARTS_FULLDATA_LANGUAGE, source: info.code }
      : normalizeLegacyEchartsSource(info.code);
    return (
      <LegacyMarkdownChartCodeBlock
        options={options}
        language={normalized.language}
        source={normalized.source}
        streaming={info.isIncomplete}
        theme={info.theme}
      />
    );
  };
}

/**
 * @deprecated Configure `markdown.chart.registry` and emit a Markdown chart
 * fence instead.
 */
export function EchartsFullDataBlock({
  option,
  parseError,
  isStreaming = false,
  theme,
  loadEcharts,
}: EchartsFullDataBlockProps): ReactElement {
  const loadEchartsRef = useRef(loadEcharts);
  loadEchartsRef.current = loadEcharts;
  const hasLoadEcharts = loadEcharts !== undefined;
  const stableLoadEcharts = useMemo<EchartsRuntimeLoader | undefined>(
    () =>
      hasLoadEcharts
        ? () => {
            const current = loadEchartsRef.current;
            if (!current) {
              throw new Error('Chart runtime is unavailable.');
            }
            return current();
          }
        : undefined,
    [hasLoadEcharts],
  );
  const registry = useMemo(
    () => createLegacyRegistry({ loadEcharts: stableLoadEcharts }),
    [stableLoadEcharts],
  );
  if (parseError && !isStreaming) {
    return <div role="alert">{parseError}</div>;
  }
  return (
    <MarkdownChartCodeBlock
      registry={registry}
      language="markdown-chart"
      source={JSON.stringify({
        version: 1,
        renderer: 'echarts',
        spec: option ?? {},
      })}
      streaming={isStreaming}
      theme={theme}
    />
  );
}
