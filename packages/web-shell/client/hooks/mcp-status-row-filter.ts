export interface McpStatusRowDiagnostics {
  configOrigin?: string;
  config?: unknown;
  entryCount?: number;
  resourceCount?: number;
}

/**
 * Bundled built-in rows and runtime-only pool rows are diagnostic projections
 * that are absent from the workspace Config. Enabled configured rows carry
 * `resourceCount` (including `0`), while pool-only rows never do.
 */
export function isDiagnosticMcpServerRow(
  server: McpStatusRowDiagnostics,
): boolean {
  if (server.configOrigin === 'bundled') return true;
  return (
    server.configOrigin === 'runtime' &&
    server.config === undefined &&
    server.entryCount !== undefined &&
    server.resourceCount === undefined
  );
}
