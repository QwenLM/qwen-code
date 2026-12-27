import type { CSSProperties } from 'react';
import type { WebShellLanguage } from '../i18n';

interface RootErrorFallbackProps {
  error: Error;
  missingManagedProvider?: boolean;
  onRetry: () => void;
  /** Selects the fallback copy. Defaults to English when omitted. */
  language?: WebShellLanguage;
  /**
   * What the retry button does, so its label stays honest. Defaults to
   * 'reset' (an in-place boundary retry); 'reload' is for callers whose
   * retry navigates (e.g. the standalone root boundary reloads the page).
   */
  retryMode?: 'reset' | 'reload';
}

interface FallbackCopy {
  title: string;
  body: string;
  managedMount: string;
  retry: string;
  reload: string;
}

// This surface renders OUTSIDE the in-app I18nProvider (the boundary wraps the
// whole App, which owns that provider), so it cannot call useI18n. It carries
// its own minimal copy instead of pulling the full translation table.
const EN_COPY: FallbackCopy = {
  title: 'Something went wrong',
  body: 'An unexpected error occurred and this content could not be displayed.',
  managedMount:
    'Provide managedAgentProvider or baseUrl to mount Managed Agents.',
  retry: 'Try again',
  reload: 'Reload page',
};
const JA_COPY: FallbackCopy = {
  title: '問題が発生しました',
  body: '予期しないエラーが発生したため、このコンテンツを表示できませんでした。',
  managedMount:
    'マネージドエージェントをマウントするには、managedAgentProvider または baseUrl を指定してください。',
  retry: '再試行',
  reload: 'ページを再読み込み',
};

const COPY: Record<WebShellLanguage, FallbackCopy> = {
  en: EN_COPY,
  'zh-TW': {
    title: '出了點問題',
    body: '發生意外錯誤，無法顯示此內容。',
    managedMount: '請提供 managedAgentProvider 或 baseUrl 以載入託管 Agent。',
    retry: '重試',
    reload: '重新載入',
  },
  'zh-CN': {
    title: '出了点问题',
    body: '发生意外错误，无法显示此内容。',
    managedMount: '请提供 managedAgentProvider 或 baseUrl 以加载托管 Agent。',
    retry: '重试',
    reload: '重新加载',
  },
  ru: {
    title: 'Что-то пошло не так',
    body: 'Произошла непредвиденная ошибка, и это содержимое не удалось отобразить.',
    managedMount:
      'Укажите managedAgentProvider или baseUrl для загрузки управляемых агентов.',
    retry: 'Повторить',
    reload: 'Перезагрузить страницу',
  },
  ar: {
    title: 'حدث خطأ ما',
    body: 'وقع خطأ غير متوقع وتعذر عرض هذا المحتوى.',
    managedMount:
      'حدّد managedAgentProvider أو baseUrl لتحميل الوكلاء المُدارين.',
    retry: 'إعادة المحاولة',
    reload: 'إعادة تحميل الصفحة',
  },
  ja: JA_COPY,
};

// The boundary wraps the whole App, so this surface renders when the themed
// App container (which defines --text-primary etc.) never mounted. It therefore
// cannot use app theme tokens. Inheriting the host's text color keeps it
// readable on both light and dark hosts; opacity carries the hierarchy and a
// neutral gray border reads acceptably on either background.
const containerStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '0.75rem',
  padding: '2rem',
  minHeight: '8rem',
  height: '100%',
  textAlign: 'center',
  color: 'inherit',
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: '1rem',
  fontWeight: 600,
};

const bodyStyle: CSSProperties = {
  margin: 0,
  fontSize: '0.85rem',
  opacity: 0.7,
  maxWidth: '32rem',
};

const buttonStyle: CSSProperties = {
  appearance: 'none',
  cursor: 'pointer',
  padding: '0.4rem 1rem',
  fontSize: '0.85rem',
  borderRadius: '6px',
  border: '1px solid rgba(128, 128, 128, 0.4)',
  background: 'transparent',
  color: 'inherit',
};

/**
 * Last-resort surface for the top-level boundary. Self-contained (no provider,
 * theme-token, or i18n dependency) so it survives even when the whole App tree
 * fails to mount. Offers a retry instead of forcing a host-page reload, which
 * would be hostile in embedded integrations.
 */
export function RootErrorFallback({
  error,
  missingManagedProvider,
  onRetry,
  language = 'en',
  retryMode = 'reset',
}: RootErrorFallbackProps) {
  const copy = COPY[language] ?? COPY.en;
  return (
    <div
      role="alert"
      style={containerStyle}
      data-web-shell-error
      lang={language}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
    >
      <p style={titleStyle}>{copy.title}</p>
      <p style={bodyStyle}>
        {missingManagedProvider ? copy.managedMount : copy.body}
      </p>
      {/* Dev-only: end users (and embedded hosts) shouldn't see raw internal
          error text — it stays in console.error for everyone. In the published
          lib build DEV is statically false, so this never ships to consumers. */}
      {import.meta.env.DEV && error.message && (
        <p style={{ ...bodyStyle, fontFamily: 'monospace', opacity: 0.55 }}>
          {error.message}
        </p>
      )}
      <button type="button" style={buttonStyle} onClick={onRetry}>
        {retryMode === 'reload' ? copy.reload : copy.retry}
      </button>
    </div>
  );
}
