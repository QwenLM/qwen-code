import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../../styles/globals.css';
import { I18nProvider } from '../../i18n';
import { ThemeProvider, WebShellThemeId } from '../../themeContext';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedUsageTab } from '../../components/managed/ManagedUsageTab';
import { ManagedRightPanel } from '../../components/managed/ManagedRightPanel';
import type {
  ManagedAgentProvider,
  ManagedDiagnosticStats,
  ManagedDiagnosticsProvider,
} from '../../components/managed/managed-agent-provider';

const params = new URLSearchParams(window.location.search);
const view = params.get('view') ?? 'rich';
const language = params.get('language') === 'zh-CN' ? 'zh-CN' : 'en';

const AT = 1_700_000_000_000;
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const KEY_O = 'c'.repeat(64);

type Bucket = NonNullable<ManagedDiagnosticStats['statistics']>['totals'];

function bucket(overrides: {
  requests?: Partial<Bucket['requests']>;
  tokens?: Partial<Bucket['tokens']>;
  usageKnown?: Partial<Bucket['usageKnown']>;
  latencyMs?: number;
  timing?: Partial<Bucket['timing']>;
  failures?: Partial<Bucket['failures']>;
}): Bucket {
  return {
    requests: {
      total: 1,
      success: 1,
      error: 0,
      cancelled: 0,
      interrupted: 0,
      ...overrides.requests,
    },
    tokens: {
      prompt: 1_000,
      candidates: 100,
      total: 1_100,
      cached: 200,
      thoughts: 10,
      ...overrides.tokens,
    },
    usageKnown: {
      prompt: 1,
      candidates: 1,
      total: 1,
      cached: 1,
      thoughts: 1,
      ...overrides.usageKnown,
    },
    latencyMs: overrides.latencyMs ?? 1_000,
    timing: {
      ttftCount: 1,
      totalTtftMs: 200,
      generationCount: 1,
      totalGenerationMs: 800,
      throughputOutputTokens: 100,
      ...overrides.timing,
    },
    failures: {
      http: 0,
      transport: 0,
      timeout: 0,
      other: 0,
      ...overrides.failures,
    },
    backoffRetries: 0,
  };
}

const bucketA = bucket({
  requests: { total: 6, success: 5, error: 1 },
  tokens: {
    prompt: 180_000,
    candidates: 12_000,
    total: 192_000,
    cached: 96_000,
    thoughts: 1_500,
  },
  usageKnown: { prompt: 6, candidates: 6, total: 6, cached: 6, thoughts: 5 },
  latencyMs: 9_000,
  timing: {
    ttftCount: 5,
    totalTtftMs: 1_500,
    generationCount: 5,
    totalGenerationMs: 6_000,
    throughputOutputTokens: 11_000,
  },
  failures: { http: 1 },
});
const bucketB = bucket({
  requests: { total: 2, success: 2 },
  tokens: {
    prompt: 40_000,
    candidates: 3_000,
    total: 43_000,
    cached: 0,
    thoughts: 300,
  },
  usageKnown: { prompt: 2, candidates: 2, total: 2, cached: 0, thoughts: 2 },
  latencyMs: 2_400,
  timing: {
    ttftCount: 2,
    totalTtftMs: 600,
    generationCount: 2,
    totalGenerationMs: 1_600,
    throughputOutputTokens: 2_800,
  },
});
const bucketO = bucket({
  tokens: {
    prompt: 5_000,
    candidates: 400,
    total: 5_400,
    cached: 1_000,
    thoughts: 0,
  },
  latencyMs: 700,
  timing: {
    ttftCount: 1,
    totalTtftMs: 200,
    generationCount: 1,
    totalGenerationMs: 400,
    throughputOutputTokens: 380,
  },
});
const totals = bucket({
  requests: { total: 9, success: 8, error: 1 },
  tokens: {
    prompt: 225_000,
    candidates: 15_400,
    total: 240_400,
    cached: 97_000,
    thoughts: 1_800,
  },
  usageKnown: { prompt: 9, candidates: 9, total: 9, cached: 7, thoughts: 8 },
  latencyMs: 12_100,
  timing: {
    ttftCount: 8,
    totalTtftMs: 2_300,
    generationCount: 8,
    totalGenerationMs: 8_000,
    throughputOutputTokens: 14_180,
  },
  failures: { http: 1 },
});

function call(
  executionId: string,
  modelKey: string,
  at: number,
  overrides: Partial<ManagedRecentCall> = {},
): ManagedRecentCall {
  return {
    executionId,
    source: 'main',
    modelKey,
    at,
    outcome: 'success',
    durationMs: 2_000,
    ttftMs: 300,
    generationMs: 1_600,
    outputTokens: 2_000,
    failureKind: null,
    statusCode: null,
    backoffRetryOrdinal: 0,
    ...overrides,
  };
}

type ManagedRecentCall = NonNullable<
  ManagedDiagnosticStats['statistics']
>['recent'][number];

const recent: ManagedRecentCall[] = [
  call('r1', KEY_A, AT - 50_000),
  call('r2', KEY_A, AT - 40_000, {
    ttftMs: 280,
    generationMs: 1_500,
    outputTokens: 2_200,
  }),
  call('r3', KEY_A, AT - 30_000, {
    durationMs: 2_100,
    ttftMs: 320,
    generationMs: 1_700,
    outputTokens: 2_100,
  }),
  call('r4', KEY_B, AT - 20_000, {
    ttftMs: 250,
    generationMs: 1_400,
    outputTokens: 1_400,
  }),
  call('r5', KEY_O, AT - 10_000, {
    durationMs: 700,
    ttftMs: 200,
    generationMs: 400,
    outputTokens: 380,
  }),
  call('r6', KEY_A, AT - 5_000, {
    outcome: 'error',
    ttftMs: null,
    generationMs: null,
    outputTokens: null,
    failureKind: 'http',
    statusCode: 429,
  }),
  call('r7', KEY_A, AT - 4_000, { source: 'hook', outputTokens: 50 }),
];

function envelope(
  sessionId: string,
  statistics: ManagedDiagnosticStats['statistics'],
  availability: ManagedDiagnosticStats['availability'] = 'available',
): ManagedDiagnosticStats {
  return {
    schemaVersion: 1,
    sessionId,
    readRevision: '1',
    availability,
    coverageReasons: [],
    sourceSequence: '1',
    statistics,
  };
}

const richStatistics: NonNullable<ManagedDiagnosticStats['statistics']> = {
  version: 1,
  snapshotRevision: 1,
  observedAt: AT,
  coverage: { gaps: [] },
  totals,
  sources: {
    main: totals,
    hook: bucket({}),
    compression: bucket({ requests: { total: 0, success: 0 } }),
  },
  models: [
    {
      key: KEY_A,
      name: 'qwen3-coder-plus',
      nameTruncated: false,
      metrics: bucketA,
    },
    { key: KEY_B, name: 'qwen-max', nameTruncated: false, metrics: bucketB },
  ],
  overflow: bucketO,
  recent,
  modelBreakdownOmitted: false,
  samplesTruncated: false,
};

const sparseStatistics: NonNullable<ManagedDiagnosticStats['statistics']> = {
  ...richStatistics,
  totals: bucket({
    requests: { total: 3, success: 3 },
    tokens: {
      prompt: 60_000,
      candidates: 4_000,
      total: 64_000,
      cached: 0,
      thoughts: 400,
    },
    usageKnown: { prompt: 3, candidates: 3, total: 3, cached: 0, thoughts: 3 },
    latencyMs: 4_500,
    timing: {
      ttftCount: 3,
      totalTtftMs: 900,
      generationCount: 3,
      totalGenerationMs: 3_300,
      throughputOutputTokens: 3_600,
    },
  }),
  models: [],
  overflow: bucket({ requests: { total: 0, success: 0 } }),
  recent: [],
  modelBreakdownOmitted: true,
};

// Two requests, both reported prompt tokens, only one reported cache: the
// bucket's cached sum covers half its input, so no exact rate exists.
const partialStatistics: NonNullable<ManagedDiagnosticStats['statistics']> = {
  ...sparseStatistics,
  totals: bucket({
    requests: { total: 2, success: 2 },
    tokens: {
      prompt: 200_000,
      candidates: 12_000,
      total: 212_000,
      cached: 40_000,
      thoughts: 600,
    },
    usageKnown: { prompt: 2, candidates: 2, total: 2, cached: 1, thoughts: 2 },
    latencyMs: 3_000,
    timing: {
      ttftCount: 2,
      totalTtftMs: 600,
      generationCount: 2,
      totalGenerationMs: 2_400,
      throughputOutputTokens: 12_000,
    },
  }),
};

const sessionId = view === 'foreign' ? 'other-session' : 's-managed';

let errorCalls = 0;
const diagnostics: ManagedDiagnosticsProvider = {
  async getStatistics(id, options) {
    (window as unknown as { __s4Calls: unknown[] }).__s4Calls ??= [];
    (window as unknown as { __s4Calls: unknown[] }).__s4Calls.push({
      clientId: options.clientId,
      sessionId: id,
      at: Date.now(),
    });
    if (view === 'error') {
      errorCalls += 1;
      if (errorCalls === 1) throw new Error('Statistics query failed (500)');
      return envelope(id, richStatistics);
    }
    if (view === 'unavailable') return envelope(id, null, 'unsupported');
    if (view === 'sparse') return envelope(id, sparseStatistics);
    if (view === 'partial') return envelope(id, partialStatistics);
    return envelope(sessionId, richStatistics);
  },
  async getContextUsage() {
    throw new Error('not used in this fixture');
  },
  async getResources() {
    throw new Error('not used in this fixture');
  },
  async listAgentTrace() {
    throw new Error('not used in this fixture');
  },
};

const rootEl = document.getElementById('root')!;

const panelReader = {
  canDownload: false,
  async getResult() {
    throw new Error('not used in this fixture');
  },
  async listArtifacts() {
    return { data: [], hasMore: false, nextCursor: null };
  },
  async getArtifact() {
    throw new Error('not used in this fixture');
  },
  async readRange() {
    return new Uint8Array();
  },
  async downloadArtifact() {
    throw new Error('not used in this fixture');
  },
};

const content =
  view === 'panel' || view === 'panel-both' ? (
    <ManagedRightPanel
      reader={view === 'panel-both' ? panelReader : undefined}
      provider={
        {
          diagnostics,
          toolResults: view === 'panel-both' ? panelReader : undefined,
        } as ManagedAgentProvider
      }
      capabilities={{
        canSend: true,
        canCancel: false,
        diagnostics: true,
        artifacts: view === 'panel-both',
      }}
      running={false}
      sessionId="s-managed"
      clientId="client-a"
      onClose={() => undefined}
    />
  ) : (
    <ManagedUsageTab
      diagnostics={diagnostics}
      sessionId="s-managed"
      clientId="client-a"
    />
  );

// Portalled surfaces (drawer, add menu) must mount inside the token scope:
// the host carries the same attributes production sets on its portal root.
function Fixture() {
  const [portalHost, setPortalHost] = useState<HTMLDivElement | null>(null);
  return (
    <WebShellPortalRootContext.Provider value={portalHost ?? rootEl}>
      <div
        data-web-shell-root
        data-web-shell-shadcn
        className="dark"
        style={{ height: '100%', overflow: 'auto', padding: 16 }}
      >
        {content}
        <div
          ref={setPortalHost}
          data-web-shell-portal-root
          data-web-shell-shadcn
          className="dark"
        />
      </div>
    </WebShellPortalRootContext.Provider>
  );
}

createRoot(rootEl).render(
  <ThemeProvider value={WebShellThemeId.Dark}>
    <I18nProvider language={language}>
      <Fixture />
    </I18nProvider>
  </ThemeProvider>,
);
