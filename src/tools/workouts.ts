import { z } from 'zod';
import { formatWorkoutDate, normalizeWorkoutDateRange, WORKOUT_START_DATE_DESCRIPTION, WORKOUT_END_DATE_DESCRIPTION } from '../utils/workoutDates.js';
import { PelotonClient } from '../services/pelotonClient.js';
import { WorkoutSearchSchema } from '../schemas/index.js';
import { isError } from '../types/errors.js';
import { PelotonWorkout, ToolResponse, WorkoutSearchParams } from '../types/index.js';

export const workoutTools = [
  {
    name: 'peloton_get_workouts',
    description:
      'Get Peloton workout history with EXACT TIMESTAMPS for glucose correlation. Returns workout details including when each workout happened, duration, calories, type, and instructor. Critical for diabetes management - timestamps allow correlation with blood glucose patterns.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          default: 10,
          description: 'Number of workouts to fetch (1-100)',
        },
        discipline: {
          type: 'string',
          description: 'Filter by discipline (cycling, running, strength, yoga, etc.)',
        },
        instructor: {
          type: 'string',
          description: 'Filter by instructor name',
        },
        start_date: {
          type: 'string',
          description: WORKOUT_START_DATE_DESCRIPTION,
        },
        end_date: {
          type: 'string',
          description: WORKOUT_END_DATE_DESCRIPTION,
        },
        response_format: {
          type: 'string',
          enum: ['markdown', 'json'],
          default: 'markdown',
          description: 'Response format (markdown or json)',
        },
        json_response: {
          type: 'boolean',
          default: false,
          description: 'Return a flat JSON array of workout objects instead of Markdown',
        },
      },
      required: [],
    },
  },
] as const;

export type WorkoutToolName = (typeof workoutTools)[number]['name'];
type WorkoutToolArgs = z.infer<typeof WorkoutSearchSchema>;

function getAverageOutputWatts(workout: PelotonWorkout): number | null {
  if (workout.total_work == null || workout.duration <= 0) {
    return null;
  }

  return Math.round((workout.total_work / workout.duration) * 10) / 10;
}

export async function handleWorkoutTool(
  name: WorkoutToolName,
  args: WorkoutToolArgs,
  client: PelotonClient
): Promise<ToolResponse> {
  try {
    if (name !== 'peloton_get_workouts') {
      return {
        content: [
          {
            type: 'text',
            text: 'Unknown tool',
          },
        ],
      };
    }

    const params = WorkoutSearchSchema.parse(args);
    let fallbackNote: string | undefined;
    const searchParams: WorkoutSearchParams = {
      limit: params.limit,
      ...normalizeWorkoutDateRange(params.start_date, params.end_date),
      onFallback: note => { fallbackNote = note; },
    };
    if (params.discipline) {
      searchParams.discipline = params.discipline;
    }
    if (params.instructor) {
      searchParams.instructor = params.instructor;
    }
    const workouts = await client.searchWorkouts(searchParams);
    const noteContent = fallbackNote ? [{ type: 'text' as const, text: fallbackNote }] : [];

    if (params.json_response) {
      const jsonWorkouts = workouts.map((workout: PelotonWorkout) => ({
        id: workout.id,
        title: workout.ride?.title ?? workout.name ?? 'Untitled',
        fitness_discipline: workout.fitness_discipline,
        start_time: workout.created_at,
        duration_seconds: workout.duration,
        calories: workout.calories,
        output_watts: getAverageOutputWatts(workout),
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify(jsonWorkouts) }, ...noteContent],
      };
    }

    const formattedWorkouts = workouts.map((workout: PelotonWorkout) => ({
      id: workout.id,
      name: workout.name || workout.ride?.title || 'Untitled',
      discipline: workout.fitness_discipline,
      instructor: workout.ride?.instructor?.name || workout.instructor?.name || 'Unknown',
      duration_minutes: Math.round(workout.duration / 60),
      calories: workout.calories,
      timestamp: workout.created_at,
      date: new Date(workout.created_at * 1000).toISOString(),
      human_date: formatWorkoutDate(workout.created_at),
    }));

    if (params.response_format === 'json') {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                total_workouts: formattedWorkouts.length,
                workouts: formattedWorkouts,
              },
              null,
              2
            ),
          },
          ...noteContent,
        ],
        structuredContent: {
          total_workouts: formattedWorkouts.length,
          workouts: formattedWorkouts,
        },
      };
    }

    let markdown = `# Peloton Workouts\n\n`;
    markdown += `**Total:** ${formattedWorkouts.length} workouts\n\n`;

    if (formattedWorkouts.length === 0) {
      markdown += 'No workouts found matching the criteria.\n';
    } else {
      for (const workout of formattedWorkouts) {
        markdown += `## ${workout.name}\n`;
        markdown += `- **Date/Time:** ${workout.human_date}\n`;
        markdown += `- **Timestamp:** ${workout.timestamp} (for glucose correlation)\n`;
        markdown += `- **Discipline:** ${workout.discipline}\n`;
        markdown += `- **Instructor:** ${workout.instructor}\n`;
        markdown += `- **Duration:** ${workout.duration_minutes} minutes\n`;
        markdown += `- **Calories:** ${workout.calories ?? 'n/a'}\n\n`;
      }
    }

    if (fallbackNote) markdown = `${markdown.trimEnd()}\n\n${fallbackNote}\n`;

    return {
      content: [
        {
          type: 'text',
          text: markdown,
        },
      ],
    };
  } catch (error: unknown) {
    return {
      content: [
        {
          type: 'text',
          text: `Error: ${isError(error) ? error.message : 'Unknown error'}`,
        },
      ],
    };
  }
}
