import { matchesWorkoutDateRange } from '../utils/workoutDates.js';
import axios, { AxiosError, AxiosRequestConfig } from 'axios';
import {
  PELOTON_API_URL,
  MAX_RETRIES,
  INITIAL_RETRY_DELAY,
  MAX_RETRY_DELAY,
  DEFAULT_CACHE_TTL,
} from '../constants.js';
import { CacheItem, PelotonUserProfile, PelotonWorkout, WorkoutSearchParams } from '../types/index.js';
import { isError, PelotonApiError, PelotonAuthError, PelotonRateLimitError } from '../types/errors.js';
import { upsertWorkout, getRecentWorkoutsFromDB } from '../db/queries.js';
import {
  PelotonMeResponseSchema,
  PelotonWorkoutResponseSchema,
  PelotonWorkoutsListResponseSchema,
} from '../schemas/api.js';
import {
  loadToken,
  loadTokenIncludingExpired,
  saveToken,
  isTokenExpired,
  isTokenExpiring,
  PROACTIVE_EXPIRY_BUFFER_MS,
  PelotonAuthToken,
} from './tokenStore.js';
import { loginWithPassword, refreshOAuthTokenAndPersist, refreshToken } from './pelotonAuth.js';
import { redactCacheKey, redactUserIdInPath } from '../utils/redact.js';
import { BodyActivityResponseSchema, RideMuscleDetailsSchema } from '../schemas/muscleData.js';
import type { BodyActivityData, PelotonMuscleScore } from '../types/muscleData.js';

type PelotonWorkoutResponse = (typeof PelotonWorkoutResponseSchema)['_output'];

const cache = new Map<string, CacheItem<unknown>>();
const FILTERED_WORKOUT_FETCH_SIZE = 500;
const MAX_WORKOUT_PAGES = 25;

type WorkoutPagination = Pick<(typeof PelotonWorkoutsListResponseSchema)['_output'], 'total' | 'page_count' | 'show_next'>;

export interface WorkoutWindowOptions {
  endExclusive?: boolean;
  /** Check the deduplicated workouts inside the window after each page. */
  stopWhen?: (workouts: PelotonWorkout[]) => boolean;
  /** Opt in to partial history with a visible note; chart callers require complete history. */
  onPartial?: (note: string) => void;
}

function getEndpoint(config: AxiosRequestConfig): string {
  const url = config.url ?? 'unknown-endpoint';

  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function parseRetryAfterMs(retryAfter: string | null | undefined): number {
  if (!retryAfter) {
    return INITIAL_RETRY_DELAY;
  }

  const asSeconds = Number(retryAfter);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return asSeconds * 1000;
  }

  const targetMs = Date.parse(retryAfter);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, targetMs - Date.now());
  }

  return INITIAL_RETRY_DELAY;
}

function getRetryAfterHeaderValue(axiosError: AxiosError): string | undefined {
  const retryAfter = axiosError.response?.headers?.['retry-after'];
  return typeof retryAfter === 'string' ? retryAfter : undefined;
}

function isReadRequest(config: AxiosRequestConfig): boolean {
  const method = config.method?.toUpperCase() ?? 'GET';
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

function mapWorkout(rawWorkout: PelotonWorkoutResponse): PelotonWorkout {
  const normalizedDuration = rawWorkout.ride?.duration ?? rawWorkout.duration ?? 0;
  const instructor = rawWorkout.ride?.instructor ?? rawWorkout.instructor;
  const ride = rawWorkout.ride
    ? {
        ...(rawWorkout.ride.id !== undefined ? { id: rawWorkout.ride.id } : {}),
        title: rawWorkout.ride.title ?? rawWorkout.name ?? 'Untitled Workout',
        duration: normalizedDuration,
        ...(rawWorkout.ride.instructor ? { instructor: rawWorkout.ride.instructor } : {}),
      }
    : undefined;

  return {
    id: rawWorkout.id,
    name: rawWorkout.ride?.title ?? rawWorkout.name ?? 'Untitled Workout',
    duration: normalizedDuration,
    created_at: rawWorkout.created_at,
    calories: rawWorkout.calories ?? null,
    fitness_discipline: rawWorkout.fitness_discipline,
    ...(instructor ? { instructor } : {}),
    ...(rawWorkout.total_work !== undefined ? { total_work: rawWorkout.total_work } : {}),
    ...(rawWorkout.device_type !== undefined ? { device_type: rawWorkout.device_type } : {}),
    ...(rawWorkout.status !== undefined ? { status: rawWorkout.status } : {}),
    ...(ride ? { ride } : {}),
  };
}

/**
 * Makes an API request with retry logic for rate limiting and caching.
 */
async function makeApiRequest<T>(
  config: AxiosRequestConfig,
  retries = 0,
  cacheKey?: string,
  cacheTTL = DEFAULT_CACHE_TTL,
  retriedOnAuth = false
): Promise<T> {
  const endpoint = getEndpoint(config);

  if (cacheKey) {
    const cachedValue = cache.get(cacheKey);
    if (cachedValue && cachedValue.expiry > Date.now()) {
      console.error(`[Cache] Hit for: ${redactCacheKey(cacheKey)}`);
      // Safe cast because cache entries are only written by this function for the same cache key.
      return cachedValue.data as T;
    }
  }

  try {
    console.error(`[API] ${config.method?.toUpperCase()} ${redactUserIdInPath(config.url ?? '')}`);
    const response = await axios<T>(config);

    if (cacheKey) {
      cache.set(cacheKey, {
        data: response.data,
        expiry: Date.now() + cacheTTL,
      });
      console.error(`[Cache] Stored: ${redactCacheKey(cacheKey)}`);
    }

    return response.data;
  } catch (error: unknown) {
    if (error instanceof PelotonApiError) {
      throw error;
    }

    const axiosError = error instanceof AxiosError ? error : null;
    const status = axiosError?.response?.status;

    if (status === 429) {
      const retryAfterMs = parseRetryAfterMs(
        axiosError ? getRetryAfterHeaderValue(axiosError) : undefined
      );

      if (retryAfterMs > MAX_RETRY_DELAY) {
        throw new PelotonRateLimitError(endpoint, retryAfterMs);
      }

      if (retries < MAX_RETRIES) {
        const retryDelay = Math.max(
          retryAfterMs,
          Math.min(INITIAL_RETRY_DELAY * Math.pow(2, retries), MAX_RETRY_DELAY)
        );

        console.error(
          `[API] Rate limited. Retrying in ${retryDelay}ms (Attempt ${retries + 1}/${MAX_RETRIES})`
        );

        await new Promise((resolve) => setTimeout(resolve, retryDelay));
        return makeApiRequest<T>(config, retries + 1, cacheKey, cacheTTL, retriedOnAuth);
      }

      throw new PelotonRateLimitError(endpoint, retryAfterMs);
    }

    if (status === 401 && isReadRequest(config) && !retriedOnAuth) {
      try {
        const storedToken = await loadTokenIncludingExpired();
        if (storedToken) {
          console.error('[API] 401 — attempting auth recovery...');
          const newToken = storedToken.refresh_token
            ? await refreshOAuthTokenAndPersist(storedToken)
            : await (async (): Promise<PelotonAuthToken | null> => {
                const username = process.env.PELOTON_USERNAME;
                const password = process.env.PELOTON_PASSWORD;
                if (!username || !password) return null;
                const recovered = await refreshToken(storedToken, username, password);
                if (recovered) {
                  await saveToken(recovered);
                }
                return recovered;
              })();

          if (newToken) {
            const retryConfig = {
              ...config,
              headers: {
                ...config.headers,
                Authorization: `Bearer ${newToken.access_token}`,
                ...(newToken.session_id
                  ? { Cookie: `peloton_session_id=${newToken.session_id}` }
                  : {}),
              },
            };
            return makeApiRequest<T>(retryConfig, retries, cacheKey, cacheTTL, true);
          }
        }
      } catch (authError: unknown) {
        console.error('[API] Auth recovery failed:', isError(authError) ? authError.message : 'Unknown error');
      }
    }

    if (axiosError?.response) {
      const responseStatus = axiosError.response.status;
      const responseBody =
        typeof axiosError.response.data === 'string'
          ? axiosError.response.data
          : JSON.stringify(axiosError.response.data);
      throw new PelotonApiError(
        `Peloton API error ${responseStatus}: ${responseBody}`,
        responseStatus,
        endpoint
      );
    }

    if (isError(error)) {
      throw new PelotonApiError(error.message, 0, endpoint);
    }

    throw new PelotonApiError('Unknown API request failure', 0, endpoint);
  }
}

export class PelotonClient {
  private bearerToken: string;
  private userId?: string;
  private cachedToken: PelotonAuthToken | null = null;
  // Keep page-zero reuse compatible with the public array return shape, without a second fetch.
  private workoutPagination = new WeakMap<PelotonWorkout[], WorkoutPagination>();

  constructor(credential: string) {
    if (!credential.startsWith('eyJ')) {
      throw new PelotonAuthError(
        'PelotonClient only accepts JWT Bearer tokens. Session cookies are no longer supported. ' +
        'Credential must start with "eyJ".'
      );
    }
    this.bearerToken = credential;
  }

  private buildTokenFromConstructor(): PelotonAuthToken | null {
    let expiresAt = Date.now() + 25 * 24 * 60 * 60 * 1000;
    let userId = 'unknown';
    const parts = this.bearerToken.split('.');

    if (parts.length === 3 && parts[1]) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as Record<string, unknown>;
        if (typeof payload['exp'] === 'number') {
          expiresAt = payload['exp'] * 1000;
        }
        if (typeof payload['http://onepeloton.com/user_id'] === 'string') {
          userId = payload['http://onepeloton.com/user_id'];
        }
      } catch {
        // Keep the default 25-day TTL for manually supplied tokens if the payload cannot be parsed locally.
      }
    }

    const sessionCookie = process.env.PELOTON_SESSION_COOKIE?.trim();
    const sessionId = sessionCookie
      ? (sessionCookie.includes('=')
          ? sessionCookie.replace(/^\s*peloton_session_id=/i, '').split(';')[0]?.trim()
          : sessionCookie)
      : undefined;

    return {
      access_token: this.bearerToken,
      ...(sessionId ? { session_id: sessionId } : {}),
      token_type: 'Bearer',
      expires_at: expiresAt,
      user_id: userId,
    };
  }

  private async autoLogin(reason: string): Promise<PelotonAuthToken | null> {
    const username = process.env.PELOTON_USERNAME;
    const password = process.env.PELOTON_PASSWORD;

    if (!username || !password) {
      return null;
    }

    try {
      console.error(`[Auth] Auto-login (${reason})...`);
      const token = await loginWithPassword(username, password);
      await saveToken(token);
      this.cachedToken = token;
      this.bearerToken = token.access_token;
      return token;
    } catch (error: unknown) {
      console.error('[Auth] Auto-login failed:', isError(error) ? error.message : 'Unknown error');
      return null;
    }
  }

  private async proactiveRefresh(storedToken: PelotonAuthToken, reason: string): Promise<PelotonAuthToken | null> {
    if (storedToken.refresh_token) {
      try {
        console.error(`[Auth] OAuth proactive refresh (${reason})...`);
        const refreshed = await refreshOAuthTokenAndPersist(storedToken);
        this.cachedToken = refreshed;
        this.bearerToken = refreshed.access_token;
        return refreshed;
      } catch (error: unknown) {
        console.error('[Auth] OAuth proactive refresh failed:', isError(error) ? error.message : 'Unknown error');
      }
    }

    return this.autoLogin(reason);
  }

  private async getActiveToken(): Promise<PelotonAuthToken> {
    let expiredTokenAutoLoginFailed = false;
    const storedToken = await loadTokenIncludingExpired() ?? this.cachedToken;
    if (storedToken && isTokenExpiring(storedToken, PROACTIVE_EXPIRY_BUFFER_MS)) {
      const refreshedToken = await this.proactiveRefresh(storedToken, 'cached token expired or nearing expiry');
      if (refreshedToken) {
        return refreshedToken;
      }

      if (isTokenExpired(storedToken)) {
        expiredTokenAutoLoginFailed = true;
      }
    }

    if (storedToken && !isTokenExpired(storedToken)) {
      this.cachedToken = storedToken;
      return storedToken;
    }

    const validFallbackToken = await loadToken();
    if (validFallbackToken) {
      this.cachedToken = validFallbackToken;
      return validFallbackToken;
    }

    const constructorToken = this.buildTokenFromConstructor();
    if (constructorToken && isTokenExpiring(constructorToken, PROACTIVE_EXPIRY_BUFFER_MS)) {
      const refreshedToken = await this.proactiveRefresh(constructorToken, 'constructor token expired or nearing expiry');
      if (refreshedToken) {
        return refreshedToken;
      }

      if (isTokenExpired(constructorToken)) {
        expiredTokenAutoLoginFailed = true;
      }
    }

    if (constructorToken && !isTokenExpired(constructorToken)) {
      this.cachedToken = constructorToken;
      await saveToken(constructorToken);
      return constructorToken;
    }

    if (storedToken?.refresh_token) {
      const oauthRefreshed = await this.proactiveRefresh(storedToken, 'no valid cached token');
      if (oauthRefreshed) {
        return oauthRefreshed;
      }
    }

    const loggedInToken = await this.autoLogin('no valid cached token');
    if (loggedInToken) {
      return loggedInToken;
    }

    if (expiredTokenAutoLoginFailed) {
      throw new PelotonAuthError(
        'Peloton token is expired and refresh failed. Bootstrap once with peloton_refresh_token (access + refresh token from browser), or restore PELOTON_USERNAME/PELOTON_PASSWORD if login is available.'
      );
    }

    throw new PelotonAuthError(
      'No valid Peloton token found. Bootstrap once with peloton_refresh_token (access + refresh token from browser), or set PELOTON_USERNAME and PELOTON_PASSWORD.'
    );
  }

  private async getAuthHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'User-Agent': 'PelotonMCP/1.0',
      Accept: 'application/json',
      'peloton-platform': 'web',
    };

    const token = await this.getActiveToken();
    headers['Authorization'] = `Bearer ${token.access_token}`;
    if (token.session_id) {
      headers['Cookie'] = `peloton_session_id=${token.session_id}`;
    }

    return headers;
  }

  /**
   * Test the connection and get user ID.
   */
  async testConnection(): Promise<{ success: boolean; details: string; userId?: string }> {
    try {
      const token = await this.getActiveToken();
      const config: AxiosRequestConfig = {
        method: 'GET',
        url: `${PELOTON_API_URL}/api/me`,
        headers: await this.getAuthHeaders(),
      };

      const response = await makeApiRequest<unknown>(config);
      const parsed = PelotonMeResponseSchema.safeParse(response);

      if (!parsed.success) {
        throw new PelotonApiError(
          `Invalid /api/me response: ${parsed.error.message}`,
          200,
          '/api/me'
        );
      }

      this.userId = parsed.data.id;
      const expiresAt = new Date(token.expires_at).toISOString();
      return {
        success: true,
        details: `Connected as user: ${parsed.data.username}. Bearer token expires at ${expiresAt}.${token.session_id ? ' Session cookie present.' : ' No session cookie stored.'}`,
        userId: parsed.data.id,
      };
    } catch (error: unknown) {
      return {
        success: false,
        details: `Failed to connect: ${isError(error) ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Get recent workouts.
   */
  async getRecentWorkouts(limit = 10): Promise<PelotonWorkout[]> {
    const response = await this.getWorkoutsPage(limit, 0);
    const { total, page_count, show_next } = response;
    this.workoutPagination.set(response.data, { total, page_count, show_next });
    return response.data;
  }

  private async getWorkoutsPage(limit: number, page: number) {
    if (!this.userId) {
      const connectionTest = await this.testConnection();
      if (!connectionTest.success || !connectionTest.userId) {
        throw new PelotonAuthError('Could not get user ID - please check authentication');
      }
      this.userId = connectionTest.userId;
    }

    const cacheKey = `workouts_${this.userId}_${limit}_${page}`;
    const config: AxiosRequestConfig = {
      method: 'GET',
      url: `${PELOTON_API_URL}/api/user/${this.userId}/workouts`,
      params: {
        limit,
        page,
        joins: 'ride,ride.instructor',
        sort_by: '-created',
      },
      headers: await this.getAuthHeaders(),
    };

    const response = await makeApiRequest<unknown>(config, 0, cacheKey);
    const parsed = PelotonWorkoutsListResponseSchema.safeParse(response);

    if (!parsed.success) {
      throw new PelotonApiError(
        `Invalid workouts response: ${parsed.error.message}`,
        200,
        `/api/user/${this.userId}/workouts`
      );
    }

    const workouts = parsed.data.data.map(mapWorkout);

    for (const workout of workouts) {
      try {
        await upsertWorkout(workout);
      } catch (error: unknown) {
        console.error(
          `[DB] Failed to store workout ${workout.id}:`,
          isError(error) ? error.message : 'Unknown error'
        );
      }
    }

    return { ...parsed.data, data: workouts };
  }

  /** Fetch a complete window unless the caller supplies a stopping condition. */
  async getWorkoutsInWindow(start: Date, end: Date, options: WorkoutWindowOptions = {}): Promise<PelotonWorkout[]> {
    const startSeconds = start.getTime() / 1000;
    const endSeconds = end.getTime() / 1000;
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds > endSeconds) {
      throw new RangeError('Invalid workout window');
    }
    const workouts = new Map<string, PelotonWorkout>();
    const range = { startDate: start, endDate: end, endExclusive: options.endExclusive ?? false };
    const inWindow = (workout: PelotonWorkout) => matchesWorkoutDateRange(workout.created_at, range);
    const incomplete = (reason: string): void => {
      if (!options.onPartial) throw new PelotonApiError(reason, 200, '/api/user/<redacted>/workouts');
      options.onPartial(`Partial data: ${reason}; totals may be incomplete.`);
    };
    for (let page = 0; ; page += 1) {
      if (page >= MAX_WORKOUT_PAGES) {
        incomplete(`Workout pagination exceeded ${MAX_WORKOUT_PAGES} pages`);
        break;
      }
      // Reuse the normal recent-workout fetch for page zero, including its five-minute cache.
      const first = page === 0 ? await this.getRecentWorkouts(100) : undefined;
      const response = first
        ? { ...this.workoutPagination.get(first), data: first }
        : await this.getWorkoutsPage(100, page);
      let added = 0;
      for (const workout of response.data) {
        if (!workouts.has(workout.id)) added += 1;
        workouts.set(workout.id, workout);
      }
      if (response.data.length === 0) break;
      if (added === 0) {
        incomplete('Workout pagination made no progress');
        break;
      }
      if (options.stopWhen?.([...workouts.values()].filter(inWindow))) break;
      if (
        // The API sorts newest first; once this page crosses the start, later pages are older.
        response.data.some(workout => workout.created_at < startSeconds) ||
        response.show_next === false ||
        (response.page_count !== undefined && page + 1 >= response.page_count) ||
        (response.total !== undefined && workouts.size >= response.total)
      ) break;
      if (response.show_next === undefined && response.page_count === undefined &&
          response.total === undefined && response.data.length < 100) break;
    }
    return [...workouts.values()].filter(inWindow);
  }

  /** Account-level Body activity. Never persist or cache the response's workout list. */
  async getBodyActivity(start: Date, end: Date): Promise<BodyActivityData> {
    const startMs = start.getTime();
    const endMs = end.getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
      throw new RangeError('Invalid body activity window');
    }
    // Resolve the account locally to keep this to one workouts GET, without an /api/me lookup.
    const token = await this.getActiveToken();
    const userId = this.userId ?? token.user_id;
    if (!userId || userId === 'unknown') {
      throw new PelotonAuthError('A Peloton user ID is required for body activity');
    }
    const endpoint = `/api/user/${encodeURIComponent(userId)}/workouts`;
    const response = await makeApiRequest<(typeof BodyActivityResponseSchema)['_output'] | null>({
      method: 'GET',
      url: `${PELOTON_API_URL}${endpoint}`,
      params: {
        from: start.toISOString(), to: end.toISOString(),
        stats_from: start.toISOString(), stats_to: end.toISOString(),
        joins: 'ride',
      },
      headers: await this.getAuthHeaders(),
      timeout: 30_000,
      // Project before makeApiRequest can retain data or include an HTTP error body in an error.
      // This also strips every field except the four supported muscle entry fields.
      transformResponse: [(body: unknown) => {
        try {
          const parsed = BodyActivityResponseSchema.safeParse(typeof body === 'string' ? JSON.parse(body) : body);
          return parsed.success ? parsed.data : null;
        } catch {
          return null;
        }
      }],
    });
    if (!response) throw new PelotonApiError('Invalid body activity response', 200, '/api/user/<redacted>/workouts');
    const muscles = response.muscle_group_score;
    const topSix = [...muscles].sort((a, b) => b.score - a.score || a.muscle_group.localeCompare(b.muscle_group)).slice(0, 6);
    return {
      percentages: Object.fromEntries(muscles.map(muscle => [muscle.muscle_group, muscle.percentage])),
      topSix,
      other: 100 - topSix.reduce((sum, muscle) => sum + muscle.percentage, 0),
    };
  }

  /** Raw class scores; the muscle data source owns the longer-lived per-ride cache. */
  async getRideMuscleScores(rideId: string): Promise<PelotonMuscleScore[]> {
    if (!rideId.trim()) throw new TypeError('rideId must not be empty');
    const endpoint = `/api/ride/${encodeURIComponent(rideId)}/details`;
    const response = await makeApiRequest<unknown>({
      method: 'GET',
      url: `${PELOTON_API_URL}${endpoint}`,
      headers: await this.getAuthHeaders(),
      timeout: 30_000,
    });
    const parsed = RideMuscleDetailsSchema.safeParse(response);
    if (!parsed.success) throw new PelotonApiError('Invalid ride muscle data', 200, '/api/ride/<redacted>/details');
    return parsed.data.ride.muscle_group_score ?? [];
  }

  /**
   * Get workouts directly from database (faster, offline-capable).
   */
  async getWorkoutsFromDB(limit = 10): Promise<PelotonWorkout[]> {
    return getRecentWorkoutsFromDB(limit);
  }

  /**
   * Get user profile information.
   */
  async getUserProfile(): Promise<PelotonUserProfile> {
    const cacheKey = `profile_${this.userId ?? 'unknown'}`;
    const config: AxiosRequestConfig = {
      method: 'GET',
      url: `${PELOTON_API_URL}/api/me`,
      headers: await this.getAuthHeaders(),
    };

    const response = await makeApiRequest<unknown>(config, 0, cacheKey);
    const parsed = PelotonMeResponseSchema.safeParse(response);

    if (!parsed.success) {
      throw new PelotonApiError(`Invalid /api/me response: ${parsed.error.message}`, 200, '/api/me');
    }

    this.userId = parsed.data.id;
    const profile: PelotonUserProfile = {
      id: parsed.data.id,
      username: parsed.data.username,
      ...(parsed.data.total_workouts !== undefined
        ? { total_workouts: parsed.data.total_workouts }
        : {}),
      ...(parsed.data.total_followers !== undefined
        ? { total_followers: parsed.data.total_followers }
        : {}),
      ...(parsed.data.total_following !== undefined
        ? { total_following: parsed.data.total_following }
        : {}),
      ...(parsed.data.created_at !== undefined ? { created_at: parsed.data.created_at } : {}),
    };
    return profile;
  }

  /** Search API workouts, with an offline DB fallback for undated searches. */
  async searchWorkouts(params: WorkoutSearchParams): Promise<PelotonWorkout[]> {
    const { startDate, endDate } = params;
    const hasDates = Boolean(startDate || endDate);
    const discipline = params.discipline?.toLowerCase();
    const instructor = params.instructor?.toLowerCase();
    const hasWorkoutFilters = Boolean(discipline || instructor);
    const limit = params.limit ?? (!hasDates && hasWorkoutFilters ? 50 : undefined);
    const matchesFilters = (workout: PelotonWorkout) =>
      (!discipline || workout.fitness_discipline.toLowerCase() === discipline) &&
      (!instructor || (workout.ride?.instructor?.name ?? workout.instructor?.name ?? '')
        .toLowerCase().includes(instructor));
    let workouts: PelotonWorkout[];

    try {
      if (hasDates || hasWorkoutFilters) {
        const options: WorkoutWindowOptions = { endExclusive: hasDates && (params.endExclusive ?? false) };
        if (!startDate && limit !== undefined && limit >= 0) {
          options.stopWhen = inWindow => inWindow.filter(matchesFilters).length >= limit;
        }
        workouts = await this.getWorkoutsInWindow(startDate ?? new Date(0), endDate ?? new Date(), options);
        console.error('[API] Using workout window for workout search');
      } else {
        workouts = await this.getRecentWorkouts(limit ?? 50);
        console.error('[API] Using recent workouts for workout search');
      }
    } catch (error: unknown) {
      if (hasDates || !(error instanceof PelotonApiError) || !(error.status === 0 || error.status >= 500)) {
        throw error;
      }
      const dbFetchSize = hasWorkoutFilters ? FILTERED_WORKOUT_FETCH_SIZE : (limit ?? 50);
      workouts = await this.getWorkoutsFromDB(dbFetchSize);
      if (workouts.length === 0) throw error;
      console.error('[DB fallback] Using database for workout search');
      params.onFallback?.('Peloton API unavailable - showing cached workouts, which may be stale.');
    }

    const filtered = workouts.filter(matchesFilters);
    return limit === undefined ? filtered : filtered.slice(0, limit);
  }

  /**
   * Clear cache.
   */
  static clearCache(): void {
    cache.clear();
    console.error('[Cache] Cleared all cached data');
  }
}
