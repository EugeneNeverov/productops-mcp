import api, { route, type Route } from '@forge/api';
import { ToolFailure } from '@productops-mcp/core';
import type { JiraApi, Json, SearchRequest } from './api';

type Requester = ReturnType<typeof api.asUser>;

/**
 * Jira REST through Forge. `asUser()` by default, so every read respects the calling user's
 * Jira permissions (Rovo Chat, the issue panel and external MCP clients alike).
 */
export function forgeJiraApi(requester: Requester = api.asUser()): JiraApi {
  const send = async (path: Route, init?: { method: string; body: string }) => {
    const res = await requester.requestJira(path, {
      ...(init ?? {}),
      headers: { Accept: 'application/json', ...(init ? { 'Content-Type': 'application/json' } : {}) },
    });
    if (!res.ok) throw failureFor(res.status, await safeText(res));
    return res;
  };
  const call = async (path: Route, init?: { method: string; body: string }): Promise<Json> =>
    (await send(path, init)).json();
  const page = (startAt: number, maxResults: number) =>
    new URLSearchParams({ startAt: String(startAt), maxResults: String(maxResults) });

  return {
    serverInfo: () => call(route`/rest/api/3/serverInfo`),
    statuses: () => call(route`/rest/api/3/status`),
    fields: () => call(route`/rest/api/3/field`),
    projectsPage: (startAt, maxResults) =>
      call(route`/rest/api/3/project/search?${page(startAt, maxResults)}`),
    boardsPage: (projectKeyOrId, startAt, maxResults) => {
      const q = page(startAt, maxResults);
      q.set('projectKeyOrId', projectKeyOrId);
      return call(route`/rest/agile/1.0/board?${q}`);
    },
    board: (boardId) => call(route`/rest/agile/1.0/board/${boardId}`),
    sprintsPage: (boardId, startAt, maxResults) =>
      call(route`/rest/agile/1.0/board/${boardId}/sprint?${page(startAt, maxResults)}`),
    search: (request: SearchRequest) =>
      call(route`/rest/api/3/search/jql`, { method: 'POST', body: JSON.stringify(request) }),
    changelogPage: (issueKey, startAt, maxResults) =>
      call(route`/rest/api/3/issue/${issueKey}/changelog?${page(startAt, maxResults)}`),
    issueProperty: async (issueKey, propertyKey) => {
      try {
        return await call(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`);
      } catch (e) {
        // An unset property is a 404 too; the caller checks the issue itself when it matters.
        if (e instanceof ToolFailure && e.code === 'NOT_FOUND') return null;
        throw e;
      }
    },
    setIssueProperty: async (issueKey, propertyKey, value) => {
      // 200 or 201 with an empty body: nothing to parse.
      await send(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, {
        method: 'PUT',
        body: JSON.stringify(value),
      });
    },
    issue: (issueKey) =>
      call(route`/rest/api/3/issue/${issueKey}?${new URLSearchParams({ fields: 'summary,project' })}`),
  };
}

async function safeText(res: { text(): Promise<string> }): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return '';
  }
}

/** Maps a Jira HTTP failure to the shared ProductOps error codes. Exported for tests. */
export function failureFor(status: number, body: string): ToolFailure {
  if (status === 401) return new ToolFailure('AUTH_REQUIRED', 'Jira asked for authentication.');
  if (status === 403)
    return new ToolFailure('PERMISSION_DENIED', 'You do not have permission to read this in Jira.', {
      hint: 'Ask a Jira admin for Browse projects permission on the board’s project.',
    });
  if (status === 404) return new ToolFailure('NOT_FOUND', 'Jira could not find it.', { details: { body } });
  if (status === 429)
    return new ToolFailure('RATE_LIMITED', 'Jira rate limit reached. Try again in a minute.');
  return new ToolFailure('UPSTREAM_ERROR', `Jira returned HTTP ${status}.`, { details: { body } });
}
