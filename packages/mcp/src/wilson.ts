/** A nominal 95% Wilson interval for a pass rate. It assumes independent trials. */
export function wilson95(passed: number, count: number) {
  const p = passed / count, z = 1.96, divisor = 1 + z * z / count;
  const center = (p + z * z / (2 * count)) / divisor;
  const margin = z * Math.sqrt((p * (1 - p) + z * z / (4 * count)) / count) / divisor;
  return { lower: Math.max(0, center - margin), upper: Math.min(1, center + margin), method: 'Wilson; assumes independent trials' };
}
