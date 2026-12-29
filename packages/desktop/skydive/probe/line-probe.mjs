export const lineInstructions =
  'Preview Ink only. Output skydive-lines/1 followed by LF on the first line. Every later line must end in LF. Use only LABEL x y "text", ARROW x y x y, BOX x y x y, PEN id, POINT id x y pressure time, and END id. Coordinates are integers from 0 to 10000 from the upper left. Pressure is 0 to 1000; time is elapsed milliseconds starting at 0. Use at most one of each primitive. Use a valid JSON string for the label. No code fences, other text, or input commands.';

const labelLine = /^skydive-lines\/1\nLABEL 1000 1000 "([0-9]{6})"\n/;
const header = 'skydive-lines/1\n';

export const cardMarker = { bits: 20, x: 24, y: 132, cell: 12, height: 20 };

function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export class LineProbe {
  #seen = new Set();
  #turn;

  receive(event) {
    if (typeof event?.type !== 'string') return;
    const now = performance.now();
    if (this.#turn && now >= this.#turn.expires) this.#turn = undefined;
    const response = event.response;
    if (event.type === 'response.created') {
      if (!isId(response?.id) || this.#seen.has(response.id)) return;
      const overlaps = this.#turn !== undefined;
      this.#turn = undefined;
      if (this.#seen.size >= 512)
        return overlaps ? { phase: 'overlapped' } : undefined;
      this.#seen.add(response.id);
      if (overlaps) return { phase: 'overlapped' };
      this.#turn = {
        id: response.id,
        expires: now + 15_000,
        text: '',
        events: new Map(),
      };
      return;
    }
    const turn = this.#turn;
    if (!turn) return;
    if (event.type === 'response.done' && response?.id === turn.id) {
      this.#turn = undefined;
      const item =
        Array.isArray(response.output) && response.output.length === 1
          ? response.output[0]
          : undefined;
      if (
        response.status === 'completed' &&
        turn.confirmed &&
        item?.id === turn.item &&
        item.type === 'message' &&
        item.role === 'assistant' &&
        Array.isArray(item.content) &&
        item.content.length === 1 &&
        item.content[0]?.type === 'text' &&
        item.content[0].text === turn.text
      )
        return { phase: 'completed' };
      return { phase: 'rejected' };
    }
    if (
      event.response_id !== turn.id ||
      !['response.text.delta', 'response.text.done'].includes(event.type)
    )
      return;
    if (
      !isId(event.item_id) ||
      (turn.item && turn.item !== event.item_id) ||
      event.output_index !== 0 ||
      event.content_index !== 0
    ) {
      this.#turn = undefined;
      return;
    }
    turn.item = event.item_id;
    if (event.type === 'response.text.done') {
      const match = labelLine.exec(turn.text);
      turn.confirmed =
        (turn.confirmed ?? true) &&
        match?.[0] === turn.text &&
        event.text === turn.text;
      return;
    }
    const { event_id: id, delta } = event;
    if (turn.events.has(id) && turn.events.get(id) === delta) return;
    if (
      turn.confirmed !== undefined ||
      !isId(id) ||
      typeof delta !== 'string' ||
      !delta ||
      turn.events.has(id) ||
      turn.text.length + delta.length > 512
    ) {
      this.#turn = undefined;
      return;
    }
    turn.events.set(id, delta);
    turn.text += delta;
    if (turn.text === header)
      return { phase: 'header', expiresAt: turn.expires };
    const match = labelLine.exec(turn.text);
    if (!match || turn.firstLine) return;
    turn.firstLine = true;
    return { phase: 'line', number: Number(match[1]) };
  }
}
