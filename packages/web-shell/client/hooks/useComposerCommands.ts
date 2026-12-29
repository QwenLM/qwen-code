import { useMemo } from 'react';
import type { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import type { SkillInfo } from '../completions/slashCompletion';
import { availableSessionSkillInfos } from '../utils/appSkills';
export function useComposerCommands({
  connection,
  workspaceContextActive,
  pending,
  loadedSkills,
  useWorkspaceSkillSnapshot,
}: {
  connection: Pick<
    ReturnType<typeof useConnection>,
    'commands' | 'sessionId' | 'skills'
  >;
  workspaceContextActive: boolean;
  pending: boolean;
  loadedSkills: SkillInfo[];
  useWorkspaceSkillSnapshot: boolean;
}) {
  const composerSkills = useMemo(() => {
    if (!workspaceContextActive) {
      return !pending && connection.sessionId
        ? availableSessionSkillInfos(
            connection.skills ?? [],
            connection.commands ?? [],
          )
        : [];
    }
    return useWorkspaceSkillSnapshot
      ? loadedSkills
      : availableSessionSkillInfos(
          connection.skills ?? [],
          connection.commands ?? [],
        );
  }, [
    connection.commands,
    connection.sessionId,
    connection.skills,
    loadedSkills,
    pending,
    useWorkspaceSkillSnapshot,
    workspaceContextActive,
  ]);
  const retainedCommands = useMemo(() => {
    const previousSkillNames = new Set(
      (connection.skills ?? []).map((skill) => skill.toLowerCase()),
    );
    const connectionCommands =
      !workspaceContextActive && (pending || !connection.sessionId)
        ? []
        : (connection.commands ?? []);
    return useWorkspaceSkillSnapshot
      ? connectionCommands.filter(
          (command) =>
            command.source !== 'skill' &&
            !previousSkillNames.has(command.name.toLowerCase()),
        )
      : connectionCommands;
  }, [
    connection.commands,
    connection.sessionId,
    connection.skills,
    pending,
    useWorkspaceSkillSnapshot,
    workspaceContextActive,
  ]);
  return { composerSkills, retainedCommands };
}
