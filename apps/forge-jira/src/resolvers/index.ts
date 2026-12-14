import Resolver from '@forge/resolver';
import { ToolFailure } from '@productops-mcp/core';
import { getIssueScores, saveIssueScores, SORT_JQL, type Method } from '../actions/prioritize';
import { blockers, sprintHealth } from '../actions/sprint';
import type { JiraApi } from '../jira/api';
import { forgeJiraApi } from '../jira/forgeApi';
import { RestJiraSource } from '../jira/restSource';

/**
 * Backend for the UI Kit surfaces (issue panel and project page). The issue and project always
 * come from the Forge context Jira supplies, never from the payload the browser sends.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Forge context is untyped
type Req = { payload?: any; context?: any };

const issueKeyOf = (req: Req): string => {
  const key = req.context?.extension?.issue?.key;
  if (typeof key !== 'string' || !key)
    throw new ToolFailure('VALIDATION_ERROR', 'Open this panel from an issue.');
  return key;
};

const projectKeyOf = (req: Req): string => {
  const key = req.context?.extension?.project?.key;
  if (typeof key !== 'string' || !key)
    throw new ToolFailure('VALIDATION_ERROR', 'Open this page from a project.');
  return key;
};

async function guard<T>(
  body: () => Promise<T>,
): Promise<{ ok: true; data: T } | { ok: false; error: object }> {
  try {
    return { ok: true, data: await body() };
  } catch (e) {
    if (e instanceof ToolFailure) return { ok: false, error: e.toBody() };
    console.error('resolver failed', e);
    return {
      ok: false,
      error: { code: 'INTERNAL', message: 'Something went wrong. Try again.', retryable: true },
    };
  }
}

/** Resolver functions, exported separately so tests can call them with a fake Jira. */
export function definitions(api: () => JiraApi, clock: () => Date = () => new Date()) {
  return {
    getScores: (req: Req) =>
      guard(async () => ({ scores: await getIssueScores(api(), issueKeyOf(req)), sortJql: SORT_JQL })),
    saveScores: (req: Req) =>
      guard(async () => {
        const p = req.payload ?? {};
        const clear = p.clear === 'RICE' || p.clear === 'WSJF' ? (p.clear as Method) : undefined;
        return saveIssueScores(
          api(),
          { issueKey: issueKeyOf(req), rice: p.rice, wsjf: p.wsjf, clear },
          clock,
        );
      }),
    getSprintReport: (req: Req) =>
      guard(async () => {
        const projectKey = projectKeyOf(req);
        const source = new RestJiraSource(api(), {}, clock);
        const health = await sprintHealth(source, { projectKey });
        const blocked = await blockers(new RestJiraSource(api(), {}, clock), { projectKey });
        return { health, blockers: blocked };
      }),
  };
}

const resolver = new Resolver();
for (const [name, fn] of Object.entries(definitions(() => forgeJiraApi()))) resolver.define(name, fn);

export const handler = resolver.getDefinitions();
