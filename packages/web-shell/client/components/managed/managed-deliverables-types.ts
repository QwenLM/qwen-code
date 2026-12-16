import type { components } from './generated/managed-agent-api';
import type { ManagedAgentRequestOptions } from './managed-agent-provider';

type Schemas = components['schemas'];

export type ManagedDeliverableArtifact = Schemas['PublicDeliverableArtifact'];
export type ManagedDeliverableArtifactPage =
  Schemas['WebShellDeliverableArtifactPage'];
export type ManagedDeliverableQueryRequest =
  Schemas['WebShellDeliverableQueryRequest'];

export interface ManagedDeliverableContentOptions {
  revision?: number;
  signal?: AbortSignal;
  maxBytes?: number;
}

export interface ManagedDeliverableQueryOptions
  extends ManagedAgentRequestOptions {
  turnId?: string;
  turnIds?: readonly string[];
  cursor?: string;
  limit?: number;
}

export interface ManagedDeliverablesProvider {
  query(
    sessionId: string,
    options: ManagedDeliverableQueryOptions,
  ): Promise<ManagedDeliverableArtifactPage>;
  downloadContent(
    sessionId: string,
    deliverableId: string,
    options?: ManagedDeliverableContentOptions,
  ): Promise<Blob>;
}
