import type { components } from './generated/managed-agent-api';
import type { ManagedAgentRequestOptions } from './managed-agent-provider';

type Schemas = components['schemas'];

export type ManagedDeliverableArtifact = Schemas['PublicDeliverableArtifact'];
export type ManagedDeliverableTurnAttribution =
  Schemas['PublicDeliverableTurnAttribution'];
export type ManagedDeliverableArtifactPage =
  Schemas['WebShellDeliverableArtifactPage'];
export type ManagedDeliverableQueryRequest =
  Schemas['WebShellDeliverableQueryRequest'];
export type ManagedDeliverableCreateRequest =
  Schemas['WebShellDeliverableCreateRequest'];
export type ManagedDeliverableDeleteRequest =
  Schemas['WebShellDeliverableDeleteRequest'];

export interface ManagedDeliverableContentOptions {
  revision?: number;
  signal?: AbortSignal;
}

export interface ManagedDeliverableQueryOptions
  extends ManagedAgentRequestOptions {
  turnId?: string;
  turnIds?: readonly string[];
  includeRemoved?: boolean;
  cursor?: string;
  limit?: number;
}

export interface ManagedDeliverablesProvider {
  query(
    sessionId: string,
    options: ManagedDeliverableQueryOptions,
  ): Promise<ManagedDeliverableArtifactPage>;
  get(
    sessionId: string,
    deliverableId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedDeliverableArtifact>;
  create?(
    request: ManagedDeliverableCreateRequest,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedDeliverableArtifact>;
  delete?(
    sessionId: string,
    deliverableId: string,
    options: ManagedAgentRequestOptions & { turnId?: string },
  ): Promise<ManagedDeliverableArtifact>;
  downloadContent(
    sessionId: string,
    deliverableId: string,
    options?: ManagedDeliverableContentOptions,
  ): Promise<Blob>;
}
