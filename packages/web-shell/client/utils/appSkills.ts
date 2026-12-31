import type { DaemonSkillToggleMutation } from '@qwen-code/sdk/daemon';
import type { SkillInfo } from '../completions/slashCompletion';
import { isHiddenCommand, type SlashCommandVisibility } from './commandDisplay';

export function visibleComposerSkills(
  skills: SkillInfo[],
  visibility: SlashCommandVisibility,
): SkillInfo[] {
  return visibility.hiddenCommands?.size
    ? skills.filter((skill) => !isHiddenCommand(skill, visibility))
    : skills;
}

export function availableSkillInfos(status: {
  skills?: Array<{
    status?: string;
    name: string;
    description?: string;
    argumentHint?: string;
    extensionName?: string;
  }>;
}): SkillInfo[] {
  return (status.skills ?? [])
    .filter((skill) => skill.status === 'ok')
    .map((skill) => ({
      name: skill.name,
      description: skill.description ?? '',
      ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
      ...(skill.extensionName ? { extensionName: skill.extensionName } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function availableSessionSkillInfos(
  skills: readonly string[],
  commands: readonly {
    name: string;
    description: string;
    argumentHint?: string;
  }[],
): SkillInfo[] {
  const commandsByName = new Map(
    commands.map((command) => [command.name.toLowerCase(), command]),
  );
  return skills
    .map((name) => {
      const command = commandsByName.get(name.toLowerCase());
      return {
        name,
        description: command?.description ?? '',
        ...(command?.argumentHint
          ? { argumentHint: command.argumentHint }
          : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function sessionSkillsReflectToggle(
  sessionSkills: readonly string[] | undefined,
  mutationSkills: ReadonlyArray<{ name: string; enabled: boolean }>,
): boolean {
  if (sessionSkills === undefined) {
    return false;
  }
  const enabledNames = new Set(sessionSkills.map((name) => name.toLowerCase()));
  return mutationSkills.every((skill) => {
    const enabled = enabledNames.has(skill.name.toLowerCase());
    return skill.enabled === enabled;
  });
}

export function skillMutationsForWorkspace(
  lastSkillMutation: DaemonSkillToggleMutation | undefined,
  skillMutationsByCwd: Record<string, DaemonSkillToggleMutation[]> | undefined,
  workspaceCwd?: string,
): readonly DaemonSkillToggleMutation[] {
  if (skillMutationsByCwd) {
    return workspaceCwd ? (skillMutationsByCwd[workspaceCwd] ?? []) : [];
  }
  return lastSkillMutation ? [lastSkillMutation] : [];
}

export function mergeSkillToggles(
  current: ReadonlyArray<{ name: string; enabled: boolean }>,
  incoming: ReadonlyArray<{ name: string; enabled: boolean }>,
): Array<{ name: string; enabled: boolean }> {
  const byName = new Map(
    current.map((skill) => [skill.name.toLowerCase(), skill] as const),
  );
  for (const skill of incoming) {
    byName.set(skill.name.toLowerCase(), skill);
  }
  return [...byName.values()];
}
