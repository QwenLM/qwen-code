import { useMemo, useRef, useState } from 'react';
import { ContextUsagePanel } from '../artifacts/ContextUsagePanel';
import type { ContextUsageSource } from '../artifacts/contextUsageView';
import type { ManagedContextCompressionControls } from './use-managed-context-compression';
import type {
  ManagedDiagnosticContextUsage,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { ManagedCoverageReasons } from './ManagedCoverageReasons';
import { managedDiagnosticContextToUsageView } from './managed-context-usage';
import { useManagedDiagnosticsText } from './managed-diagnostics-messages';

/**
 * Managed container for the shared context usage panel. The caller gates
 * mounting on the diagnostics capability; reads stay on the tenant-scoped
 * diagnostics route (clientId), and no memory-file opening is offered.
 */
export function ManagedContextUsagePanel({
  provider,
  sessionId,
  clientId,
  compression,
  revision,
  active = true,
}: {
  provider: ManagedDiagnosticsProvider;
  sessionId: string;
  clientId: string;
  compression?: ManagedContextCompressionControls & { sessionId?: string };
  /** Workspace context revision; a change re-reads the snapshot. */
  revision?: string;
  /** False while the keep-alive tab is hidden behind another tab; defers revision reads. */
  active?: boolean;
}) {
  const t = useManagedDiagnosticsText();
  const effectiveRevisionRef = useRef(revision);
  if (active) effectiveRevisionRef.current = revision;
  const effectiveRevision = effectiveRevisionRef.current;
  const [raw, setRaw] = useState<{
    sessionId: string;
    value: ManagedDiagnosticContextUsage;
  } | null>(null);
  const source = useMemo<ContextUsageSource>(
    () => ({
      async read({ signal }) {
        const value = await provider.getContextUsage(sessionId, {
          clientId,
          signal,
        });
        if (signal?.aborted) return null;
        if (value.sessionId !== sessionId || value.schemaVersion !== 1) {
          throw new Error('Managed context usage identity mismatch');
        }
        setRaw({ sessionId, value });
        return managedDiagnosticContextToUsageView(value);
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- an effectiveRevision change must re-read even though the closure does not use it
    [provider, sessionId, clientId, effectiveRevision],
  );
  const controls = useMemo(() => {
    if (!compression) return undefined;
    // Stamp ownership only for unowned controls; a foreign sessionId must
    // reach the panel's guard so compression authority is never borrowed.
    return compression.sessionId === undefined ||
      compression.sessionId === sessionId
      ? { ...compression, sessionId }
      : compression;
  }, [compression, sessionId]);
  const snapshot = raw?.sessionId === sessionId ? raw.value : undefined;
  const context = snapshot?.context;
  const coverageReasons = snapshot
    ? snapshot.coverageReasons.filter(
        (reason) =>
          !(
            reason === 'attribution_incomplete' &&
            context?.attributionComplete === false
          ) && !(reason === 'details_truncated' && context?.detailsTruncated),
      )
    : [];
  const notices = snapshot ? (
    <div className="space-y-1 text-sm text-muted-foreground">
      {snapshot.availability === 'partial' && (
        <p role="status">{t('partial')}</p>
      )}
      {coverageReasons.length > 0 && (
        <ManagedCoverageReasons reasons={coverageReasons} />
      )}
      {snapshot.availability === 'not_recorded' && (
        <p role="status">{t('not_recorded')}</p>
      )}
      {snapshot.availability === 'unsupported' && <p>{t('unsupported')}</p>}
      {snapshot.stale && <p role="status">{t('stale')}</p>}
      {context && (
        <p>
          {t('estimated')}
          {context.observedAt > 0 && (
            <>
              {' '}
              {t('observedAt')}: {new Date(context.observedAt).toLocaleString()}
            </>
          )}
        </p>
      )}
      {context?.attributionComplete === false && (
        <p>{t('attributionIncomplete')}</p>
      )}
      {context?.detailsTruncated && <p>{t('detailsTruncated')}</p>}
    </div>
  ) : undefined;
  return (
    <ContextUsagePanel
      sessionId={sessionId}
      source={source}
      controls={controls}
      notices={notices}
    />
  );
}
