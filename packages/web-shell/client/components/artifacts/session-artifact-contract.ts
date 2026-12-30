import type {
  DaemonSessionArtifact,
  DaemonSessionArtifactTurnAction,
  DaemonSessionArtifactTurnAttribution,
} from '@qwen-code/sdk/daemon';

export type WebShellArtifactTurnAction = DaemonSessionArtifactTurnAction;
export type WebShellArtifactTurnAttribution =
  DaemonSessionArtifactTurnAttribution;

export type WebShellArtifactContentStatus =
  | 'none'
  | 'available'
  | 'oversized'
  | 'unavailable';

export type WebShellArtifactRole = 'deliverable' | 'reference';

export type WebShellLinkedSourceState = 'current' | 'changed' | 'missing';
export type WebShellLinkedSourceDisplayState =
  | WebShellLinkedSourceState
  | 'unavailable';

export interface WebShellLinkedSourceArtifact {
  /** Registered workspace source artifact, when still present in the session list. */
  artifact?: WebShellSessionArtifact;
  /** Canonical workspace path recorded at publish time. */
  workspacePath: string;
  /** Store-verified identity and source bytes at publish time. */
  sourceArtifactId: string;
  sourceRevision: number;
  sourceSha256: string;
  /** Relationship between the current workspace source and the published revision. */
  state: WebShellLinkedSourceState;
}

/**
 * Forward-compatible structural superset of `DaemonSessionArtifact` carrying
 * optional turn-attribution, content-availability, and role metadata aligned
 * with `qwen serve` (#19872) and Managed Agent deliverables (#19889).
 *
 * Existing `DaemonSessionArtifact` values remain directly assignable with zero
 * breaking changes.
 */
export interface WebShellSessionArtifact extends DaemonSessionArtifact {
  sessionId?: string;
  turnId?: string;
  revision?: number;
  contentStatus?: WebShellArtifactContentStatus;
  canReadContent?: boolean;
  role?: WebShellArtifactRole;
  /**
   * Client-side turn-output projection pairing a saved `web_preview_snapshot`
   * with its explicitly linked workspace source file on a single card.
   */
  linkedSource?: WebShellLinkedSourceArtifact;
}

export interface WebShellArtifactsListParams {
  sessionId: string;
  turnId?: string;
  turnIds?: readonly string[];
  signal?: AbortSignal;
}

export interface WebShellArtifactsListResult {
  artifacts: readonly WebShellSessionArtifact[];
  truncated?: boolean;
}

/**
 * Transport-agnostic session artifact provider that allows embedded hosts and
 * non-daemon runtimes (such as Managed Agent) to drive native `TurnOutputs`
 * and artifact panels without hard-coding daemon `actions.loadArtifacts()`.
 */
export interface WebShellArtifactsProvider {
  listArtifacts(
    params: WebShellArtifactsListParams,
  ): Promise<WebShellArtifactsListResult>;
  readArtifactContent?(
    artifact: WebShellSessionArtifact,
    options?: { sessionId?: string; signal?: AbortSignal; maxBytes?: number },
  ): Promise<Blob>;
  subscribe?(sessionId: string, onChange: () => void): () => void;
}

export interface WebShellArtifactHookContext {
  turnId?: string;
  sourceSessionId?: string;
}

/**
 * Pure-data metadata overrides returned by `resolveMeta`, safe to pass across
 * React major-version boundaries in embedded or module-federated hosts.
 */
export interface WebShellArtifactResolvedMeta {
  title?: string;
  badge?: string;
  subtitle?: string;
  iconKey?: string;
  clickable?: boolean;
}

export type WebShellArtifactMetaResolver = (
  artifact: WebShellSessionArtifact,
  context: WebShellArtifactHookContext,
) => WebShellArtifactResolvedMeta | null | undefined;

/**
 * Pure-data click handler for artifact cards. Return `true` when the host
 * handles navigation or preview; return `false` or `undefined` to fall back
 * to WebShell's built-in open/preview flow.
 */
export type WebShellArtifactClickHandler = (
  artifact: WebShellSessionArtifact,
  context: WebShellArtifactHookContext,
) => boolean | void;

export const WEB_SHELL_SESSION_ARTIFACTS_CAPABILITY = 'session_artifacts';

/**
 * Discoverable feature flags so embedded hosts can detect native turn-attributed
 * deliverable artifact support and retire transitional host-side drawers.
 */
export const WEB_SHELL_CAPABILITIES = Object.freeze({
  supportsSessionArtifacts: true,
  features: Object.freeze([WEB_SHELL_SESSION_ARTIFACTS_CAPABILITY] as const),
});

/**
 * Strict `http:` / `https:` URL validation for external deliverable links.
 * Rejects `javascript:`, `data:`, `file:`, `mailto:`, and malformed URLs.
 */
export function isHttpArtifactUrl(url: string | undefined | null): boolean {
  const trimmed = url?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isArtifactContentReadBlocked(
  artifact: WebShellSessionArtifact,
): boolean {
  if (artifact.canReadContent === false) return true;
  if (
    artifact.contentStatus === 'none' ||
    artifact.contentStatus === 'oversized' ||
    artifact.contentStatus === 'unavailable'
  ) {
    return true;
  }
  return false;
}

export function isSafeRelativeWorkspacePath(value: string): boolean {
  if (
    !value ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  return !value
    .split('/')
    .some((segment) => segment === '' || segment === '.' || segment === '..');
}

export interface DeliverableDetailField {
  key: 'turn' | 'revision' | 'content';
  label: string;
  value: string;
}

export function getDeliverableDetailFields(
  artifact: WebShellSessionArtifact,
  t?: (key: string) => string,
): ReadonlyArray<DeliverableDetailField> {
  const translate = (key: string, fallback: string): string => {
    if (!t) return fallback;
    const localized = t(key);
    return localized === key ? fallback : localized;
  };
  const fields: DeliverableDetailField[] = [];
  if (typeof artifact.turnId === 'string' && artifact.turnId) {
    fields.push({
      key: 'turn',
      label: translate('artifact.field.turn', 'Turn'),
      value: artifact.turnId,
    });
  }
  if (typeof artifact.revision === 'number') {
    fields.push({
      key: 'revision',
      label: translate('artifact.field.revision', 'Revision'),
      value: `v${artifact.revision}`,
    });
  }
  if (artifact.contentStatus === 'oversized') {
    fields.push({
      key: 'content',
      label: translate('artifact.field.content', 'Content'),
      value: translate('turnOutputs.artifactOversized', 'Oversized'),
    });
  } else if (artifact.contentStatus === 'unavailable') {
    fields.push({
      key: 'content',
      label: translate('artifact.field.content', 'Content'),
      value: translate('turnOutputs.artifactContentUnavailable', 'Unavailable'),
    });
  }
  return fields;
}
