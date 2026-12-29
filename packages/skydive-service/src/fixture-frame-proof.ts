import { observationTag } from './room-observation.js';
import type { RoomObservation } from './room-observation.js';

const MAX_FRAME_REFERENCES = 12;
const MAX_AGE_MS = 1000;

interface FrameProof {
  reference: RoomObservation;
  sentAt: number;
  marker: string;
}

export function fixtureFrameProof(now = () => performance.now()) {
  const sent = new Map<
    string,
    { reference: RoomObservation; sentAt: number }
  >();
  const verified = new Map<number, FrameProof>();
  let latestVerified = 0;

  return {
    sent(marker: string, reference: RoomObservation) {
      if (!observationTag.test(marker) || sent.has(marker))
        throw new Error('Invalid second-hop frame marker');
      sent.set(marker, { reference, sentAt: now() });
      if (sent.size > MAX_FRAME_REFERENCES)
        sent.delete(sent.keys().next().value!);
    },
    decoded(marker: string, layout: number) {
      const pending = sent.get(marker);
      sent.delete(marker);
      if (
        !pending ||
        pending.reference.layout !== layout ||
        pending.reference.frameId <= latestVerified ||
        now() - pending.sentAt > MAX_AGE_MS
      )
        return;
      latestVerified = pending.reference.frameId;
      verified.set(latestVerified, { ...pending, marker });
      if (verified.size > MAX_FRAME_REFERENCES)
        verified.delete(verified.keys().next().value!);
      return pending.reference;
    },
    read(frameId: number, layout: number) {
      const present = verified.get(frameId);
      if (
        present?.reference.layout === layout &&
        now() - present.sentAt <= MAX_AGE_MS
      )
        return present;
      return undefined;
    },
  };
}
