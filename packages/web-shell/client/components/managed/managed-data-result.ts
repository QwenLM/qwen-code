import type {
  ManagedArtifact,
  ManagedToolResultResponse,
} from './managed-tool-result-types';

export function approvedDataPreview(
  response: ManagedToolResultResponse | undefined,
  artifact: ManagedArtifact,
  sessionId: string,
  itemId: string | undefined,
): string | undefined {
  if (response?.access?.can_read_content !== true) return undefined;
  const { result } = response;
  const { preview } = result;
  if (
    !itemId ||
    !sessionId ||
    !artifact.id ||
    !result.id ||
    !result.turn_id ||
    result.session_id !== sessionId ||
    result.item_id !== itemId ||
    result.projection_revision !== 1 ||
    result.execution_status !== 'success' ||
    result.reason_code != null ||
    result.capture_scope !== 'process_pipes' ||
    result.capture_status !== 'complete' ||
    result.delivery_status !== 'committed' ||
    result.upstream_truncated !== false ||
    preview?.truncated !== false ||
    preview.stream_id !== 'stdout' ||
    preview.source_start !== 0 ||
    preview.source_end !== artifact.byte_length ||
    typeof preview.text !== 'string' ||
    preview.text.length > 8192 ||
    artifact.byte_length > 8192 ||
    artifact.stream_role !== 'stdout' ||
    artifact.availability !== 'available' ||
    artifact.session_id !== sessionId ||
    artifact.result_id !== result.id ||
    !artifact.revision ||
    artifact.revision !== artifact.sha256 ||
    result.artifacts.filter((entry) => entry.stream_role === 'stdout')
      .length !== 1
  )
    return undefined;
  return preview.text;
}
