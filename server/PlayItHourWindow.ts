/**
 * PlayIt hours are station-clock hours, and need not start at UTC hh:00.
 * For example, 20:00 Adelaide summer is 09:30 UTC. Preserve the minutes.
 */
export function makeConsecutivePlayoutHours(first: Date, count: number): Date[] {
  if (!(first instanceof Date) || !Number.isFinite(first.getTime()) ||
      !Number.isInteger(count) || count < 1 || count > 8) {
    throw new Error('Invalid PlayIt hour window');
  }
  return Array.from({length: count}, (_, i) =>
    new Date(first.getTime() + i * 60 * 60 * 1000));
}
