import React from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/standalone.css';
import { WebShellWithProviders } from '../index';

const params = new URLSearchParams(window.location.search);
const emptyChat = params.get('emptyChat') === 'true';
const emptyMobileWelcome = params.get('emptyMobileWelcome') === 'true';
const welcomeShowcase = params.get('welcomeShowcase') === 'true';
const includeWelcomeFooter = params.get('welcomeFooter') !== 'false';
const includeCustomFooter = params.get('customFooter') === 'true';
const sessionId = params.get('sessionId') ?? 'composer-layout-e2e';
const composerVariant =
  params.get('composerVariant') === 'simple' ? 'simple' : undefined;
const defaultMobileComposerCollapsedParam = params.get(
  'defaultMobileComposerCollapsed',
);
const defaultMobileComposerCollapsed =
  defaultMobileComposerCollapsedParam === 'always'
    ? 'always'
    : defaultMobileComposerCollapsedParam === 'true';
const showSidebar = params.get('sidebar') === 'true';
const tags = Array.from(
  { length: params.get('tags') === 'false' ? 0 : 18 },
  (_, index) => ({
    id: `table-${index + 1}`,
    label: 'Table',
    value: `analytics_table_${index + 1}`,
  }),
);

const WELCOME_SHOWCASE_CARDS = [
  {
    title: 'Code Review',
    description: 'Inspect diffs & catch edge cases',
    accent: '#60a5fa',
    bg: 'rgba(96, 165, 250, 0.14)',
    glyph: 'CR',
  },
  {
    title: 'Debug & Fix',
    description: 'Trace failing tests & stack logs',
    accent: '#f472b6',
    bg: 'rgba(244, 114, 182, 0.14)',
    glyph: 'DB',
  },
  {
    title: 'Refactor',
    description: 'Restructure modules safely',
    accent: '#a78bfa',
    bg: 'rgba(167, 139, 250, 0.14)',
    glyph: 'RF',
  },
  {
    title: 'Data & SQL',
    description: 'Query schemas & optimize jobs',
    accent: '#34d399',
    bg: 'rgba(52, 211, 153, 0.14)',
    glyph: 'SQ',
  },
  {
    title: 'Write Tests',
    description: 'Add unit & mobile E2E coverage',
    accent: '#fbbf24',
    bg: 'rgba(251, 191, 36, 0.14)',
    glyph: 'TS',
  },
  {
    title: 'Release Notes',
    description: 'Summarize PRs & changelog diff',
    accent: '#38bdf8',
    bg: 'rgba(56, 189, 248, 0.14)',
    glyph: 'RN',
  },
] as const;

const WELCOME_SHOWCASE_PROMPTS = [
  'Review uncommitted changes and flag mobile regressions',
  'Summarize merged commits into release notes',
] as const;

function renderShowcaseWelcomeHeader(): React.JSX.Element {
  return (
    <div
      data-e2e-mobile-welcome-header=""
      style={{
        width: '100%',
        textAlign: 'left',
        padding: '0 4px 10px',
      }}
    >
      <div
        style={{
          fontSize: '24px',
          fontWeight: 700,
          lineHeight: 1.25,
          letterSpacing: '-0.02em',
          color: 'var(--foreground, #fafafa)',
        }}
      >
        Hey! Ready to build?
      </div>
      <div
        style={{
          marginTop: '4px',
          fontSize: '13px',
          lineHeight: 1.45,
          color: 'var(--muted-foreground, #9ca3af)',
        }}
      >
        Pick a workflow card or tap the composer button to ask anything.
      </div>
    </div>
  );
}

function renderShowcaseWelcomeFooter(): React.JSX.Element {
  return (
    <div
      data-e2e-mobile-welcome-footer=""
      style={{
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        textAlign: 'left',
      }}
    >
      <div
        style={{
          padding: '12px 14px',
          borderRadius: '14px',
          border: '1px solid rgba(124, 110, 255, 0.35)',
          background:
            'linear-gradient(135deg, rgba(124, 110, 255, 0.14), rgba(56, 189, 248, 0.06))',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            marginBottom: '4px',
          }}
        >
          <span
            style={{
              fontSize: '10px',
              fontWeight: 700,
              letterSpacing: '0.04em',
              padding: '2px 6px',
              borderRadius: '999px',
              background: 'rgba(124, 110, 255, 0.25)',
              color: '#c4b5fd',
            }}
          >
            NEW
          </span>
          <span
            style={{
              fontSize: '12px',
              fontWeight: 600,
              color: '#c4b5fd',
            }}
          >
            Recommended for this workspace
          </span>
        </div>
        <div
          style={{
            fontSize: '14px',
            fontWeight: 600,
            lineHeight: 1.35,
            color: 'var(--foreground, #fafafa)',
          }}
        >
          Continue from recent workspace changes
        </div>
        <div
          style={{
            marginTop: '3px',
            fontSize: '12px',
            lineHeight: 1.4,
            color: 'var(--muted-foreground, #9ca3af)',
          }}
        >
          3 modified files · Inspect diff, verify mobile layout &amp; draft PR
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          gap: '8px',
        }}
      >
        {WELCOME_SHOWCASE_CARDS.map((card) => (
          <div
            key={card.title}
            style={{
              padding: '11px 12px',
              borderRadius: '14px',
              border: '1px solid rgba(255, 255, 255, 0.09)',
              background: 'rgba(255, 255, 255, 0.035)',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            }}
          >
            <div
              style={{
                width: '26px',
                height: '26px',
                borderRadius: '8px',
                background: card.bg,
                color: card.accent,
                fontSize: '11px',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {card.glyph}
            </div>
            <div
              style={{
                fontSize: '13px',
                fontWeight: 600,
                lineHeight: 1.25,
                color: 'var(--foreground, #fafafa)',
              }}
            >
              {card.title}
            </div>
            <div
              style={{
                fontSize: '11.5px',
                lineHeight: 1.35,
                color: 'var(--muted-foreground, #9ca3af)',
              }}
            >
              {card.description}
            </div>
          </div>
        ))}
      </div>

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
          marginTop: '2px',
        }}
      >
        <div
          style={{
            fontSize: '11px',
            fontWeight: 600,
            letterSpacing: '0.03em',
            textTransform: 'uppercase',
            color: 'var(--muted-foreground, #9ca3af)',
            paddingLeft: '2px',
          }}
        >
          Suggested prompts
        </div>
        {WELCOME_SHOWCASE_PROMPTS.map((prompt) => (
          <div
            key={prompt}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              padding: '9px 12px',
              borderRadius: '11px',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              background: 'rgba(255, 255, 255, 0.025)',
              fontSize: '12.5px',
              lineHeight: 1.35,
              color: 'var(--foreground, #e5e7eb)',
            }}
          >
            <span>{prompt}</span>
            <span
              aria-hidden="true"
              style={{
                color: 'var(--muted-foreground, #6b7280)',
                flexShrink: 0,
              }}
            >
              ›
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

const sessionProps = emptyChat
  ? {}
  : emptyMobileWelcome
    ? {
        mobileWelcomeFooterMiddle: true,
        renderWelcomeHeader: () =>
          welcomeShowcase ? (
            renderShowcaseWelcomeHeader()
          ) : (
            <div data-e2e-mobile-welcome-header>Welcome header</div>
          ),
        ...(includeWelcomeFooter
          ? {
              renderWelcomeFooter: () =>
                welcomeShowcase ? (
                  renderShowcaseWelcomeFooter()
                ) : (
                  <div data-e2e-mobile-welcome-footer>Welcome footer</div>
                ),
            }
          : {}),
        ...(includeCustomFooter
          ? {
              renderFooter: () => (
                <div data-e2e-custom-footer>Custom footer</div>
              ),
              bottomStatusItems: [
                { id: 'composer-layout-status', label: 'Bottom status item' },
              ],
            }
          : {}),
      }
    : { sessionId };

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <WebShellWithProviders
      baseUrl={window.location.origin}
      sidebar={showSidebar}
      composerVariant={composerVariant}
      defaultMobileComposerCollapsed={defaultMobileComposerCollapsed}
      theme={
        params.get('theme') === 'light'
          ? 'light'
          : params.get('theme') === 'dark'
            ? 'dark'
            : undefined
      }
      composerInput={{ tags, tagPlacement: 'top' }}
      composerInputVersion={1}
      renderComposerTagTooltip={({ tag }) => `Details for ${tag.value}`}
      {...sessionProps}
    />
  </React.StrictMode>,
);
