/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedPackageSkill } from './managed-package.js';
import { parseMarkdownCommand } from '../utils/markdown-command.js';
import { parseSkillContent } from '../skills/skill-load.js';
import { parseRule } from '../permissions/rule-parser.js';

export class ManagedSkillCompatibilityError extends Error {}

export const MANAGED_SKILL_MAX_ALLOWED_TOOLS = 32;
export const MANAGED_SKILL_MAX_RULE_BYTES = 512;
export const MANAGED_SKILL_MAX_ALLOWED_TOOLS_BYTES = 8192;

export function parseManagedSkillAllowedTools(
  raw: unknown,
): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ManagedSkillCompatibilityError(
      'Managed Skill field allowedTools must be a string array.',
    );
  }
  if (raw.length === 0) return undefined;
  if (raw.length > MANAGED_SKILL_MAX_ALLOWED_TOOLS) {
    throw new ManagedSkillCompatibilityError(
      `Managed Skill field allowedTools exceeds ${MANAGED_SKILL_MAX_ALLOWED_TOOLS} rules.`,
    );
  }
  const seen = new Set<string>();
  const rules: string[] = [];
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !item ||
      item !== item.trim() ||
      /\p{Cc}/u.test(item) ||
      Buffer.byteLength(item, 'utf8') > MANAGED_SKILL_MAX_RULE_BYTES
    ) {
      throw new ManagedSkillCompatibilityError(
        'Managed Skill field allowedTools contains an invalid rule.',
      );
    }
    if (seen.has(item)) {
      throw new ManagedSkillCompatibilityError(
        `Managed Skill field allowedTools contains duplicate rule ${JSON.stringify(item)}.`,
      );
    }
    const parsed = parseRule(item);
    if (
      parsed.invalid ||
      !parsed.toolName ||
      parsed.specifier?.trim() === '' ||
      (!item.includes('(') && item.includes(')'))
    ) {
      throw new ManagedSkillCompatibilityError(
        `Managed Skill field allowedTools contains malformed rule ${JSON.stringify(item)}.`,
      );
    }
    seen.add(item);
    rules.push(item);
  }
  if (
    Buffer.byteLength(JSON.stringify(rules), 'utf8') >
    MANAGED_SKILL_MAX_ALLOWED_TOOLS_BYTES
  ) {
    throw new ManagedSkillCompatibilityError(
      'Managed Skill field allowedTools exceeds its size limit.',
    );
  }
  return rules;
}

export function parseManagedSkillContent(content: string, file: string) {
  const metadata = parseMarkdownCommand(content).frontmatter ?? {};
  for (const key of ['hooks', 'paths', 'arguments', 'args-file']) {
    if (metadata[key] !== undefined)
      throw new ManagedSkillCompatibilityError(
        `Managed Skill field ${key} is unsupported.`,
      );
  }
  if (metadata['model'] !== undefined && metadata['model'] !== 'inherit')
    throw new ManagedSkillCompatibilityError(
      'Managed Skill model override is unsupported.',
    );
  // Match local Qwen Code daemon behavior: parse `allowedTools` (YAML string
  // array) and ignore `allowed-tools` without granting permissions.
  const allowedTools = parseManagedSkillAllowedTools(metadata['allowedTools']);
  const skill = parseSkillContent(content, file);
  return {
    ...skill,
    allowedTools,
  };
}

export function extensionInstructionText(
  body: string,
  extensionId: string,
): string {
  return body
    .replaceAll('${extensionPath}', `extension://${extensionId}`)
    .replaceAll('${CLAUDE_PLUGIN_ROOT}', `extension://${extensionId}`);
}

export function managedSkillCatalogEntry(
  skill: ManagedPackageSkill,
  extensionId: string,
  pin?: { readonly packageRevision: number; readonly packageDigest: string },
) {
  return {
    name: skill.name,
    description: skill.description,
    body: extensionInstructionText(skill.body, extensionId),
    model_invocable: skill.model_invocable,
    user_invocable: skill.user_invocable,
    asset_directory: `extension://${extensionId}/${skill.assetDirectory.replace(/\/$/u, '')}/`,
    ...(skill.allowedTools?.length
      ? { allowed_tools: [...skill.allowedTools] }
      : {}),
    ...(pin
      ? {
          extension_id: extensionId,
          package_revision: pin.packageRevision,
          package_digest: pin.packageDigest,
        }
      : {}),
  };
}

export const MANAGED_SKILL_BODY_MAX_BYTES = 512 * 1024;
