export interface WebShellShadowDomOptions {
  /** Isolate the plugin manager page body from host-page CSS. */
  plugins?: boolean;
  /** Isolate every Web Shell portal surface from host-page CSS. */
  portals?: boolean;
  /** Additional CSS applied inside every enabled Web Shell ShadowRoot. */
  styles?: string;
}

export type WebShellShadowDom = boolean | WebShellShadowDomOptions;

export interface ResolvedWebShellShadowDomOptions {
  plugins: boolean;
  portals: boolean;
  styles?: string;
}

const PLUGIN_SHADOW_PANELS = new Set([
  'plugins',
  'extensions',
  'mcp',
  'skills',
  'agents',
  'channels',
]);

export function isPluginShadowPanel(panel: string | null): boolean {
  return panel !== null && PLUGIN_SHADOW_PANELS.has(panel);
}

export function resolveWebShellShadowDom(
  value: WebShellShadowDom | undefined,
): ResolvedWebShellShadowDomOptions {
  if (typeof value === 'boolean') {
    return { plugins: value, portals: value };
  }
  return {
    plugins: value?.plugins ?? false,
    portals: value?.portals ?? false,
    styles: value?.styles,
  };
}

const packageStyleSheetCache = new WeakMap<
  Document,
  { css: string; sheet: CSSStyleSheet }
>();
const adoptedPackageSheets = new WeakMap<
  ShadowRoot,
  Map<CSSStyleSheet, { users: number; owned: boolean }>
>();

function getWebShellStyleText(document: Document): string {
  // The lib build injects one tag per component entry (`index` and
  // `transcript`, see vite.lib.config.ts). A host that imports both gets two
  // tags whose rules overlap byte-for-byte, so concatenate every match
  // instead of taking the first — picking one would drop the editor/dialog
  // rules whenever the transcript entry happened to load first.
  const injected = Array.from(
    document.querySelectorAll<HTMLStyleElement>(
      'style[data-qwen-web-shell="component"]',
    ),
  )
    .map((style) => style.textContent ?? '')
    .filter(Boolean)
    .join('\n');
  if (injected) return injected;

  return Array.from(
    document.querySelectorAll<HTMLStyleElement>('style[data-vite-dev-id]'),
  )
    .filter((style) => {
      const id = style.dataset.viteDevId ?? '';
      return (
        id.includes('/packages/web-shell/') || id.includes('/web-shell/client/')
      );
    })
    .map((style) => style.textContent ?? '')
    .filter(Boolean)
    .join('\n');
}

function createStyleSheet(
  document: Document,
  css: string,
): CSSStyleSheet | null {
  const StyleSheet = document.defaultView?.CSSStyleSheet;
  if (!StyleSheet || typeof StyleSheet.prototype.replaceSync !== 'function') {
    return null;
  }
  const sheet = new StyleSheet();
  sheet.replaceSync(css);
  return sheet;
}

function getPackageStyleSheet(
  document: Document,
  css: string,
): CSSStyleSheet | null {
  const cached = packageStyleSheetCache.get(document);
  if (cached?.css === css) return cached.sheet;
  const sheet = createStyleSheet(document, css);
  if (sheet) packageStyleSheetCache.set(document, { css, sheet });
  return sheet;
}

export function installWebShellShadowStyles(
  shadowRoot: ShadowRoot,
  additionalStyles?: string,
): () => void {
  const packageCss = getWebShellStyleText(shadowRoot.ownerDocument);
  const styles = [packageCss, additionalStyles].filter((css): css is string =>
    Boolean(css),
  );
  try {
    const packageSheet = packageCss
      ? getPackageStyleSheet(shadowRoot.ownerDocument, packageCss)
      : null;
    const additionalSheet = additionalStyles
      ? createStyleSheet(shadowRoot.ownerDocument, additionalStyles)
      : null;
    const sheets = [packageSheet, additionalSheet].filter(
      (sheet): sheet is CSSStyleSheet => Boolean(sheet),
    );
    if (sheets.length === styles.length && sheets.length > 0) {
      const ownedPackageSheet =
        packageSheet !== null &&
        !shadowRoot.adoptedStyleSheets.includes(packageSheet);
      shadowRoot.adoptedStyleSheets = [
        ...shadowRoot.adoptedStyleSheets,
        ...sheets.filter(
          (sheet) => !shadowRoot.adoptedStyleSheets.includes(sheet),
        ),
      ];
      if (packageSheet) {
        let installed = adoptedPackageSheets.get(shadowRoot);
        if (!installed) {
          installed = new Map();
          adoptedPackageSheets.set(shadowRoot, installed);
        }
        const existing = installed.get(packageSheet);
        if (existing) existing.users += 1;
        else
          installed.set(packageSheet, {
            users: 1,
            owned: ownedPackageSheet,
          });
      }
      let released = false;
      return () => {
        // The ref count is per install, so a second call would release a
        // sibling install's reference and strip a still-mounted shell.
        if (released) return;
        released = true;
        const installed = packageSheet
          ? adoptedPackageSheets.get(shadowRoot)
          : undefined;
        const entry = packageSheet ? installed?.get(packageSheet) : undefined;
        if (entry && --entry.users === 0 && packageSheet)
          installed?.delete(packageSheet);
        shadowRoot.adoptedStyleSheets = shadowRoot.adoptedStyleSheets.filter(
          (sheet) =>
            sheet !== additionalSheet &&
            !(sheet === packageSheet && entry?.users === 0 && entry.owned),
        );
      };
    }
  } catch {
    // Fall back to style elements in browsers without constructable sheets.
  }
  const firstChild = shadowRoot.firstChild;
  const elements = styles.map((css) => {
    const style = shadowRoot.ownerDocument.createElement('style');
    style.dataset.qwenWebShellShadow = '';
    style.textContent = css;
    shadowRoot.insertBefore(style, firstChild);
    return style;
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const style of elements) style.remove();
  };
}
