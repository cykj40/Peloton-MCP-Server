import { vi } from 'vitest';
import { handleWorkoutTool } from '../../tools/workouts.js';
import type { WorkoutSearchParams } from '../../types/index.js';
import { makeMockWorkout } from '../fixtures.js';

describe('handleWorkoutTool', () => {
  const calorieClient = {
    searchWorkouts: vi.fn().mockResolvedValue([
      makeMockWorkout({ id: 'missing', calories: null }),
      makeMockWorkout({ id: 'zero', calories: 0 }),
    ]),
  } as unknown as Parameters<typeof handleWorkoutTool>[2];

  it.each([false, true])('preserves null and zero calories in JSON (flat=%s)', async flat => {
    const result = await handleWorkoutTool('peloton_get_workouts', {
      limit: 10, response_format: 'json', json_response: flat,
    }, calorieClient);
    const parsed = JSON.parse(result.content[0]!.text!);
    expect(flat ? parsed : parsed.workouts).toMatchObject([{ calories: null }, { calories: 0 }]);
  });

  it('renders missing calories as n/a and measured zero as 0', async () => {
    const result = await handleWorkoutTool('peloton_get_workouts', {
      limit: 10, response_format: 'markdown',
    }, calorieClient);
    expect(result.content[0]?.text).toContain('- **Calories:** n/a');
    expect(result.content[0]?.text).toContain('- **Calories:** 0');
  });

  it('returns markdown workout details', async () => {
    const client = {
      searchWorkouts: vi.fn().mockResolvedValue([makeMockWorkout({ id: 'w1' })]),
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    const result = await handleWorkoutTool('peloton_get_workouts', { limit: 10, response_format: 'markdown' }, client);
    expect(result.content[0]?.text).toContain('# Peloton Workouts');
    expect(result.content[0]?.text).toContain('30 Min HIIT Ride');
  });

  it('returns json payload with total_workouts and workouts array', async () => {
    const client = {
      searchWorkouts: vi.fn().mockResolvedValue([makeMockWorkout({ id: 'w1' })]),
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    const result = await handleWorkoutTool('peloton_get_workouts', { limit: 10, response_format: 'json' }, client);
    const parsed = JSON.parse(result.content[0]?.text ?? '{}') as { total_workouts: number; workouts: unknown[] };
    expect(parsed.total_workouts).toBe(1);
    expect(Array.isArray(parsed.workouts)).toBe(true);
  });

  it.each([
    { format: 'markdown', args: { response_format: 'markdown' } },
    { format: 'response_format=json', args: { response_format: 'json' } },
    { format: 'json_response=true', args: { json_response: true } },
  ] as const)('shows the fallback note only for cached results in $format', async ({ format, args }) => {
    const note = 'Peloton API unavailable - showing cached workouts, which may be stale.';
    const workouts = [makeMockWorkout({ id: 'w1' })];
    const client = {
      searchWorkouts: vi.fn()
        .mockResolvedValueOnce(workouts)
        .mockImplementationOnce(async ({ onFallback }: WorkoutSearchParams) => {
          onFallback?.(note);
          return workouts;
        }),
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    const fresh = await handleWorkoutTool('peloton_get_workouts', { ...args, limit: 10 }, client);
    const cached = await handleWorkoutTool('peloton_get_workouts', { ...args, limit: 10 }, client);

    expect(fresh.content).toHaveLength(1);
    expect(fresh.content[0]?.text).not.toContain(note);
    if (format === 'markdown') {
      expect(cached.content).toHaveLength(1);
      expect(cached.content[0]?.text?.trimEnd()).toBe(`${fresh.content[0]?.text?.trimEnd()}\n\n${note}`);
    } else {
      expect(cached.content).toEqual([...fresh.content, { type: 'text', text: note }]);
      expect(cached.structuredContent).toEqual(fresh.structuredContent);
    }
  });

  it.each([
    { totalWork: 440_673.59, expectedWatts: 122.4 },
    { totalWork: undefined, expectedWatts: null },
    { totalWork: 0, expectedWatts: 0 },
  ])(
    'returns average output watts for total_work $totalWork',
    async ({ totalWork, expectedWatts }) => {
      const client = {
        searchWorkouts: vi.fn().mockResolvedValue([
          makeMockWorkout({ duration: 3600, total_work: totalWork }),
        ]),
      } as unknown as Parameters<typeof handleWorkoutTool>[2];

      const result = await handleWorkoutTool(
        'peloton_get_workouts',
        { limit: 10, json_response: true },
        client
      );
      const parsed = JSON.parse(result.content[0]?.text ?? '[]') as Array<{
        output_watts: number | null;
      }>;

      expect(parsed[0]?.output_watts).toBe(expectedWatts);
    }
  );

  it('passes discipline filter to searchWorkouts', async () => {
    const client = {
      searchWorkouts: vi.fn().mockResolvedValue([]),
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    await handleWorkoutTool('peloton_get_workouts', { limit: 10, discipline: 'cycling', response_format: 'json' }, client);

    expect(client.searchWorkouts).toHaveBeenCalledWith(
      expect.objectContaining({ discipline: 'cycling' })
    );
  });

  it('passes start_date and end_date as Date objects', async () => {
    const searchWorkouts = vi.fn().mockResolvedValue([]);
    const client = {
      searchWorkouts,
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    await handleWorkoutTool(
      'peloton_get_workouts',
      { limit: 10, start_date: '2025-01-01', end_date: '2025-01-10', response_format: 'json' },
      client
    );

    const call = searchWorkouts.mock.calls[0]?.[0] as { startDate?: Date; endDate?: Date };
    expect(call.startDate).toBeInstanceOf(Date);
    expect(call.endDate).toBeInstanceOf(Date);
  });

  it('renders empty results message', async () => {
    const client = {
      searchWorkouts: vi.fn().mockResolvedValue([]),
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    const result = await handleWorkoutTool('peloton_get_workouts', { limit: 10, response_format: 'markdown' }, client);
    expect(result.content[0]?.text).toContain('No workouts found');
  });

  it('passes instructor filter to searchWorkouts', async () => {
    const client = {
      searchWorkouts: vi.fn().mockResolvedValue([]),
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    await handleWorkoutTool(
      'peloton_get_workouts',
      { limit: 10, instructor: 'Robin', response_format: 'json' },
      client
    );

    expect(client.searchWorkouts).toHaveBeenCalledWith(
      expect.objectContaining({ instructor: 'Robin' })
    );
  });

  it('returns error for unknown tool name', async () => {
    const client = {
      searchWorkouts: vi.fn(),
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    const result = await handleWorkoutTool('unknown_tool' as 'peloton_get_workouts', { limit: 10, response_format: 'json' }, client);

    expect(result.content[0]?.text).toBe('Unknown tool');
  });

  it('returns error message when client throws error', async () => {
    const client = {
      searchWorkouts: vi.fn().mockRejectedValue(new Error('API failure')),
    } as unknown as Parameters<typeof handleWorkoutTool>[2];

    const result = await handleWorkoutTool('peloton_get_workouts', { limit: 10, response_format: 'json' }, client);

    expect(result.content[0]?.text).toBe('Error: API failure');
  });
});
