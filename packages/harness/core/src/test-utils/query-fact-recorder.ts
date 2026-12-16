import { beforeEach, afterEach, vi } from 'vitest';
import * as queryFacts from '../core/query-facts.js';

export const queryFactRecorder = {
  record: vi.fn<
    (eventName: string, attributes: Record<string, unknown>) => boolean
  >(() => true),
};

beforeEach(() => {
  queryFactRecorder.record.mockClear();
  const publish = queryFacts.publishQueryFact;
  vi.spyOn(queryFacts, 'publishQueryFact').mockImplementation(
    (name, attributes, config) => {
      queryFactRecorder.record(name, attributes);
      publish(name, attributes, config);
    },
  );
});
afterEach(() => vi.restoreAllMocks());
