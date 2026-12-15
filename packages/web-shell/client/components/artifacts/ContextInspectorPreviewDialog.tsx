/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonContextPreviewAutoMemoryPayload,
  DaemonContextPreviewEvidenceSource,
  DaemonContextPreviewMemoryEntrySummary,
  DaemonContextPreviewMemoryScope,
  DaemonContextPreviewSkillPayload,
  DaemonContextPreviewToolPayload,
  DaemonContextPreviewUnavailableReason,
  DaemonSessionContextPreviewRequest,
  DaemonSessionContextPreviewStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import { formatContextTokens as formatTokens } from '../../utils/formatTokenCount';
import type {
  ContextInspectorReader,
  ContextInspectorTarget,
} from './contextInspectorTypes';
import styles from './ContextInspectorPreviewDialog.module.css';

interface ContextInspectorPreviewDialogProps {
  sessionId: string | undefined;
  target: ContextInspectorTarget;
  reader: ContextInspectorReader;
  onClose: () => void;
}

type SkillTab = 'loaded' | 'description' | 'currentSource';

function targetToRequest(
  target: ContextInspectorTarget,
): DaemonSessionContextPreviewRequest {
  switch (target.kind) {
    case 'skill':
      return { kind: 'skill', name: target.name };
    case 'builtin_tool':
      return { kind: 'builtin_tool', name: target.name };
    case 'mcp_tool':
      return { kind: 'mcp_tool', name: target.name };
    case 'auto_memory':
      return { kind: 'auto_memory' };
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

function targetTitle(
  target: ContextInspectorTarget,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (target.kind) {
    case 'skill':
    case 'builtin_tool':
    case 'mcp_tool':
      return target.label ?? target.name;
    case 'auto_memory':
      return t('contextInspector.memory.title');
    default: {
      const _exhaustive: never = target;
      return String(_exhaustive);
    }
  }
}

function evidenceToneClass(
  evidence: DaemonContextPreviewEvidenceSource,
): string {
  switch (evidence) {
    case 'loaded_snapshot':
    case 'declared_schema':
    case 'injected_catalog':
      return styles.badgeAuthoritative;
    case 'unavailable':
      return styles.badgeUnavailable;
    default:
      return styles.badgeSecondary;
  }
}

function formatCapturedClock(iso: string, language: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(language, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function CopyTextButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      return;
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  return (
    <Button type="button" variant="outline" size="xs" onClick={handleCopy}>
      {copied ? t('contextInspector.copied') : t('contextInspector.copy')}
    </Button>
  );
}

function EvidenceBadge({
  evidence,
}: {
  evidence: DaemonContextPreviewEvidenceSource;
}) {
  const { t } = useI18n();
  return (
    <span
      className={`${styles.badge} ${evidenceToneClass(evidence)}`}
      data-context-preview-evidence={evidence}
    >
      {t(`contextInspector.evidence.${evidence}`)}
    </span>
  );
}

function UnavailableBox({
  reason,
}: {
  reason: DaemonContextPreviewUnavailableReason;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.warningNotice} role="status">
      {t(`contextInspector.unavailable.${reason}`)}
    </div>
  );
}

function SkillPreviewView({
  payload,
}: {
  payload: DaemonContextPreviewSkillPayload;
}) {
  const { t } = useI18n();
  const defaultTab: SkillTab = payload.loadedBody ? 'loaded' : 'description';
  const [tab, setTab] = useState<SkillTab>(defaultTab);

  useEffect(() => {
    setTab(defaultTab);
  }, [payload.name, defaultTab]);

  const activeEvidence: DaemonContextPreviewEvidenceSource =
    tab === 'loaded'
      ? (payload.loadedBody?.evidence ?? 'unavailable')
      : tab === 'description'
        ? (payload.description?.evidence ?? 'description_only')
        : payload.currentSource.evidence;

  const hasDrift =
    payload.loadedBody?.differsFromCurrentSource === true ||
    (payload.currentSource.allowed &&
      payload.currentSource.differsFromLoaded === true);

  return (
    <div className={styles.container}>
      <div className={styles.metaRow}>
        <EvidenceBadge evidence={activeEvidence} />
        {payload.level && (
          <span className={`${styles.badge} ${styles.badgeSecondary}`}>
            {t('contextInspector.skill.level', {
              level: payload.extensionName
                ? `${payload.level}:${payload.extensionName}`
                : payload.level,
            })}
          </span>
        )}
        {payload.loadedBody?.bodyTokens !== undefined && (
          <span className={styles.metaNote}>
            {t('contextInspector.skill.bodyTokens', {
              tokens: formatTokens(payload.loadedBody.bodyTokens),
            })}
          </span>
        )}
      </div>

      {hasDrift && (
        <div className={styles.warningNotice} role="status">
          {t('contextInspector.skill.driftWarning')}
        </div>
      )}

      <div className={styles.tabs} role="tablist">
        {payload.loadedBody && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'loaded'}
            className={styles.tabButton}
            onClick={() => setTab('loaded')}
          >
            {t('contextInspector.skill.tabLoaded')}
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'description'}
          className={styles.tabButton}
          onClick={() => setTab('description')}
        >
          {t('contextInspector.skill.tabDescription')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'currentSource'}
          className={styles.tabButton}
          onClick={() => setTab('currentSource')}
        >
          {t('contextInspector.skill.tabCurrentSource')}
        </button>
      </div>

      {tab === 'loaded' && payload.loadedBody && (
        <>
          <div className={styles.notice}>
            {t('contextInspector.skill.loadedNote')}
          </div>
          {payload.loadedBody.redacted &&
          payload.loadedBody.unavailableReason ? (
            <UnavailableBox reason={payload.loadedBody.unavailableReason} />
          ) : (
            <>
              <div className={styles.sectionHeader}>
                <span className={styles.sectionTitle}>
                  {t('contextInspector.skill.tabLoaded')}
                </span>
                {payload.loadedBody.content && (
                  <CopyTextButton text={payload.loadedBody.content} />
                )}
              </div>
              {payload.loadedBody.truncated && (
                <div className={styles.warningNotice}>
                  {t('contextInspector.truncatedNotice')}
                </div>
              )}
              <pre className={styles.codeBlock}>
                {payload.loadedBody.content ?? ''}
              </pre>
            </>
          )}
        </>
      )}

      {tab === 'description' && (
        <>
          <div className={styles.notice}>
            {t('contextInspector.skill.descriptionNote')}
          </div>
          {payload.description?.text ? (
            <p className={styles.descriptionText}>{payload.description.text}</p>
          ) : (
            <div className={styles.metaNote}>
              {t('contextInspector.skill.noDescription')}
            </div>
          )}
          {payload.description?.whenToUse && (
            <>
              <div className={styles.sectionTitle}>
                {t('contextInspector.skill.whenToUse')}
              </div>
              <p className={styles.descriptionText}>
                {payload.description.whenToUse}
              </p>
            </>
          )}
        </>
      )}

      {tab === 'currentSource' && (
        <>
          <div className={styles.notice}>
            {payload.loaded
              ? t('contextInspector.skill.currentSourceNote')
              : t('contextInspector.skill.currentSourceUnloadedNote')}
          </div>
          {!payload.currentSource.allowed ? (
            <UnavailableBox reason={payload.currentSource.reason} />
          ) : (
            <>
              <div className={styles.sectionHeader}>
                <span className={styles.pathLabel}>
                  {payload.currentSource.displayPath}
                </span>
                <CopyTextButton text={payload.currentSource.content} />
              </div>
              {payload.currentSource.truncated && (
                <div className={styles.warningNotice}>
                  {t('contextInspector.truncatedNotice')}
                </div>
              )}
              <pre className={styles.codeBlock}>
                {payload.currentSource.content}
              </pre>
            </>
          )}
        </>
      )}
    </div>
  );
}

function ToolPreviewView({
  payload,
}: {
  payload: DaemonContextPreviewToolPayload;
}) {
  const { t } = useI18n();
  const formattedSchema = useMemo(
    () =>
      payload.rawSchema ? JSON.stringify(payload.rawSchema, null, 2) : null,
    [payload.rawSchema],
  );

  return (
    <div className={styles.container}>
      <div className={styles.metaRow}>
        <EvidenceBadge evidence={payload.evidence} />
        {payload.serverName && (
          <span className={`${styles.badge} ${styles.badgeSecondary}`}>
            {t('contextInspector.tool.server', { server: payload.serverName })}
          </span>
        )}
        <span className={`${styles.metaNote} ${styles.mono}`}>
          {payload.name}
        </span>
      </div>

      {!payload.declaredToModel && (
        <div className={styles.notice}>
          {t('contextInspector.tool.deferredNote')}
        </div>
      )}

      <div className={styles.sectionTitle}>
        {t('contextInspector.tool.description')}
      </div>
      {payload.description ? (
        <p className={styles.descriptionText}>{payload.description}</p>
      ) : (
        <div className={styles.metaNote}>
          {t('contextInspector.tool.noDescription')}
        </div>
      )}

      <div className={styles.sectionTitle}>
        {t('contextInspector.tool.parameters')} ({payload.parameters.length})
      </div>
      {payload.parameters.length === 0 ? (
        <div className={styles.metaNote}>
          {t('contextInspector.tool.noParameters')}
        </div>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.paramTable}>
            <thead>
              <tr>
                <th>{t('contextInspector.tool.paramName')}</th>
                <th>{t('contextInspector.tool.paramType')}</th>
                <th>{t('contextInspector.tool.description')}</th>
              </tr>
            </thead>
            <tbody>
              {payload.parameters.map((param) => (
                <tr key={param.name}>
                  <td className={styles.paramNameCell}>
                    <div className={styles.mono}>{param.name}</div>
                    <span
                      className={`${styles.badge} ${
                        param.required
                          ? styles.badgeAuthoritative
                          : styles.badgeReadOnly
                      }`}
                    >
                      {param.required
                        ? t('contextInspector.tool.paramRequired')
                        : t('contextInspector.tool.paramOptional')}
                    </span>
                  </td>
                  <td className={`${styles.mono} ${styles.paramTypeCell}`}>
                    {param.type}
                  </td>
                  <td>
                    {param.description && <div>{param.description}</div>}
                    {param.enumValues && param.enumValues.length > 0 && (
                      <div className={styles.paramDetailMeta}>
                        {t('contextInspector.tool.paramEnum', {
                          values: param.enumValues.join(', '),
                        })}
                      </div>
                    )}
                    {param.defaultValue !== undefined && (
                      <div className={styles.paramDetailMeta}>
                        {t('contextInspector.tool.paramDefault', {
                          value: param.defaultValue,
                        })}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(formattedSchema || payload.rawSchemaTruncated) && (
        <details className={styles.schemaDetails}>
          <summary className={styles.schemaSummary}>
            <span>{t('contextInspector.tool.rawSchema')}</span>
          </summary>
          <div className={styles.schemaContent}>
            {payload.rawSchemaTruncated ? (
              <div className={styles.warningNotice}>
                {t('contextInspector.tool.rawSchemaTruncated')}
              </div>
            ) : formattedSchema ? (
              <>
                <div className={styles.sectionHeader}>
                  <span className={styles.metaNote}>JSON Schema</span>
                  <CopyTextButton text={formattedSchema} />
                </div>
                <pre className={styles.codeBlock}>{formattedSchema}</pre>
              </>
            ) : null}
          </div>
        </details>
      )}
    </div>
  );
}

function AutoMemoryPreviewView({
  payload,
  onSelectEntry,
  onClearSelectedEntry,
  loadingEntry,
  entryError,
}: {
  payload: DaemonContextPreviewAutoMemoryPayload;
  onSelectEntry: (
    scope: DaemonContextPreviewMemoryScope,
    entryId: string,
  ) => void;
  onClearSelectedEntry: () => void;
  loadingEntry: boolean;
  entryError: string | null;
}) {
  const { t } = useI18n();

  const groupedEntries = useMemo(() => {
    const order: DaemonContextPreviewMemoryScope[] = [
      'project',
      'user',
      'team',
    ];
    const byScope = new Map<
      DaemonContextPreviewMemoryScope,
      DaemonContextPreviewMemoryEntrySummary[]
    >();
    for (const entry of payload.entries) {
      const list = byScope.get(entry.scope) ?? [];
      list.push(entry);
      byScope.set(entry.scope, list);
    }
    return order
      .map((scope) => ({ scope, items: byScope.get(scope) ?? [] }))
      .filter((group) => group.items.length > 0);
  }, [payload.entries]);

  if (payload.selectedEntry) {
    const selected = payload.selectedEntry;
    return (
      <div className={styles.container}>
        <div className={styles.memoryBackBar}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onClearSelectedEntry}
          >
            {t('contextInspector.memory.backToList')}
          </Button>
          <div className={styles.metaRow}>
            <EvidenceBadge evidence={selected.evidence} />
            <span className={`${styles.badge} ${styles.badgeSecondary}`}>
              {t(`contextInspector.memory.scope.${selected.scope}`)}
            </span>
          </div>
        </div>

        <div className={styles.sectionHeader}>
          <span className={styles.sectionTitle}>{selected.title}</span>
          {selected.content && <CopyTextButton text={selected.content} />}
        </div>
        <div className={styles.pathLabel}>{selected.entryId}</div>

        {selected.evidence === 'unavailable' && selected.unavailableReason ? (
          <UnavailableBox reason={selected.unavailableReason} />
        ) : (
          <>
            {selected.truncated && (
              <div className={styles.warningNotice}>
                {t('contextInspector.truncatedNotice')}
              </div>
            )}
            <pre className={styles.codeBlock}>{selected.content ?? ''}</pre>
          </>
        )}
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <div className={styles.metaRow}>
        <EvidenceBadge evidence={payload.catalogEvidence} />
        <span className={`${styles.badge} ${styles.badgeSecondary}`}>
          {t('contextInspector.memory.recallMode', {
            mode: payload.recallMode,
          })}
        </span>
      </div>

      <div className={styles.notice}>
        {t('contextInspector.memory.protectedOmitted')}
      </div>

      {payload.redactedCount > 0 && (
        <div className={styles.warningNotice} role="status">
          {t('contextInspector.memory.redactedCount', {
            count: payload.redactedCount,
          })}
        </div>
      )}

      {entryError && (
        <div className={styles.errorBox} role="alert">
          <span>{entryError}</span>
        </div>
      )}

      {loadingEntry && (
        <div className={styles.loading}>{t('contextInspector.loading')}</div>
      )}

      {groupedEntries.length === 0 ? (
        <div className={styles.metaNote}>
          {t('contextInspector.memory.empty')}
        </div>
      ) : (
        groupedEntries.map(({ scope, items }) => (
          <div key={scope} className={styles.memoryScopeGroup}>
            <div className={styles.sectionTitle}>
              {t(`contextInspector.memory.scope.${scope}`)} ({items.length})
            </div>
            <div className={styles.memoryEntryList}>
              {items.map((entry) => (
                <button
                  key={`${entry.scope}:${entry.entryId}`}
                  type="button"
                  className={styles.memoryEntryButton}
                  disabled={loadingEntry}
                  onClick={() => onSelectEntry(entry.scope, entry.entryId)}
                >
                  <div className={styles.memoryEntryHeader}>
                    <span className={styles.memoryEntryTitle}>
                      {entry.title}
                    </span>
                    <span className={`${styles.badge} ${styles.badgeReadOnly}`}>
                      {entry.inInjectedCatalog
                        ? t('contextInspector.memory.inCatalog')
                        : t('contextInspector.memory.onDiskOnly')}
                    </span>
                  </div>
                  {entry.description && (
                    <div className={styles.memoryEntryDesc}>
                      {entry.description}
                    </div>
                  )}
                  <div className={styles.pathLabel}>{entry.entryId}</div>
                </button>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
}

/**
 * Unified read-only Context Inspector preview dialog.
 *
 * Fetches preview data strictly on demand for the active `target` and aborts
 * in-flight requests whenever `sessionId` or `target` changes.
 */
export function ContextInspectorPreviewDialog({
  sessionId,
  target,
  reader,
  onClose,
}: ContextInspectorPreviewDialogProps) {
  const { t, language } = useI18n();
  const [status, setStatus] =
    useState<DaemonSessionContextPreviewStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingEntry, setLoadingEntry] = useState(false);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const entryAbortRef = useRef<AbortController | null>(null);
  const readerRef = useRef(reader);
  readerRef.current = reader;
  const loadErrorTextRef = useRef(t('contextInspector.loadError'));
  loadErrorTextRef.current = t('contextInspector.loadError');

  const requestKey = JSON.stringify(targetToRequest(target));

  useEffect(() => {
    const controller = new AbortController();
    entryAbortRef.current?.abort();
    entryAbortRef.current = null;
    setStatus(null);
    setError(null);
    setEntryError(null);
    setLoading(true);
    setLoadingEntry(false);

    const request = JSON.parse(
      requestKey,
    ) as DaemonSessionContextPreviewRequest;
    void readerRef.current
      .readPreview(request, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (
          result.sessionId !== sessionId ||
          result.preview.kind !== request.kind ||
          ('name' in request &&
            (!('name' in result.preview) ||
              result.preview.name !== request.name))
        ) {
          throw new Error('Preview mismatch');
        }
        setStatus(result);
        setLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setError(loadErrorTextRef.current);
        setLoading(false);
      });

    return () => {
      controller.abort();
      entryAbortRef.current?.abort();
    };
  }, [sessionId, requestKey, reloadNonce]);

  const handleSelectMemoryEntry = useCallback(
    (scope: DaemonContextPreviewMemoryScope, entryId: string) => {
      entryAbortRef.current?.abort();
      const controller = new AbortController();
      entryAbortRef.current = controller;
      setLoadingEntry(true);
      setEntryError(null);
      void readerRef.current
        .readPreview(
          { kind: 'auto_memory', scope, entry: entryId },
          { signal: controller.signal },
        )
        .then((result) => {
          if (controller.signal.aborted) return;
          if (
            result.sessionId !== sessionId ||
            result.preview.kind !== 'auto_memory' ||
            result.preview.selectedEntry?.scope !== scope ||
            result.preview.selectedEntry.entryId !== entryId
          ) {
            throw new Error('Preview mismatch');
          }
          setStatus(result);
          setLoadingEntry(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setEntryError(loadErrorTextRef.current);
          setLoadingEntry(false);
        });
    },
    [sessionId],
  );

  const handleClearSelectedEntry = useCallback(() => {
    setStatus((current) => {
      if (!current || current.preview.kind !== 'auto_memory') return current;
      const { selectedEntry: _dropped, ...rest } = current.preview;
      return { ...current, preview: rest };
    });
    setEntryError(null);
  }, []);

  const subtitle = status
    ? `${t('contextInspector.readOnlyBadge')} · ${t(
        'contextInspector.capturedAt',
        { time: formatCapturedClock(status.capturedAt, language) },
      )}`
    : t('contextInspector.readOnlyBadge');

  return (
    <DialogShell
      title={targetTitle(target, t)}
      subtitle={subtitle}
      size="lg"
      allowFullscreen
      aria-busy={loading || loadingEntry}
      onClose={onClose}
    >
      {loading ? (
        <div className={styles.loading}>{t('contextInspector.loading')}</div>
      ) : error ? (
        <div className={styles.errorBox} role="alert">
          <span>{error}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            {t('contextInspector.retry')}
          </Button>
        </div>
      ) : status?.preview.kind === 'skill' ? (
        <SkillPreviewView payload={status.preview} />
      ) : status?.preview.kind === 'builtin_tool' ||
        status?.preview.kind === 'mcp_tool' ? (
        <ToolPreviewView payload={status.preview} />
      ) : status?.preview.kind === 'auto_memory' ? (
        <AutoMemoryPreviewView
          payload={status.preview}
          onSelectEntry={handleSelectMemoryEntry}
          onClearSelectedEntry={handleClearSelectedEntry}
          loadingEntry={loadingEntry}
          entryError={entryError}
        />
      ) : null}
    </DialogShell>
  );
}
