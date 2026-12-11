import {
  isHttpArtifactUrl,
  type WebShellArtifactsProvider,
  type WebShellArtifactTurnAttribution,
  type WebShellSessionArtifact,
} from '../artifacts/session-artifact-contract';
import type {
  ManagedDeliverableArtifact,
  ManagedDeliverablesProvider,
} from './managed-deliverables-types';

const MAX_DELIVERABLE_PAGES = 10;
const DELIVERABLES_PAGE_SIZE = 50;

function toIsoTimestamp(epochMs: number): string {
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime())
    ? new Date(0).toISOString()
    : date.toISOString();
}

function toTurnAttribution(
  raw: ManagedDeliverableArtifact['turn_attributions'][number],
): WebShellArtifactTurnAttribution {
  return {
    turnId: raw.turn_id,
    action: raw.action,
    revision: raw.revision,
    updatedAt: toIsoTimestamp(raw.occurred_at),
    source: raw.source,
    ...(raw.tool_call_id ? { toolCallId: raw.tool_call_id } : {}),
    ...(raw.tool_name ? { toolName: raw.tool_name } : {}),
    ...(raw.hook_event_name ? { hookEventName: raw.hook_event_name } : {}),
  };
}

/**
 * Maps a Managed Agent `PublicDeliverableArtifact` (snake_case OpenAPI wire
 * schema from #19889) onto WebShell's unified `WebShellSessionArtifact` model.
 *
 * Non-`http:` / `https:` URLs are stripped so untrusted schemes can never reach
 * link anchors or `window.open`.
 */
export function toWebShellDeliverableArtifact(
  raw: ManagedDeliverableArtifact,
): WebShellSessionArtifact {
  const safeUrl = isHttpArtifactUrl(raw.url) ? raw.url!.trim() : undefined;
  const status = raw.status === 'removed' ? 'missing' : 'available';
  const rawRole = raw.metadata?.['role'];
  const role =
    rawRole === 'reference' || rawRole === 'deliverable' ? rawRole : undefined;
  return {
    id: raw.id,
    sessionId: raw.session_id,
    kind: raw.kind,
    storage: raw.storage,
    source: raw.source,
    status,
    title: raw.title,
    ...(raw.description ? { description: raw.description } : {}),
    ...(raw.workspace_path ? { workspacePath: raw.workspace_path } : {}),
    ...(raw.managed_id ? { managedId: raw.managed_id } : {}),
    ...(safeUrl ? { url: safeUrl } : {}),
    ...(raw.mime_type ? { mimeType: raw.mime_type } : {}),
    ...(typeof raw.size_bytes === 'number'
      ? { sizeBytes: raw.size_bytes }
      : {}),
    ...(raw.metadata ? { metadata: { ...raw.metadata } } : {}),
    retention: 'session',
    clientRetained: false,
    createdAt: toIsoTimestamp(raw.created_at),
    updatedAt: toIsoTimestamp(raw.updated_at),
    revision: raw.revision,
    ...(raw.turn_id ? { turnId: raw.turn_id } : {}),
    ...(raw.tool_call_id ? { toolCallId: raw.tool_call_id } : {}),
    ...(raw.tool_name ? { toolName: raw.tool_name } : {}),
    ...(raw.hook_event_name ? { hookEventName: raw.hook_event_name } : {}),
    turnAttributions: raw.turn_attributions.map(toTurnAttribution),
    contentStatus: raw.content_status,
    canReadContent: raw.can_read_content,
    ...(role ? { role } : {}),
  };
}

export interface ManagedDeliverablesFetchResult {
  artifacts: WebShellSessionArtifact[];
  truncated: boolean;
}

/**
 * Fetches active deliverable pages for a Managed Agent session (bounded for
 * safety) and reports whether pagination hit the page cap before exhausting
 * server results.
 */
export async function fetchManagedDeliverables(
  deliverables: ManagedDeliverablesProvider,
  sessionId: string,
  options: {
    clientId: string;
    turnId?: string;
    turnIds?: readonly string[];
    signal?: AbortSignal;
  },
): Promise<ManagedDeliverablesFetchResult> {
  const collected: WebShellSessionArtifact[] = [];
  const seenIds = new Set<string>();
  let cursor: string | undefined;
  let truncated = false;
  for (let page = 0; page < MAX_DELIVERABLE_PAGES; page += 1) {
    const response = await deliverables.query(sessionId, {
      clientId: options.clientId,
      turnId: options.turnId,
      turnIds: options.turnIds,
      cursor,
      limit: DELIVERABLES_PAGE_SIZE,
      signal: options.signal,
    });
    for (const item of response.data) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      collected.push(toWebShellDeliverableArtifact(item));
    }
    if (!response.hasMore || !response.nextCursor) break;
    if (page === MAX_DELIVERABLE_PAGES - 1) {
      truncated = true;
      break;
    }
    cursor = response.nextCursor;
  }
  return { artifacts: collected, truncated };
}

/**
 * Fetches all active deliverable pages for a Managed Agent session (bounded
 * for safety) and projects them onto `WebShellSessionArtifact[]`.
 */
export async function listManagedDeliverables(
  deliverables: ManagedDeliverablesProvider,
  sessionId: string,
  options: {
    clientId: string;
    turnId?: string;
    turnIds?: readonly string[];
    signal?: AbortSignal;
  },
): Promise<WebShellSessionArtifact[]> {
  const { artifacts } = await fetchManagedDeliverables(
    deliverables,
    sessionId,
    options,
  );
  return artifacts;
}

/**
 * Wraps `ManagedDeliverablesProvider` as a `WebShellArtifactsProvider` so
 * Managed Agent sessions and embedded hosts share the exact same artifact
 * provider contract.
 */
export function createManagedDeliverablesArtifactsProvider(
  deliverables: ManagedDeliverablesProvider,
  clientId: string,
): WebShellArtifactsProvider {
  return {
    async listArtifacts({ sessionId, turnId, turnIds, signal }) {
      const { artifacts, truncated } = await fetchManagedDeliverables(
        deliverables,
        sessionId,
        {
          clientId,
          turnId,
          turnIds,
          signal,
        },
      );
      return truncated ? { artifacts, truncated } : { artifacts };
    },
    readArtifactContent(artifact, options) {
      const sessionId = artifact.sessionId ?? options?.sessionId;
      if (!sessionId) {
        return Promise.reject(
          new Error('Session id is required to read deliverable content'),
        );
      }
      return deliverables.downloadContent(sessionId, artifact.id, {
        revision: artifact.revision,
        signal: options?.signal,
      });
    },
  };
}
