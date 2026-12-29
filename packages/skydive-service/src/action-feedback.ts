export const ACTION_FEEDBACK_TOPIC = 'skydive.action-feedback/1';
export const ACTION_FEEDBACK_ACK_TOPIC = 'skydive.action-feedback-ack/1';
export const ACTION_FEEDBACK_READY_TOPIC = 'skydive.action-feedback-ready/1';
export const ACTION_OBSERVATION_TOPIC = 'skydive.action-observation/1';
export const MAX_ACTION_PACKET = 12 * 1024;
const MAX_COMMANDS = 96;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const feedbackTypes = [
  'input.nack',
  'action.receipts',
  'input.resume',
] as const;
const dispositions = [
  'observed',
  'skipped',
  'rejected',
  'dispatched',
  'partial',
  'uncertain',
] as const;

interface Scope {
  sessionEpoch: number;
  taskRevision: number;
  batchId: string;
}

export interface FixtureActionBatch extends Scope {
  controlEpoch: number;
  commandIds: readonly string[];
}

interface ActionReceipt {
  seq: number;
  commandId: string;
  disposition: (typeof dispositions)[number];
}

export type ActionFeedback = Scope &
  (
    | {
        type: 'input.nack';
        oldControlEpoch: number;
        newControlEpoch: number;
        cutoffSeq: number;
        reason: 'user_input';
      }
    | {
        type: 'action.receipts';
        controlEpoch: number;
        receiptVersion: number;
        receipts: ActionReceipt[];
      }
    | {
        type: 'input.resume';
        controlEpoch: number;
        receiptVersion: number;
        frameId: number;
      }
  );

export type ActionFeedbackAck = Scope & {
  controlEpoch: number;
  receiptVersion: number;
} & (
    | { type: 'action.receipts.ack' }
    | { type: 'action.resume.ack'; frameId: number; remaining: string[] }
  );

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid action feedback shape');
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, ...keys: string[]) {
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  )
    throw new Error('Unexpected action feedback field');
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value))
    throw new Error('Invalid action feedback ID');
  return value.toLowerCase();
}

function number(value: unknown, min = 1, max = 0xffff_ffff): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    throw new Error('Invalid action feedback counter');
  return value;
}

const scopeKeys = ['sessionEpoch', 'taskRevision', 'batchId', 'type'];

function scope(value: Record<string, unknown>): Scope {
  return {
    sessionEpoch: number(value['sessionEpoch']),
    taskRevision: number(value['taskRevision']),
    batchId: id(value['batchId']),
  };
}

function matches<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return allowed.some((item) => item === value);
}

export function parseActionFeedback(raw: unknown): ActionFeedback {
  const event = record(raw);
  const type = event['type'];
  const key = scope(event);
  if (!matches(type, feedbackTypes))
    throw new Error('Unsupported action feedback');
  if (type === 'input.nack') {
    exact(
      event,
      ...scopeKeys,
      'oldControlEpoch',
      'newControlEpoch',
      'cutoffSeq',
      'reason',
    );
    if (event['reason'] !== 'user_input')
      throw new Error('Unsupported takeover reason');
    return {
      ...key,
      type,
      reason: 'user_input',
      oldControlEpoch: number(event['oldControlEpoch']),
      newControlEpoch: number(event['newControlEpoch']),
      cutoffSeq: number(event['cutoffSeq'], 0, MAX_COMMANDS),
    };
  }
  const controlEpoch = number(event['controlEpoch']);
  const receiptVersion = number(event['receiptVersion']);
  if (type === 'input.resume') {
    exact(event, ...scopeKeys, 'controlEpoch', 'receiptVersion', 'frameId');
    return {
      ...key,
      type,
      controlEpoch,
      receiptVersion,
      frameId: number(event['frameId']),
    };
  }
  exact(event, ...scopeKeys, 'controlEpoch', 'receiptVersion', 'receipts');
  const list: unknown = event['receipts'];
  if (!Array.isArray(list) || list.length > MAX_COMMANDS)
    throw new Error('Invalid receipt batch');
  const receipts = list.map((item: unknown, index): ActionReceipt => {
    const receipt = record(item);
    exact(receipt, 'seq', 'commandId', 'disposition');
    if (
      receipt['seq'] !== index + 1 ||
      !matches(receipt['disposition'], dispositions)
    )
      throw new Error('Invalid action receipt');
    return {
      seq: index + 1,
      commandId: id(receipt['commandId']),
      disposition: receipt['disposition'],
    };
  });
  return { ...key, type, controlEpoch, receiptVersion, receipts };
}

export function parseActionFeedbackAck(raw: unknown): ActionFeedbackAck {
  const ack = record(raw);
  const key = {
    ...scope(ack),
    controlEpoch: number(ack['controlEpoch']),
    receiptVersion: number(ack['receiptVersion']),
  };
  if (ack['type'] === 'action.receipts.ack') {
    exact(ack, ...scopeKeys, 'controlEpoch', 'receiptVersion');
    return { ...key, type: ack['type'] };
  }
  exact(
    ack,
    ...scopeKeys,
    'controlEpoch',
    'receiptVersion',
    'frameId',
    'remaining',
  );
  const rest: unknown = ack['remaining'];
  if (
    ack['type'] !== 'action.resume.ack' ||
    !Array.isArray(rest) ||
    rest.length > MAX_COMMANDS
  )
    throw new Error('Invalid correction acknowledgement');
  return {
    ...key,
    type: ack['type'],
    frameId: number(ack['frameId']),
    remaining: rest.map(id),
  };
}

export function loopbackActionFixture(
  gateway: string,
  room: string,
  model?: string,
) {
  return (
    fixtureOrigin(gateway, 'http:') &&
    fixtureOrigin(room, 'ws:') &&
    fixtureOrigin(model, 'http:')
  );
}

export function fixtureOrigin(
  endpoint: string | undefined,
  protocol: string,
): boolean {
  const url = endpoint ? URL.parse(endpoint) : null;
  return (
    !!url &&
    url.protocol === protocol &&
    url.hostname === '127.0.0.1' &&
    !url.username &&
    !url.password &&
    !url.hash
  );
}

export function readActionPacket(data: Uint8Array, leaseId: string): unknown {
  if (data.byteLength > MAX_ACTION_PACKET)
    throw new Error('Action feedback packet too large');
  const packet = record(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)),
  );
  exact(packet, 'leaseId', 'event');
  if (packet['leaseId'] !== leaseId)
    throw new Error('Action feedback lease mismatch');
  return packet['event'];
}

export function createActionFeedbackBatch(batch: FixtureActionBatch) {
  const { controlEpoch, sessionEpoch, taskRevision } = batch;
  const batchId = id(batch.batchId);
  const commandIds = batch.commandIds.map(id);
  if (
    commandIds.length > MAX_COMMANDS ||
    new Set(commandIds).size !== commandIds.length
  )
    throw new Error('Invalid action fixture registration');
  let nack: Extract<ActionFeedback, { type: 'input.nack' }> | undefined;
  let initialFrame = 0;
  let receipt: Extract<ActionFeedback, { type: 'action.receipts' }> | undefined;
  let receiptAck:
    | Extract<ActionFeedbackAck, { type: 'action.receipts.ack' }>
    | undefined;
  let resume: Extract<ActionFeedback, { type: 'input.resume' }> | undefined;
  let resumeAck:
    | Extract<ActionFeedbackAck, { type: 'action.resume.ack' }>
    | undefined;
  const inScope = (event: Scope) =>
    event.sessionEpoch === sessionEpoch &&
    event.taskRevision === taskRevision &&
    event.batchId === batchId;

  return {
    receive(
      event: ActionFeedback,
      currentFrame: number,
    ): { forward?: ActionFeedback; ack?: ActionFeedbackAck } {
      if (!inScope(event)) throw new Error('Action feedback scope mismatch');
      if (event.type === 'input.nack') {
        if (
          event.oldControlEpoch !== controlEpoch ||
          event.newControlEpoch !== controlEpoch + 1 ||
          event.cutoffSeq > commandIds.length ||
          (nack && nack.cutoffSeq !== event.cutoffSeq)
        )
          throw new Error('Invalid takeover epoch or cutoff');
        if (nack) return {};
        nack = event;
        initialFrame = currentFrame;
      } else if (event.type === 'action.receipts') {
        if (
          !nack ||
          event.controlEpoch !== controlEpoch ||
          event.receipts.length !== nack.cutoffSeq ||
          event.receipts.some(
            ({ commandId }, index) => commandId !== commandIds[index],
          )
        )
          throw new Error('Receipt outside revoked batch');
        if (event.receiptVersion === receipt?.receiptVersion) {
          if (JSON.stringify(event) !== JSON.stringify(receipt))
            throw new Error('Conflicting receipt replay');
          return receiptAck ? { ack: receiptAck } : {};
        }
        if (
          resume ||
          event.receiptVersion !== (receipt?.receiptVersion ?? 0) + 1 ||
          (receipt &&
            (!receiptAck ||
              event.receipts.some(({ disposition }, index) => {
                const prior = receipt!.receipts[index]!.disposition;
                return (
                  disposition !== prior &&
                  (!(prior === 'uncertain' || prior === 'dispatched') ||
                    !matches(disposition, ['observed', 'partial', 'uncertain']))
                );
              })))
        )
          throw new Error('Invalid receipt update');
        receipt = event;
        receiptAck = undefined;
      } else {
        if (resume) {
          if (JSON.stringify(event) !== JSON.stringify(resume))
            throw new Error('Conflicting resume replay');
          return resumeAck ? { ack: resumeAck } : {};
        }
        if (
          !nack ||
          !receiptAck ||
          event.controlEpoch !== nack.newControlEpoch ||
          receiptAck.receiptVersion !== event.receiptVersion ||
          event.frameId !== currentFrame ||
          currentFrame <= initialFrame ||
          receipt?.receipts.some(
            ({ disposition }) =>
              !matches(disposition, ['observed', 'skipped', 'rejected']),
          )
        )
          throw new Error(
            'Resume lacks a fresh observation and settled receipts',
          );
        resume = event;
      }
      return { forward: event };
    },
    acknowledge(ack: ActionFeedbackAck): ActionFeedbackAck {
      if (!inScope(ack) || ack.receiptVersion !== receipt?.receiptVersion)
        throw new Error('Unexpected acknowledgement scope');
      if (
        ack.type === 'action.receipts.ack' &&
        ack.controlEpoch === controlEpoch
      ) {
        receiptAck = ack;
        return ack;
      }
      if (
        ack.type === 'action.resume.ack' &&
        resume &&
        ack.controlEpoch === resume.controlEpoch &&
        ack.frameId === resume.frameId
      ) {
        const remaining = commandIds.filter((_, index) => {
          const disposition = receipt!.receipts[index]?.disposition;
          return !disposition || disposition === 'skipped';
        });
        if (
          remaining.length === ack.remaining.length &&
          remaining.every((id, index) => ack.remaining[index] === id)
        ) {
          resumeAck = ack;
          return ack;
        }
      }
      throw new Error('Unexpected action feedback acknowledgement');
    },
  };
}
