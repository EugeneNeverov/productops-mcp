import { ToolFailure } from '@productops-mcp/core';
import { forgeJiraApi } from './jira/forgeApi';
import { RestJiraSource } from './jira/restSource';
import { blockers, cycleTime, listBoards, sprintHealth, type BoardInput } from './actions/sprint';
import {
  compareIssues,
  rankIssues,
  simulateIssues,
  saveIssueScores,
  type Method,
  type ScopeInput,
} from './actions/prioritize';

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
export async function run<T>(tool: string, body: () => Promise<T>): Promise<T | { error: object }> {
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

function scopeInput(p: Payload): ScopeInput {
  return {
    projectKey: boardInput(p).projectKey,
    jql: typeof p.jql === 'string' ? p.jql : undefined,
    limit: num(p.limit),
  };
}

export const calculateRiceAction = (p: Payload) =>
  run('calculate_rice', () => rankIssues(forgeJiraApi(), 'RICE', scopeInput(p)));

export const calculateWsjfAction = (p: Payload) =>
  run('calculate_wsjf', () => rankIssues(forgeJiraApi(), 'WSJF', scopeInput(p)));

export const compareInitiativesAction = (p: Payload) =>
  run('compare_initiatives', () => compareIssues(forgeJiraApi(), { ...scopeInput(p), topN: num(p.topN) }));

export const simulateCapacityAction = (p: Payload) =>
  run('simulate_capacity', () =>
    simulateIssues(forgeJiraApi(), p.method === 'WSJF' || p.rankBy === 'WSJF' ? 'WSJF' : 'RICE', {
      ...scopeInput(p),
      capacity: num(p.capacity),
      effortBuffer: num(p.effortBuffer),
    }),
  );

/**
 * Rovo passes flat inputs, so RICE and WSJF fields come at the top level. Writes as the calling
 * user: Jira's Edit issues permission decides whether it may.
 */
export const scoreIssueAction = (p: Payload) =>
  run('score_issue', () =>
    saveIssueScores(forgeJiraApi(), {
      issueKey: p.issueKey ?? p.context?.jira?.issueKey,
      rice: { reach: p.reach, impact: p.impact, confidence: p.confidence, effort: p.effort },
      wsjf: {
        businessValue: p.businessValue,
        timeCriticality: p.timeCriticality,
        riskReductionOpportunity: p.riskReductionOpportunity,
        jobSize: p.jobSize,
      },
      clear: p.clear === 'RICE' || p.clear === 'WSJF' ? (p.clear as Method) : undefined,
    }),
  );

export { handler as uiResolver } from './resolvers';

export function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
