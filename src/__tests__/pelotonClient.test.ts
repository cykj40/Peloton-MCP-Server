import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nock from 'nock';
import { PELOTON_API_URL } from '../constants.js';
import { getWorkoutById, getWorkoutCount, upsertWorkout } from '../db/queries.js';
import { PelotonClient } from '../services/pelotonClient.js';
import { saveToken, type PelotonAuthToken } from '../services/tokenStore.js';
import { PelotonAuthError, PelotonRateLimitError } from '../types/errors.js';
import { makeMockWorkout } from './fixtures.js';
import { setupTestDb, teardownTestDb } from './testDb.js';

function makeJwt(userId: string, expiresAtMs: number, suffix: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(expiresAtMs / 1000),
      'http://onepeloton.com/user_id': userId,
    })
  ).toString('base64url');
  return `${header}.${payload}.${suffix}`;
}

function makeAuthToken(accessToken: string, expiresAtMs: number, userId = 'user123'): PelotonAuthToken {
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_at: expiresAtMs,
    user_id: userId,
  };
}

describe('PelotonClient', () => {
  let originalEnvBearerToken: string | undefined;
  let originalEnvSessionCookie: string | undefined;
  let originalEnvUsername: string | undefined;
  let originalEnvPassword: string | undefined;

  beforeEach(async () => {
    originalEnvBearerToken = process.env.PELOTON_BEARER_TOKEN;
    originalEnvSessionCookie = process.env.PELOTON_SESSION_COOKIE;
    originalEnvUsername = process.env.PELOTON_USERNAME;
    originalEnvPassword = process.env.PELOTON_PASSWORD;
    delete process.env.PELOTON_BEARER_TOKEN;
    delete process.env.PELOTON_SESSION_COOKIE;
    delete process.env.PELOTON_USERNAME;
    delete process.env.PELOTON_PASSWORD;
    await setupTestDb();
    PelotonClient.clearCache();
    nock.cleanAll();
  });

  afterEach(async () => {
    if (originalEnvBearerToken !== undefined) {
      process.env.PELOTON_BEARER_TOKEN = originalEnvBearerToken;
    } else {
      delete process.env.PELOTON_BEARER_TOKEN;
    }
    if (originalEnvSessionCookie !== undefined) {
      process.env.PELOTON_SESSION_COOKIE = originalEnvSessionCookie;
    } else {
      delete process.env.PELOTON_SESSION_COOKIE;
    }
    if (originalEnvUsername !== undefined) {
      process.env.PELOTON_USERNAME = originalEnvUsername;
    } else {
      delete process.env.PELOTON_USERNAME;
    }
    if (originalEnvPassword !== undefined) {
      process.env.PELOTON_PASSWORD = originalEnvPassword;
    } else {
      delete process.env.PELOTON_PASSWORD;
    }
    nock.cleanAll();
    await teardownTestDb();
  });

  it('testConnection success path', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');

    const result = await client.testConnection();

    expect(result.success).toBe(true);
    expect(result.userId).toBe('user123');
  });

  it('testConnection failure path', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(401, { message: 'unauthorized' });
    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');

    const result = await client.testConnection();

    expect(result.success).toBe(false);
  });

  it('getRecentWorkouts maps and stores workouts in DB', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    nock(PELOTON_API_URL)
      .get('/api/user/user123/workouts')
      .query(true)
      .reply(200, {
        data: [
          {
            id: 'workout-1',
            fitness_discipline: 'cycling',
            duration: 1800,
            created_at: 1_700_000_000,
            calories: 320,
            ride: {
              id: 'ride-1',
              title: 'Ride Title',
              duration: 1800,
              instructor: { name: 'Alex', id: 'i1' },
            },
          },
        ],
      });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const workouts = await client.getRecentWorkouts(10);

    expect(workouts).toHaveLength(1);
    expect(workouts[0]?.name).toBe('Ride Title');
    expect(workouts[0]?.ride?.id).toBe('ride-1');
    expect(await getWorkoutCount()).toBe(1);
    expect((await getWorkoutById('workout-1'))?.instructor?.name).toBe('Alex');
    expect((await getWorkoutById('workout-1'))?.ride?.id).toBe('ride-1');
  });

  it('maps absent, zero, and fractional calories distinctly', async () => {
    const base = { fitness_discipline: 'cycling', created_at: 1_700_000_000 };
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    nock(PELOTON_API_URL).get('/api/user/user123/workouts').query(true).reply(200, {
      data: [
        { ...base, id: 'missing' },
        { ...base, id: 'zero', calories: 0 },
        { ...base, id: 'fractional', calories: 123.4 },
      ],
    });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const workouts = await client.getRecentWorkouts(3);
    expect(workouts.map(workout => workout.calories)).toEqual([null, 0, 123.4]);
  });

  it('getRecentWorkouts sends peloton_session_id cookie when available', async () => {
    process.env.PELOTON_SESSION_COOKIE = 'session-cookie-123';
    const accessToken = 'eyJhbGciOiJSUzI1NiJ9.fake.token';
    await saveToken({
      access_token: accessToken,
      session_id: 'session-cookie-123',
      token_type: 'Bearer',
      expires_at: Date.now() + 3_600_000,
      user_id: 'user123',
    });

    nock(PELOTON_API_URL)
      .get('/api/me')
      .matchHeader('authorization', 'Bearer eyJhbGciOiJSUzI1NiJ9.fake.token')
      .reply(200, { username: 'testuser', id: 'user123' });

    nock(PELOTON_API_URL)
      .get('/api/user/user123/workouts')
      .query(true)
      .matchHeader('cookie', 'peloton_session_id=session-cookie-123')
      .reply(200, { data: [] });

    const client = new PelotonClient(accessToken);
    const workouts = await client.getRecentWorkouts(10);

    expect(workouts).toEqual([]);
  });

  it('getRecentWorkouts retries after rate limit', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    nock(PELOTON_API_URL)
      .get('/api/user/user123/workouts')
      .query(true)
      .reply(429, { message: 'rate limit' }, { 'retry-after': '0' })
      .get('/api/user/user123/workouts')
      .query(true)
      .reply(200, { data: [] });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const workouts = await client.getRecentWorkouts(10);

    expect(workouts).toEqual([]);
  });

  it('getUserProfile returns mapped profile', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, {
      username: 'testuser',
      id: 'user123',
      total_workouts: 10,
      total_followers: 20,
      total_following: 30,
    });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const profile = await client.getUserProfile();

    expect(profile.username).toBe('testuser');
    expect(profile.total_workouts).toBe(10);
  });

  it('searchWorkouts applies discipline filtering on DB data', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    await upsertWorkout(makeMockWorkout({ id: 'c1', fitness_discipline: 'cycling' }));
    await upsertWorkout(makeMockWorkout({ id: 's1', fitness_discipline: 'strength' }));

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const result = await client.searchWorkouts({ discipline: 'cycling', limit: 10 });

    expect(result).toHaveLength(1);
    expect(result[0]?.fitness_discipline).toBe('cycling');
  });

  it('searchWorkouts filters a larger pool before applying the limit', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    const baseTimestamp = 1_700_000_000;
    for (let index = 0; index < 10; index += 1) {
      await upsertWorkout(
        makeMockWorkout({
          id: `workout-${index}`,
          created_at: baseTimestamp - index,
          fitness_discipline: index === 7 ? 'cycling' : 'strength',
        })
      );
    }

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const result = await client.searchWorkouts({ discipline: 'cycling', limit: 1 });

    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('workout-7');
  });

  it('searchWorkouts applies the limit after filtering', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    const baseTimestamp = 1_700_000_000;
    for (let index = 0; index < 5; index += 1) {
      await upsertWorkout(
        makeMockWorkout({
          id: `cycling-${index}`,
          created_at: baseTimestamp - index,
          fitness_discipline: 'cycling',
        })
      );
    }

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const result = await client.searchWorkouts({ discipline: 'cycling', limit: 2 });

    expect(result).toHaveLength(2);
    expect(result.map((workout) => workout.id)).toEqual(['cycling-0', 'cycling-1']);
  });

  it('cache behavior avoids repeated HTTP for same workouts endpoint', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    const workoutsScope = nock(PELOTON_API_URL)
      .get('/api/user/user123/workouts')
      .query(true)
      .once()
      .reply(200, { data: [] });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    await client.getRecentWorkouts(5);
    await client.getRecentWorkouts(5);

    expect(workoutsScope.isDone()).toBe(true);
  });

  it('searchWorkouts fetches from API when DB is empty', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    nock(PELOTON_API_URL)
      .get('/api/user/user123/workouts')
      .query(true)
      .reply(200, {
        data: [
          {
            id: 'workout-api',
            fitness_discipline: 'running',
            duration: 1200,
            created_at: 1_700_000_000,
            calories: 250,
          },
        ],
      });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const result = await client.searchWorkouts({ discipline: 'running', limit: 10 });

    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('workout-api');
  });

  it('searchWorkouts filters by endDate', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    nock(PELOTON_API_URL)
      .get('/api/user/user123/workouts')
      .query(true)
      .reply(200, { data: [
        makeMockWorkout({ id: 'new', created_at: 1_700_000_000 }),
        makeMockWorkout({ id: 'old', created_at: 1_600_000_000 }),
      ] });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const endDate = new Date(1_650_000_000 * 1000);
    const result = await client.searchWorkouts({ endDate, limit: 10 });

    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('old');
  });

  it('searchWorkouts filters by instructor', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    await upsertWorkout(
      makeMockWorkout({
        id: 'alex-ride',
        instructor: { id: 'i1', name: 'Alex' },
      })
    );
    await upsertWorkout(
      makeMockWorkout({
        id: 'robin-ride',
        instructor: { id: 'i2', name: 'Robin' },
      })
    );

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const result = await client.searchWorkouts({ instructor: 'Alex', limit: 10 });

    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('alex-ride');
  });

  describe('searchWorkouts with a stale DB', () => {
    const fallbackNote = 'Peloton API unavailable - showing cached workouts, which may be stale.';
    const startDate = new Date('2026-11-19T05:00:00Z');
    const endDate = new Date('2026-11-26T05:00:00Z');
    const window = { startDate, endDate, endExclusive: true, limit: 50 };
    const endSeconds = endDate.getTime() / 1000;
    const windowWorkouts = [
      makeMockWorkout({ id: 'nov-25-yoga', created_at: Date.parse('2026-11-25T17:00:00Z') / 1000, fitness_discipline: 'yoga' }),
      makeMockWorkout({ id: 'nov-20-ride', created_at: Date.parse('2026-11-20T17:00:00Z') / 1000 }),
    ];
    let client: PelotonClient;

    beforeEach(async () => {
      await upsertWorkout(makeMockWorkout({ id: 'cached-nov-12', created_at: Date.parse('2026-11-12T17:00:00Z') / 1000 }));
      nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
      client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    });

    function mockWorkoutPages(workouts: ReturnType<typeof makeMockWorkout>[]) {
      const requestedPages: number[] = [];
      nock(PELOTON_API_URL)
        .persist()
        .get('/api/user/user123/workouts')
        .query(query => query.limit === '100')
        .reply(200, uri => {
          const page = Number(new URL(uri, PELOTON_API_URL).searchParams.get('page'));
          requestedPages.push(page);
          return { data: workouts.slice(page * 100, (page + 1) * 100), total: workouts.length };
        });
      return requestedPages;
    }

    it('returns API workouts for a date window missing from the DB', async () => {
      mockWorkoutPages(windowWorkouts);

      const result = await client.searchWorkouts(window);

      expect(result.map(workout => workout.id)).toEqual(windowWorkouts.map(workout => workout.id));
    });

    it('filters API workouts by discipline within the date window', async () => {
      mockWorkoutPages([
        makeMockWorkout({ id: 'outside-yoga', created_at: endSeconds + 1, fitness_discipline: 'yoga' }),
        ...windowWorkouts,
      ]);

      const result = await client.searchWorkouts({ ...window, discipline: 'yoga' });

      expect(result.map(workout => workout.id)).toEqual(['nov-25-yoga']);
    });

    it('stops an end-date-only search after paging for three workouts matching both filters', async () => {
      const history = Array.from({ length: 301 }, (_, index) => makeMockWorkout({
        id: `workout-${index}`,
        created_at: endSeconds + 3 - index,
        fitness_discipline: index === 5 ? 'cycling' : 'yoga',
        instructor: { id: 'i1', name: [0, 5, 6, 101, 102, 103].includes(index) ? 'Alex' : 'Robin' },
      }));
      const requestedPages = mockWorkoutPages(history);

      const result = await client.searchWorkouts({ endDate, discipline: 'yoga', instructor: 'alex', limit: 3 });

      expect(result.map(workout => workout.id)).toEqual(['workout-6', 'workout-101', 'workout-102']);
      expect(requestedPages).toEqual([0, 1]);
    });

    it('includes a workout at the exact end date only when endExclusive is false', async () => {
      mockWorkoutPages([makeMockWorkout({ id: 'at-end', created_at: endSeconds }), ...windowWorkouts]);

      const exclusive = await client.searchWorkouts(window);
      const inclusive = await client.searchWorkouts({ ...window, endExclusive: false });

      expect(exclusive.map(workout => workout.id)).toEqual(['nov-25-yoga', 'nov-20-ride']);
      expect(inclusive.map(workout => workout.id)).toEqual(['at-end', 'nov-25-yoga', 'nov-20-ride']);
    });

    it('returns all 135 workouts across API pages within the date window', async () => {
      const workouts = Array.from({ length: 135 }, (_, index) => makeMockWorkout({
        id: `workout-${index}`,
        created_at: endSeconds - 1 - index,
      }));
      const requestedPages = mockWorkoutPages(workouts);

      const result = await client.searchWorkouts({ ...window, limit: 150 });

      expect(result.map(workout => workout.id)).toEqual(workouts.map(workout => workout.id));
      expect(requestedPages).toEqual([0, 1]);
    });

    it('falls back to DB rows when the API fails and no dates are set', async () => {
      const api = nock(PELOTON_API_URL)
        .get('/api/user/user123/workouts')
        .query(true)
        .reply(503);

      const result = await client.searchWorkouts({ limit: 50 });

      expect(result.map(workout => workout.id)).toEqual(['cached-nov-12']);
      expect(api.isDone()).toBe(true);
    });

    it('returns newer API data over stale DB rows when no dates are set', async () => {
      nock(PELOTON_API_URL)
        .get('/api/user/user123/workouts')
        .query(true)
        .reply(200, { data: windowWorkouts });

      const result = await client.searchWorkouts({ limit: 50 });

      expect(result.map(workout => workout.id)).toEqual(windowWorkouts.map(workout => workout.id));
    });

    it.each([401, 403])('rejects HTTP %i on an undated search despite cached rows', async status => {
      const api = nock(PELOTON_API_URL)
        .get('/api/user/user123/workouts')
        .query(true)
        .reply(status);

      await expect(client.searchWorkouts({})).rejects.toMatchObject({ name: 'PelotonApiError', status });
      expect(api.isDone()).toBe(true);
    });

    it('rethrows a token error unchanged on an undated search despite cached rows', async () => {
      const authError = new PelotonAuthError('Peloton token is expired');
      vi.spyOn(client, 'getRecentWorkouts').mockRejectedValue(authError);

      await expect(client.searchWorkouts({})).rejects.toBe(authError);
    });

    it('rejects rate limits on an undated filtered search despite cached rows', async () => {
      const api = nock(PELOTON_API_URL)
        .get('/api/user/user123/workouts')
        .query(true)
        .reply(429, { message: 'rate limit' }, { 'retry-after': '120' });

      await expect(client.searchWorkouts({ discipline: 'cycling' })).rejects.toBeInstanceOf(PelotonRateLimitError);
      expect(api.isDone()).toBe(true);
    });

    it.each(['HTTP 503', 'a network error'])('returns cached rows and reports fallback once after %s', async failure => {
      const request = nock(PELOTON_API_URL).get('/api/user/user123/workouts').query(true);
      const api = failure === 'HTTP 503'
        ? request.reply(503)
        : request.replyWithError(Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }));
      const onFallback = vi.fn();

      const result = await client.searchWorkouts({ limit: 50, onFallback });

      expect(api.isDone()).toBe(true);
      expect(result.map(workout => workout.id)).toEqual(['cached-nov-12']);
      expect(onFallback).toHaveBeenCalledExactlyOnceWith(fallbackNote);
    });

    it('pages undated discipline searches in hundreds and stops after three matches', async () => {
      const history = Array.from({ length: 301 }, (_, index) => makeMockWorkout({
        id: `workout-${index}`,
        created_at: 1_700_000_000 - index,
        fitness_discipline: [6, 101, 102, 103].includes(index) ? 'yoga' : 'cycling',
      }));
      const requestedPages = mockWorkoutPages(history);
      const onFallback = vi.fn();

      const result = await client.searchWorkouts({ discipline: 'yoga', limit: 3, onFallback });

      expect(result.map(workout => workout.id)).toEqual(['workout-6', 'workout-101', 'workout-102']);
      expect(requestedPages).toEqual([0, 1]);
      expect(onFallback).not.toHaveBeenCalled();
    });

    it('defaults undated instructor searches to fifty matches', async () => {
      const history = Array.from({ length: 201 }, (_, index) => makeMockWorkout({
        id: `workout-${index}`,
        created_at: 1_700_000_000 - index,
        instructor: { id: 'i1', name: index < 40 ? 'Robin' : 'Alex' },
      }));
      const requestedPages = mockWorkoutPages(history);

      const result = await client.searchWorkouts({ instructor: 'alex' });

      expect(result.map(workout => workout.id)).toEqual(history.slice(40, 90).map(workout => workout.id));
      expect(requestedPages).toEqual([0]);
    });

    it('filters cached rows and applies the limit before returning with a fallback note', async () => {
      const timestamp = Date.parse('2026-11-11T17:00:00Z') / 1000;
      await upsertWorkout(makeMockWorkout({ id: 'cached-yoga', created_at: timestamp, fitness_discipline: 'yoga' }));
      await upsertWorkout(makeMockWorkout({ id: 'older-yoga', created_at: timestamp - 1, fitness_discipline: 'yoga' }));
      const api = nock(PELOTON_API_URL)
        .get('/api/user/user123/workouts')
        .query(query => query.limit === '100' && query.page === '0')
        .reply(503);
      const onFallback = vi.fn();

      const result = await client.searchWorkouts({ discipline: 'yoga', limit: 1, onFallback });

      expect(result.map(workout => workout.id)).toEqual(['cached-yoga']);
      expect(api.isDone()).toBe(true);
      expect(onFallback).toHaveBeenCalledExactlyOnceWith(fallbackNote);
    });
  });

  it('getUserProfile skips testConnection when userId is already set', async () => {
    nock(PELOTON_API_URL)
      .get('/api/me')
      .twice()
      .reply(200, {
        username: 'testuser',
        id: 'user123',
        total_workouts: 5,
      });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');

    await client.testConnection();
    const profile = await client.getUserProfile();

    expect(profile.username).toBe('testuser');
    expect(profile.total_workouts).toBe(5);
  });

  it('throws error when constructing client with non-JWT credential', () => {
    expect(() => new PelotonClient('not-a-jwt-token')).toThrow(
      'PelotonClient only accepts JWT Bearer tokens'
    );
  });

  it('searchWorkouts handles startDate filter', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    nock(PELOTON_API_URL)
      .get('/api/user/user123/workouts')
      .query(true)
      .reply(200, { data: [
        makeMockWorkout({ id: 'new-workout', created_at: 1_700_000_000 }),
        makeMockWorkout({ id: 'old-workout', created_at: 1_600_000_000 }),
      ] });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const startDate = new Date(1_650_000_000 * 1000);
    const result = await client.searchWorkouts({ startDate, limit: 10 });

    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('new-workout');
  });

  it('getRecentWorkouts throws error when response schema is invalid', async () => {
    nock(PELOTON_API_URL).get('/api/me').reply(200, { username: 'testuser', id: 'user123' });
    nock(PELOTON_API_URL)
      .get('/api/user/user123/workouts')
      .query(true)
      .reply(200, { invalid: 'response' });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    await expect(client.getRecentWorkouts(10)).rejects.toThrow('Invalid workouts response');
  });

  it('getUserProfile throws error when response schema is invalid', async () => {
    nock(PELOTON_API_URL)
      .get('/api/me')
      .reply(200, { invalid: 'profile' });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    await expect(client.getUserProfile()).rejects.toThrow('Invalid /api/me response');
  });

  it('testConnection returns success false and throws error on invalid schema', async () => {
    nock(PELOTON_API_URL)
      .get('/api/me')
      .reply(200, { invalid: 'response' });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const result = await client.testConnection();

    expect(result.success).toBe(false);
    expect(result.details).toContain('Invalid /api/me response');
  });

  it('getRecentWorkouts throws error when testConnection fails', async () => {
    nock(PELOTON_API_URL)
      .get('/api/me')
      .reply(401, { error: 'unauthorized' });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    await expect(client.getRecentWorkouts(10)).rejects.toThrow('Could not get user ID');
  });

  it('auto-retries on 401 when PELOTON_USERNAME and PELOTON_PASSWORD are set', async () => {
    process.env.PELOTON_USERNAME = 'user@example.com';
    process.env.PELOTON_PASSWORD = 'secret';
    const staleJwt = makeJwt('user123', Date.now() + 7 * 24 * 60 * 60 * 1000, 'stale');
    const freshJwt = makeJwt('user123', Date.now() + 8 * 24 * 60 * 60 * 1000, 'fresh');
    await saveToken(makeAuthToken(staleJwt, Date.now() + 7 * 24 * 60 * 60 * 1000));

    nock(PELOTON_API_URL)
      .get('/api/me')
      .reply(401, { message: 'unauthorized' });

    nock(PELOTON_API_URL)
      .post('/auth/login?=', { username_or_email: 'user@example.com', password: 'secret' })
      .reply(200, { user_id: 'user123' }, { Authorization: `Bearer ${freshJwt}` });

    nock(PELOTON_API_URL)
      .get('/api/me')
      .matchHeader('authorization', `Bearer ${freshJwt}`)
      .reply(200, { username: 'testuser', id: 'user123' });

    const client = new PelotonClient(staleJwt);
    const result = await client.testConnection();

    expect(result.success).toBe(true);
    expect(result.userId).toBe('user123');
  });

  it('re-logins before dispatch when the persisted token is expired', async () => {
    process.env.PELOTON_USERNAME = 'user@example.com';
    process.env.PELOTON_PASSWORD = 'secret';

    const expiredToken = makeJwt('user123', Date.now() - 60_000, 'expired');
    const freshToken = makeJwt('user123', Date.now() + 3_600_000, 'fresh');
    await saveToken(makeAuthToken(expiredToken, Date.now() - 60_000));

    const loginScope = nock(PELOTON_API_URL)
      .post('/auth/login?=', { username_or_email: 'user@example.com', password: 'secret' })
      .reply(200, { user_id: 'user123' }, { Authorization: `Bearer ${freshToken}` });

    const meScope = nock(PELOTON_API_URL)
      .get('/api/me')
      .matchHeader('authorization', `Bearer ${freshToken}`)
      .reply(200, { username: 'testuser', id: 'user123' });

    const client = new PelotonClient(expiredToken);
    const result = await client.testConnection();

    expect(result.success).toBe(true);
    expect(loginScope.isDone()).toBe(true);
    expect(meScope.isDone()).toBe(true);
  });

  it('re-logins before dispatch when the persisted token is within the proactive expiry window', async () => {
    process.env.PELOTON_USERNAME = 'user@example.com';
    process.env.PELOTON_PASSWORD = 'secret';

    const expiringToken = makeJwt('user123', Date.now() + 90_000, 'expiring');
    const freshToken = makeJwt('user123', Date.now() + 3_600_000, 'fresh');
    await saveToken(makeAuthToken(expiringToken, Date.now() + 90_000));

    nock(PELOTON_API_URL)
      .post('/auth/login?=', { username_or_email: 'user@example.com', password: 'secret' })
      .reply(200, { user_id: 'user123' }, { Authorization: `Bearer ${freshToken}` });

    nock(PELOTON_API_URL)
      .get('/api/me')
      .matchHeader('authorization', `Bearer ${freshToken}`)
      .reply(200, { username: 'testuser', id: 'user123' });

    const client = new PelotonClient(expiringToken);
    const result = await client.testConnection();

    expect(result.success).toBe(true);
  });

  it('normal read flow does not touch manual token endpoints', async () => {
    const validToken = makeJwt('user123', Date.now() + 3_600_000, 'valid');
    await saveToken(makeAuthToken(validToken, Date.now() + 3_600_000));

    const meScope = nock(PELOTON_API_URL)
      .get('/api/me')
      .matchHeader('authorization', `Bearer ${validToken}`)
      .reply(200, { username: 'testuser', id: 'user123' });

    const manualUpdateScope = nock('http://localhost')
      .post('/update-peloton-token')
      .reply(500, { error: 'manual path should not be used' });
    const manualRefreshScope = nock('http://localhost')
      .post('/refresh-token')
      .reply(500, { error: 'manual path should not be used' });

    const client = new PelotonClient(validToken);
    const result = await client.testConnection();

    expect(result.success).toBe(true);
    expect(meScope.isDone()).toBe(true);
    expect(manualUpdateScope.isDone()).toBe(false);
    expect(manualRefreshScope.isDone()).toBe(false);
  });

  it('does not leak credentials into responses or logs when auto-login fails', async () => {
    process.env.PELOTON_USERNAME = 'user@example.com';
    process.env.PELOTON_PASSWORD = 'super-secret-password';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const expiredJwt = makeJwt('user123', Date.now() - 60_000, 'expired');
    await saveToken(makeAuthToken(expiredJwt, Date.now() - 60_000));

    const authModule = await import('../services/pelotonAuth.js');
    const { PelotonAuthError } = await import('../types/errors.js');
    vi.spyOn(authModule, 'loginWithPassword').mockRejectedValue(new PelotonAuthError('Auth login failed (401)'));

    nock(PELOTON_API_URL)
      .get('/api/me')
      .reply(401, { message: 'unauthorized' });

    const client = new PelotonClient(expiredJwt);
    const result = await client.testConnection();
    const logText = errorSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    errorSpy.mockRestore();

    expect(result.details).not.toContain('super-secret-password');
    expect(logText).not.toContain('super-secret-password');
  });

  it('does not retry on 401 when credentials are not set', async () => {
    nock(PELOTON_API_URL)
      .get('/api/me')
      .reply(401, { message: 'unauthorized' });

    const client = new PelotonClient('eyJhbGciOiJSUzI1NiJ9.fake.token');
    const result = await client.testConnection();

    expect(result.success).toBe(false);
    expect(result.details).toContain('401');
  });
});
