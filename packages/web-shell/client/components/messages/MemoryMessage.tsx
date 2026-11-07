import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useConnection,
  useMemory,
  type DaemonContextFileScope,
  type DaemonWorkspaceMemoryFile,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { AutoMemoryPanel } from './AutoMemoryPanel';
import styles from './MemoryMessage.module.css';

type MemoryMode = 'view' | 'edit';
type MemoryScope = 'global' | 'workspace';
type MemoryTab = MemoryScope | 'auto';

interface MemoryMessageProps {
  workspaceCwd?: string;
  addSignal?: number;
  addScope?: DaemonContextFileScope;
  onMessage?: (message: string, type?: 'status' | 'error') => void;
}

interface MemoryEntry {
  scope: MemoryScope;
  title: string;
  description: string;
  fallbackPath: string;
  file?: DaemonWorkspaceMemoryFile;
}

function fileForScope(
  files: readonly DaemonWorkspaceMemoryFile[],
  scope: MemoryScope,
): DaemonWorkspaceMemoryFile | undefined {
  return files.find((file) => file.scope === scope);
}

function entryKey(entry: MemoryEntry): string {
  return `${entry.scope}\0${entry.file?.path ?? ''}`;
}

function scopeLabel(
  scope: MemoryScope,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return scope === 'global' ? t('memory.global') : t('memory.project');
}

export function MemoryMessage({
  workspaceCwd,
  addSignal = 0,
  addScope = 'workspace',
  onMessage,
}: MemoryMessageProps) {
  const { t } = useI18n();
  const connection = useConnection();
  // Daemons that predate the auto-memory routes must not get the tab:
  // the routes 404, so the tag gates the affordance.
  const autoMemoryAvailable =
    connection.capabilities?.features?.includes('workspace_auto_memory') ??
    false;
  const {
    files,
    status,
    loading,
    error,
    readMemoryFile,
    reload,
    reloadWithOutcome,
    writeMemory,
  } = useMemory({
    autoLoad: true,
    workspaceCwd,
  });
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const loadSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const [selectedTab, setSelectedTab] = useState<MemoryTab>('workspace');
  const [mode, setMode] = useState<MemoryMode>('view');
  const [content, setContent] = useState('');
  const [draft, setDraft] = useState('');
  const [contentLoading, setContentLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // False when an existing file's full text is not in hand (read failed
  // or truncated): saving uses mode=replace, which would overwrite
  // whatever the panel could not show.
  const [editable, setEditable] = useState(true);
  const [message, setMessage] = useState<string | null>(null);
  const handledAddSignalRef = useRef(0);
  const pendingRefreshRef = useRef<
    (MemoryEntry & { refreshSeq: number }) | undefined
  >(undefined);
  // The file whose text `content`/`draft` hold (`scope\0path`).
  const loadedKeyRef = useRef<string | null>(null);
  // The file tab the user was on before the Auto tab. The capability-loss
  // fallback returns there (never a hardcoded file tab), so it reloads the
  // file that owns any unsaved draft instead of wiping it.
  const lastFileTabRef = useRef<MemoryScope>('workspace');
  useEffect(() => {
    if (selectedTab !== 'auto') lastFileTabRef.current = selectedTab;
  }, [selectedTab]);
  // The gate holds at both ends: when the tag goes away (e.g. while
  // capabilities refetch) the Auto tab is not rendered, nor is its panel.
  const activeTab: MemoryTab =
    selectedTab === 'auto' && !autoMemoryAvailable
      ? lastFileTabRef.current
      : selectedTab;

  const entries = useMemo<MemoryEntry[]>(() => {
    const globalFile = fileForScope(files, 'global');
    const workspaceFile = fileForScope(files, 'workspace');
    return [
      {
        scope: 'workspace',
        title: t('memory.project'),
        description: t('memory.project.desc'),
        fallbackPath: 'QWEN.md',
        file: workspaceFile,
      },
      {
        scope: 'global',
        title: t('memory.global'),
        description: t('memory.global.desc'),
        fallbackPath: '~/.qwen/QWEN.md',
        file: globalFile,
      },
    ];
  }, [files, t]);

  const selectedEntry =
    activeTab === 'auto'
      ? undefined
      : (entries.find((entry) => entry.scope === activeTab) ?? entries[0]);

  // Replace needs both the file's full text and the list that says whether
  // the file exists. While the status load is outstanding (`status` is
  // undefined on first paint, in flight, and after a failure) `files` is
  // empty, so the create path below would offer replace over a file that is
  // really on disk. Keying on the load having succeeded — never on `files`
  // being empty — keeps the legitimate first-memory-file create path working.
  const canReplace = editable && status !== undefined;

  const loadContent = useCallback(
    (
      entry: MemoryEntry | undefined,
      nextMode?: MemoryMode,
      refreshSeq?: number,
    ) => {
      const loadSeq = ++loadSeqRef.current;
      loadedKeyRef.current = entry ? entryKey(entry) : null;
      if (nextMode !== undefined) setMode(nextMode);
      setMessage(null);
      setContent('');
      setDraft('');
      setEditable(true);
      if (!entry?.file) {
        setContentLoading(false);
        if (refreshSeq === refreshSeqRef.current) {
          setMessage(t('memory.refreshed'));
        }
        if (nextMode === 'edit') {
          requestAnimationFrame(() => editorRef.current?.focus());
        }
        return;
      }
      setContentLoading(true);
      readMemoryFile(entry.file.path)
        .then((result) => {
          if (loadSeq !== loadSeqRef.current) return;
          setContent(result.content);
          if (result.truncated) {
            setEditable(false);
            setMode('view');
            if (
              refreshSeq === undefined ||
              refreshSeq === refreshSeqRef.current
            ) {
              setMessage(t('memory.fileTruncated'));
            }
            return;
          }
          setDraft(result.content);
          if (refreshSeq === refreshSeqRef.current) {
            setMessage(t('memory.refreshed'));
          }
          requestAnimationFrame(() => editorRef.current?.focus());
        })
        .catch((readError: unknown) => {
          if (loadSeq !== loadSeqRef.current) return;
          setEditable(false);
          setMode('view');
          if (refreshSeq !== undefined && refreshSeq !== refreshSeqRef.current)
            return;
          if (entry.scope === 'global') {
            setMessage(t('memory.globalReadUnsupported'));
            return;
          }
          const text =
            readError instanceof Error ? readError.message : String(readError);
          setMessage(text);
          onMessage?.(text, 'error');
        })
        .finally(() => {
          if (loadSeq === loadSeqRef.current) setContentLoading(false);
        });
    },
    [onMessage, readMemoryFile, t],
  );

  // An unsaved edit survives an excursion to the read-only Auto tab:
  // returning to the file that owns the dirty draft must not re-read it.
  const keepsDraft = (entry: MemoryEntry) =>
    mode === 'edit' &&
    draft !== content &&
    loadedKeyRef.current === entryKey(entry);

  useEffect(() => {
    if (activeTab === 'auto' || !selectedEntry) return;
    if (keepsDraft(selectedEntry)) return;
    const refreshed = pendingRefreshRef.current;
    pendingRefreshRef.current = undefined;
    loadContent(
      selectedEntry,
      mode,
      refreshed?.scope === selectedEntry.scope &&
        refreshed.file?.path === selectedEntry.file?.path
        ? refreshed.refreshSeq
        : undefined,
    );
    // Only reload when the selected file changes. Mode changes are explicit
    // button actions that call loadContent directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEntry?.file?.path, selectedEntry?.scope]);

  useEffect(() => {
    if (error) setMessage(error.message);
  }, [error]);

  const handleRefresh = useCallback(() => {
    if (!selectedEntry) return;
    const refreshSeq = ++refreshSeqRef.current;
    const loadSeq = loadSeqRef.current;
    void reloadWithOutcome().then(
      ({ data: nextStatus, superseded, error: refreshError }) => {
        if (
          refreshSeq !== refreshSeqRef.current ||
          loadSeq !== loadSeqRef.current
        ) {
          return;
        }
        if (superseded) {
          const text = t('memory.refreshSuperseded');
          setMessage(text);
          onMessage?.(text, 'status');
          return;
        }
        if (!nextStatus) {
          const text = refreshError?.message ?? t('memory.refreshFailed');
          setMessage(text);
          onMessage?.(text, 'error');
          return;
        }
        const nextEntry = {
          ...selectedEntry,
          file: fileForScope(nextStatus.files, selectedEntry.scope),
        };
        if (nextEntry.file?.path === selectedEntry.file?.path) {
          loadContent(nextEntry, undefined, refreshSeq);
        } else {
          pendingRefreshRef.current = { ...nextEntry, refreshSeq };
        }
      },
    );
  }, [loadContent, onMessage, reloadWithOutcome, selectedEntry, t]);

  useEffect(() => {
    if (addSignal <= 0) return;
    if (handledAddSignalRef.current === addSignal) return;
    handledAddSignalRef.current = addSignal;
    const nextScope = addScope === 'global' ? 'global' : 'workspace';
    setSelectedTab(nextScope);
    const entry = entries.find((item) => item.scope === nextScope);
    loadContent(entry, 'edit');
  }, [addScope, addSignal, entries, loadContent]);

  const handleSelect = (entry: MemoryEntry) => {
    setSelectedTab(entry.scope);
    if (keepsDraft(entry)) return;
    loadContent(entry, 'view');
  };

  const handleEdit = () => {
    if (!selectedEntry) return;
    loadContent(selectedEntry, 'edit');
  };

  const handleSave = () => {
    if (!selectedEntry || !canReplace) return;
    // A newer save owns the feedback, even if an older refresh finishes later.
    refreshSeqRef.current++;
    if (!draft.trim()) {
      setMessage(t('memory.contentEmpty'));
      return;
    }
    setSaving(true);
    setMessage(null);
    // The <textarea> value API normalizes CRLF to LF, so a one-line edit
    // would otherwise rewrite every line ending in the file. Restore the
    // loaded file's own endings — only when they are uniformly CRLF, so a
    // mixed-ending file is never double-CR'd, and idempotently (`\r?`), so a
    // draft that was never typed into still holds the file's own CRLF.
    const restoreCrlf =
      content.includes('\r\n') && !content.replace(/\r\n/g, '').includes('\n');
    const payload = restoreCrlf ? draft.replace(/\r?\n/g, '\r\n') : draft;
    writeMemory({
      scope: selectedEntry.scope,
      mode: 'replace',
      content: payload,
    })
      .then((result) => {
        const savedMessage = t('memory.saved', {
          scope: scopeLabel(selectedEntry.scope, t),
          bytes: result.bytesWritten,
          path: result.filePath,
        });
        setContent(payload);
        setMode('view');
        setMessage(savedMessage);
        onMessage?.(savedMessage, 'status');
        reload().catch(() => undefined);
      })
      .catch((saveError: unknown) => {
        const text =
          saveError instanceof Error ? saveError.message : String(saveError);
        setMessage(text);
        onMessage?.(text, 'error');
      })
      .finally(() => setSaving(false));
  };

  const path = selectedEntry?.file?.path ?? selectedEntry?.fallbackPath ?? '';
  const statusText = message ?? (loading ? t('memory.loading') : null);

  return (
    <div className={styles.page}>
      <nav className={styles.tabs} aria-label={t('memory.menu')}>
        {entries.map((entry) => {
          const active = entry.scope === activeTab;
          return (
            <button
              key={entry.scope}
              type="button"
              className={`${styles.memoryCard} ${
                active ? styles.memoryCardActive : ''
              }`}
              onClick={() => handleSelect(entry)}
            >
              <span className={styles.memoryTitle}>{entry.title}</span>
            </button>
          );
        })}
        {autoMemoryAvailable && (
          <button
            key="auto"
            type="button"
            className={`${styles.memoryCard} ${
              activeTab === 'auto' ? styles.memoryCardActive : ''
            }`}
            onClick={() => setSelectedTab('auto')}
          >
            <span className={styles.memoryTitle}>
              {t('memory.autoMemoryTab')}
            </span>
          </button>
        )}
      </nav>

      <section className={styles.detail}>
        {activeTab === 'auto' ? (
          <AutoMemoryPanel
            onMessage={onMessage}
            refreshSignal={refreshSignal}
          />
        ) : (
          <>
            <header className={styles.detailHeader}>
              <div className={styles.detailTitleWrap}>
                <div className={styles.detailPath} dir="ltr">
                  {path}
                </div>
              </div>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.actionButton}
                  disabled={saving || loading}
                  onClick={handleRefresh}
                >
                  {t('memory.refresh')}
                </button>
                <button
                  type="button"
                  className={styles.actionButton}
                  disabled={!canReplace}
                  onClick={handleEdit}
                >
                  {t('settings.action.edit')}
                </button>
              </div>
            </header>

            {statusText && <div className={styles.status}>{statusText}</div>}

            {mode === 'edit' ? (
              <>
                <textarea
                  ref={editorRef}
                  className={styles.editor}
                  value={draft}
                  disabled={saving || contentLoading}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder={t('memory.placeholder', {
                    scope: selectedEntry
                      ? scopeLabel(selectedEntry.scope, t)
                      : '',
                  })}
                />
                <div className={styles.editorFooter}>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    disabled={saving}
                    onClick={() => {
                      setDraft(content);
                      setMode('view');
                    }}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.primaryButton}
                    disabled={saving || contentLoading || !canReplace}
                    onClick={handleSave}
                  >
                    {saving ? t('memory.saving') : t('memory.save')}
                  </button>
                </div>
              </>
            ) : (
              <pre className={styles.content}>
                {contentLoading
                  ? t('memory.loadingFile')
                  : content ||
                    (editable && !selectedEntry?.file
                      ? t('memory.noFiles')
                      : '')}
              </pre>
            )}
          </>
        )}
      </section>
    </div>
  );
}
