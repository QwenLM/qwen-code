import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useI18n } from '../../i18n';
import { ErrorBoundary } from '../ErrorBoundary';
import type { WorkspaceFileEdit } from '../artifacts/workspace-file-edit';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { createManagedWorkspaceFiles } from './managed-workspace-files';

const WorkspaceFileBrowser = lazy(() =>
  import('../artifacts/WorkspaceFileBrowser').then(
    ({ WorkspaceFileBrowser }) => ({
      default: WorkspaceFileBrowser,
    }),
  ),
);

export function ManagedFilesTab({
  api,
  sessionId,
  clientId,
  draftKey,
  readOnly,
}: {
  api: NonNullable<ManagedAgentProvider['workspaceFiles']>;
  sessionId: string;
  clientId: string;
  draftKey?: string;
  readOnly?: boolean;
}) {
  const { t, language } = useI18n();
  const messages = {
    load: t('files.loadFailed'),
    save: {
      en: 'Save not confirmed. Your draft is still here.',
      'zh-CN': '未能确认保存结果，已保留草稿。',
      'zh-TW': '未能確認儲存結果，已保留草稿。',
      ja: '保存を確認できませんでした。下書きは保持されています。',
      ar: 'تعذّر تأكيد الحفظ. لا تزال مسودتك هنا.',
      ru: 'Сохранение не подтверждено. Черновик не потерян.',
    }[language],
  };
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [files, setFiles] =
    useState<ReturnType<typeof createManagedWorkspaceFiles>>();
  const [editable, setEditable] = useState(false);
  const [scopeRevision, setScopeRevision] = useState<string>();
  useLayoutEffect(() => {
    const controller = new AbortController();
    setEditable(false);
    setScopeRevision(undefined);
    setFiles(
      createManagedWorkspaceFiles(
        api,
        sessionId,
        clientId,
        controller.signal,
        setEditable,
        (kind) => messagesRef.current[kind],
        draftKey,
        setScopeRevision,
        readOnly,
      ),
    );
    return () => controller.abort();
  }, [api, sessionId, clientId, draftKey, readOnly]);
  if (
    files?.api !== api ||
    files.sessionId !== sessionId ||
    files.clientId !== clientId
  )
    return null;
  return (
    <ErrorBoundary fallback={<p role="alert">{t('files.loadFailed')}</p>}>
      <Suspense fallback={<p role="status">{t('common.loading')}</p>}>
        <WorkspaceFileBrowser
          workspaceCwd={
            readOnly
              ? t('sidebar.workspaceReadOnly')
              : t('managed.workspaceLabel')
          }
          actions={files.actions}
          {...(draftKey && { draftKey })}
          {...(!readOnly && editable && { edit: files.edit })}
          renderPreview={(path, source, version) => (
            <ManagedFilePreview
              key={`${path}:${source}:${version}:${scopeRevision ?? ''}`}
              path={path}
              read={files.preview}
              ready={scopeRevision !== undefined}
            />
          )}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function ManagedFilePreview({
  path,
  read,
  ready,
}: {
  path: string;
  read: WorkspaceFileEdit['read'];
  ready: boolean;
}) {
  const { t } = useI18n();
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    setText(undefined);
    void read(path, controller.signal).then(
      (file) => {
        if (!controller.signal.aborted) setText(file.text);
      },
      () => {
        if (!controller.signal.aborted) setText(null);
      },
    );
    return () => controller.abort();
  }, [path, read, ready]);
  if (!ready || text === undefined)
    return <p role="status">{t('common.loading')}</p>;
  if (text === null) return <p role="alert">{t('files.previewFailed')}</p>;
  if (text === '')
    return (
      <p role="status" className="text-muted-foreground">
        0 B
      </p>
    );
  return (
    <pre
      dir="ltr"
      className="m-0 font-mono text-xs whitespace-pre-wrap break-words text-foreground"
    >
      {text}
    </pre>
  );
}
