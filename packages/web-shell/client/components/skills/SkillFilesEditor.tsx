/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertCircleIcon,
  CheckIcon,
  FilePlus2Icon,
  LockIcon,
  RotateCcwIcon,
  SaveIcon,
  Trash2Icon,
} from 'lucide-react';
import type {
  DaemonSkillFileContent,
  DaemonSkillFileDeleteResult,
  DaemonSkillFileEntry,
  DaemonSkillFileWriteRequest,
  DaemonSkillFileWriteResult,
  DaemonSkillFilesReadOptions,
  DaemonSkillFilesResult,
  DaemonSkillScope,
  DaemonSkillSourceMetadata,
  DaemonWorkspaceSkillStatus,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { usePreserveImeEscape } from '../../hooks/usePreserveImeEscape';
import { invalidateNavigationApproval } from '../../unsaved-navigation-guard';
import { extractErrorDetail } from '../../utils/errorDetail';
import { InlinePanelSuspendedContext } from '../panels/inline-panel-suspended-context';
import { Alert, AlertDescription } from '../ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { Input } from '../ui/input';
import { Spinner } from '../ui/spinner';
import { SkillFileTree } from './SkillFileTree';

const MAX_INLINE_EDIT_BYTES = 1024 * 1024;
const SOURCE_METADATA_FILENAME = '.qwen-skill-source.json';

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const body = (error as { body?: unknown }).body;
  if (!body || typeof body !== 'object') return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateNewRelativePath(
  raw: string,
  existingFiles: readonly DaemonSkillFileEntry[],
): 'ok' | 'invalid' | 'exists' {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed !== raw ||
    trimmed.length > 512 ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    /^[A-Za-z]:/.test(trimmed) ||
    hasControlChars(trimmed)
  ) {
    return 'invalid';
  }
  const segments = trimmed.split('/');
  if (
    segments.length > 16 ||
    segments.some((segment) => {
      const lower = segment.toLowerCase();
      return (
        !segment ||
        segment === '.' ||
        segment === '..' ||
        /^\.{3,}$/.test(segment) ||
        /[.\s]+$/.test(segment) ||
        /(^|\.)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(segment) ||
        lower === SOURCE_METADATA_FILENAME ||
        lower === '.git' ||
        lower === '__macosx' ||
        lower === '.ds_store' ||
        lower.startsWith('._') ||
        lower.startsWith('.qwen-edit-')
      );
    })
  ) {
    return 'invalid';
  }
  const normalized = segments.join('/');
  const normalizedLower = normalized.toLowerCase();
  for (const existing of existingFiles) {
    const existingLower = existing.path.toLowerCase();
    if (
      existingLower === normalizedLower ||
      existingLower.startsWith(`${normalizedLower}/`) ||
      normalizedLower.startsWith(`${existingLower}/`)
    ) {
      return 'exists';
    }
  }
  if (normalizedLower === 'skill.md') {
    return 'invalid';
  }
  return 'ok';
}

export interface SkillFilesEditorProps {
  skill: DaemonWorkspaceSkillStatus;
  refreshNonce: number;
  listRefreshNonce?: number;
  listFiles: (
    skillName: string,
    opts?: DaemonSkillFilesReadOptions,
  ) => Promise<DaemonSkillFilesResult>;
  readFile: (
    skillName: string,
    filePath: string,
    opts?: DaemonSkillFilesReadOptions,
  ) => Promise<DaemonSkillFileContent>;
  writeFile: (
    skillName: string,
    request: DaemonSkillFileWriteRequest,
  ) => Promise<DaemonSkillFileWriteResult>;
  deleteFile: (
    skillName: string,
    filePath: string,
    scope: DaemonSkillScope,
  ) => Promise<DaemonSkillFileDeleteResult>;
  onSourceLoaded?: (info: {
    writable: boolean;
    scope?: DaemonSkillScope;
    source?: DaemonSkillSourceMetadata;
  }) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  onManifestSaved?: () => void;
  suspended?: boolean;
}

type PendingUnsavedAction =
  | { type: 'select'; path: string }
  | { type: 'create-file' };

export function SkillFilesEditor({
  skill,
  refreshNonce,
  listRefreshNonce = 0,
  listFiles,
  readFile,
  writeFile,
  deleteFile,
  onSourceLoaded,
  onDirtyChange,
  onBusyChange,
  onManifestSaved,
  suspended: suspendedProp = false,
}: SkillFilesEditorProps) {
  const { t } = useI18n();
  const hostSuspended = useContext(InlinePanelSuspendedContext);
  const suspended = suspendedProp || hostSuspended;
  const tRef = useRef(t);
  tRef.current = t;
  const [files, setFiles] = useState<DaemonSkillFileEntry[]>([]);
  const [writable, setWritable] = useState(false);
  const [scope, setScope] = useState<DaemonSkillScope | undefined>(undefined);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [listRetryNonce, setListRetryNonce] = useState(0);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [savedContent, setSavedContent] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [fileLoading, setFileLoading] = useState(false);
  const [fileLoadError, setFileLoadError] = useState<string | null>(null);
  const [uneditableReason, setUneditableReason] = useState<
    'binary' | 'too-large' | null
  >(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedFeedback, setSavedFeedback] = useState(false);

  const [creatingFile, setCreatingFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState('');
  const [newFileError, setNewFileError] = useState<string | null>(null);
  const [addingFile, setAddingFile] = useState(false);

  const [deleteTargetPath, setDeleteTargetPath] = useState<string | null>(null);
  const [deletingFile, setDeletingFile] = useState(false);
  const [pendingAction, setPendingAction] =
    useState<PendingUnsavedAction | null>(null);

  const listSeqRef = useRef(0);
  const fileSeqRef = useRef(0);
  const refreshNonceRef = useRef(refreshNonce);
  const pendingRefreshRef = useRef(false);
  const selectedPathRef = useRef<string | null>(null);
  selectedPathRef.current = selectedPath;
  const filesRef = useRef(files);
  filesRef.current = files;
  const loadedContextRef = useRef<{
    skillKey: string;
    listFiles: SkillFilesEditorProps['listFiles'];
  } | null>(null);
  const savedFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const editorRootRef = useRef<HTMLDivElement>(null);

  const isDirty =
    writable &&
    selectedPath !== null &&
    !fileLoading &&
    !fileLoadError &&
    uneditableReason === null &&
    draftContent !== savedContent;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  useLayoutEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useLayoutEffect(() => {
    invalidateNavigationApproval();
  }, [draftContent]);

  const isBusy = saving || addingFile || deletingFile;
  useLayoutEffect(() => {
    onBusyChange?.(isBusy);
  }, [isBusy, onBusyChange]);

  useLayoutEffect(() => {
    if (!suspended) return;
    if (!deletingFile) setDeleteTargetPath(null);
    setPendingAction(null);
  }, [deletingFile, suspended]);

  usePreserveImeEscape(creatingFile);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
      onBusyChange?.(false);
      if (savedFeedbackTimerRef.current) {
        clearTimeout(savedFeedbackTimerRef.current);
      }
    };
  }, [onDirtyChange, onBusyChange]);

  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [isDirty]);

  const loadFileContent = useCallback(
    async (entry: DaemonSkillFileEntry) => {
      const seq = (fileSeqRef.current += 1);
      setSelectedPath(entry.path);
      setSaveError(null);
      setSavedFeedback(false);
      setFileLoadError(null);

      if (entry.binary) {
        setFileLoading(false);
        setUneditableReason('binary');
        setSavedContent('');
        setDraftContent('');
        return;
      }
      if (entry.size > MAX_INLINE_EDIT_BYTES) {
        setFileLoading(false);
        setUneditableReason('too-large');
        setSavedContent('');
        setDraftContent('');
        return;
      }

      setUneditableReason(null);
      setFileLoading(true);
      try {
        const result = await readFile(skill.name, entry.path, {
          level: skill.level,
        });
        if (seq !== fileSeqRef.current) return;
        setSavedContent(result.content);
        setDraftContent(result.content);
      } catch (error) {
        if (seq !== fileSeqRef.current) return;
        const code = extractErrorCode(error);
        if (code === 'skill_file_binary') {
          setUneditableReason('binary');
        } else if (code === 'skill_file_too_large') {
          setUneditableReason('too-large');
        } else {
          setFileLoadError(
            extractErrorDetail(error) ??
              tRef.current('skills.files.error.loadFile'),
          );
        }
        setSavedContent('');
        setDraftContent('');
      } finally {
        if (seq === fileSeqRef.current) {
          setFileLoading(false);
        }
      }
    },
    [readFile, skill.level, skill.name],
  );

  useEffect(() => {
    const seq = (listSeqRef.current += 1);
    if (refreshNonce !== refreshNonceRef.current) {
      refreshNonceRef.current = refreshNonce;
      pendingRefreshRef.current = true;
    }
    const skillKey = `${skill.level}:${skill.name}`;
    const sameSkill =
      loadedContextRef.current?.skillKey === skillKey &&
      loadedContextRef.current.listFiles === listFiles;
    loadedContextRef.current = { skillKey, listFiles };
    setListLoading(true);
    setListError(null);
    setSaveError(null);
    setSaving(false);
    setAddingFile(false);
    setDeletingFile(false);
    setCreatingFile(false);
    setNewFilePath('');
    setNewFileError(null);
    if (!sameSkill) {
      pendingRefreshRef.current = false;
      setSelectedPath(null);
      setSavedContent('');
      setDraftContent('');
      setUneditableReason(null);
      setFileLoadError(null);
      setDeleteTargetPath(null);
      setPendingAction(null);
    }

    void listFiles(skill.name, { level: skill.level })
      .then((result) => {
        if (seq !== listSeqRef.current) return;
        const refreshPending = pendingRefreshRef.current;
        pendingRefreshRef.current = false;
        setFiles(result.files);
        setWritable(result.writable);
        setScope(result.scope);
        onSourceLoaded?.({
          writable: result.writable,
          scope: result.scope,
          source: result.source,
        });
        const currentPath = sameSkill ? selectedPathRef.current : null;
        const preferred =
          (currentPath
            ? result.files.find((entry) => entry.path === currentPath)
            : undefined) ??
          result.files.find((entry) => entry.path === 'SKILL.md') ??
          result.files[0];
        if (preferred) {
          const preserveDraft =
            sameSkill &&
            !refreshPending &&
            isDirtyRef.current &&
            preferred.path === selectedPathRef.current;
          if (!preserveDraft) void loadFileContent(preferred);
        } else {
          setSelectedPath(null);
          setSavedContent('');
          setDraftContent('');
          setUneditableReason(null);
          setFileLoadError(null);
        }
      })
      .catch((error) => {
        if (seq !== listSeqRef.current) return;
        setListError(
          extractErrorDetail(error) ??
            tRef.current('skills.files.error.loadList'),
        );
      })
      .finally(() => {
        if (seq === listSeqRef.current) {
          setListLoading(false);
        }
      });
    return () => {
      listSeqRef.current += 1;
    };
  }, [
    listFiles,
    loadFileContent,
    listRetryNonce,
    listRefreshNonce,
    onSourceLoaded,
    refreshNonce,
    skill.level,
    skill.name,
  ]);

  const selectedEntry = useMemo(
    () => files.find((entry) => entry.path === selectedPath),
    [files, selectedPath],
  );

  const performSelectPath = useCallback(
    (filePath: string) => {
      const entry = files.find((item) => item.path === filePath);
      if (!entry) return;
      setDraftContent(savedContent);
      setSaveError(null);
      void loadFileContent(entry);
    },
    [files, loadFileContent, savedContent],
  );

  const handleSelectPath = useCallback(
    (filePath: string) => {
      if (filePath === selectedPath) {
        if (fileLoadError) {
          const entry = files.find((item) => item.path === filePath);
          if (entry) void loadFileContent(entry);
        }
        return;
      }
      if (isDirty) {
        setPendingAction({ type: 'select', path: filePath });
        return;
      }
      performSelectPath(filePath);
    },
    [
      fileLoadError,
      files,
      isDirty,
      loadFileContent,
      performSelectPath,
      selectedPath,
    ],
  );

  const handleOpenNewFile = useCallback(() => {
    setCreatingFile(true);
    setNewFilePath('');
    setNewFileError(null);
  }, []);

  const handleSave = useCallback(async () => {
    if (
      !writable ||
      !scope ||
      !selectedPath ||
      !isDirty ||
      saving ||
      addingFile
    ) {
      return;
    }
    const contextSeq = listSeqRef.current;
    const saveSeq = fileSeqRef.current;
    const savedPath = selectedPath;
    const submittedContent = draftContent;
    setSaving(true);
    setSaveError(null);
    setSavedFeedback(false);
    try {
      const result = await writeFile(skill.name, {
        scope,
        path: savedPath,
        content: submittedContent,
      });
      if (contextSeq !== listSeqRef.current) return;
      setFiles((prev) =>
        prev.map((entry) =>
          entry.path === result.path
            ? { ...entry, size: result.size, binary: undefined }
            : entry,
        ),
      );
      if (savedPath === 'SKILL.md') {
        onManifestSaved?.();
      }
      if (
        fileSeqRef.current !== saveSeq ||
        selectedPathRef.current !== savedPath
      ) {
        return;
      }
      setSavedContent(submittedContent);
      setSavedFeedback(true);
      if (savedFeedbackTimerRef.current) {
        clearTimeout(savedFeedbackTimerRef.current);
      }
      savedFeedbackTimerRef.current = setTimeout(() => {
        setSavedFeedback(false);
      }, 2000);
    } catch (error) {
      if (contextSeq !== listSeqRef.current) return;
      if (
        fileSeqRef.current !== saveSeq ||
        selectedPathRef.current !== savedPath
      ) {
        return;
      }
      const code = extractErrorCode(error);
      const detail = extractErrorDetail(error);
      if (code === 'skill_read_only') {
        setSaveError(t('skills.files.error.readOnly'));
      } else if (code === 'skill_file_too_large') {
        setSaveError(t('skills.files.tooLargeNotice'));
      } else {
        setSaveError(detail ?? t('skills.files.error.save'));
      }
    } finally {
      if (contextSeq === listSeqRef.current) setSaving(false);
    }
  }, [
    addingFile,
    draftContent,
    isDirty,
    onManifestSaved,
    saving,
    scope,
    selectedPath,
    skill.name,
    t,
    writable,
    writeFile,
  ]);

  const performCreateFile = useCallback(async () => {
    if (!writable || !scope || addingFile || saving) return;
    const normalizedPath = newFilePath;
    const contextSeq = listSeqRef.current;
    const refreshFileList = async () => {
      const latest = await listFiles(skill.name, {
        level: skill.level,
      }).catch(() => undefined);
      if (!latest || contextSeq !== listSeqRef.current) return;
      setFiles(latest.files);
      setWritable(latest.writable);
      setScope(latest.scope);
      setListError(null);
      onSourceLoaded?.(latest);
    };
    setAddingFile(true);
    setNewFileError(null);
    try {
      const result = await writeFile(skill.name, {
        scope,
        path: normalizedPath,
        content: '',
        createOnly: true,
      });
      if (contextSeq !== listSeqRef.current) return;
      if (!result.created) {
        await refreshFileList();
        if (contextSeq !== listSeqRef.current) return;
        setNewFileError(t('skills.files.error.pathExists'));
        return;
      }
      const createdEntry: DaemonSkillFileEntry = {
        path: result.path,
        size: result.size,
      };
      setFiles((prev) =>
        [
          ...prev.filter((item) => item.path !== result.path),
          createdEntry,
        ].sort((a, b) => {
          if (a.path === 'SKILL.md') return -1;
          if (b.path === 'SKILL.md') return 1;
          return a.path.localeCompare(b.path);
        }),
      );
      fileSeqRef.current += 1;
      setCreatingFile(false);
      setNewFilePath('');
      setSelectedPath(result.path);
      setUneditableReason(null);
      setFileLoadError(null);
      setFileLoading(false);
      setSavedContent('');
      setDraftContent('');
      setSaveError(null);
    } catch (error) {
      if (contextSeq !== listSeqRef.current) return;
      const code = extractErrorCode(error);
      if (code === 'skill_file_exists') {
        await refreshFileList();
        if (contextSeq !== listSeqRef.current) return;
        setNewFileError(t('skills.files.error.pathExists'));
      } else if (code === 'invalid_skill_file_path') {
        setNewFileError(t('skills.files.error.invalidPath'));
      } else if (code === 'skill_file_too_large') {
        setNewFileError(t('skills.files.tooLargeNotice'));
      } else {
        setNewFileError(
          extractErrorDetail(error) ?? t('skills.files.error.save'),
        );
      }
    } finally {
      if (contextSeq === listSeqRef.current) setAddingFile(false);
    }
  }, [
    addingFile,
    listFiles,
    newFilePath,
    onSourceLoaded,
    saving,
    scope,
    skill.level,
    skill.name,
    t,
    writable,
    writeFile,
  ]);

  const handleCreateFile = useCallback(async () => {
    if (!writable || !scope || addingFile || saving) return;
    const validation = validateNewRelativePath(newFilePath, files);
    if (validation === 'invalid') {
      setNewFileError(t('skills.files.error.invalidPath'));
      return;
    }
    if (validation === 'exists') {
      setNewFileError(t('skills.files.error.pathExists'));
      return;
    }
    if (isDirty) {
      setPendingAction({ type: 'create-file' });
      return;
    }
    await performCreateFile();
  }, [
    addingFile,
    files,
    isDirty,
    newFilePath,
    performCreateFile,
    saving,
    scope,
    t,
    writable,
  ]);

  const confirmPendingAction = useCallback(() => {
    const action = pendingAction;
    setPendingAction(null);
    if (!action) return;
    setSaveError(null);
    if (action.type === 'select') {
      performSelectPath(action.path);
    } else if (action.type === 'create-file') {
      void performCreateFile();
    }
  }, [pendingAction, performCreateFile, performSelectPath]);

  const handleConfirmDeleteFile = useCallback(async () => {
    if (
      !writable ||
      !scope ||
      !deleteTargetPath ||
      deletingFile ||
      saving ||
      addingFile
    ) {
      return;
    }
    const contextSeq = listSeqRef.current;
    const deletingPath = deleteTargetPath;
    setDeletingFile(true);
    setSaveError(null);
    try {
      await deleteFile(skill.name, deletingPath, scope);
      if (contextSeq !== listSeqRef.current) return;
      const nextFiles = filesRef.current.filter(
        (entry) => entry.path !== deletingPath,
      );
      setFiles(nextFiles);
      setDeleteTargetPath(null);
      if (selectedPathRef.current === deletingPath) {
        setSavedContent('');
        setDraftContent('');
        const fallback =
          nextFiles.find((entry) => entry.path === 'SKILL.md') ?? nextFiles[0];
        if (fallback) {
          void loadFileContent(fallback);
        } else {
          setSelectedPath(null);
        }
      }
    } catch (error) {
      if (contextSeq !== listSeqRef.current) return;
      setDeleteTargetPath(null);
      setSaveError(extractErrorDetail(error) ?? t('skills.files.error.delete'));
    } finally {
      if (contextSeq === listSeqRef.current) setDeletingFile(false);
    }
  }, [
    addingFile,
    deleteFile,
    deleteTargetPath,
    deletingFile,
    loadFileContent,
    saving,
    scope,
    skill.name,
    t,
    writable,
  ]);

  const handleEditorKeyDown = (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void handleSave();
    }
  };

  const restoreEditorFocus = (preferredPath?: string | null) => {
    const root = editorRootRef.current;
    if (!root) return;
    const items = Array.from(
      root.querySelectorAll<HTMLElement>('[role="tree"] [role="treeitem"]'),
    );
    const target =
      (preferredPath &&
        items.find(
          (item) => item.getAttribute('data-skill-tree-path') === preferredPath,
        )) ||
      (selectedPathRef.current &&
        items.find(
          (item) =>
            item.getAttribute('data-skill-tree-path') ===
            selectedPathRef.current,
        )) ||
      items[0];
    (target ?? root.querySelector<HTMLElement>('[role="tree"]'))?.focus();
  };

  return (
    <div ref={editorRootRef} className="contents">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
          <div className="flex items-center gap-2">
            <CardTitle className="text-sm">{t('skills.files.title')}</CardTitle>
            {!listLoading && !writable && !listError ? (
              <Badge variant="outline" className="gap-1 text-xs font-normal">
                <LockIcon className="size-3" />
                {t('skills.files.readOnly')}
              </Badge>
            ) : null}
          </div>
          {writable && !listError ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={listLoading || addingFile || saving || deletingFile}
              onClick={handleOpenNewFile}
            >
              <FilePlus2Icon data-icon="inline-start" />
              {t('skills.files.newFile')}
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {listError ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{listError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setListRetryNonce((value) => value + 1)}
                >
                  {t('common.retry')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {listLoading ? (
            <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
              <Spinner />
              <span>{t('skills.files.loading')}</span>
            </div>
          ) : listError ? null : files.length === 0 ? (
            <p className="py-6 text-xs text-muted-foreground">
              {t('skills.files.empty')}
            </p>
          ) : (
            <div className="grid gap-4 md:grid-cols-[220px_minmax(0,1fr)]">
              <div className="flex min-w-0 flex-col gap-2 rounded-lg border bg-muted/20 p-2">
                {creatingFile ? (
                  <div className="flex flex-col gap-1.5 border-b pb-2">
                    <Input
                      value={newFilePath}
                      onChange={(event) => {
                        setNewFilePath(event.target.value);
                        setNewFileError(null);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.nativeEvent.isComposing ||
                          event.keyCode === 229
                        ) {
                          return;
                        }
                        if (addingFile) return;
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void handleCreateFile();
                        } else if (event.key === 'Escape') {
                          setCreatingFile(false);
                          setNewFilePath('');
                          setNewFileError(null);
                        }
                      }}
                      placeholder={t('skills.files.newFilePlaceholder')}
                      aria-label={t('skills.files.newFile')}
                      aria-describedby={
                        newFileError ? 'skill-new-file-error' : undefined
                      }
                      disabled={addingFile}
                      className="h-8 text-xs"
                      autoFocus
                    />
                    {newFileError ? (
                      <div id="skill-new-file-error">
                        <Alert variant="destructive">
                          <AlertCircleIcon />
                          <AlertDescription>{newFileError}</AlertDescription>
                        </Alert>
                      </div>
                    ) : null}
                    <div className="flex justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={addingFile}
                        onClick={() => {
                          setCreatingFile(false);
                          setNewFilePath('');
                          setNewFileError(null);
                        }}
                      >
                        {t('common.cancel')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={addingFile || saving || !newFilePath.trim()}
                        onClick={() => void handleCreateFile()}
                      >
                        {addingFile ? (
                          <Spinner data-icon="inline-start" />
                        ) : null}
                        {t('skills.files.add')}
                      </Button>
                    </div>
                  </div>
                ) : null}
                <div className="max-h-[420px] overflow-y-auto">
                  <SkillFileTree
                    files={files}
                    selectedPath={selectedPath}
                    dirtyPath={isDirty ? selectedPath : null}
                    writable={writable}
                    onSelect={handleSelectPath}
                    onRequestDelete={
                      writable && !saving && !addingFile
                        ? (path) => setDeleteTargetPath(path)
                        : undefined
                    }
                  />
                </div>
              </div>

              <div className="flex min-w-0 flex-col gap-2">
                {selectedPath ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <code className="truncate font-mono text-xs text-foreground">
                          {selectedPath}
                        </code>
                        {isDirty ? (
                          <Badge variant="secondary" className="text-xs">
                            {t('skills.files.modified')}
                          </Badge>
                        ) : savedFeedback ? (
                          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                            <CheckIcon className="size-3.5" />
                            {t('skills.files.saved')}
                          </span>
                        ) : null}
                      </div>
                      {writable ? (
                        <div className="flex items-center gap-1.5">
                          {selectedPath !== 'SKILL.md' ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={saving || deletingFile || addingFile}
                              onClick={() => setDeleteTargetPath(selectedPath)}
                            >
                              <Trash2Icon data-icon="inline-start" />
                              {t('skills.files.deleteFile')}
                            </Button>
                          ) : null}
                          {isDirty ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={saving}
                              onClick={() => {
                                setDraftContent(savedContent);
                                setSaveError(null);
                              }}
                            >
                              <RotateCcwIcon data-icon="inline-start" />
                              {t('skills.files.discard')}
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            size="sm"
                            disabled={!isDirty || saving || addingFile}
                            onClick={() => void handleSave()}
                          >
                            {saving ? (
                              <Spinner data-icon="inline-start" />
                            ) : (
                              <SaveIcon data-icon="inline-start" />
                            )}
                            {saving
                              ? t('skills.files.saving')
                              : t('skills.files.save')}
                          </Button>
                        </div>
                      ) : null}
                    </div>

                    {saveError ? (
                      <Alert variant="destructive">
                        <AlertCircleIcon />
                        <AlertDescription className="whitespace-pre-wrap">
                          {saveError}
                        </AlertDescription>
                      </Alert>
                    ) : null}

                    {fileLoading ? (
                      <div className="flex min-h-[280px] items-center justify-center gap-2 rounded-lg border text-xs text-muted-foreground">
                        <Spinner />
                        <span>{t('skills.files.loadingFile')}</span>
                      </div>
                    ) : fileLoadError ? (
                      <Alert variant="destructive">
                        <AlertCircleIcon />
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                          <span>{fileLoadError}</span>
                          {selectedEntry ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                void loadFileContent(selectedEntry)
                              }
                            >
                              {t('common.retry')}
                            </Button>
                          ) : null}
                        </AlertDescription>
                      </Alert>
                    ) : uneditableReason ? (
                      <div className="flex min-h-[200px] items-center justify-center rounded-lg border bg-muted/20 p-6 text-center text-xs text-muted-foreground">
                        {uneditableReason === 'binary'
                          ? t('skills.files.binaryNotice')
                          : t('skills.files.tooLargeNotice')}
                      </div>
                    ) : (
                      <textarea
                        value={draftContent}
                        onChange={(event) => {
                          if (!writable) return;
                          setDraftContent(event.target.value);
                          setSavedFeedback(false);
                        }}
                        onKeyDown={handleEditorKeyDown}
                        readOnly={!writable || addingFile}
                        spellCheck={false}
                        aria-label={selectedEntry?.path ?? selectedPath}
                        data-testid="skill-file-editor-textarea"
                        className="min-h-[340px] w-full resize-y rounded-lg border border-input bg-background p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 read-only:bg-muted/30 read-only:text-muted-foreground"
                      />
                    )}
                  </>
                ) : (
                  <div className="flex min-h-[240px] items-center justify-center rounded-lg border text-xs text-muted-foreground">
                    {t('skills.files.selectPrompt')}
                  </div>
                )}
              </div>
            </div>
          )}

          <AlertDialog
            open={!suspended && deleteTargetPath !== null}
            onOpenChange={(open) => {
              if (!open && deletingFile) return;
              if (!open) setDeleteTargetPath(null);
            }}
          >
            <AlertDialogContent
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                restoreEditorFocus(deleteTargetPath);
              }}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t('skills.files.deleteConfirmTitle')}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t('skills.files.deleteConfirmDescription', {
                    path: deleteTargetPath ?? '',
                  })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={deletingFile}>
                  {t('common.cancel')}
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={deletingFile || saving || addingFile}
                  onClick={(event) => {
                    event.preventDefault();
                    void handleConfirmDeleteFile();
                  }}
                >
                  {deletingFile ? <Spinner data-icon="inline-start" /> : null}
                  {t('skills.files.deleteFile')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <AlertDialog
            open={pendingAction !== null}
            onOpenChange={(open) => {
              if (!open) setPendingAction(null);
            }}
          >
            <AlertDialogContent
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                restoreEditorFocus();
              }}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t('skills.files.unsavedTitle')}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t('skills.files.unsavedDescription')}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>
                  {t('skills.files.unsavedStay')}
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={confirmPendingAction}
                >
                  {t('skills.files.unsavedDiscard')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </CardContent>
      </Card>
    </div>
  );
}
