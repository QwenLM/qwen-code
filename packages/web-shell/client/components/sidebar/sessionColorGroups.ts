import type {
  DaemonSessionGroupPresetColor,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';

// Mirrors core's GROUP_COLOR_OPTIONS without importing core into the client.
// Palette order also provides the fallback when the daemon catalog is loading.
export const SESSION_GROUP_COLORS: readonly DaemonSessionGroupPresetColor[] = [
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
];

export interface SessionColorSection {
  id: string;
  color: DaemonSessionGroupPresetColor;
  sessions: DaemonSessionSummary[];
}

export function partitionSessionsByColor(
  sessions: readonly DaemonSessionSummary[],
  organizationEnabled: boolean,
): {
  colorSections: SessionColorSection[];
  remainingSessions: DaemonSessionSummary[];
} {
  const sessionsByColor = new Map<
    DaemonSessionGroupPresetColor,
    DaemonSessionSummary[]
  >();
  const remainingSessions: DaemonSessionSummary[] = [];

  for (const session of sessions) {
    const color = session.color;
    if (organizationEnabled && color && SESSION_GROUP_COLORS.includes(color)) {
      const bucket = sessionsByColor.get(color) ?? [];
      bucket.push(session);
      sessionsByColor.set(color, bucket);
    } else {
      remainingSessions.push(session);
    }
  }

  const colorSections: SessionColorSection[] = [];
  for (const color of SESSION_GROUP_COLORS) {
    const colorSessions = sessionsByColor.get(color);
    if (!colorSessions?.length) continue;
    colorSections.push({
      id: `color:${color}`,
      color,
      sessions: colorSessions,
    });
  }

  return { colorSections, remainingSessions };
}
