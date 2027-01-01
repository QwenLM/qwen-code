export class ManagedPrListTimeout extends Error {
  constructor(
    readonly retainEntryId: string,
    readonly remainingMs: number,
    readonly retryAfterMs: number,
  ) {
    super('Managed PR list timed out');
  }
}
