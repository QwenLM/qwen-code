/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { FunctionDeclaration } from '@google/genai';
import {
  MANAGED_SKILL_BODY_MAX_BYTES,
  parseManagedSkillAllowedTools,
} from '@qwen-code/qwen-code-core/extension/managed-skill-content.js';
import {
  skillRestrictionNames,
  validateSkillName,
} from '@qwen-code/qwen-code-core/skills/types.js';
import { renderAvailableSkillsBlock } from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import type { ManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

export const HOSTED_SKILL_CATALOG_MAX_BYTES = 2 * 1024 * 1024;
export const HOSTED_SKILL_APPROVAL_REFUSAL =
  'Hosted Skill loading cannot request approval; the PreToolUse Hook must allow or deny this instruction-only call.';
export const HOSTED_SKILL_BATCH_REFUSAL =
  'Load Skills in a separate tool batch before calling Workspace tools.';

export interface HostedSkill {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly base_directory?: string;
  readonly model_invocable?: boolean;
  readonly user_invocable?: boolean;
  readonly asset_directory?: string;
  readonly allowed_tools?: readonly string[];
  readonly extension_id?: string;
  readonly package_revision?: number;
  readonly package_digest?: string;
}

export interface HostedCommand {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly extensionId: string;
  readonly modelInvocable: boolean;
  readonly argumentHint?: string;
}

export function parseSessionSkillsRef(
  value: unknown,
): ManagedSessionDurableRef | undefined {
  if (value === undefined) return undefined;
  const ref = assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    'Session Skills',
  );
  if (
    ref.kind !== 'managed-agent-skills' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > HOSTED_SKILL_CATALOG_MAX_BYTES
  )
    throw new Error('Invalid Session Skills reference.');
  return ref;
}

export function sameSessionSkillsRef(
  a: ManagedSessionDurableRef | undefined,
  b: ManagedSessionDurableRef | undefined,
): boolean {
  return (
    a?.resourceId === b?.resourceId &&
    a?.kind === b?.kind &&
    a?.schemaVersion === b?.schemaVersion &&
    a?.byteLength === b?.byteLength &&
    a?.digest === b?.digest
  );
}

function invalid(): never {
  throw new Error('Invalid Hosted skill catalog.');
}

function boundedText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !/[\ud800-\udfff]/u.test(value) &&
    Buffer.byteLength(value, 'utf8') <= maxBytes
  );
}

export function parseHostedSkills(value: unknown): readonly HostedSkill[] {
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    Buffer.byteLength(JSON.stringify(value), 'utf8') >
      HOSTED_SKILL_CATALOG_MAX_BYTES
  )
    invalid();
  const names = new Set<string>();
  return Object.freeze(
    value.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
      const skill = item as Record<string, unknown>;
      if (
        Object.keys(skill).some(
          (key) =>
            ![
              'name',
              'description',
              'body',
              'base_directory',
              'model_invocable',
              'user_invocable',
              'asset_directory',
              'allowed_tools',
              'extension_id',
              'package_revision',
              'package_digest',
            ].includes(key),
        ) ||
        !boundedText(skill['name'], 128) ||
        !boundedText(skill['description'], 4096) ||
        !boundedText(skill['body'], MANAGED_SKILL_BODY_MAX_BYTES)
      )
        invalid();
      for (const field of ['model_invocable', 'user_invocable']) {
        if (skill[field] !== undefined && typeof skill[field] !== 'boolean')
          invalid();
      }
      validateSkillName(skill['name']);
      if (names.has(skill['name'])) invalid();
      names.add(skill['name']);
      const base = skill['base_directory'];
      const asset = skill['asset_directory'];
      if (
        asset !== undefined &&
        (typeof asset !== 'string' ||
          !/^extension:\/\/[A-Za-z0-9._:-]+\/(?:[^\\\s]*\/?)$/u.test(asset) ||
          asset.split('/').some((part) => part === '..' || part === '.'))
      )
        invalid();
      const hasExtensionGrantFields =
        skill['allowed_tools'] !== undefined ||
        skill['extension_id'] !== undefined ||
        skill['package_revision'] !== undefined ||
        skill['package_digest'] !== undefined;
      if (hasExtensionGrantFields && asset === undefined) invalid();
      let allowedTools: readonly string[] | undefined;
      if (skill['allowed_tools'] !== undefined) {
        try {
          allowedTools = parseManagedSkillAllowedTools(skill['allowed_tools']);
        } catch {
          invalid();
        }
        if (!allowedTools) invalid();
      }
      const extensionId = skill['extension_id'];
      const packageRevision = skill['package_revision'];
      const packageDigest = skill['package_digest'];
      const pinFieldCount = [
        extensionId !== undefined,
        packageRevision !== undefined,
        packageDigest !== undefined,
      ].filter(Boolean).length;
      if (pinFieldCount !== 0 && pinFieldCount !== 3) invalid();
      if (
        pinFieldCount === 3 &&
        (typeof extensionId !== 'string' ||
          !/^[A-Za-z0-9._:-]{1,128}$/u.test(extensionId) ||
          typeof packageRevision !== 'number' ||
          !Number.isSafeInteger(packageRevision) ||
          packageRevision < 1 ||
          typeof packageDigest !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(packageDigest))
      )
        invalid();
      if (base !== undefined) {
        if (
          !boundedText(base, 4096) ||
          /[\\:]/u.test(base) ||
          [...base].some((character) => {
            const code = character.codePointAt(0)!;
            return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
          }) ||
          (base !== '.' &&
            base
              .split('/')
              .some(
                (segment) => !segment || segment === '.' || segment === '..',
              ))
        )
          invalid();
      }
      return Object.freeze({
        name: skill['name'],
        description: skill['description'],
        body: skill['body'],
        ...(asset === undefined ? {} : { asset_directory: asset as string }),
        ...(base === undefined ? {} : { base_directory: base as string }),
        ...(skill['model_invocable'] === undefined
          ? {}
          : { model_invocable: skill['model_invocable'] as boolean }),
        ...(skill['user_invocable'] === undefined
          ? {}
          : { user_invocable: skill['user_invocable'] as boolean }),
        ...(allowedTools === undefined
          ? {}
          : { allowed_tools: Object.freeze([...allowedTools]) }),
        ...(pinFieldCount === 3
          ? {
              extension_id: extensionId as string,
              package_revision: packageRevision as number,
              package_digest: packageDigest as string,
            }
          : {}),
      });
    }),
  );
}

export async function readHostedSkills(
  ref: ManagedSessionDurableRef | undefined,
  resources: Pick<ManagedSessionResourceStore, 'read'>,
): Promise<readonly HostedSkill[]> {
  if (!ref) return [];
  if (
    ref.kind !== 'managed-agent-skills' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > HOSTED_SKILL_CATALOG_MAX_BYTES
  )
    throw new Error('Invalid agent skills reference.');
  const bytes = await resources.read(ref);
  if (
    bytes.byteLength !== ref.byteLength ||
    createHash('sha256').update(bytes).digest('hex') !== ref.digest
  )
    throw new Error('Agent skills do not match their reference.');
  return parseHostedSkills(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
  );
}

/** An Extension prefixes its names, and an Extension name has no colon. */
function authoredExtensionName(name: string): string {
  return name.slice(name.indexOf(':') + 1);
}

export class HostedSkillCatalog {
  private skills: readonly HostedSkill[];
  /** The names that `without` took out of this catalog. */
  private disabled: ReadonlySet<string> = new Set();

  constructor(
    skills: readonly HostedSkill[],
    private commands: readonly HostedCommand[] = [],
  ) {
    this.skills = parseHostedSkills(skills);
    const names = new Set(this.skills.map((skill) => skill.name));
    for (const command of commands) {
      validateSkillName(command.name);
      if (
        names.has(command.name) ||
        !boundedText(command.description, 4096) ||
        !boundedText(command.prompt, 512 * 1024)
      )
        invalid();
      names.add(command.name);
    }
  }

  entries(): readonly HostedSkill[] {
    return this.skills;
  }

  /** The catalog of a Turn for which the host disabled the named Skills. */
  without(names: readonly string[] | undefined): HostedSkillCatalog {
    if (!names?.length) return this;
    const restricted = new Set(
      names.flatMap((name) => skillRestrictionNames({ name })),
    );
    const isDisabled = (entry: { name: string }, extension: boolean) =>
      skillRestrictionNames({
        name: entry.name,
        ...(extension
          ? { authoredName: authoredExtensionName(entry.name) }
          : {}),
      }).some((name) => restricted.has(name));
    const skillDisabled = (skill: HostedSkill) =>
      isDisabled(skill, skill.asset_directory !== undefined);
    const commandDisabled = (command: HostedCommand) =>
      isDisabled(command, true);
    // The entries are validated already, and their bodies can be large.
    const catalog = new HostedSkillCatalog([]);
    catalog.skills = this.skills.filter((skill) => !skillDisabled(skill));
    catalog.commands = this.commands.filter(
      (command) => !commandDisabled(command),
    );
    catalog.disabled = new Set(
      [
        ...this.skills.filter(skillDisabled),
        ...this.commands.filter(commandDisabled),
      ].map((entry) => entry.name),
    );
    return catalog;
  }

  isDisabled(name: string): boolean {
    return this.disabled.has(name);
  }

  /** Whether the `skill` tool can be missing only because of `without`. */
  hasDisabled(): boolean {
    return this.disabled.size > 0;
  }

  skill(args: unknown): HostedSkill | undefined {
    if (!args || typeof args !== 'object') return undefined;
    return this.skills.find(
      (skill) => skill.name === (args as { skill?: unknown }).skill,
    );
  }

  command(args: unknown): HostedCommand | undefined {
    if (!args || typeof args !== 'object') return undefined;
    return this.commands.find(
      (command) => command.name === (args as { skill?: unknown }).skill,
    );
  }

  userArguments(name: string, prompt: string): { args?: string } {
    return this.commands.some((command) => command.name === name)
      ? {
          args: prompt
            .trimStart()
            .slice(name.length + 1)
            .trimStart(),
        }
      : {};
  }

  instructions(): string | undefined {
    const available = [
      ...this.skills.filter((skill) => skill.model_invocable !== false),
      ...this.commands
        .filter((command) => command.modelInvocable)
        .map((command) => ({
          name: command.name,
          description: command.description,
        })),
    ];
    if (!available.length) return undefined;
    return `The following published skills are available. Use the skill tool to load their instructions when relevant.\n${renderAvailableSkillsBlock(available)}`;
  }

  invocations(prompt: string): string[] {
    const names = new Set<string>();
    let remaining = prompt;
    for (;;) {
      const match = /^\s*\/([^\s/]+)(?=\s|$)/u.exec(remaining);
      if (
        !match ||
        (!this.skills.some(
          (skill) => skill.name === match[1] && skill.user_invocable !== false,
        ) &&
          !this.commands.some((command) => command.name === match[1]))
      )
        return [...names];
      names.add(match[1]);
      if (this.commands.some((command) => command.name === match[1]))
        return [...names];
      remaining = remaining.slice(match[0].length);
    }
  }

  declaration(): FunctionDeclaration | undefined {
    const available = [
      ...this.skills.filter((skill) => skill.model_invocable !== false),
      ...this.commands.filter((command) => command.modelInvocable),
    ];
    if (!available.length && !this.commands.length) return undefined;
    return {
      name: 'skill',
      description:
        'Load the instructions of a published skill in a separate batch before calling other tools.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          skill: {
            type: 'string',
            enum: available.map((skill) => skill.name),
          },
          ...(this.commands.length ? { args: { type: 'string' } } : {}),
        },
        required: ['skill'],
        additionalProperties: false,
      },
    };
  }

  validationError(
    args: unknown,
    origin?: 'user' | 'model',
  ): string | undefined {
    if (!args || typeof args !== 'object' || Array.isArray(args))
      return 'Hosted Skill requires only a skill name.';
    const values = args as Record<string, unknown>;
    const command = this.command(args);
    if (
      (command
        ? Object.keys(values).some((key) => !['skill', 'args'].includes(key)) ||
          (values['args'] !== undefined && typeof values['args'] !== 'string')
        : Object.keys(values).length !== 1) ||
      typeof values['skill'] !== 'string'
    )
      return 'Hosted Skill requires only a skill name; arguments and activation options are unsupported.';
    if (command)
      return origin === 'model' && !command.modelInvocable
        ? 'This command may only be invoked by the user.'
        : undefined;
    if (this.disabled.has(values['skill']))
      return `Skill ${JSON.stringify(values['skill'])} is disabled for this Turn.`;
    if (!this.skills.some((skill) => skill.name === values['skill']))
      return `Skill ${JSON.stringify(values['skill'])} is not published for this Session.`;
    const skill = this.skills.find((entry) => entry.name === values['skill'])!;
    if (origin === 'model' && skill.model_invocable === false)
      return 'This Skill may only be invoked by the user.';
    if (origin === 'user' && skill.user_invocable === false)
      return 'This Skill is not user-invocable.';
    return undefined;
  }

  response(args: unknown): string {
    const error = this.validationError(args);
    if (error) throw new Error(error);
    const name = (args as { skill: string }).skill;
    if (this.command(args))
      throw new Error(
        'Extension commands require the durable command expansion pipeline.',
      );
    const skill = this.skills.find((entry) => entry.name === name)!;
    if (skill.asset_directory) {
      const [, extensionId, relative] = /^extension:\/\/([^/]+)\/(.*)$/u.exec(
        skill.asset_directory,
      )!;
      return `Base directory for this skill: ${skill.asset_directory}\nFor read_file/glob, select the exact extension_source pin for ${extensionId} and resolve package-relative paths from this directory. For run_shell_command, select the same pin in extension_context; the skill directory is $QWEN_EXTENSION_ROOT/${relative}. Use this runtime path in place of installation paths shown in the skill instructions (such as ~/.qwen/extensions). The Shell working directory remains the Session workspace.\n\n${skill.body}\n`;
    }
    return `Base directory for this skill relative to the Session working directory: ${skill.base_directory ?? '.'}\nResolve asset paths relative to this directory with the Workspace tools.\n\n${skill.body}\n`;
  }
}
