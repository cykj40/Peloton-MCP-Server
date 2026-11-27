import { describe, expect, it, vi } from 'vitest';
import { calculateWorkoutStats } from '../../services/analytics.js';
import { handleAnalyticsTool } from '../../tools/analytics.js';
import { normalizeWorkoutDateRange } from '../../utils/workoutDates.js';
import { makeMockWorkout } from '../fixtures.js';

const workoutAt = (id: string, iso: string) => makeMockWorkout({ id, created_at: Date.parse(iso) / 1000 });

const FIRST = '2026-11-20T15:00:00.000Z';
const LAST = '2026-11-24T18:30:00.000Z';
const workouts = [workoutAt('last', LAST), workoutAt('first', FIRST)];

function statsFor(start?: string, end?: string, input = workouts) {
  const range = normalizeWorkoutDateRange(start, end);
  return calculateWorkoutStats(input, range.startDate, range.endDate, range.endExclusive);
}

describe('workout stats reporting period', () => {
  it('reports the requested New York calendar days for a date-only range', () => {
    expect(statsFor('2026-11-19', '2026-11-25')).toMatchObject({
      total_workouts: 2,
      period_start: '2026-11-19T05:00:00.000Z',
      period_end: '2026-11-26T04:59:59.999Z',
    });
  });

  it('reports an exact inclusive ISO end instant unchanged', () => {
    expect(statsFor('2026-11-19', '2026-11-25T12:00:00Z').period_end).toBe('2026-11-25T12:00:00.000Z');
  });

  it('uses the requested start and the last workout when only start is given', () => {
    expect(statsFor('2026-11-19')).toMatchObject({
      period_start: '2026-11-19T05:00:00.000Z',
      period_end: LAST,
    });
  });

  it('uses the first workout and the requested end when only end is given', () => {
    expect(statsFor(undefined, '2026-11-25')).toMatchObject({
      period_start: FIRST,
      period_end: '2026-11-26T04:59:59.999Z',
    });
  });

  // Preservation guard: this behaviour is intentionally the same before and after the fix.
  it('keeps the first and last workout timestamps when neither bound is given', () => {
    expect(statsFor()).toMatchObject({ period_start: FIRST, period_end: LAST });
  });

  it('echoes the requested bounds for an empty window', () => {
    expect(statsFor('2026-11-19', '2026-11-25', [])).toMatchObject({
      total_workouts: 0,
      period_start: '2026-11-19T05:00:00.000Z',
      period_end: '2026-11-26T04:59:59.999Z',
    });
  });
});

describe('peloton_workout_stats reporting period', () => {
  const call = async (
    start_date: string,
    end_date: string,
    response_format: 'markdown' | 'json',
    input = workouts,
  ) => {
    const client = {
      getWorkoutsInWindow: vi.fn().mockResolvedValue(input),
    } as unknown as Parameters<typeof handleAnalyticsTool>[2];
    const result = await handleAnalyticsTool('peloton_workout_stats', { start_date, end_date, response_format }, client);
    return { result, text: result.content[0]!.text! };
  };

  it('shows the requested calendar dates on the markdown Period line', async () => {
    const { text } = await call('2026-11-19', '2026-11-25', 'markdown');
    expect(text.split('\n').find(line => line.startsWith('**Period:**')))
      .toBe('**Period:** 2026-11-19 to 2026-11-25');
  });

  it('shows the requested dates across the end of New York daylight saving time', async () => {
    const { text } = await call('2026-11-01', '2026-11-02', 'markdown', [
      workoutAt('dst', '2026-11-01T17:00:00Z'),
    ]);
    expect(text.split('\n').find(line => line.startsWith('**Period:**')))
      .toBe('**Period:** 2026-11-01 to 2026-11-02');
  });

  it('returns the requested bounds in JSON and structured content', async () => {
    const { result, text } = await call('2026-11-19', '2026-11-25', 'json');
    const expected = {
      period_start: '2026-11-19T05:00:00.000Z',
      period_end: '2026-11-26T04:59:59.999Z',
    };
    expect(JSON.parse(text)).toMatchObject(expected);
    expect(result.structuredContent).toMatchObject(expected);
  });
});
