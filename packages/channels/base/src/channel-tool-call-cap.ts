export const CHANNEL_TOOL_CALL_CAP_CODE = 'CHANNEL_TOOL_CALL_CAP';

export class ChannelToolCallCapError extends Error {
  constructor(
    message: string,
    readonly partialText: string,
    readonly turnNotice: string,
  ) {
    super(message);
    this.name = 'ChannelToolCallCapError';
  }
}

export function channelToolCallCapMessage(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { message, data, body } = error as {
    message?: unknown;
    data?: { code?: unknown };
    body?: unknown;
  };
  // Direct ACP preserves data.code. The daemon SDK keeps only the terminal
  // event's code and message, with the code in body.
  const code = body === CHANNEL_TOOL_CALL_CAP_CODE ? body : data?.code;
  return code === CHANNEL_TOOL_CALL_CAP_CODE && typeof message === 'string'
    ? message
    : undefined;
}

export type ChannelPromptDelivery = { text: string } & (
  | { type: 'completed' }
  | { type: 'failed'; error: ChannelToolCallCapError }
);

export async function prepareChannelPromptDelivery(
  prompt: Promise<string>,
): Promise<ChannelPromptDelivery> {
  try {
    return { type: 'completed', text: await prompt };
  } catch (error) {
    if (!(error instanceof ChannelToolCallCapError)) throw error;
    return {
      type: 'failed',
      text: [error.turnNotice, error.partialText, error.message]
        .filter(Boolean)
        .join('\n\n'),
      error,
    };
  }
}
