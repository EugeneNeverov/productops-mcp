import { ToolFailure } from '@productops-mcp/core';
import { forgeJiraApi } from './jira/forgeApi';
import { RestJiraSource } from './jira/restSource';
import { blockers, cycleTime, listBoards, sprintHealth, type BoardInput } from './actions/sprint';

/**
 * Forge function handlers for the Rovo actions (manifest.yml → modules.action). The same actions
 * back the Sprint Doctor agent and the rovo:mcp tools, so every surface gets the same numbers.
 * Rovo passes the action inputs at the top level of the payload, plus a `context` object.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Rovo payload is untyped
type Payload = Record<string, any>;

const source = () => new RestJiraSource(forgeJiraApi());

function boardInput(p: Payload): BoardInput {
  const boardId =
    p.boardId === undefined || p.boardId === null || p.boardId === '' ? undefined : Number(p.boardId);
  const projectKey =
    (typeof p.projectKey === 'string' && p.projectKey.trim()) ||
    (typeof p.context?.jira?.projectKey === 'string' && p.context.jira.projectKey) ||
    undefined;
  return { boardId: Number.isInteger(boardId) ? boardId : undefined, projectKey };
}

/** Errors go back to the model as data it can explain, never as a stack trace. */
async function run<T>(tool: string, body: () => Promise<T>): Promise<T | { error: object }> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof ToolFailure) return { error: { tool, ...e.toBody() } };
    console.error(`${tool} failed`, e);
    return {
      error: {
        tool,
        code: 'INTERNAL',
        message: 'Unexpected error. Try again; if it repeats, check the app logs.',
        retryable: true,
      },
    };
  }
}

export const listBoardsAction = (p: Payload) =>
  run('list_boards', () => listBoards(source(), { projectKey: boardInput(p).projectKey }));

export const assessSprintHealthAction = (p: Payload) =>
  run('assess_sprint_health', () =>
    sprintHealth(source(), { ...boardInput(p), sprint: p.sprint, baselineSprints: num(p.baselineSprints) }),
  );

export const findBlockersAction = (p: Payload) =>
  run('find_blockers', () =>
    blockers(source(), {
      ...boardInput(p),
      sprint: p.sprint,
      staleDays: num(p.staleDays),
      limit: num(p.limit),
    }),
  );

export const analyzeCycleTimeAction = (p: Payload) =>
  run('analyze_cycle_time', () =>
    cycleTime(source(), { ...boardInput(p), lastSprints: num(p.lastSprints), groupBy: p.groupBy }),
  );

function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
