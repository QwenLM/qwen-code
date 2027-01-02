/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { executionLauncherEnabled } from '../utils/execution-launcher.js';
import type { RecordFileEdit } from '../services/file-rewind.js';
import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  FileDiff,
  ToolCallConfirmationDetails,
  ToolEditConfirmationDetails,
  ToolInvocation,
  ToolLocation,
  ToolResult,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { BaseDeclarativeTool, Kind, ToolConfirmationOutcome } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { makeRelative, shortenPath, unescapePath } from '../utils/paths.js';
import { getErrorMessage, isNodeError } from '../utils/errors.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  captureRuntimeFileVersion,
  writeRuntimeFile,
} from '../sandbox/runtime-file.js';
import {
  getSandboxFileVersion,
  type SandboxFileVersion,
} from '../sandbox/file-version.js';
import {
  getAutoMemoryRoot,
  isAnyAutoMemPath,
  isTeamAutoMemPath,
  type ProjectMemoryOwner,
} from '../memory/paths.js';
import {
  commitProjectMemoryWrite,
  getProjectMemoryWriteRoot,
  isManagedMemoryTopicPath,
  managedMemoryIndexWriteError,
  managedMemoryTopicWriteError,
} from '../memory/project-write.js';
import {
  checkTeamMemorySecrets,
  checkWorkspaceTeamMemorySecrets,
} from '../memory/team-memory-secret-guard.js';
import {
  FileEncoding,
  needsUtf8Bom,
  detectLineEnding,
  ensureCrlfLineEndings,
  encodeTextFileContentAsync,
} from '../services/fileSystemService.js';
import type {
  TextFileObservation,
  TextFileMutation,
} from '../services/fileSystemService.js';
import type { Stats } from 'node:fs';
import { createPatchSmart, createPatchAndDiffStat } from './diffOptions.js';
import {
  checkPriorRead,
  StructuredToolError,
  type PriorReadFailure,
  type StaleFileSnapshot,
} from './priorReadEnforcement.js';
import { getFileReadDefaultPermission } from './file-read-permission.js';
import {
  buildPermissionCheckContext,
  evaluatePermissionRules,
} from '../core/permission-helpers.js';
import { ReadFileTool } from './read-file.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { logFileOperation } from '../telemetry/loggers.js';
import { FileOperationEvent } from '../telemetry/types.js';
import { FileOperation } from '../telemetry/metrics.js';
import {
  getSpecificMimeType,
  fileExists as isFilefileExists,
} from '../utils/fileUtils.js';
import { getLanguageFromFilePath } from '../utils/language-detection.js';
import type {
  ModifiableDeclarativeTool,
  ModifyContext,
} from './modifiable-tool.js';
import { safeLiteralReplace } from '../utils/textUtils.js';
import {
  applyReplacementPreservingLineEndings,
  countOccurrences,
  extractEditSnippet,
  findLineBasedMatchOffsets,
  maybeAugmentOldStringForDeletion,
  normalizeEditStrings,
} from '../utils/editHelper.js';
import {
  buildWorkspaceArtifactCandidate,
  formatRecordArtifactReminder,
  RECORD_AS_ARTIFACT_DESCRIPTION,
} from './artifact/workspace-auto-record.js';
import { backgroundFixHolding } from './autofix-pr-grants.js';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';

const debugLogger = createDebugLogger('EDIT_PRIOR_READ');

export function applyReplacement(
  currentContent: string | null,
  oldString: string,
  newString: string,
  isNewFile: boolean,
  matchOffsets?: readonly number[],
): string {
  if (isNewFile) {
    return newString;
  }
  if (currentContent === null) {
    // Should not happen if not a new file, but defensively return empty or newString if oldString is also empty
    return oldString === '' ? newString : '';
  }
  // If oldString is empty and it's not a new file, do not modify the content.
  if (oldString === '' && !isNewFile) {
    return currentContent;
  }

  if (matchOffsets !== undefined) {
    const pieces: string[] = [];
    let cursor = 0;
    for (const offset of matchOffsets) {
      pieces.push(currentContent.slice(cursor, offset), newString);
      cursor = offset + oldString.length;
    }
    pieces.push(currentContent.slice(cursor));
    return pieces.join('');
  }

  // Use intelligent replacement that handles $ sequences safely
  return safeLiteralReplace(currentContent, oldString, newString);
}

/**
 * Parameters for the Edit tool
 */
export interface EditToolParams {
  /**
   * The absolute path to the file to modify
   */
  file_path: string;

  /**
   * The text to replace
   */
  old_string: string;

  /**
   * The text to replace it with
   */
  new_string: string;

  /**
   * Replace every occurrence of old_string instead of requiring a unique match.
   */
  replace_all?: boolean;

  /**
   * Whether the edit was modified manually by the user.
   */
  modified_by_user?: boolean;

  /**
   * Initially proposed content.
   */
  ai_proposed_content?: string;

  /** Override extension-based artifact creation. Existing entries still refresh. */
  record_as_artifact?: boolean;
}

interface CalculatedEdit {
  sandboxFileVersion?: SandboxFileVersion | null;
  projectMemoryRoot?: string;
  owner?: ProjectMemoryOwner;
  currentContent: string | null;
  rawContent?: string | null;
  /** Write payload with the original line endings outside changed ranges. */
  contentForWrite: string;
  occurrences: number;
  error?: { display: string; raw: string; type: ToolErrorType };
  isNewFile: boolean;
  /** Detected encoding of the existing file (e.g. 'utf-8', 'gbk') */
  encoding: string;
  /** Whether the existing file has a UTF-8 BOM */
  bom: boolean;
  recoveredFromStale?: boolean;
  staleSnapshot?: StaleFileSnapshot;
}

function previewContents(edit: CalculatedEdit, normalizedWriteContent: string) {
  // Keep the usual LF diff for text edits; show the actual bytes when that
  // view would hide a change to line endings from the person approving it.
  if (
    normalizedWriteContent === edit.currentContent &&
    edit.rawContent != null &&
    edit.rawContent !== edit.contentForWrite
  ) {
    return {
      originalContent: edit.rawContent,
      newContent: edit.contentForWrite,
    };
  }
  return {
    originalContent: edit.currentContent,
    newContent: normalizedWriteContent,
  };
}

class EditToolInvocation implements ToolInvocation<EditToolParams, ToolResult> {
  private confirmationCompleted = false;
  private confirmedStaleSnapshot?: StaleFileSnapshot;

  constructor(
    private readonly config: Config,
    public params: EditToolParams,
  ) {}

  private async canAutoReadFileForStaleRecovery(
    filePath: string,
  ): Promise<boolean> {
    if (this.config.getFileSystemService().textFileIo) {
      return false;
    }
    if (this.config.getFileService?.()?.shouldQwenIgnoreFile?.(filePath)) {
      return false;
    }
    const defaultPermission = getFileReadDefaultPermission(
      this.config,
      filePath,
    );
    if (defaultPermission !== 'allow') {
      return false;
    }
    const pm = this.config.getPermissionManager?.();
    if (!pm) {
      return true;
    }
    const pmCtx = buildPermissionCheckContext(
      ToolNames.READ_FILE,
      { file_path: filePath },
      this.config.getTargetDir(),
    );
    const { finalPermission, pmForcedAsk } = await evaluatePermissionRules(
      pm,
      defaultPermission,
      pmCtx,
    );
    return finalPermission === 'allow' && !pmForcedAsk;
  }

  toolLocations(): ToolLocation[] {
    return [{ path: this.params.file_path }];
  }

  /**
   * Calculates the potential outcome of an edit operation.
   * @param params Parameters for the edit operation
   * @returns An object describing the potential edit outcome
   * @throws File system errors if reading the file fails unexpectedly (e.g., permissions)
   */
  private async calculateEdit(
    params: EditToolParams,
    original?: TextFileObservation,
    signal?: AbortSignal,
  ): Promise<CalculatedEdit> {
    const owner = this.config.getProjectMemoryOwner?.();
    const projectMemoryRoot =
      this.config.getFileSystemService().textFileIo ||
      executionLauncherEnabled ||
      this.config.getShellExecutionSandbox?.()
        ? undefined
        : getProjectMemoryWriteRoot(
            getAutoMemoryRoot(this.config.getProjectRoot(), owner),
            params.file_path,
          );
    const sandboxFileVersion = projectMemoryRoot
      ? getSandboxFileVersion(params.file_path)
      : captureRuntimeFileVersion(this.config, params.file_path);
    const observation =
      original ??
      (await this.config
        .getFileSystemService()
        .textFileIo?.inspect(params.file_path, signal));
    const replaceAll = params.replace_all ?? false;
    let currentContent: string | null = null;
    let fileExists = observation
      ? observation.kind === 'file'
      : await isFilefileExists(params.file_path);
    let isNewFile = false;
    let finalNewString = params.new_string;
    let finalOldString = params.old_string;
    let occurrences = 0;
    let error:
      | { display: string; raw: string; type: ToolErrorType }
      | undefined = undefined;
    let useBOM = false;
    let rawContent: string | null = null;
    let detectedEncoding = 'utf-8';
    let recoveredFromStale = false;
    let staleSnapshot: StaleFileSnapshot | undefined;
    let staleRejection: PriorReadFailure | undefined;
    // Prior-read enforcement runs before any content is read so that
    // the read pipeline below (and the content-derived error codes
    // it can produce — NO_OCCURRENCE_FOUND, EXPECTED_OCCURRENCE_MISMATCH,
    // NO_CHANGE) cannot be used as a read-less content oracle on a
    // file the model has never legitimately Read.
    //
    // Run unconditionally (not gated on `fileExists`): checkPriorRead
    // re-stats so a file that sprang into existence between
    // isFilefileExists() and here — the same TOCTOU window WriteFile
    // had — is now caught. ENOENT (genuinely absent) returns ok:true
    // and falls through to the new-file path; an existing file that
    // appeared in the race window is rejected as unread.
    if (!this.config.getFileReadCacheDisabled()) {
      const canAttemptStaleRecovery =
        !replaceAll &&
        params.old_string !== '' &&
        params.old_string !== params.new_string &&
        !(this.confirmationCompleted && !this.confirmedStaleSnapshot) &&
        (await this.canAutoReadFileForStaleRecovery(params.file_path));
      const decision = await checkPriorRead(
        this.config.getFileReadCache(),
        params.file_path,
        'editing',
        {
          allowStaleRecovery: canAttemptStaleRecovery,
          ...(this.confirmationCompleted && this.confirmedStaleSnapshot
            ? { expectedStaleSnapshot: this.confirmedStaleSnapshot }
            : {}),
        },
      );
      if (!decision.ok) {
        return {
          currentContent: null,
          contentForWrite: '',
          occurrences: 0,
          error: {
            display: decision.displayMessage,
            raw: decision.rawMessage,
            type: decision.type,
          },
          isNewFile: false,
          encoding: 'utf-8',
          bom: false,
        };
      }
      if (decision.recoveredFromStale) {
        recoveredFromStale = true;
        staleSnapshot = decision.staleSnapshot;
        staleRejection = decision.staleRejection;
      }
    }
    if (fileExists) {
      try {
        const fileInfo =
          observation?.kind === 'file'
            ? observation.response
            : await this.config
                .getFileSystemService()
                .readTextFile({ path: params.file_path });
        if (fileInfo._meta?.bom !== undefined) {
          useBOM = fileInfo._meta.bom;
        } else {
          useBOM =
            fileInfo.content.length > 0 &&
            fileInfo.content.codePointAt(0) === 0xfeff;
        }
        detectedEncoding = fileInfo._meta?.encoding || 'utf-8';
        // Normalize line endings to LF for consistent processing.
        // `rawContent` keeps the bytes as read: the normalization above is for
        // matching and the diff, and it must not reach disk (see
        // applyReplacementPreservingLineEndings).
        rawContent = fileInfo.content;
        currentContent = fileInfo.content.replace(/\r\n/g, '\n');
        fileExists = true;
        // Encoding and BOM are returned from the same I/O pass, avoiding redundant reads.
      } catch (err: unknown) {
        if (!isNodeError(err) || err.code !== 'ENOENT') {
          // Rethrow unexpected FS errors (permissions, etc.)
          throw err;
        }
        fileExists = false;
      }
    }

    // Post-read freshness re-check. The pre-read checkPriorRead above
    // and readTextFile are two separate syscalls; if the file is
    // modified between them, currentContent reflects post-write bytes
    // the model never saw and any edit applied to it would still be
    // a stale-write. Re-running checkPriorRead here closes the TOCTOU
    // window: a stale state now (mtime/size drifted) means we read
    // bytes the cache no longer trusts, and we reject before
    // returning a CalculatedEdit that the call sites would honour.
    if (fileExists && !this.config.getFileReadCacheDisabled()) {
      const postDecision = await checkPriorRead(
        this.config.getFileReadCache(),
        params.file_path,
        'editing',
        {
          expectExisting: true,
          ...(recoveredFromStale && staleSnapshot
            ? { expectedStaleSnapshot: staleSnapshot }
            : {}),
        },
      );
      if (!postDecision.ok) {
        // Forensic trail for post-read TOCTOU rejections. These are
        // rare ("file changed between stat and read") and the model
        // self-heals by re-reading, so without a debug record an
        // operator investigating "why did this Edit fail once?" has
        // nothing to grep.
        debugLogger.warn('post-read TOCTOU rejection', {
          path: params.file_path,
          reason: postDecision.type,
        });
        return {
          currentContent: null,
          contentForWrite: '',
          occurrences: 0,
          error: {
            display: postDecision.displayMessage,
            raw: postDecision.rawMessage,
            type: postDecision.type,
          },
          isNewFile: false,
          encoding: 'utf-8',
          bom: false,
        };
      }
    }

    let matchOffsets: number[] | undefined;
    let lineBasedMatch = false;
    if (recoveredFromStale) {
      // Stale recovery permits exact literal unique matching only — do not
      // apply fuzzy whitespace, curly-quote, or Unicode escape normalization.
      finalOldString = finalOldString.replace(/\r\n/g, '\n');
      finalNewString = finalNewString.replace(/\r\n/g, '\n');
    } else {
      const normalizedStrings = normalizeEditStrings(
        currentContent,
        finalOldString,
        finalNewString,
      );
      finalOldString = normalizedStrings.oldString;
      finalNewString = normalizedStrings.newString;
      lineBasedMatch = Boolean(normalizedStrings.lineBasedMatch);
    }

    if (finalOldString === '' && !fileExists) {
      // Creating a new file
      isNewFile = true;
    } else if (!fileExists) {
      if (recoveredFromStale && staleRejection) {
        error = {
          display: staleRejection.displayMessage,
          raw: staleRejection.rawMessage,
          type: staleRejection.type,
        };
      } else {
        // Trying to edit a nonexistent file (and old_string is not empty)
        error = {
          display: `File not found. Cannot apply edit. Use an empty old_string to create a new file.`,
          raw: `File not found: ${params.file_path}`,
          type: ToolErrorType.FILE_NOT_FOUND,
        };
      }
    } else if (currentContent !== null) {
      if (recoveredFromStale) {
        const rawOccurrences = countOccurrences(currentContent, finalOldString);
        if (rawOccurrences === 1) {
          finalOldString = maybeAugmentOldStringForDeletion(
            currentContent,
            finalOldString,
            finalNewString,
            false,
          );
          occurrences = countOccurrences(currentContent, finalOldString);
        } else {
          occurrences = 0;
        }
      } else {
        finalOldString = maybeAugmentOldStringForDeletion(
          currentContent,
          finalOldString,
          finalNewString,
          lineBasedMatch,
        );

        if (lineBasedMatch) {
          matchOffsets = findLineBasedMatchOffsets(
            currentContent,
            finalOldString,
          );
        }
        occurrences =
          matchOffsets?.length ??
          countOccurrences(currentContent, finalOldString);
      }
      if (
        recoveredFromStale &&
        staleRejection &&
        (occurrences !== 1 || finalOldString === finalNewString)
      ) {
        error = {
          display: staleRejection.displayMessage,
          raw: staleRejection.rawMessage,
          type: staleRejection.type,
        };
      } else if (params.old_string === '') {
        // Error: Trying to create a file that already exists
        error = {
          display: `Failed to edit. Attempted to create a file that already exists.`,
          raw: `File already exists, cannot create: ${params.file_path}`,
          type: ToolErrorType.ATTEMPT_TO_CREATE_EXISTING_FILE,
        };
      } else if (occurrences === 0) {
        error = {
          display: `Failed to edit, could not find the string to replace.`,
          raw: `Failed to edit, 0 occurrences found for old_string in ${params.file_path}. No edits made. The exact text in old_string was not found. Ensure you're not escaping content incorrectly and check whitespace, indentation, and context. Use ${ReadFileTool.Name} tool to verify.`,
          type: ToolErrorType.EDIT_NO_OCCURRENCE_FOUND,
        };
      } else if (!replaceAll && occurrences > 1) {
        error = {
          display: `Failed to edit because the text matches multiple locations. Provide more context or set replace_all to true.`,
          raw: `Failed to edit. Found ${occurrences} occurrences for old_string in ${params.file_path} but replace_all was not enabled.`,
          type: ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
        };
      } else if (finalOldString === finalNewString) {
        error = {
          display: `No changes to apply. The old_string and new_string are identical.`,
          raw: `No changes to apply. The old_string and new_string are identical in file: ${params.file_path}`,
          type: ToolErrorType.EDIT_NO_CHANGE,
        };
      }
    } else {
      // Should not happen if fileExists and no exception was thrown, but defensively:
      error = {
        display: `Failed to read content of file.`,
        raw: `Failed to read content of existing file: ${params.file_path}`,
        type: ToolErrorType.READ_CONTENT_FAILURE,
      };
    }

    const newContent = !error
      ? applyReplacement(
          currentContent,
          finalOldString,
          finalNewString,
          isNewFile,
          matchOffsets,
        )
      : (currentContent ?? '');

    // The bytes that go to disk, spliced out of the content as read. For a
    // local edit to a mixed-ending file, bytes outside the matched span remain
    // unchanged. An inline editor replacement can span the whole file; that
    // case keeps the previous writer's file-wide CRLF behavior.
    const contentForWrite =
      !error && !isNewFile && rawContent !== null && currentContent !== null
        ? applyReplacementPreservingLineEndings(
            rawContent,
            currentContent,
            finalOldString,
            finalNewString,
            matchOffsets,
          )
        : newContent;

    // `currentContent` and `newContent` are both the LF-normalized view, but the
    // bytes that reach disk are `contentForWrite`. Those two can disagree about
    // whether anything changed: on a mixed-ending file, re-joining a span with
    // the ending it already carries reproduces the original bytes exactly. Gate
    // on the bytes as well, or the tool reports success, rewrites an identical
    // file, and takes a history backup for a change nobody made.
    if (
      !error &&
      fileExists &&
      (currentContent === newContent ||
        (rawContent !== null && contentForWrite === rawContent))
    ) {
      error = {
        // Phrased over the file's contents rather than the normalized view,
        // because the second branch above fires when only the bytes agree.
        display: `No changes to apply. The edit does not change the file's contents.`,
        raw: `No changes to apply. The edit does not change the file's contents in file: ${params.file_path}`,
        type: ToolErrorType.EDIT_NO_CHANGE,
      };
    }

    // Scan the full resulting content, not just new_string, so a secret split
    // across multiple edits (each fragment alone undetectable) is still caught.
    // Keep the normalized scan, and also check the exact write payload if it
    // differs. Normalization is useful for matching, not a trust boundary.
    if (!error) {
      const projectRoot = this.config.getProjectRoot();
      const checkSecrets = this.config.getFileSystemService().textFileIo
        ? checkWorkspaceTeamMemorySecrets
        : checkTeamMemorySecrets;
      const teamMemoryError =
        checkSecrets(params.file_path, newContent, projectRoot) ??
        (newContent !== contentForWrite
          ? checkSecrets(params.file_path, contentForWrite, projectRoot)
          : null);
      if (teamMemoryError) {
        // If the secret is already in the on-disk file, this edit can't clear it
        // — tell the user to remove the committed secret, not just retry.
        const preExisting =
          currentContent !== null &&
          (this.config.getFileSystemService().textFileIo
            ? checkWorkspaceTeamMemorySecrets
            : checkTeamMemorySecrets)(
            params.file_path,
            currentContent,
            this.config.getProjectRoot(),
          ) !== null;
        const message = preExisting
          ? `${teamMemoryError} Note: the secret already exists in the current file content, so removing it from your edit alone is not enough — delete the committed secret from the file.`
          : teamMemoryError;
        error = {
          display: message,
          raw: message,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        };
      }
    }

    if (!error) {
      const topicMemoryError = managedMemoryTopicWriteError(
        params.file_path,
        newContent,
        this.config.getProjectRoot(),
        {
          owner,
          followAliases: !this.config.getFileSystemService().textFileIo,
        },
      );
      if (topicMemoryError) {
        error = {
          display: topicMemoryError,
          raw: topicMemoryError,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        };
      }
    }

    return {
      currentContent,
      rawContent,
      contentForWrite,
      sandboxFileVersion,
      projectMemoryRoot,
      owner,
      occurrences,
      error,
      isNewFile,
      bom:
        useBOM &&
        isManagedMemoryTopicPath(
          params.file_path,
          this.config.getProjectRoot(),
          {
            owner,
            followAliases: !this.config.getFileSystemService().textFileIo,
          },
        )
          ? false
          : useBOM,
      encoding: detectedEncoding,
      recoveredFromStale,
      staleSnapshot,
    };
  }

  /**
   * A write into the worktree of a fix of /autofix-pr running in the
   * background, by anyone but its own agent, is the user's to approve: that
   * agent builds and runs what is there without asking.
   */
  requiresUserInteraction(): boolean {
    return (
      // As written: resolved as the kernel will.
      backgroundFixHolding(this.params.file_path, getCurrentAgentId()) !==
      undefined
    );
  }

  /**
   * Edit operations always need user confirmation, except for the private
   * managed auto-memory files (user/project) which are written autonomously.
   * Team memory is shared and committed to the repo, so it is NOT auto-allowed
   * like the private tiers — edits default to 'ask'. (In AUTO_EDIT/YOLO the user
   * has globally opted into auto-approval; team writes still surface in the git
   * diff for review before commit.)
   */
  async getDefaultPermission(): Promise<PermissionDecision> {
    if (this.config.getFileSystemService().textFileIo) return 'ask';
    const projectRoot = this.config.getProjectRoot();
    const filePath = path.resolve(this.params.file_path);
    if (isTeamAutoMemPath(filePath, projectRoot)) {
      return 'ask';
    }
    if (
      isAnyAutoMemPath(
        filePath,
        projectRoot,
        this.config.getProjectMemoryOwner?.(),
      )
    ) {
      return 'allow';
    }
    return 'ask';
  }

  /**
   * Constructs the edit diff confirmation details.
   */
  async getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    let editData: CalculatedEdit;
    try {
      editData = await this.calculateEdit(this.params, undefined, abortSignal);
    } catch (error) {
      if (abortSignal.aborted) {
        throw error;
      }
      const errorMsg =
        isNodeError(error) && error.code === 'EISDIR'
          ? `Target is a directory, not a file: ${this.params.file_path} (${error.code})`
          : getErrorMessage(error);
      throw new Error(`Error preparing edit: ${errorMsg}`);
    }

    if (editData.error) {
      // Use the full `raw` message, not the short `display` form:
      // the scheduler propagates `error.message` straight into the
      // model-facing tool response. `raw` carries the remediation
      // detail (file path, stale-vs-unread distinction, "without
      // offset / limit / pages" hint) that `execute()` already
      // surfaces — confirmation-required flows should not lose it.
      throw new StructuredToolError(editData.error.raw, editData.error.type);
    }

    const preview = previewContents(
      editData,
      editData.contentForWrite.replace(/\r\n/g, '\n'),
    );
    this.confirmationCompleted = true;
    this.confirmedStaleSnapshot = editData.staleSnapshot;

    const fileName = path.basename(this.params.file_path);
    const fileDiff = createPatchSmart(
      fileName,
      preview.originalContent ?? '',
      preview.newContent,
      'Current',
      'Proposed',
    );
    const confirmationDetails: ToolEditConfirmationDetails = {
      type: 'edit',
      title: `Confirm Edit: ${shortenPath(makeRelative(this.params.file_path, this.config.getTargetDir()))}`,
      fileName,
      filePath: this.params.file_path,
      fileDiff,
      ...preview,
      ...(editData.recoveredFromStale
        ? {
            warnings: [
              'The file changed since the last Read. Review the current diff before approving.',
            ],
          }
        : {}),
      onConfirm: async (outcome: ToolConfirmationOutcome) => {
        if (outcome === ToolConfirmationOutcome.ProceedAlways) {
          this.config.setApprovalMode(ApprovalMode.AUTO_EDIT);
        }
      },
    };
    return confirmationDetails;
  }

  getDescription(): string {
    const relativePath = makeRelative(
      this.params.file_path,
      this.config.getTargetDir(),
    );
    if (this.params.old_string === '') {
      return `Create ${shortenPath(relativePath)}`;
    }

    if (this.params.old_string === this.params.new_string) {
      return `No file changes to ${shortenPath(relativePath)}`;
    }
    return shortenPath(relativePath);
  }

  /**
   * Executes the edit operation with the given parameters.
   * @param params Parameters for the edit operation
   * @returns Result of the edit operation
   */
  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      const io = this.config.getFileSystemService().textFileIo;
      return io
        ? await io.withMutation(this.params.file_path, signal, (mutation) =>
            this.executeObserved(signal, mutation),
          )
        : await this.executeObserved(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return this.writeFailure(error);
    }
  }

  private async executeObserved(
    signal: AbortSignal,
    mutation?: TextFileMutation,
  ): Promise<ToolResult> {
    let editData: CalculatedEdit;
    try {
      editData = await this.calculateEdit(
        this.params,
        mutation?.original,
        signal,
      );
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      const errorMsg = getErrorMessage(error);
      return {
        llmContent: `Error preparing edit: ${errorMsg}`,
        returnDisplay: `Error preparing edit: ${errorMsg}`,
        error: {
          message: errorMsg,
          type: ToolErrorType.EDIT_PREPARATION_FAILURE,
        },
      };
    }

    if (editData.error) {
      return {
        llmContent: editData.error.raw,
        returnDisplay: `Error: ${editData.error.display}`,
        error: {
          message: editData.error.raw,
          type: editData.error.type,
        },
      };
    }

    try {
      // Backup the pre-edit content BEFORE the final freshness check.
      // Mirrors the upstream `claude-code/src/tools/FileEditTool` ordering,
      // which has an explicit comment on the equivalent block:
      //
      //   "These awaits must stay OUTSIDE the critical section below — a
      //    yield between the staleness check and writeTextContent lets
      //    concurrent edits interleave."
      //
      // `trackEdit` does `stat` + `copyFile` and on large files can take
      // hundreds of milliseconds. The previous ordering ran it AFTER
      // `checkPriorRead` and before `writeTextFile`, which widened the
      // already-acknowledged stat-then-write window from "two adjacent
      // syscalls" to "freshness check → potentially-multi-second backup →
      // write". An external mutation landing inside the backup window was
      // therefore no longer detected before the write clobbered it.
      //
      // Backing up first is safe: backups are idempotent (deterministic
      // `{hash}@v{version}` filename) and per-snapshot. If the freshness
      // check below then rejects the edit, we keep an unused-but-correct
      // backup of the pre-edit state — not corrupt state. The next
      // makeSnapshot will reuse it if the file is unchanged.
      let recordFileEdit: RecordFileEdit | undefined;
      try {
        recordFileEdit = await this.config
          .getFileHistoryService()
          .trackEdit(this.params.file_path);
      } catch {
        // File history is best-effort; never block core tool operations.
      }

      // Final pre-write freshness check. calculateEdit() ran a
      // post-read check, but execute() can be called arbitrarily
      // long after that (user approval, modify-and-confirm, etc.).
      // Between the post-read check and the writeTextFile below,
      // an external mutation could land and be silently overwritten.
      // This last guard tightens the window from "post-read →
      // writeTextFile (unbounded)" to "stat → writeTextFile (two
      // adjacent syscalls)".
      //
      // It does NOT eliminate the race. A concurrent writer that
      // lands between this stat and the writeTextFile call below
      // can still be clobbered. Atomic replacement is not compare-and-swap;
      // the sandbox worker rechecks the prepared version before commit,
      // but strict protection against concurrent writers requires locking.
      //
      // Run unconditionally (not gated on `editData.isNewFile`):
      // `isNewFile` was decided back in calculateEdit, but a file
      // could be created in the gap between then and now and a
      // confirmation-pending Edit would otherwise clobber it
      // without enforcement. ENOENT inside checkPriorRead returns
      // ok:true so genuine new-file creation is unaffected.
      if (!this.config.getFileReadCacheDisabled()) {
        const expectedStaleSnapshot =
          this.confirmedStaleSnapshot ?? editData.staleSnapshot;
        const writeDecision = await checkPriorRead(
          this.config.getFileReadCache(),
          this.params.file_path,
          'editing',
          // For an in-place edit (`!isNewFile`), the file existed at
          // read time and must still exist now — an ENOENT here
          // means the original target disappeared and we should
          // reject rather than fall through to a new-file write
          // that would silently re-create a file from stale bytes.
          // For genuine new-file creation, ENOENT is the expected
          // pre-write state (ok:true → writeTextFile creates).
          {
            expectExisting: !editData.isNewFile,
            ...(editData.recoveredFromStale && expectedStaleSnapshot
              ? { expectedStaleSnapshot }
              : {}),
          },
        );
        if (!writeDecision.ok) {
          debugLogger.warn('pre-write TOCTOU rejection', {
            path: this.params.file_path,
            reason: writeDecision.type,
          });
          return {
            llmContent: writeDecision.rawMessage,
            returnDisplay: `Error: ${writeDecision.displayMessage}`,
            error: {
              message: writeDecision.rawMessage,
              type: writeDecision.type,
            },
          };
        }
      }

      // Create parent directories AFTER the pre-write enforcement
      // check passes. Doing it before would leak intermediate
      // directories on the failure path — a real (if minor) FS
      // litter that the previous order created on every rejected
      // edit.
      if (
        !mutation &&
        !editData.projectMemoryRoot &&
        !(executionLauncherEnabled || this.config.getShellExecutionSandbox?.())
      ) {
        this.ensureParentDirectoriesExist(this.params.file_path);
      }

      // For new files, apply default file encoding setting
      // For existing files, preserve the original encoding (BOM and charset)
      let committedStats: Stats | undefined;
      const write = async (params: Parameters<typeof writeRuntimeFile>[1]) => {
        if (mutation) {
          committedStats = await mutation.write(params);
        } else if (editData.projectMemoryRoot) {
          await commitProjectMemoryWrite(
            editData.projectMemoryRoot,
            params.path,
            editData.sandboxFileVersion,
            await encodeTextFileContentAsync(
              params.path,
              params.content,
              params._meta,
            ),
            editData.owner,
          );
        } else {
          await writeRuntimeFile(
            this.config,
            params,
            editData.sandboxFileVersion,
            signal,
          );
        }
        await recordFileEdit?.(
          editData.currentContent,
          params.content,
          params._meta,
        );
      };
      if (editData.isNewFile) {
        const userEncoding = this.config.getDefaultFileEncoding();
        let useBOM = false;
        if (userEncoding === FileEncoding.UTF8_BOM) {
          useBOM = true;
        } else if (userEncoding === undefined) {
          // No explicit setting: auto-detect (e.g. .ps1 on non-UTF-8 Windows)
          useBOM = needsUtf8Bom(this.params.file_path);
        }
        if (
          useBOM &&
          isManagedMemoryTopicPath(
            this.params.file_path,
            this.config.getProjectRoot(),
            {
              owner: editData.owner,
              followAliases: !this.config.getFileSystemService().textFileIo,
            },
          )
        ) {
          useBOM = false;
        }
        await write({
          path: this.params.file_path,
          content: editData.contentForWrite,
          toolWriteOrigin: 'edit',
          _meta: {
            bom: useBOM,
          },
        });
      } else {
        await write({
          path: this.params.file_path,
          content: editData.contentForWrite,
          toolWriteOrigin: 'edit',
          _meta: {
            bom: editData.bom,
            encoding: editData.encoding,
            // The write payload already has the intended line endings, including
            // mixed endings in existing files; do not re-expand .bat/.cmd on Windows.
            preserveLineEndings: true,
          },
        });
      }

      const newContent = editData.contentForWrite.replace(/\r\n/g, '\n');

      // Track AI contribution for commit attribution
      if (!mutation && !this.params.modified_by_user) {
        this.config
          .getCommitAttributionService?.()
          .recordEdit(
            this.params.file_path,
            editData.currentContent,
            newContent,
          );
      }

      // A recovered write preserves unread external bytes. Carry that state
      // explicitly onto the post-write inode so subsequent Edit uses recovery
      // guards and WriteFile waits for an actual Read.
      let postWriteSizeBytes: number | undefined;
      try {
        if (mutation && !committedStats)
          throw new Error('Scoped file write returned no committed stats.');
        const postWriteStats = mutation
          ? committedStats!
          : fs.statSync(this.params.file_path);
        postWriteSizeBytes = postWriteStats.size;
        this.config
          .getFileReadCache()
          .recordWrite(
            this.params.file_path,
            postWriteStats,
            editData.recoveredFromStale
              ? { readBaselineNeedsRefresh: true }
              : {},
          );
        if (this.params.modified_by_user) {
          // The bounded result may omit user-authored bytes. A partial Read
          // must not make a later full Read quote those bytes from history.
          this.config
            .getFileReadCache()
            .markReadEvictedFromHistory(postWriteStats);
        }
      } catch (error) {
        if (mutation) throw error;
        // Non-fatal: leaving a stale entry is preferable to failing
        // the user-visible Edit on a transient stat failure. The
        // entry's mtime/size still does not match the on-disk bytes
        // post-write, so the next ReadFile will report stale and
        // refresh the entry.
      }

      if (editData.recoveredFromStale) {
        debugLogger.debug('stale edit recovery', {
          path: this.params.file_path,
        });
      }

      const fileName = path.basename(this.params.file_path);
      const originallyProposedContent =
        this.params.ai_proposed_content || newContent;
      const preview = previewContents(editData, newContent);
      const patch = createPatchAndDiffStat(
        fileName,
        editData.currentContent ?? '',
        originallyProposedContent,
        newContent,
        'Current',
        'Proposed',
      );
      const fileDiff =
        preview.originalContent === editData.currentContent &&
        preview.newContent === newContent
          ? patch.fileDiff
          : createPatchSmart(
              fileName,
              preview.originalContent ?? '',
              preview.newContent,
              'Current',
              'Proposed',
            );
      const displayResult: FileDiff = {
        fileDiff,
        fileName,
        filePath: this.params.file_path,
        ...preview,
        diffStat: patch.diffStat,
      };

      // Log file operation for telemetry (without diff_stat to avoid double-counting)
      const mimetype = getSpecificMimeType(this.params.file_path);
      const programmingLanguage = getLanguageFromFilePath(
        this.params.file_path,
      );
      const extension = path.extname(this.params.file_path);
      const operation = editData.isNewFile
        ? FileOperation.CREATE
        : FileOperation.UPDATE;

      logFileOperation(
        this.config,
        new FileOperationEvent(
          EditTool.Name,
          operation,
          newContent.split('\n').length,
          mimetype,
          extension,
          programmingLanguage,
        ),
      );

      const llmSuccessMessageParts = [
        editData.isNewFile
          ? `Created new file: ${this.params.file_path} with provided content.`
          : `The file: ${this.params.file_path} has been updated.`,
      ];

      if (editData.recoveredFromStale) {
        llmSuccessMessageParts.push(
          `Note: The file had been modified since it was last read in this session, but \`old_string\` still matched uniquely and the edit was applied. Other content may have changed; Read the file before using WriteFile. Further Edits still use recovery checks.`,
        );
      }

      const artifact = buildWorkspaceArtifactCandidate(
        this.config,
        this.params.file_path,
        {
          recordAsArtifact: this.params.record_as_artifact,
          sizeBytes: postWriteSizeBytes,
        },
      );
      if (artifact && !artifact.updateOnly) {
        llmSuccessMessageParts.push(
          formatRecordArtifactReminder(artifact.workspacePath),
        );
      }

      if (this.params.modified_by_user) {
        llmSuccessMessageParts.push(
          `User modified the \`new_string\` content before approving.`,
        );
      }
      if (this.params.modified_by_user || editData.recoveredFromStale) {
        const snippetResult = extractEditSnippet(
          editData.currentContent ?? '',
          newContent,
        );
        if (snippetResult && snippetResult.content.length <= 8_000) {
          const snippetText = `Showing lines ${snippetResult.startLine}-${snippetResult.endLine} of ${snippetResult.totalLines} from the edited file:\n\n---\n\n${snippetResult.content}`;
          llmSuccessMessageParts.push(snippetText);
        } else {
          llmSuccessMessageParts.push(
            'Use Read to inspect the updated content.',
          );
        }
      }

      return {
        ...codeModeFields(() => ({
          created: editData.isNewFile,
          ...(!editData.isNewFile && { replacements: editData.occurrences }),
          ...(editData.recoveredFromStale && { recoveredFromStale: true }),
          ...(this.params.modified_by_user && { modifiedByUser: true }),
        })),
        llmContent: llmSuccessMessageParts.join(' '),
        returnDisplay: displayResult,
        ...(artifact ? { artifacts: [artifact] } : {}),
      };
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  private writeFailure(error: unknown): ToolResult {
    const errorMsg = getErrorMessage(error);
    return {
      llmContent: `Error executing edit: ${errorMsg}`,
      returnDisplay: `Error writing file: ${errorMsg}`,
      error: {
        message: errorMsg,
        type:
          isNodeError(error) &&
          error.code === 'ESTALE' &&
          (executionLauncherEnabled || this.config.getShellExecutionSandbox?.())
            ? ToolErrorType.FILE_CHANGED_SINCE_READ
            : isNodeError(error) && error.code === 'EISDIR'
              ? ToolErrorType.TARGET_IS_DIRECTORY
              : ToolErrorType.FILE_WRITE_FAILURE,
      },
    };
  }

  /**
   * Creates parent directories if they don't exist
   */
  private ensureParentDirectoriesExist(filePath: string): void {
    const dirName = path.dirname(filePath);
    if (!fs.existsSync(dirName)) {
      fs.mkdirSync(dirName, { recursive: true });
    }
  }
}

/**
 * Implementation of the Edit tool logic
 */
export class EditTool
  extends BaseDeclarativeTool<EditToolParams, ToolResult>
  implements ModifiableDeclarativeTool<EditToolParams>
{
  static readonly Name = ToolNames.EDIT;
  override readonly codeModeResultSignature =
    'created?: boolean; replacements?: number; recoveredFromStale?: boolean; modifiedByUser?: boolean';
  constructor(private readonly config: Config) {
    super(
      EditTool.Name,
      ToolDisplayNames.EDIT,
      `Replaces exact text in a file. Read the file's current contents with ${ReadFileTool.Name} before replacing text. Use an absolute path and pass literal old and new text, preserving whitespace and indentation.

By default, include enough context for one exact match. No match is an error. Multiple matches are an error unless \`replace_all\` is true, which replaces every occurrence.

The user may modify \`new_string\`. The response reports any such change.`,
      Kind.Edit,
      {
        properties: {
          file_path: {
            description:
              "The absolute path to the file to modify. Must start with '/'.",
            type: 'string',
          },
          old_string: {
            description:
              'The exact literal text to replace, preferably unescaped. For single replacements (default), include enough context to uniquely identify the target, matching whitespace and indentation precisely. If this string is not the exact literal text (i.e. you escaped it) or does not match exactly, the tool will fail.',
            type: 'string',
          },
          new_string: {
            description:
              'The exact literal text to replace `old_string` with, preferably unescaped. Provide the EXACT text. Ensure the resulting code is correct and idiomatic.',
            type: 'string',
          },
          replace_all: {
            type: 'boolean',
            description:
              'Replace all occurrences of old_string (default false).',
          },
          record_as_artifact: {
            type: 'boolean',
            description: RECORD_AS_ARTIFACT_DESCRIPTION,
          },
        },
        required: ['file_path', 'old_string', 'new_string'],
        type: 'object',
      },
    );
  }

  /**
   * Validates the parameters for the Edit tool
   * @param params Parameters to validate
   * @returns Error message string or null if valid
   */
  protected override validateToolParamValues(
    params: EditToolParams,
  ): string | null {
    // Normalize shell-escaped paths (e.g. "my\ file.txt" → "my file.txt")
    // that may reach the LLM via at-completion or manual typing.
    params.file_path = unescapePath(params.file_path.trim());

    if (!params.file_path) {
      return "The 'file_path' parameter must be non-empty.";
    }

    if (!path.isAbsolute(params.file_path)) {
      return `File path must be absolute: ${params.file_path}`;
    }
    const indexError = managedMemoryIndexWriteError(
      params.file_path,
      this.config.getProjectRoot(),
      {
        owner: this.config.getProjectMemoryOwner?.(),
        followAliases: !this.config.getFileSystemService().textFileIo,
      },
    );
    if (indexError) return indexError;

    const teamMemoryError = (
      this.config.getFileSystemService().textFileIo
        ? checkWorkspaceTeamMemorySecrets
        : checkTeamMemorySecrets
    )(params.file_path, params.new_string ?? '', this.config.getProjectRoot());
    if (teamMemoryError) {
      return teamMemoryError;
    }

    return null;
  }

  protected createInvocation(
    params: EditToolParams,
  ): ToolInvocation<EditToolParams, ToolResult> {
    return new EditToolInvocation(this.config, params);
  }

  override toAutoClassifierInput(
    params: EditToolParams,
  ): Record<string, unknown> {
    const oldStr = params.old_string ?? '';
    const newStr = params.new_string ?? '';
    // 300 chars is enough headroom for the classifier to spot a malicious
    // registry / shell / env line that hides behind a benign-looking
    // prefix (~80 chars). In-workspace edits take the acceptEdits fast-
    // path and never reach this projection; the preview is therefore
    // only consulted for the smaller set of out-of-workspace writes
    // (~/.npmrc, /etc/hosts, etc.) — exactly the case where the
    // classifier needs the longer window.
    return {
      file_path: params.file_path,
      old_string_preview: oldStr.slice(0, 300),
      new_string_preview: newStr.slice(0, 300),
      old_string_truncated: oldStr.length > 300,
      new_string_truncated: newStr.length > 300,
      lines_changed:
        (newStr.match(/\n/g)?.length ?? 0) - (oldStr.match(/\n/g)?.length ?? 0),
    };
  }

  getModifyContext(signal: AbortSignal): ModifyContext<EditToolParams> {
    return {
      getFilePath: (params: EditToolParams) => params.file_path,
      getCurrentContent: async (params: EditToolParams): Promise<string> => {
        const observation = await this.config
          .getFileSystemService()
          .textFileIo?.inspect(params.file_path, signal);
        if (observation)
          return observation.kind === 'file'
            ? observation.response.content
            : '';
        const fileExists = await isFilefileExists(params.file_path);
        if (fileExists) {
          try {
            const { content } = await this.config
              .getFileSystemService()
              .readTextFile({ path: params.file_path });
            return content;
          } catch (err) {
            if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
            return '';
          }
        } else {
          return '';
        }
      },
      getProposedContent: async (params: EditToolParams): Promise<string> => {
        const observation = await this.config
          .getFileSystemService()
          .textFileIo?.inspect(params.file_path, signal);
        let currentContent: string;
        if (observation) {
          if (observation.kind === 'missing') return '';
          currentContent = observation.response.content;
        } else if (fs.existsSync(params.file_path)) {
          try {
            const { content } = await this.config
              .getFileSystemService()
              .readTextFile({ path: params.file_path });
            currentContent = content;
          } catch (err) {
            if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
            return '';
          }
        } else {
          return '';
        }
        const originalContent = currentContent;
        const lineEnding = detectLineEnding(currentContent);
        currentContent = currentContent.replace(/\r\n/g, '\n');
        const normalized = normalizeEditStrings(
          currentContent,
          params.old_string,
          params.new_string,
        );
        const oldString = maybeAugmentOldStringForDeletion(
          currentContent,
          normalized.oldString,
          normalized.newString,
          normalized.lineBasedMatch,
        );
        const proposed = applyReplacement(
          currentContent,
          oldString,
          normalized.newString,
          params.old_string === '' && currentContent === '',
          normalized.lineBasedMatch
            ? findLineBasedMatchOffsets(currentContent, oldString)
            : undefined,
        );
        if (proposed === currentContent) return originalContent;
        return lineEnding === 'crlf'
          ? ensureCrlfLineEndings(proposed)
          : proposed;
      },
      createUpdatedParams: (
        oldContent: string,
        modifiedProposedContent: string,
        originalParams: EditToolParams,
      ): EditToolParams => ({
        ...originalParams,
        ai_proposed_content: oldContent,
        old_string: oldContent,
        new_string: modifiedProposedContent,
        modified_by_user: true,
      }),
    };
  }
}
