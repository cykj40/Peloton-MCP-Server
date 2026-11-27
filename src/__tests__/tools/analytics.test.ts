import { vi } from 'vitest';
import { handleAnalyticsTool } from '../../tools/analytics.js';
import { makeMockWorkout } from '../fixtures.js';

describe('handleAnalyticsTool', () => {
  const workouts = [
    makeMockWorkout({ id: 'a', fitness_discipline: 'cycling' }),
    makeMockWorkout({ id: 'b', fitness_discipline: 'running', duration: 1200 }),
  ];

  it('handles peloton_muscle_activity markdown and json', async () => {
    const client = {
      getRecentWorkouts: vi.fn().mockResolvedValue(workouts),
    } as unknown as Parameters<typeof handleAnalyticsTool>[2];

    const markdown = await handleAnalyticsTool(
      'peloton_muscle_activity',
      { period: '7_days', response_format: 'markdown' },
      client
    );
    expect(markdown.content[0]?.text).toContain('# Muscle Activity');

    const json = await handleAnalyticsTool(
      'peloton_muscle_activity',
      { period: '7_days', response_format: 'json' },
      client
    );
    const parsed = JSON.parse(json.content[0]?.text ?? '{}') as { muscle_activity: Record<string, number> };
    expect(parsed.muscle_activity).toBeDefined();
  });

  it('handles peloton_muscle_impact markdown and json', async () => {
    const client = {
      getRecentWorkouts: vi.fn().mockResolvedValue(workouts),
    } as unknown as Parameters<typeof handleAnalyticsTool>[2];

    const markdown = await handleAnalyticsTool(
      'peloton_muscle_impact',
      { period: '30_days', response_format: 'markdown' },
      client
    );
    expect(markdown.content[0]?.text).toContain('# Muscle Impact');

    const json = await handleAnalyticsTool(
      'peloton_muscle_impact',
      { period: '30_days', response_format: 'json' },
      client
    );
    const parsed = JSON.parse(json.content[0]?.text ?? '{}') as { muscle_impact: Record<string, unknown> };
    expect(parsed.muscle_impact).toBeDefined();
  });

  it('shows missing calorie counts under Totals only when positive', async () => {
    const client = {
      getWorkoutsInWindow: vi.fn()
        .mockResolvedValueOnce([makeMockWorkout({ calories: 0 })])
        .mockResolvedValueOnce([makeMockWorkout({ calories: null })]),
    } as unknown as Parameters<typeof handleAnalyticsTool>[2];
    const stats = () => handleAnalyticsTool('peloton_workout_stats', { response_format: 'markdown' }, client);
    expect((await stats()).content[0]?.text).not.toContain('without calorie data');
    const totals = (await stats()).content[0]?.text?.split('## Totals')[1]?.split('## Averages')[0];
    expect(totals).toContain('- **Workouts without calorie data:** 1');
  });

  it('handles peloton_workout_stats markdown and json', async () => {
    const client = {
      getWorkoutsInWindow: vi.fn().mockResolvedValue(workouts),
    } as unknown as Parameters<typeof handleAnalyticsTool>[2];

    const markdown = await handleAnalyticsTool(
      'peloton_workout_stats',
      { response_format: 'markdown' },
      client
    );
    expect(markdown.content[0]?.text).toContain('# Workout Statistics');

    const json = await handleAnalyticsTool(
      'peloton_workout_stats',
      { response_format: 'json' },
      client
    );
    const parsed = JSON.parse(json.content[0]?.text ?? '{}') as { total_workouts: number };
    expect(parsed.total_workouts).toBe(2);
  });

  describe('peloton_training_balance', () => {
    const client = {
      getRecentWorkouts: vi.fn().mockResolvedValue([
        ...workouts,
        makeMockWorkout({ id: 'c', fitness_discipline: 'strength', duration: 1200 }),
        makeMockWorkout({ id: 'd', fitness_discipline: 'yoga', duration: 2700 }),
        makeMockWorkout({ id: 'old', created_at: Math.floor(Date.now() / 1000) - 91 * 86400 }),
      ]),
    } as unknown as Parameters<typeof handleAnalyticsTool>[2];

    it('shows cardio, strength, and mobility minutes in markdown', async () => {
      const markdown = await handleAnalyticsTool(
        'peloton_training_balance',
        { period: '90_days', response_format: 'markdown' },
        client
      );
      expect(markdown.content[0]?.text).toContain('# Training Balance');
      expect(markdown.content[0]?.text).toContain('**Cardio:** 50 min');
      expect(markdown.content[0]?.text).toContain('**Strength:** 20 min');
      expect(markdown.content[0]?.text).toContain('**Mobility:** 45 min');
    });

    it('includes filtered training minutes and mobilityScore in JSON', async () => {
      const json = await handleAnalyticsTool(
        'peloton_training_balance',
        { period: '90_days', response_format: 'json' },
        client
      );
      const parsed = JSON.parse(json.content[0]?.text ?? '{}');
      expect(parsed.balance.upperBody).toBeGreaterThanOrEqual(0);
      expect(parsed.balance).toMatchObject({ cardioScore: 50, strengthScore: 20, mobilityScore: 45 });
      expect(json.structuredContent).toEqual(parsed);
    });
  });

  it('handles empty workouts for all tools', async () => {
    const client = {
      getRecentWorkouts: vi.fn().mockResolvedValue([]),
    } as unknown as Parameters<typeof handleAnalyticsTool>[2];

    const activity = await handleAnalyticsTool(
      'peloton_muscle_activity',
      { period: '7_days', response_format: 'markdown' },
      client
    );
    const impact = await handleAnalyticsTool(
      'peloton_muscle_impact',
      { period: '7_days', response_format: 'markdown' },
      client
    );
    const training = await handleAnalyticsTool(
      'peloton_training_balance',
      { period: '7_days', response_format: 'markdown' },
      client
    );

    expect(activity.content[0]?.text).toContain('No workout data available');
    expect(impact.content[0]?.text).toContain('No workout data available');
    expect(training.content[0]?.text).toContain('# Training Balance');
  });
});
