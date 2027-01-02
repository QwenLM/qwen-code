/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import type { AttachmentData, AttachmentToolUseContext } from '../types.js';
import { systemReminder } from '../message-helpers.js';
import { normalizePath } from '../../utils/paths.js';
import type { MemoryFileReadState } from '../../utils/memoryDiscovery.js';
import { isAbsolute } from 'node:path';

/**
 * Newly discovered memory files since last turn (JIT / delta).
 * Emitted when new AGENTS.md files are discovered during file access.
 * Startup memory (global/plugin/project/local) is no longer emitted as
 * attachments — it is injected ephemerally via prependUserContext().
 */
export class RelevantMemoriesAttachment extends BaseAttachment {
  readonly type = 'relevant_memories' as const;
  declare files: Array<{
    filePath: string;
    content: string;
    memoryType: string;
    /** Scope of a path-triggered rule, used when projecting retained history. */
    ruleGlobs?: string[];
    /** Matching base retained for rules loaded from plugin cache directories. */
    ruleGlobBaseDir?: string;
    /** Rule identity for manifest paths outside the project rules directory. */
    rule?: true;
    /** Raw discovery version for change detection after resume/compaction. */
    readState?: MemoryFileReadState;
    /** Local companion instructions have a separate allocation. */
    unbudgeted?: true;
  }>;

  constructor(data: AttachmentData<RelevantMemoriesAttachment>) {
    super(data);
  }

  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    const files = Array.isArray(this.files) ? this.files : [];
    for (const file of files) {
      if (!file || typeof file !== 'object') continue;
      if (typeof file.filePath === 'string') {
        const filePath =
          file.rule === true ? normalizePath(file.filePath) : file.filePath;
        ctx.loadedNestedMemoryPaths.add(filePath);
        const previous = ctx.readFileState.get(filePath);
        if (file.rule === true && typeof file.content === 'string') {
          const baseline = file.readState;
          const validBaseline =
            baseline &&
            typeof baseline.content === 'string' &&
            Number.isFinite(baseline.timestamp);
          const imports =
            validBaseline && Array.isArray(baseline.imports)
              ? baseline.imports
                  .filter(
                    (f) =>
                      f &&
                      typeof f.filePath === 'string' &&
                      isAbsolute(f.filePath) &&
                      typeof f.content === 'string' &&
                      Number.isFinite(f.timestamp),
                  )
                  .map((f) => ({ ...f, filePath: normalizePath(f.filePath) }))
              : [];
          (ctx.pluginRuleReadStates ??= new Map()).set(filePath, {
            content: validBaseline ? baseline.content : file.content,
            timestamp: validBaseline ? baseline.timestamp : 0,
            ...(imports.length ? { imports } : {}),
            ...(Array.isArray(file.ruleGlobs)
              ? {
                  ruleGlobs: file.ruleGlobs.filter(
                    (glob) => typeof glob === 'string',
                  ),
                }
              : {}),
          });
          // Legacy attachments have no raw version. Keep their disclosed body
          // as a conservative diff baseline; never substitute current disk data.
          if (!previous || previous.autoInjectedPluginRule)
            ctx.readFileState.set(filePath, {
              content: validBaseline ? baseline.content : file.content,
              timestamp: validBaseline ? baseline.timestamp : 0,
              offset: undefined,
              limit: undefined,
              autoInjectedMemory: true,
              autoInjectedPluginRule: true,
              isPartialView: true,
            });
        }
      }
    }
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.files.length === 0) return [];
    const sections = this.files
      .map((f) => `Memory: ${f.filePath}:\n\n${f.content}`)
      .join('\n\n');
    return [systemReminder(sections)];
  }
}

/**
 * Session memory snapshot from the compression pipeline.
 * Contains the markdown summary produced by the session memory background fork.
 * Uses delta logic: only emitted when the snapshot changes.
 */
/** Legacy transcript payload. Retained for reading older sessions; no runtime producer. */
export class CurrentSessionMemoryAttachment extends BaseAttachment {
  readonly type = 'current_session_memory' as const;
  /** Markdown summary produced by the session memory background fork. */
  declare snapshot: string;

  constructor(data: AttachmentData<CurrentSessionMemoryAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [systemReminder(this.snapshot)];
  }
}
