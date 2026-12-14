/**
 * The Jira REST calls this app makes, as one narrow interface. The Forge implementation
 * (forgeApi.ts) builds each path with `route` so no input can change the endpoint; tests use a
 * fake with recorded response shapes. Everything returned is untyped JSON and parsed defensively.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped upstream JSON
export type Json = any;

export interface SearchRequest {
  jql: string;
  fields: string[];
  expand?: string;
  /** Issue property keys to return with each issue, under `issue.properties`. */
  properties?: string[];
  maxResults: number;
  nextPageToken?: string;
}

export interface JiraApi {
  /** GET /rest/api/3/serverInfo: the site's base URL. */
  serverInfo(): Promise<Json>;
  /** GET /rest/api/3/status: every status with its category. */
  statuses(): Promise<Json>;
  /** GET /rest/api/3/field: system and custom fields, to find Sprint, story points and Flagged. */
  fields(): Promise<Json>;
  /** GET /rest/api/3/project/search */
  projectsPage(startAt: number, maxResults: number): Promise<Json>;
  /** GET /rest/agile/1.0/board?projectKeyOrId= */
  boardsPage(projectKeyOrId: string, startAt: number, maxResults: number): Promise<Json>;
  /** GET /rest/agile/1.0/board/{boardId} */
  board(boardId: number): Promise<Json>;
  /** GET /rest/agile/1.0/board/{boardId}/sprint */
  sprintsPage(boardId: number, startAt: number, maxResults: number): Promise<Json>;
  /** POST /rest/api/3/search/jql (enhanced search, token paging). */
  search(request: SearchRequest): Promise<Json>;
  /** GET /rest/api/3/issue/{key}/changelog */
  changelogPage(issueKey: string, startAt: number, maxResults: number): Promise<Json>;
  /** GET /rest/api/3/issue/{key}/properties/{propertyKey}: `{ key, value }`, or null when unset. */
  issueProperty(issueKey: string, propertyKey: string): Promise<Json | null>;
  /** PUT /rest/api/3/issue/{key}/properties/{propertyKey}: creates or replaces the value. */
  setIssueProperty(issueKey: string, propertyKey: string, value: unknown): Promise<void>;
  /** GET /rest/api/3/issue/{key}?fields=summary,project: to check the issue exists and is visible. */
  issue(issueKey: string): Promise<Json>;
}
