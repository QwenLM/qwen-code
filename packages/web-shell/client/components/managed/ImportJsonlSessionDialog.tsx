/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  FileTextIcon,
  UploadIcon,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { useI18n } from '../../i18n';
import type {
  ManagedAgentWorkspace,
  ManagedApprovalMode,
  ManagedModelOption,
} from './managed-agent-provider';
import {
  useManagedSessionImportMessages,
  type ManagedSessionImportMessages,
} from './managed-session-import-messages';
import {
  runManagedSessionImport,
  SESSION_IMPORT_SINGLE_PUT_THRESHOLD_BYTES,
  validateSessionImportFile,
  type SessionImportErrorCode,
  type SessionImportOutcome,
  type SessionImportProgressSnapshot,
} from './managed-session-import-runner';
import type {
  ManagedSessionImportDiagnostic,
  ManagedSessionImportReportSummary,
  ManagedSessionImportsProvider,
} from './managed-session-import-types';

const UNBOUND_WORKSPACE_VALUE = '__unbound__';
const DEFAULT_MODEL_VALUE = '__default__';
const MAX_TITLE_LENGTH = 512;

type InitialApprovalMode = Exclude<ManagedApprovalMode, 'auto'>;

export interface ImportJsonlSessionDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly sessionImports: ManagedSessionImportsProvider;
  readonly clientId: string;
  readonly agentId: string;
  readonly interactive?: boolean;
  readonly workspaces: readonly ManagedAgentWorkspace[];
  readonly defaultWorkspaceId?: string;
  readonly defaultCwdRelative?: string;
  readonly models?: readonly ManagedModelOption[];
  readonly defaultModelId?: string;
  readonly availableApprovalModes?: readonly InitialApprovalMode[];
  readonly defaultApprovalMode?: InitialApprovalMode;
  readonly onImported: (sessionId: string, workspaceId?: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly pollIntervalMs?: number;
}

type DialogPhase =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'running';
      readonly progress: SessionImportProgressSnapshot;
      readonly cancelling: boolean;
    }
  | {
      readonly kind: 'succeeded';
      readonly importId: string;
      readonly sessionId: string;
      readonly workspaceId?: string;
      readonly report?: ManagedSessionImportReportSummary;
      readonly diagnostics: readonly ManagedSessionImportDiagnostic[];
    }
  | {
      readonly kind: 'failed';
      readonly errorCode: SessionImportErrorCode;
      readonly serverCode?: string;
      readonly serverMessage?: string;
      readonly diagnostics: readonly ManagedSessionImportDiagnostic[];
    }
  | { readonly kind: 'cancelled' };

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const formatted = value >= 100 ? value.toFixed(0) : value.toFixed(1);
  return `${formatted} ${units[unitIndex]}`;
}

function formatBoundary(
  report: ManagedSessionImportReportSummary,
  messages: ManagedSessionImportMessages,
): string | undefined {
  switch (report.hotBoundaryKind) {
    case 'full_history':
      return messages.boundaryFullHistory;
    case 'compaction_cutoff':
      return messages.boundaryCompaction(report.hotTurns, report.coldTurns);
    case 'bounded_tail_window':
      return messages.boundaryTailWindow(report.hotTurns, report.coldTurns);
    case 'empty':
      return messages.boundaryEmpty;
    default:
      return undefined;
  }
}

function computeProgressPercent(
  progress: SessionImportProgressSnapshot,
): number {
  if (progress.stage === 'initiating') return 2;
  if (progress.stage === 'uploading') {
    if (progress.totalBytes <= 0) return 5;
    const ratio = Math.min(1, progress.uploadedBytes / progress.totalBytes);
    return Math.max(5, Math.min(60, Math.round(5 + ratio * 55)));
  }
  if (progress.stage === 'starting') return 62;
  const phaseBase: Record<string, number> = {
    awaiting_upload: 60,
    queued: 64,
    indexing: 72,
    ingesting_public: 82,
    ingesting_journal: 92,
    finalizing: 97,
    completed: 100,
  };
  const base = progress.phase ? (phaseBase[progress.phase] ?? 65) : 65;
  if (
    progress.phase === 'ingesting_public' &&
    progress.totalTurns &&
    progress.totalTurns > 0 &&
    progress.importedTurns !== undefined
  ) {
    const turnRatio = Math.min(1, progress.importedTurns / progress.totalTurns);
    return Math.min(91, Math.round(76 + turnRatio * 15));
  }
  if (
    progress.phase === 'indexing' &&
    progress.totalBytes > 0 &&
    progress.processedBytes !== undefined
  ) {
    const byteRatio = Math.min(
      1,
      progress.processedBytes / progress.totalBytes,
    );
    return Math.min(78, Math.round(66 + byteRatio * 12));
  }
  return base;
}

export function ImportJsonlSessionDialog({
  open,
  onOpenChange,
  sessionImports,
  clientId,
  agentId,
  interactive = true,
  workspaces,
  defaultWorkspaceId,
  defaultCwdRelative,
  models,
  defaultModelId,
  availableApprovalModes,
  defaultApprovalMode,
  onImported,
  fetchImpl,
  pollIntervalMs,
}: ImportJsonlSessionDialogProps) {
  const { t } = useI18n();
  const messages = useManagedSessionImportMessages();

  const fileInputId = useId();
  const workspaceSelectId = useId();
  const titleInputId = useId();
  const modelSelectId = useId();
  const approvalSelectId = useId();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const creatableWorkspaces = useMemo(
    () => workspaces.filter((item) => item.canCreateSession),
    [workspaces],
  );

  const resolveInitialWorkspace = useCallback(() => {
    if (
      defaultWorkspaceId &&
      creatableWorkspaces.some(
        (item) => item.workspaceId === defaultWorkspaceId,
      )
    ) {
      return defaultWorkspaceId;
    }
    return creatableWorkspaces[0]?.workspaceId ?? UNBOUND_WORKSPACE_VALUE;
  }, [creatableWorkspaces, defaultWorkspaceId]);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileValidationError, setFileValidationError] = useState<
    SessionImportErrorCode | undefined
  >();
  const [dragging, setDragging] = useState(false);
  const [workspaceValue, setWorkspaceValue] = useState<string>(
    resolveInitialWorkspace,
  );
  const [title, setTitle] = useState('');
  const [modelValue, setModelValue] = useState<string>(
    defaultModelId || DEFAULT_MODEL_VALUE,
  );
  const [approvalMode, setApprovalMode] = useState<InitialApprovalMode>(
    defaultApprovalMode ?? availableApprovalModes?.[0] ?? 'default',
  );
  const [phase, setPhase] = useState<DialogPhase>({ kind: 'idle' });
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const prevOpenRef = useRef(open);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      setSelectedFile(null);
      setFileValidationError(undefined);
      setDragging(false);
      setWorkspaceValue(resolveInitialWorkspace());
      setTitle('');
      setModelValue(defaultModelId || DEFAULT_MODEL_VALUE);
      setApprovalMode(
        defaultApprovalMode ?? availableApprovalModes?.[0] ?? 'default',
      );
      setPhase({ kind: 'idle' });
      setDiagnosticsOpen(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } else if (!open && wasOpen) {
      abortRef.current?.abort();
      abortRef.current = null;
    }
  }, [
    availableApprovalModes,
    defaultApprovalMode,
    defaultModelId,
    open,
    resolveInitialWorkspace,
  ]);

  useEffect(() => {
    if (!open) return;
    // Mask Escape while IME composing so users can cancel composition without closing the dialog.
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () =>
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
  }, [open]);

  const busy = phase.kind === 'running';

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen && busy) return;
      onOpenChange(nextOpen);
    },
    [busy, onOpenChange],
  );

  const applySelectedFile = useCallback((file: File | null) => {
    setSelectedFile(file);
    setFileValidationError(file ? validateSessionImportFile(file) : undefined);
    setPhase({ kind: 'idle' });
  }, []);

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      applySelectedFile(file);
    },
    [applySelectedFile],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragging(false);
      if (busy) return;
      const file = event.dataTransfer.files?.[0] ?? null;
      if (file) applySelectedFile(file);
    },
    [applySelectedFile, busy],
  );

  const handleStartImport = useCallback(async () => {
    if (!interactive || busy || !selectedFile) return;
    const validationError = validateSessionImportFile(selectedFile);
    if (validationError) {
      setFileValidationError(validationError);
      return;
    }

    const abort = new AbortController();
    abortRef.current?.abort();
    abortRef.current = abort;

    const targetWorkspaceId =
      workspaceValue !== UNBOUND_WORKSPACE_VALUE ? workspaceValue : undefined;
    const targetCwdRelative =
      targetWorkspaceId &&
      targetWorkspaceId === defaultWorkspaceId &&
      defaultCwdRelative
        ? defaultCwdRelative
        : undefined;
    const selectedModelId =
      modelValue !== DEFAULT_MODEL_VALUE ? modelValue : undefined;
    const selectedApprovalMode =
      targetWorkspaceId &&
      availableApprovalModes &&
      availableApprovalModes.length > 0
        ? approvalMode
        : undefined;

    setDiagnosticsOpen(false);
    setPhase({
      kind: 'running',
      cancelling: false,
      progress: {
        stage: 'initiating',
        uploadedBytes: 0,
        totalBytes: selectedFile.size,
        completedParts: 0,
        totalParts: 1,
      },
    });

    const outcome: SessionImportOutcome = await runManagedSessionImport({
      sessionImports,
      file: selectedFile,
      clientId,
      agentId,
      ...(targetWorkspaceId
        ? {
            workspace: {
              workspaceId: targetWorkspaceId,
              ...(targetCwdRelative ? { cwdRelative: targetCwdRelative } : {}),
            },
          }
        : {}),
      ...(title.trim() ? { title: title.trim() } : {}),
      ...(selectedModelId ? { modelId: selectedModelId } : {}),
      ...(selectedApprovalMode ? { approvalMode: selectedApprovalMode } : {}),
      signal: abort.signal,
      fetchImpl,
      pollIntervalMs,
      onProgress: (snapshot) => {
        if (!mountedRef.current || abort.signal.aborted) return;
        setPhase((current) =>
          current.kind === 'running'
            ? { ...current, progress: snapshot }
            : current,
        );
      },
    });

    if (!mountedRef.current) return;
    if (abortRef.current === abort) abortRef.current = null;

    if (outcome.status === 'succeeded') {
      setPhase({
        kind: 'succeeded',
        importId: outcome.importId,
        sessionId: outcome.sessionId,
        workspaceId: targetWorkspaceId,
        report: outcome.report,
        diagnostics: outcome.diagnostics,
      });
      return;
    }
    if (outcome.status === 'cancelled') {
      setPhase({ kind: 'cancelled' });
      return;
    }
    setPhase({
      kind: 'failed',
      errorCode: outcome.errorCode,
      serverCode: outcome.serverCode,
      serverMessage: outcome.message,
      diagnostics: outcome.diagnostics,
    });
  }, [
    agentId,
    approvalMode,
    availableApprovalModes,
    busy,
    clientId,
    defaultCwdRelative,
    defaultWorkspaceId,
    fetchImpl,
    interactive,
    modelValue,
    pollIntervalMs,
    selectedFile,
    sessionImports,
    title,
    workspaceValue,
  ]);

  const handleCancelImport = useCallback(() => {
    if (phase.kind !== 'running' || phase.cancelling) return;
    setPhase({ ...phase, cancelling: true });
    abortRef.current?.abort();
  }, [phase]);

  const handleOpenImportedSession = useCallback(() => {
    if (phase.kind !== 'succeeded') return;
    const { sessionId, workspaceId } = phase;
    onOpenChange(false);
    onImported(sessionId, workspaceId);
  }, [onImported, onOpenChange, phase]);

  const showModelSelect = Boolean(models && models.length > 0);
  const showApprovalSelect =
    workspaceValue !== UNBOUND_WORKSPACE_VALUE &&
    Boolean(availableApprovalModes && availableApprovalModes.length > 0);

  const stageLabel = (progress: SessionImportProgressSnapshot): string => {
    if (progress.stage === 'initiating') return messages.stageInitiating;
    if (progress.stage === 'uploading') return messages.stageUploading;
    if (progress.stage === 'starting') return messages.stageStarting;
    if (progress.phase && messages.phaseLabels[progress.phase]) {
      return messages.phaseLabels[progress.phase];
    }
    return messages.stageProcessing;
  };

  const renderDiagnostics = (
    diagnostics: readonly ManagedSessionImportDiagnostic[],
  ) => {
    if (diagnostics.length === 0) return null;
    return (
      <Collapsible open={diagnosticsOpen} onOpenChange={setDiagnosticsOpen}>
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto px-2 py-1 text-xs text-muted-foreground"
          >
            <ChevronDownIcon
              aria-hidden="true"
              className={`size-3.5 transition-transform ${diagnosticsOpen ? 'rotate-180' : ''}`}
            />
            {messages.diagnosticsToggle(diagnostics.length)}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="mt-2 max-h-36 space-y-1.5 overflow-y-auto rounded-md border bg-muted/30 p-2.5 text-xs">
            {diagnostics.map((item, index) => (
              <li
                key={`${item.line ?? index}-${item.code ?? 'diag'}`}
                className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-muted-foreground"
              >
                {item.line !== undefined && (
                  <span className="font-mono text-foreground tabular-nums">
                    {messages.diagnosticLine(item.line)}
                  </span>
                )}
                {item.code && (
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {item.code}
                  </Badge>
                )}
                {item.message && (
                  <span className="[overflow-wrap:anywhere]">
                    {item.message}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    );
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="flex flex-col overflow-hidden sm:max-w-lg"
        showCloseButton={!busy}
        data-testid="import-jsonl-session-dialog"
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>{messages.dialogTitle}</DialogTitle>
          <DialogDescription>{messages.dialogDescription}</DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto py-1 pe-1">
          {phase.kind === 'idle' && (
            <>
              <div className="space-y-2">
                <Label htmlFor={fileInputId}>{messages.fileLabel}</Label>
                <div
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (!dragging) setDragging(true);
                  }}
                  onDragLeave={(event) => {
                    if (
                      event.relatedTarget instanceof Node &&
                      event.currentTarget.contains(event.relatedTarget)
                    ) {
                      return;
                    }
                    setDragging(false);
                  }}
                  onDrop={handleDrop}
                  className={`rounded-lg border border-dashed p-3.5 transition-colors ${
                    dragging
                      ? 'border-primary bg-primary/5'
                      : 'border-border bg-muted/20'
                  }`}
                >
                  <input
                    ref={fileInputRef}
                    id={fileInputId}
                    type="file"
                    accept=".jsonl,application/x-ndjson,application/jsonl"
                    className="sr-only"
                    aria-label={messages.fileLabel}
                    data-testid="import-jsonl-file-input"
                    onChange={handleFileChange}
                  />
                  {selectedFile ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <FileTextIcon
                          aria-hidden="true"
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-foreground">
                            {selectedFile.name}
                          </p>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                            <span>{formatBytes(selectedFile.size)}</span>
                            <Badge variant="secondary">
                              {selectedFile.size >
                              SESSION_IMPORT_SINGLE_PUT_THRESHOLD_BYTES
                                ? messages.uploadModeMultipart
                                : messages.uploadModeSinglePut}
                            </Badge>
                          </div>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        {messages.fileChangeButton}
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <p className="text-xs text-muted-foreground">
                        {messages.fileDropHint}
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <UploadIcon aria-hidden="true" className="size-3.5" />
                        {messages.filePickButton}
                      </Button>
                    </div>
                  )}
                </div>
                {fileValidationError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {messages.errors[fileValidationError]}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {messages.fileEmptyHint}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={workspaceSelectId}>
                  {messages.workspaceLabel}
                </Label>
                <Select
                  value={workspaceValue}
                  onValueChange={setWorkspaceValue}
                >
                  <SelectTrigger
                    id={workspaceSelectId}
                    className="w-full"
                    data-testid="import-jsonl-workspace-select"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {workspaces.map((item) => (
                      <SelectItem
                        key={item.workspaceId}
                        value={item.workspaceId}
                        disabled={!item.canCreateSession}
                      >
                        {item.displayName} ({item.workspaceId})
                      </SelectItem>
                    ))}
                    <SelectItem value={UNBOUND_WORKSPACE_VALUE}>
                      {messages.workspaceUnboundOption}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={titleInputId}>{messages.titleLabel}</Label>
                <Input
                  id={titleInputId}
                  value={title}
                  maxLength={MAX_TITLE_LENGTH}
                  placeholder={messages.titlePlaceholder}
                  autoComplete="off"
                  data-testid="import-jsonl-title-input"
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>

              {(showModelSelect || showApprovalSelect) && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {showModelSelect && (
                    <div className="space-y-1.5">
                      <Label htmlFor={modelSelectId}>
                        {messages.modelLabel}
                      </Label>
                      <Select value={modelValue} onValueChange={setModelValue}>
                        <SelectTrigger id={modelSelectId} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={DEFAULT_MODEL_VALUE}>
                            {messages.modelDefaultOption}
                          </SelectItem>
                          {models?.map((option) => (
                            <SelectItem
                              key={option.modelId}
                              value={option.modelId}
                            >
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  {showApprovalSelect && (
                    <div className="space-y-1.5">
                      <Label htmlFor={approvalSelectId}>
                        {messages.approvalModeLabel}
                      </Label>
                      <Select
                        value={approvalMode}
                        onValueChange={(value) => {
                          if (
                            value === 'default' ||
                            value === 'auto-edit' ||
                            value === 'yolo'
                          ) {
                            setApprovalMode(value);
                          }
                        }}
                      >
                        <SelectTrigger id={approvalSelectId} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {availableApprovalModes?.map((mode) => (
                            <SelectItem key={mode} value={mode}>
                              {t(`mode.label.${mode}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {phase.kind === 'running' && (
            <div
              className="space-y-3 rounded-lg border bg-muted/20 p-4"
              data-testid="import-jsonl-progress"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Spinner className="size-4 shrink-0" />
                  <span
                    role="status"
                    className="truncate text-sm font-medium text-foreground"
                  >
                    {phase.cancelling
                      ? messages.cancellingButton
                      : stageLabel(phase.progress)}
                  </span>
                </div>
                <span className="shrink-0 text-xs font-medium text-muted-foreground tabular-nums">
                  {computeProgressPercent(phase.progress)}%
                </span>
              </div>

              <div
                role="progressbar"
                aria-label={stageLabel(phase.progress)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={computeProgressPercent(phase.progress)}
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-200"
                  style={{
                    width: `${computeProgressPercent(phase.progress)}%`,
                  }}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
                {phase.progress.stage === 'uploading' ? (
                  <>
                    <span>
                      {formatBytes(phase.progress.uploadedBytes)} /{' '}
                      {formatBytes(phase.progress.totalBytes)}
                    </span>
                    {phase.progress.totalParts > 1 && (
                      <span>
                        {messages.uploadPartsProgress(
                          phase.progress.completedParts,
                          phase.progress.totalParts,
                        )}
                      </span>
                    )}
                  </>
                ) : phase.progress.totalTurns !== undefined &&
                  phase.progress.importedTurns !== undefined ? (
                  <>
                    <span>
                      {messages.turnsProgress(
                        phase.progress.importedTurns,
                        phase.progress.totalTurns,
                      )}
                    </span>
                    <span>{formatBytes(phase.progress.totalBytes)}</span>
                  </>
                ) : (
                  <span>
                    {selectedFile?.name} ·{' '}
                    {formatBytes(phase.progress.totalBytes)}
                  </span>
                )}
              </div>
            </div>
          )}

          {phase.kind === 'succeeded' && (
            <div className="space-y-3" data-testid="import-jsonl-succeeded">
              <Alert variant="success">
                <CheckCircle2Icon aria-hidden="true" />
                <AlertTitle>{messages.succeededTitle}</AlertTitle>
                <AlertDescription>
                  {messages.succeededDescription}
                </AlertDescription>
              </Alert>

              {phase.report && (
                <dl className="grid grid-cols-1 gap-2 rounded-lg border bg-muted/20 p-3 text-xs sm:grid-cols-2">
                  {formatBoundary(phase.report, messages) && (
                    <div className="space-y-0.5 sm:col-span-2">
                      <dt className="text-muted-foreground">
                        {messages.reportContextLabel}
                      </dt>
                      <dd className="font-medium text-foreground">
                        {formatBoundary(phase.report, messages)}
                      </dd>
                    </div>
                  )}
                  {(phase.report.importedTurns ?? phase.report.totalTurns) !==
                    undefined && (
                    <div className="space-y-0.5">
                      <dt className="text-muted-foreground">
                        {messages.reportTurnsLabel}
                      </dt>
                      <dd className="font-medium text-foreground tabular-nums">
                        {phase.report.importedTurns ?? phase.report.totalTurns}
                      </dd>
                    </div>
                  )}
                  {phase.report.skippedRecords !== undefined &&
                    phase.report.skippedRecords > 0 && (
                      <div className="space-y-0.5">
                        <dt className="text-muted-foreground">
                          {messages.reportSkippedLabel}
                        </dt>
                        <dd className="font-medium text-foreground tabular-nums">
                          {phase.report.skippedRecords}
                        </dd>
                      </div>
                    )}
                  {phase.report.truncatedDisplayItems !== undefined &&
                    phase.report.truncatedDisplayItems > 0 && (
                      <div className="space-y-0.5">
                        <dt className="text-muted-foreground">
                          {messages.reportTruncatedLabel}
                        </dt>
                        <dd className="font-medium text-foreground tabular-nums">
                          {phase.report.truncatedDisplayItems}
                        </dd>
                      </div>
                    )}
                  {phase.report.closedDanglingToolCalls !== undefined &&
                    phase.report.closedDanglingToolCalls > 0 && (
                      <div className="space-y-0.5">
                        <dt className="text-muted-foreground">
                          {messages.reportClosedToolsLabel}
                        </dt>
                        <dd className="font-medium text-foreground tabular-nums">
                          {phase.report.closedDanglingToolCalls}
                        </dd>
                      </div>
                    )}
                </dl>
              )}

              {renderDiagnostics(phase.diagnostics)}
            </div>
          )}

          {phase.kind === 'failed' && (
            <div className="space-y-3" data-testid="import-jsonl-failed">
              <Alert variant="destructive">
                <AlertCircleIcon aria-hidden="true" />
                <AlertTitle>{messages.failedTitle}</AlertTitle>
                <AlertDescription className="space-y-1">
                  <p>{messages.errors[phase.errorCode]}</p>
                  {phase.serverMessage &&
                    phase.serverMessage !==
                      messages.errors[phase.errorCode] && (
                      <p className="text-xs opacity-85 [overflow-wrap:anywhere]">
                        {phase.serverMessage}
                      </p>
                    )}
                </AlertDescription>
              </Alert>
              {renderDiagnostics(phase.diagnostics)}
            </div>
          )}

          {phase.kind === 'cancelled' && (
            <Alert data-testid="import-jsonl-cancelled">
              <AlertCircleIcon aria-hidden="true" />
              <AlertTitle>{messages.cancelledTitle}</AlertTitle>
              <AlertDescription>
                {messages.cancelledDescription}
              </AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter className="shrink-0 flex-row flex-wrap justify-end gap-2">
          {phase.kind === 'idle' && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                {messages.cancelButton}
              </Button>
              <Button
                type="button"
                disabled={
                  !interactive || !selectedFile || Boolean(fileValidationError)
                }
                data-testid="import-jsonl-submit"
                onClick={() => void handleStartImport()}
              >
                {messages.submitButton}
              </Button>
            </>
          )}

          {phase.kind === 'running' && (
            <Button
              type="button"
              variant="outline"
              disabled={phase.cancelling}
              data-testid="import-jsonl-cancel-running"
              onClick={handleCancelImport}
            >
              {phase.cancelling
                ? messages.cancellingButton
                : messages.cancelImportButton}
            </Button>
          )}

          {phase.kind === 'succeeded' && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                {messages.closeButton}
              </Button>
              <Button
                type="button"
                data-testid="import-jsonl-open-session"
                onClick={handleOpenImportedSession}
              >
                {messages.openSessionButton}
              </Button>
            </>
          )}

          {(phase.kind === 'failed' || phase.kind === 'cancelled') && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                {messages.closeButton}
              </Button>
              <Button
                type="button"
                data-testid="import-jsonl-retry"
                onClick={() => setPhase({ kind: 'idle' })}
              >
                {messages.retryButton}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
