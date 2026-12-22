/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AttachmentToolUseContext,
  SkillListingAttachment,
  InvokedSkillsAttachment,
} from '../types.js';
import type { SkillListingFingerprint } from '../models/skill-attachments.js';
import type { SkillDefinition } from '@qwen-code/resource';
import stringWidth from 'string-width';
import { sha1 } from '../../utils/paths.js';
import { truncateString } from '../../utils/textUtils.js';
import type { Config } from '../../config/config.js';
import type { Model } from '../../provider/model/model.js';
import { getSkillListingColumnsPerToken } from '../../config/models.js';

import {
  DEFAULT_SKILL_LISTING_MAX_DESC_CHARS,
  DEFAULT_SKILL_LISTING_BUDGET_FRACTION,
} from '../../skills/skillListingDefaults.js';

/** Options for skill listing generation, sourced from settings and the model. */
export interface SkillListingConfig {
  /** Omit agent hints from the listing. */
  preserveNames?: boolean;
  contextWindowTokens?: number;
  /** 当前模型的显示列估算。 */
  columnsPerToken?: 3 | 4;
  getUsageScore?: (name: string) => number;
  /** 单项简介字符上限，包含截断省略号。 */
  maxDescChars?: number;
  /** 上下文预算比例；零值使用最小软预算，仍保留全部名称。 */
  budgetFraction?: number;
  /** Per-skill visibility overrides (for 'name-only' handling in listing). */
  visibilityOverrides?: Record<string, string>;
  /** Resolve source-aware visibility through the same manager as discovery. */
  getVisibilityOverride?: (
    name: string,
    skill: SkillDefinition,
  ) => string | undefined;
}

/** Shared options for all skill-listing entry points. */
export async function getSkillListingConfig(
  config: Config,
  options: {
    model?: string;
    modelEntry?: Model;
    contextWindowTokens?: number;
  } = {},
): Promise<SkillListingConfig> {
  const settings: SkillListingConfig = {
    maxDescChars: config.getSkillListingMaxDescChars(),
    budgetFraction: config.getSkillListingBudgetFraction(),
    visibilityOverrides: config.getSkillVisibilityOverrides(),
  };
  const manager = config.getSkillManager();
  const model = options.model ?? config.getModel();
  const modelEntry =
    options.modelEntry ??
    (await config.getModelProviderManager().getModel(model));
  return {
    ...settings,
    preserveNames: true,
    contextWindowTokens:
      options.contextWindowTokens ??
      config.getEffectiveContextWindow?.(modelEntry),
    columnsPerToken: getSkillListingColumnsPerToken(modelEntry, model),
    getUsageScore: (name) => manager.getUsageScore(name),
    getVisibilityOverride: (_name, skill) =>
      manager.getSkillVisibilityOverride(skill),
  };
}

/** Logical description before display truncation and shared budget allocation. */
function getSkillDescription(
  skill: SkillDefinition,
  config?: SkillListingConfig,
): string | undefined {
  const visibility = config?.getVisibilityOverride
    ? config.getVisibilityOverride(skill.name, skill)
    : config?.visibilityOverrides?.[skill.name];
  if (visibility === 'name-only') return undefined;
  return skill.whenToUse
    ? `${skill.description} - ${skill.whenToUse}`
    : skill.description;
}

/** Format entries using the model's listing budget. */
function formatSkillListingLines(
  entries: Array<{ skill: SkillDefinition; description: string | undefined }>,
  config?: SkillListingConfig,
): string[] {
  const maxDescChars =
    config?.maxDescChars ?? DEFAULT_SKILL_LISTING_MAX_DESC_CHARS;
  const lines = entries.map(({ skill, description }) => {
    if (description === undefined) {
      return `- ${skill.name}`;
    }

    const shortened =
      description.length > maxDescChars
        ? truncateString(description, Math.max(0, maxDescChars - 1), '') + '\u2026'
        : description;
    const line = `- ${skill.name}: ${shortened}`;
    return skill.agent && !config?.preserveNames
      ? `${line} (agent: ${skill.agent})`
      : line;
  });

  const budgetFraction =
    config?.budgetFraction ?? DEFAULT_SKILL_LISTING_BUDGET_FRACTION;
  const estimatedContextTokens = config?.contextWindowTokens ?? 200_000;
  const maxColumns = Math.max(
    1,
    Math.floor(
      estimatedContextTokens * (config?.columnsPerToken ?? 4) * budgetFraction,
    ),
  );
  const lineWidths = lines.map((line) => stringWidth(line));
  const listingWidth = lineWidths.reduce(
    (sum, width) => sum + width,
    lines.length - 1,
  );
  if (listingWidth > maxColumns) {
    // 所有入口统一使用软预算：保留名称、内置简介和显式 name-only。
    const minimal = entries.map(({ skill, description }, i) =>
      skill.isBuiltin || description === undefined
        ? lines[i]
        : `- ${skill.name}`,
    );
    const minimalWidths = minimal.map((line) => stringWidth(line));
    let remaining =
      maxColumns -
      minimalWidths.reduce((sum, width) => sum + width, lines.length - 1);
    const candidates = entries
      .map(({ skill }, index) => ({
        index,
        score: config?.getUsageScore?.(skill.name) ?? 0,
      }))
      .filter(({ index }) => minimal[index] !== lines[index]);
    candidates.sort((a, b) => b.score - a.score);
    for (const { index } of candidates) {
      const extra = lineWidths[index] - minimalWidths[index];
      if (extra <= remaining) {
        remaining -= extra;
        minimal[index] = lines[index];
      }
    }
    return minimal;
  }

  return lines;
}

/** Format the provided skills using the same rules as the model listing. */
export function formatSkillListing(
  skills: SkillDefinition[],
  config?: SkillListingConfig,
): string {
  if (skills.length === 0) return 'No skills are currently available.';
  const entries = skills.map((skill) => ({
    skill,
    description: getSkillDescription(skill, config),
  }));
  return formatSkillListingLines(entries, config).join('\n');
}

/** Key under which an agent's already-sent skill digests are tracked. */
export function skillListingScopeKey(ctx: AttachmentToolUseContext): string {
  return ctx.agentId ?? 'main';
}

/** Clear the current agent's baseline when its listing context is discarded. */
export function resetSkillListingState(ctx: AttachmentToolUseContext): void {
  ctx.sentSkillFingerprints.delete(skillListingScopeKey(ctx));
}

/**
 * Announce newly visible, updated, and unavailable skills for the agent.
 * The baseline determines the initial listing, including on resume.
 */
export async function getSkillListingAttachments(
  ctx: AttachmentToolUseContext,
  skills: SkillDefinition[],
  _isInitialTurn: boolean = false,
  config?: SkillListingConfig,
): Promise<SkillListingAttachment[]> {
  const sent = ctx.sentSkillFingerprints.get(skillListingScopeKey(ctx));
  const visibleNames = new Set(skills.map(({ name }) => name));
  const removedNames = [...(sent?.keys() ?? [])].filter(
    (name) => !visibleNames.has(name),
  );
  const changed = skills.flatMap((skill) => {
    const previous = sent?.get(skill.name);
    const description = getSkillDescription(skill, config);
    const digest = sha1(JSON.stringify([skill.name, description ?? '']));
    const previousDigest =
      typeof previous === 'string' ? previous : previous?.digest;
    return digest === previousDigest
      ? []
      : [{ skill, description, digest, previous }];
  });
  if (changed.length === 0 && removedNames.length === 0) return [];

  const unchangedDisplays = new Map<string, SkillListingFingerprint>();
  let candidates = changed;
  let lines: string[];
  let displayDigests: string[];
  while (true) {
    lines = formatSkillListingLines(candidates, config);
    displayDigests = lines.map(sha1);
    const remaining = candidates.filter(
      ({ skill, digest, previous }, index) => {
        const displayDigest = displayDigests[index];
        if (
          typeof previous !== 'object' ||
          previous.displayDigest !== displayDigest
        ) {
          return true;
        }
        unchangedDisplays.set(skill.name, { digest, displayDigest });
        return false;
      },
    );
    if (remaining.length === candidates.length) break;
    // Reallocate freed columns. A newly restored description can also match
    // what the model last saw for that skill.
    candidates = remaining;
  }

  // Keep the delivered display baseline while remembering each no-op edit.
  for (const [name, fingerprint] of unchangedDisplays) {
    sent?.set(name, fingerprint);
  }
  if (candidates.length === 0 && removedNames.length === 0) return [];

  const fingerprints = candidates.map(({ skill, digest }, index) => ({
    name: skill.name,
    digest,
    displayDigest: displayDigests[index],
  }));
  const names = fingerprints.map(({ name }) => name);
  const attachment = new SkillListingAttachment({
    type: 'skill_listing',
    content: lines.join('\n'),
    names,
    fingerprints,
    ...(removedNames.length > 0 ? { removedNames } : {}),
    skillCount: names.length,
    isInitial: !sent?.size,
  });

  // Generation advances the baseline speculatively. The delivery pipeline
  // rolls it back and replays only accepted attachments if a batch is cut short.
  attachment.restoreAttachmentContext(ctx);
  return [attachment];
}

/**
 * Generate an InvokedSkillsAttachment for skills that have been activated
 * in this session. Used after compact to restore skill context.
 */
export function buildInvokedSkillsAttachment(
  invokedSkills: Array<{ name: string; path: string; content: string }>,
): InvokedSkillsAttachment | null {
  if (invokedSkills.length === 0) return null;
  return new InvokedSkillsAttachment({
    type: 'invoked_skills',
    skills: invokedSkills,
  });
}
