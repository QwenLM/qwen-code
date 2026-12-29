/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useState, type ReactNode } from 'react';
import { BrowserAppearanceContext } from '../themes/useBrowserAppearance';
import { useBrand, useBrandName } from '../brandContext';
import { WebShellThemeId, type WebShellTheme } from '../themeContext';
import styles from '../components/sidebar/WebShellSidebar.module.css';

/**
 * The dark theme uses the compact Qwen mark from https://thesvg.org/icon/qwen.
 * The light theme deliberately keeps the original blue artwork. Both are
 * inlined because the Web Shell CSP blocks remote images, and filled (not
 * stroked) so they opt out of the shared `.navIcon svg` stroke styling.
 */
function IconQwenLogo({ theme }: { theme: WebShellTheme }) {
  if (theme === WebShellThemeId.Dark) {
    return (
      <svg
        data-testid="qwen-brand-mark"
        viewBox="0 0 24 24"
        fill="currentColor"
        fillRule="evenodd"
        aria-hidden="true"
      >
        <path d="M12.604 1.34c.393.69.784 1.382 1.174 2.075a.18.18 0 00.157.091h5.552c.174 0 .322.11.446.327l1.454 2.57c.19.337.24.478.024.837-.26.43-.513.864-.76 1.3l-.367.658c-.106.196-.223.28-.04.512l2.652 4.637c.172.301.111.494-.043.77-.437.785-.882 1.564-1.335 2.34-.159.272-.352.375-.68.37-.777-.016-1.552-.01-2.327.016a.099.099 0 00-.081.05 575.097 575.097 0 01-2.705 4.74c-.169.293-.38.363-.725.364-.997.003-2.002.004-3.017.002a.537.537 0 01-.465-.271l-1.335-2.323a.09.09 0 00-.083-.049H4.982c-.285.03-.553-.001-.805-.092l-1.603-2.77a.543.543 0 01-.002-.54l1.207-2.12a.198.198 0 000-.197 550.951 550.951 0 01-1.875-3.272l-.79-1.395c-.16-.31-.173-.496.095-.965.465-.813.927-1.625 1.387-2.436.132-.234.304-.334.584-.335a338.3 338.3 0 012.589-.001.124.124 0 00.107-.063l2.806-4.895a.488.488 0 01.422-.246c.524-.001 1.053 0 1.583-.006L11.704 1c.341-.003.724.032.9.34zm-3.432.403a.06.06 0 00-.052.03L6.254 6.788a.157.157 0 01-.135.078H3.253c-.056 0-.07.025-.041.074l5.81 10.156c.025.042.013.062-.034.063l-2.795.015a.218.218 0 00-.2.116l-1.32 2.31c-.044.078-.021.118.068.118l5.716.008c.046 0 .08.02.104.061l1.403 2.454c.046.081.092.082.139 0l5.006-8.76.783-1.382a.055.055 0 01.096 0l1.424 2.53a.122.122 0 00.107.062l2.763-.02a.04.04 0 00.035-.02.041.041 0 000-.04l-2.9-5.086a.108.108 0 010-.113l.293-.507 1.12-1.977c.024-.041.012-.062-.035-.062H9.2c-.059 0-.073-.026-.043-.077l1.434-2.505a.107.107 0 000-.114L9.225 1.774a.06.06 0 00-.053-.031zm6.29 8.02c.046 0 .058.02.034.06l-.832 1.465-2.613 4.585a.056.056 0 01-.05.029.058.058 0 01-.05-.029L8.498 9.841c-.02-.034-.01-.052.028-.054l.216-.012 6.722-.012z" />
      </svg>
    );
  }
  return (
    <svg
      data-testid="qwen-brand-mark"
      viewBox="17.5 27.7 135.6 135.6"
      aria-hidden="true"
    >
      <path
        fill="#082DFF"
        d="M130.06,43.66h-33.37c0-1.42-.37-2.84-1.1-4.11l-4.47-7.74c-1.47-2.54-4.18-4.11-7.12-4.11h-8.93c-2.94,0-5.65,1.57-7.12,4.11l-13.68,23.69c-1.47,2.54-1.47,5.67,0,8.22l4.47,7.74c1.47,2.54,4.18,4.11,7.12,4.11h64.19c2.94,0,5.65-1.57,7.12-4.11l4.47-7.74c1.47-2.54,1.47-5.67,0-8.22l-4.47-7.74c-1.47-2.54-4.18-4.11-7.12-4.11Z"
      />
      <path
        fill="#082DFF"
        d="M19.75,83.66l16.68,28.9c-1.23.71-2.27,1.74-3.01,3.01l-4.47,7.74c-1.47,2.54-1.47,5.67,0,8.22l4.47,7.74c1.47,2.54,4.18,4.11,7.12,4.11h27.35c2.94,0,5.65-1.57,7.12-4.11l4.47-7.74c1.47-2.54,1.47-5.67,0-8.22l-32.1-55.59c-1.47-2.54-4.18-4.11-7.12-4.11h-8.93c-2.94,0-5.65,1.57-7.12,4.11l-4.47,7.74c-1.47,2.54-1.47,5.67,0,8.22Z"
      />
      <path
        fill="#082DFF"
        d="M109.55,159.19l16.68-28.9c1.23.71,2.64,1.1,4.11,1.1h8.93c2.94,0,5.65-1.57,7.12-4.11l4.47-7.74c1.47-2.54,1.47-5.67,0-8.22l-13.68-23.69c-1.47-2.54-4.18-4.11-7.12-4.11h-8.93c-2.94,0-5.65,1.57-7.12,4.11l-32.1,55.59c-1.47,2.54-1.47,5.67,0,8.22l4.47,7.74c1.47,2.54,4.18,4.11,7.12,4.11h8.93c2.94,0,5.65-1.57,7.12-4.11Z"
      />
    </svg>
  );
}

function BrandLogoImage({
  dataUri,
  theme,
}: {
  dataUri: string;
  theme: WebShellTheme;
}) {
  // A data URI the browser cannot decode (malformed XML, an xmlns-less root)
  // fires `error` and otherwise leaves a blank 28x28 box where the product mark
  // was. Fall back to the built-in mark — the same outcome a daemon-rejected
  // logo produces — instead of rendering nothing. But warn first: this is the
  // one failure the daemon's checks cannot see (it validates the root tag
  // only, never parses the body), so without a signal the white-labeled shell
  // silently shows the built-in mark beside the operator's own name forever.
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <IconQwenLogo theme={theme} />;
  }
  return (
    <img
      src={dataUri}
      alt=""
      onError={() => {
        console.warn(
          '[web-shell] brand logo could not be rendered; falling back to the built-in mark',
        );
        setFailed(true);
      }}
    />
  );
}

export interface SidebarBrandMarkProps {
  theme: WebShellTheme;
  className?: string;
}

/**
 * Reusable brand mark resolved from the backend-free brand context. Used by
 * both `SidebarHeader` and the collapsed rail bottom-left trigger so custom
 * white-label logos and theme-specific marks stay in sync.
 */
export function SidebarBrandMark({ theme, className }: SidebarBrandMarkProps) {
  const brand = useBrand();
  return (
    <span className={className ?? styles.brandLogo} aria-hidden="true">
      {brand.logo ||
        (brand.logoDataUri ? (
          // `key` remounts on a new URI: after one decode
          // failure, the failed state must not stick to the
          // next logo.
          <BrandLogoImage
            key={brand.logoDataUri}
            dataUri={brand.logoDataUri}
            theme={theme}
          />
        ) : (
          <IconQwenLogo theme={theme} />
        ))}
    </span>
  );
}

export interface SidebarHeaderProps {
  leading?: ReactNode;
  /** Host-provided replacement for the whole brand row content. */
  brandingRender?: () => ReactNode;
  theme: WebShellTheme;
  showBrandName: boolean;
  /** Host controls rendered on the trailing side (activity, search, …). */
  actions?: ReactNode;
}

/**
 * Shared sidebar brand header row. Brand identity resolves through the
 * backend-free brand context; a host may replace the row content entirely or
 * append its own actions.
 */
export function SidebarHeader({
  leading,
  brandingRender,
  theme,
  showBrandName,
  actions,
}: SidebarHeaderProps) {
  const brandName = useBrandName();
  const browser = useContext(BrowserAppearanceContext);
  // Hosts without browser appearance settings keep the compact icon-only header.
  const hideOnMobile =
    !browser || browser.appearance.showMobileBrandName === false;
  return (
    <div className={styles.topRow}>
      {leading}
      {brandingRender ? (
        brandingRender()
      ) : (
        <>
          <SidebarBrandMark theme={theme} />
          {showBrandName && (
            <span
              className={styles.brandName}
              data-hide-on-mobile={hideOnMobile || undefined}
            >
              {brandName}
            </span>
          )}
        </>
      )}
      <div className={styles.topRowActions}>{actions}</div>
    </div>
  );
}
