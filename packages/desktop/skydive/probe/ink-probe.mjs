const operation = 'propose_action';
const point = {
  type: 'array',
  minItems: 2,
  maxItems: 2,
  items: { type: 'number', minimum: 0, exclusiveMaximum: 1 },
};

export const testInkTool = {
  type: 'function',
  function: {
    name: operation,
    description:
      'Propose an arrow and a six-digit label on the synthetic test card. Coordinates are normalized from its top-left corner.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from: point,
        to: point,
        label: { type: 'string', pattern: '^[0-9]{6}$' },
      },
      required: ['from', 'to', 'label'],
    },
  },
};

function validCall(item) {
  return (
    item?.name === operation &&
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    item.id.length <= 128 &&
    typeof item.call_id === 'string' &&
    item.call_id.length > 0 &&
    item.call_id.length <= 128 &&
    typeof item.arguments === 'string' &&
    item.arguments.length <= 1024
  );
}

function parseArguments(raw) {
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    return;
  }
  const isPoint = (value) =>
    Array.isArray(value) &&
    value.length === 2 &&
    value.every(
      (coordinate) =>
        Number.isFinite(coordinate) && coordinate >= 0 && coordinate < 1,
    );
  if (
    !result ||
    Object.keys(result).sort().join(',') !== 'from,label,to' ||
    !isPoint(result.from) ||
    !isPoint(result.to) ||
    typeof result.label !== 'string' ||
    !/^[0-9]{6}$/.test(result.label)
  )
    return;
  if (result.from.every((coordinate, index) => coordinate === result.to[index]))
    return;
  return result;
}

export class InkProbe {
  #current;
  #answered = false;

  receive(event) {
    if (this.#answered) return;
    if (
      event.type === 'response.created' &&
      typeof event.response?.id === 'string'
    ) {
      if (this.#current?.id !== event.response.id)
        this.#current = { id: event.response.id };
      return;
    }
    const current = this.#current;
    if (!current) return;
    if (
      event.type === 'response.function_call_arguments.done' &&
      event.response_id === current.id
    ) {
      const item = { ...event, id: event.item_id };
      const previous = current.call;
      if (
        !validCall(item) ||
        (previous &&
          (item.id !== previous.id ||
            item.call_id !== previous.call_id ||
            item.arguments !== previous.arguments))
      )
        current.invalid = true;
      else current.call = item;
      return;
    }
    if (event.type !== 'response.done' || event.response?.id !== current.id)
      return;
    this.#current = undefined;
    if (
      current.invalid ||
      !current.call ||
      event.response.status !== 'completed' ||
      !Array.isArray(event.response.output) ||
      event.response.output.some(
        (entry) => !['message', 'function_call'].includes(entry?.type),
      )
    )
      return;
    const calls = event.response.output.filter(
      (entry) => entry.type === 'function_call',
    );
    const [call] = calls;
    if (
      calls.length !== 1 ||
      !validCall(call) ||
      call.status !== 'completed' ||
      call.id !== current.call.id ||
      call.call_id !== current.call.call_id ||
      call.arguments !== current.call.arguments
    )
      return;
    const args = parseArguments(call.arguments);
    if (!args) return;
    this.#answered = true;
    return { callId: call.call_id, ...args };
  }
}
