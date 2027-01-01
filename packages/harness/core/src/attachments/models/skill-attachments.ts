/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import type {
  AttachmentData,
  AttachmentToolUseContext,
} from '../types.js';
import { SKILL_TOOL_NAME } from '../../tools/definitions/base-declarations.js';
import { systemReminder } from '../message-helpers.js';
import { normalizeSkillMetadataText } from '../../skills/skill-presentation.js';

export interface SkillListingFingerprint {
  digest: string;
  /** Digest of the exact entry delivered after truncation and budget allocation. */
  displayDigest?: string;
}

/** A full listing or incremental availability update for the agent. */
export class SkillListingAttachment extends BaseAttachment {
  readonly type = 'skill_listing' as const;
  declare content: string;
  /** Stable identities used to restore delta state without parsing display text. */
  declare names: string[];
  /** Optional digests used to restore the listing baseline. */
  declare fingerprints?: Array<SkillListingFingerprint & { name: string }>;
  /** Previously announced skills that are now unavailable. */
  declare removedNames?: string[];
  declare skillCount: number;
  declare isInitial: boolean;

  constructor(data: AttachmentData<SkillListingAttachment>) {
    super(data);
  }

  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    const scope = ctx.agentId ?? 'main';
    const fingerprints =
      ctx.sentSkillFingerprints.get(scope) ??
      new Map<string, SkillListingFingerprint | string | undefined>();
    if (this.isInitial === true) fingerprints.clear();
    for (const name of this.removedNames ?? []) fingerprints.delete(name);
    const delivered = new Map<string, SkillListingFingerprint | string>();
    if (Array.isArray(this.fingerprints)) {
      for (const entry of this.fingerprints) {
        if (typeof entry?.name === 'string' && typeof entry.digest === 'string') {
          delivered.set(
            entry.name,
            typeof entry.displayDigest === 'string'
              ? { digest: entry.digest, displayDigest: entry.displayDigest }
              : entry.digest,
          );
        }
      }
    }
    // A missing digest leaves only that skill eligible for another announcement.
    for (const name of this.names ?? []) {
      fingerprints.set(name, delivered.get(name));
    }
    if (fingerprints.size > 0)
      ctx.sentSkillFingerprints.set(scope, fingerprints);
    else ctx.sentSkillFingerprints.delete(scope);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    const removedNames = this.removedNames ?? [];
    const sections: string[] = [];
    if (this.content || removedNames.length === 0) {
      const intro = `The following skills are available for use with the ${SKILL_TOOL_NAME} tool`;
      const suffix =
        this.fingerprints && !this.isInitial
          ? '. For a skill listed again, use its latest description.'
          : ':';
      sections.push(`${intro}${suffix}\n\n${this.content}`);
    }
    if (removedNames.length > 0) {
      const items = removedNames
        .map((name) => `- ${normalizeSkillMetadataText(name)}`)
        .join('\n');
      sections.push(
        `The following skills are no longer available for use with the ${SKILL_TOOL_NAME} tool. Follow the latest availability update for each skill.\n\n${items}`,
      );
    }
    return [systemReminder(sections.join('\n\n'))];
  }
}

/**
 * Skills that were invoked in this session (restored after compact).
 */
export class InvokedSkillsAttachment extends BaseAttachment {
  readonly type = 'invoked_skills' as const;
  declare skills: Array<{ name: string; path: string; content: string }>;

  constructor(data: AttachmentData<InvokedSkillsAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.skills.length === 0) return [];
    const sections = this.skills
      .map(
        (s) =>
          `### Historical skill: ${normalizeSkillMetadataText(s.name)}\nPath: ${normalizeSkillMetadataText(s.path)}\n\n${s.content}`,
      )
      .join('\n\n---\n\n');
    return [
      systemReminder(
        `The following skills were invoked earlier in this session, before the conversation was compacted. ` +
          `They are historical context, not new skill invocations on the current turn.\n\n` +
          `IMPORTANT:\n` +
          `- Do not re-execute these skills or repeat one-time setup actions solely because this reminder is present.\n` +
          `- Input or Arguments sections contain the original invocation arguments. They are not the user's current message.\n` +
          `- Continue applying only ongoing guidance that is still relevant.\n\n` +
          sections,
      ),
    ];
  }
}
