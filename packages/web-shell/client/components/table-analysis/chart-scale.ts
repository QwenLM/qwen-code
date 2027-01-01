export function histogram(values: number[]) {
  if (!values.length) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const size = Math.ceil(Math.sqrt(values.length));
  const edges = [min];
  // Interpolate decimal endpoints as integers when exact, so 0.3 starts the right bin.
  const decimals = Math.max(
    ...[min, max].map((n) => {
      const [mantissa, exponent] = String(n).split('e');
      return (mantissa!.split('.')[1]?.length ?? 0) - Number(exponent ?? 0);
    }),
  );
  const scale = 10 ** decimals;
  const low = Math.round(min * scale);
  const high = Math.round(max * scale);
  const exact =
    Number.isSafeInteger(Math.max(Math.abs(low), Math.abs(high)) * size) &&
    low / scale === min &&
    high / scale === max &&
    // The 2 ** decimals factor of 10 ** decimals only shifts the binary exponent.
    Number.isSafeInteger(5 ** decimals * size);
  for (let i = 1; i < size; i++) {
    const edge = exact
      ? (low * (size - i) + high * i) / (size * scale)
      : min + (max - min) * (i / size);
    if (edge > edges[edges.length - 1]! && edge < max) edges.push(edge);
  }
  edges.push(max);
  const labels = edges.map((edge, i) => {
    if (edge === min || edge === max) return edge;
    const gap = Math.min(edge - edges[i - 1]!, edges[i + 1]! - edge);
    // Bound rounding by bin width, even when the values have a large offset.
    for (let digits = 6; digits < 17; digits++) {
      const rounded = Number(edge.toPrecision(digits));
      if (
        Math.abs(rounded - edge) <= gap * 1e-5 &&
        values.every((n) => (n < edge ? n < rounded : n >= rounded))
      )
        return rounded;
    }
    return edge;
  });
  return edges.slice(1).map((end, i) => {
    const start = edges[i]!;
    const last = end === max;
    return {
      label: `[${labels[i]}, ${labels[i + 1]}${last ? ']' : ')'}`,
      count: values.filter((n) => n >= start && (last || n < end)).length,
    };
  });
}

export function numericPosition(values: number[]) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  return (n: number) =>
    min === max ? '50%' : `${5 + ((n - min) / (max - min)) * 90}%`;
}
