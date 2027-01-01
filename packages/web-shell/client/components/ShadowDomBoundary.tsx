import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { applyCareModeAttribute } from '../care-mode/care-mode.js';
import { useCareMode } from '../care-mode/useCareMode.js';
import { installWebShellShadowStyles } from '../shadowDom';
import { PageBoundary } from './PageBoundary';
import { usePresetId, useThemePresets } from '../themeContext';
import { presets, editStyle } from '../themes/presets';

interface ShadowDomBoundaryProps {
  children: ReactNode;
  enabled: boolean;
  language: string;
  themeClassName: string;
  styles?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onBack?: () => void;
  careMode?: boolean;
}

// Mount inside Suspense so the page's styles and focus target exist.
function PanelContent({
  children,
  hostRef,
  styles,
  initialFocusRef,
}: Pick<ShadowDomBoundaryProps, 'children' | 'styles' | 'initialFocusRef'> & {
  hostRef: RefObject<HTMLDivElement | null>;
}) {
  useLayoutEffect(() => {
    const root = hostRef.current?.shadowRoot;
    if (root) return installWebShellShadowStyles(root, styles);
  }, [hostRef, styles]);

  useLayoutEffect(() => {
    initialFocusRef?.current?.focus();
  }, [initialFocusRef]);

  return children;
}

export function ShadowDomBoundary({
  children,
  enabled,
  language,
  themeClassName,
  styles,
  initialFocusRef,
  onBack,
  careMode: careModeOverride,
}: ShadowDomBoundaryProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [mount, setMount] = useState<HTMLDivElement | null>(null);
  const { enabled: storedCareMode } = useCareMode();
  const careMode = careModeOverride ?? storedCareMode;
  const presetId = usePresetId();
  const { edits } = useThemePresets();

  useLayoutEffect(() => {
    if (!enabled || !hostRef.current) return;
    hostRef.current.style.setProperty('all', 'initial', 'important');
    hostRef.current.style.setProperty('display', 'block', 'important');
    hostRef.current.style.setProperty('min-width', '0', 'important');
    hostRef.current.style.setProperty('width', '100%', 'important');
    const root =
      hostRef.current.shadowRoot ??
      hostRef.current.attachShadow({ mode: 'open' });
    const nextMount = root.ownerDocument.createElement('div');
    nextMount.dataset.webShellRoot = '';
    nextMount.dataset.webShellShadcn = '';
    nextMount.dataset.webShellShadowRoot = 'plugins';
    root.appendChild(nextMount);
    setMount(nextMount);
    return () => {
      nextMount.remove();
      setMount(null);
    };
    // Host style changes recreate the mount; PanelContent installs the styles.
  }, [enabled, styles]);

  useLayoutEffect(() => {
    if (!mount) return;
    mount.className = themeClassName;
    mount.dataset.webShellPreset = presetId;
    mount.style.colorScheme = presets[presetId].mode;
    mount.lang = language;
    mount.toggleAttribute('data-web-shell-ui-font', Boolean(edits?.font));
    const custom = Object.entries(editStyle(presetId, edits, careMode)).filter(
      ([name]) => name.startsWith('--'),
    );
    for (const [name, value] of custom)
      mount.style.setProperty(name, String(value));
    return () => {
      for (const [name] of custom) mount.style.removeProperty(name);
    };
  }, [language, mount, themeClassName, presetId, edits, careMode]);

  useLayoutEffect(() => {
    if (!mount) return;
    applyCareModeAttribute([mount], careMode);
  }, [careMode, mount]);

  const content = (
    <PanelContent
      hostRef={hostRef}
      styles={styles}
      initialFocusRef={initialFocusRef}
    >
      {children}
    </PanelContent>
  );

  return (
    <>
      {enabled && <div ref={hostRef} data-web-shell-shadow-host="plugins" />}
      <PageBoundary onBack={onBack}>
        {enabled ? mount && createPortal(content, mount) : content}
      </PageBoundary>
    </>
  );
}
