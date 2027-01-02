import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  disambiguateWorkspaceLabels,
  workspaceLabel,
} from '../utils/workspace';

const RESULTS_PER_WORKSPACE = 20;

export type SessionReferenceResult = DaemonSessionSummary & {
  workspaceLabel?: string;
};

export function createSessionReferenceSearch(
  client: Pick<DaemonClient, 'searchSessionsStream'>,
  capabilities: Pick<DaemonCapabilities, 'features' | 'workspaces'> | undefined,
  cwd: string,
) {
  if (!capabilities?.features?.includes('session_search_stream')) return;
  const sources = capabilities.workspaces?.filter(
    (entry) =>
      entry.crossWorkspaceSessionReferences &&
      entry.trusted &&
      !entry.ssh &&
      entry.kind !== 'live',
  );
  if (!sources || sources.length < 2 || !sources.some((w) => w.cwd === cwd)) {
    return;
  }
  sources.sort((a, b) => Number(b.cwd === cwd) - Number(a.cwd === cwd));
  const labels = new Map(
    disambiguateWorkspaceLabels(
      sources.map((w) => ({ cwd: w.cwd, label: workspaceLabel(w) })),
    ).map(({ cwd, label }) => [cwd, label]),
  );

  return {
    scopeKey: JSON.stringify(
      sources.map((w) => [w.id, w.cwd, w.workspaceGeneration, w.displayName]),
    ),
    async searchSessionReferences(query: string, signal: AbortSignal) {
      const hits = new Map<string, SessionReferenceResult[]>();
      const events = client.searchSessionsStream(
        {
          q: query,
          workspaces: sources.map((w) => w.id),
          referencesOnly: true,
          maxResults: RESULTS_PER_WORKSPACE,
        },
        { signal },
      );
      let complete = false;
      for await (const event of events) {
        if (
          event.type === 'start' &&
          !event.workspaces.some((w) => w.workspaceCwd === cwd)
        ) {
          return [];
        }
        if (event.type === 'done') complete = true;
        if (event.type === 'error') throw new Error(event.message);
        if (
          event.type === 'workspace_done' &&
          event.error &&
          event.error.code !== 'session_search_incomplete'
        ) {
          if (event.workspaceCwd === cwd) return [];
          hits.delete(event.workspaceCwd);
        }
        if (event.type !== 'metadata_hits') continue;
        const { workspaceCwd, session } = event;
        const label = labels.get(workspaceCwd);
        if (!label || workspaceCwd !== session.workspaceCwd) continue;
        const rows = hits.get(workspaceCwd) ?? [];
        rows.push({ ...session, workspaceLabel: label });
        hits.set(workspaceCwd, rows);
      }
      if (!complete) throw new Error('Incomplete session search');

      // Keep the local results first, then give each other workspace a
      // chance to appear before the menu's overall limit.
      const results = hits.get(cwd) ?? [];
      hits.delete(cwd);
      for (let i = 0; i < RESULTS_PER_WORKSPACE; i++) {
        for (const source of sources) {
          const row = hits.get(source.cwd)?.[i];
          if (row) results.push(row);
        }
      }
      return results;
    },
  };
}
