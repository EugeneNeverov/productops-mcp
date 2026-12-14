import { assessSprintHealth, HealthThresholds, ToolFailure } from '@productops-mcp/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeJira, NOW, SITE } from './fakeJira';

// Route every Forge requestJira call to the fake site. `route` is mocked to build the path the way
// the real one does: string params encoded, URLSearchParams appended as a query string.
let jira = fakeJira();
vi.mock('@forge/api', () => {
  const route = (strings: TemplateStringsArray, ...params: unknown[]) =>
    strings.reduce((acc, s, i) => {
      const p = params[i - 1];
      const v = p instanceof URLSearchParams ? p.toString() : encodeURIComponent(String(p));
      return acc + v + s;
    });
  const requester = {
    requestJira: (path: string, init?: { method?: string; body?: string }) =>
      Promise.resolve(jira.handle(init?.method ?? 'GET', path, init?.body)),
  };
  return { default: { asUser: () => requester, asApp: () => requester }, route };
});

const { forgeJiraApi, failureFor } = await import('../src/jira/forgeApi');
const { RestJiraSource } = await import('../src/jira/restSource');
const { Session } = await import('../src/jira/session');
const actions = await import('../src/actions/sprint');
const handlers = await import('../src/index');

const source = () => new RestJiraSource(forgeJiraApi(), {}, () => NOW);

beforeEach(() => {
  jira = fakeJira();
});

describe('RestJiraSource', () => {
  it('maps Jira REST issues to WorkItems with categories, sprint history, points, flags and links', async () => {
    const items = await source().sprintItems(7, 2, new Session(100));
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]));
    expect(Object.keys(byKey)).toEqual(['PAY-1', 'PAY-2', 'PAY-3', 'PAY-4']);

    expect(byKey['PAY-1']).toMatchObject({
      url: `${SITE}/browse/PAY-1`,
      statusCategory: 'done',
      estimate: { value: 3, unit: 'story_points' },
      resolvedAt: '2026-11-19T15:00:00.000Z',
    });
    expect(byKey['PAY-1']!.transitions.map((t) => t.toCategory)).toEqual(['in_progress', 'done']);

    // Custom to-do status: category from /status, not from the name (the guesser would say in_progress).
    expect(byKey['PAY-3']!.statusCategory).toBe('todo');
    expect(byKey['PAY-3']!.links).toEqual([{ type: 'is_blocked_by', key: 'PAY-9', targetDone: false }]);
    expect(byKey['PAY-2']!.flagged).toBe(true);
    expect(byKey['PAY-4']!.estimate).toBeNull();

    // Created straight into the sprint: membership starts at creation.
    expect(byKey['PAY-4']!.sprintHistory).toEqual([
      { at: '2026-11-20T10:00:00.000Z', added: ['2'], removed: [] },
    ]);
    expect(byKey['PAY-1']!.sprintHistory).toEqual([
      { at: '2026-11-16T09:00:00.000Z', added: ['2'], removed: [] },
    ]);
  });

  it('fetches the full changelog only for issues whose search changelog was cut', async () => {
    const items = await source().sprintItems(7, 2, new Session(100));
    const changelogCalls = jira.calls.filter((c) => c.path.includes('/changelog'));
    expect(changelogCalls.map((c) => c.path)).toEqual([
      '/rest/api/3/issue/PAY-2/changelog?startAt=0&maxResults=100',
    ]);
    expect(items.find((i) => i.key === 'PAY-2')!.transitions).toHaveLength(1);
    expect(items.find((i) => i.key === 'PAY-2')!.sprintHistory).toHaveLength(1);
  });

  it('pages search results with nextPageToken and asks only for the fields it maps', async () => {
    jira = fakeJira({ searchPageSize: 3 });
    const items = await source().sprintItems(7, 2, new Session(100));
    expect(items).toHaveLength(4);
    const searches = jira.calls.filter((c) => c.path === '/rest/api/3/search/jql');
    expect(searches).toHaveLength(2);
    expect(searches[1]!.body).toMatchObject({ nextPageToken: '3' });
    expect(searches[0]!.body).toMatchObject({ expand: 'changelog', jql: 'sprint = 2 ORDER BY key' });
    expect((searches[0]!.body as { fields: string[] }).fields).toEqual(
      expect.arrayContaining(['status', 'customfield_10016', 'customfield_10020', 'customfield_10021']),
    );
  });

  it('marks instruction-like Jira text as suspicious instead of passing it on silently', async () => {
    const session = new Session(100);
    await source().sprintItems(7, 2, session);
    expect(session.allWarnings().find((w) => w.code === 'SUSPICIOUS_CONTENT')?.itemIds).toEqual(['PAY-3']);
  });

  it('stops before spending past the call budget', async () => {
    await expect(source().sprintItems(7, 2, new Session(3))).rejects.toMatchObject({
      code: 'QUOTA_BUDGET_EXCEEDED',
    });
  });
});

describe('sprint actions', () => {
  it('assess_sprint_health returns exactly what the core computes from the same Jira data', async () => {
    const result = await actions.sprintHealth(source(), { boardId: 7 });

    const src = source();
    const s = new Session(300);
    const sprints = await src.sprints(7, s);
    const expected = assessSprintHealth({
      current: { sprint: sprints.find((x) => x.id === 2)!, items: await src.sprintItems(7, 2, s) },
      baseline: [{ sprint: sprints.find((x) => x.id === 1)!, items: await src.sprintItems(7, 1, s) }],
      now: NOW,
      thresholds: HealthThresholds.parse({}),
      staleDays: 3,
      blockedStatuses: actions.BLOCKED_STATUSES,
    });

    expect(result.data.healthScore).toBe(expected.healthScore);
    expect(result.data.metrics).toEqual(expected.metrics);
    expect(result.data.sprint).toMatchObject({ id: 2, name: 'PAY Sprint 2', state: 'active' });
    expect(result.summary).toContain(`health ${expected.healthScore}/100`);
    // PAY-4 joined after the sprint started: it is the scope-change evidence. It has no estimate,
    // so by the core's points weighting it adds 0% scope; ESTIMATION_GAPS catches it instead.
    const scope = result.data.checks.find((c) => c.id === 'SCOPE_CREEP')!;
    expect(scope.evidence.map((e) => e.key)).toEqual(['PAY-4']);
    expect(result.data.metrics.unestimatedPct).toBeGreaterThan(0);
    expect(result.warnings.map((w) => w.code)).toContain('REMOVED_ITEMS_UNKNOWN');
    expect(result.meta.jiraCalls).toBeGreaterThan(0);
  });

  it('find_blockers reports the flagged issue and the one blocked by an open link', async () => {
    const result = await actions.blockers(source(), { boardId: 7 });
    const byKey = Object.fromEntries(result.data.blockers.map((b) => [b.key, b]));
    expect(byKey['PAY-2']!.signals).toContain('FLAGGED');
    expect(byKey['PAY-3']!.signals).toContain('BLOCKED_BY_OPEN_LINK');
    expect(byKey['PAY-3']!.blockedBy).toEqual([{ key: 'PAY-9', done: false, url: `${SITE}/browse/PAY-9` }]);
    expect(byKey['PAY-1']).toBeUndefined();
  });

  it('analyze_cycle_time measures done items of the last closed sprints', async () => {
    const result = await actions.cycleTime(source(), { boardId: 7, lastSprints: 3 });
    expect(result.data.sprints).toEqual([1]);
    expect(result.data.population.completed).toBe(3);
    // Fewer than 5 items: no percentiles, and the model is told why.
    expect(result.warnings.map((w) => w.code)).toContain('SMALL_SAMPLE');
  });

  it('resolves a project key to its Scrum board even when a Kanban board is listed first', async () => {
    const result = await actions.sprintHealth(source(), { projectKey: 'pay' });
    expect(result.data.boardId).toBe(7);
    expect(result.warnings.find((w) => w.code === 'BOARD_GUESSED')?.message).toContain('id 7');
  });

  it('list_boards lists boards with ids and types', async () => {
    const result = await actions.listBoards(source(), {});
    expect(result.summary).toContain('PAY: board 7 "PAY board" (scrum)');
  });

  it('parses sprint selectors and rejects nonsense', () => {
    expect(actions.parseSprint(undefined)).toBe('active');
    expect(actions.parseSprint('Last closed')).toBe('last_closed');
    expect(actions.parseSprint('42')).toEqual({ id: 42 });
    expect(() => actions.parseSprint('yesterday')).toThrow(ToolFailure);
  });

  it('says what to pass when neither board nor project is given', async () => {
    await expect(actions.sprintHealth(source(), {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('finds no active sprint with a useful hint', async () => {
    await expect(actions.sprintHealth(source(), { boardId: 7, sprint: '999' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('Forge handlers', () => {
  it('take the project from the Rovo context and return data, not a thrown error', async () => {
    const result = (await handlers.findBlockersAction({ context: { jira: { projectKey: 'PAY' } } })) as {
      data: { boardId: number };
    };
    expect(result.data.boardId).toBe(7);
  });

  it('turn Jira permission errors into a structured error the agent can explain', async () => {
    jira = fakeJira({ fail: { path: /\/rest\/agile\/1\.0\/board\/7\/sprint/, status: 403 } });
    const result = await handlers.assessSprintHealthAction({ boardId: 7 });
    expect(result).toMatchObject({ error: { tool: 'assess_sprint_health', code: 'PERMISSION_DENIED' } });
  });

  it('map HTTP statuses to ProductOps error codes', () => {
    expect(failureFor(401, '').code).toBe('AUTH_REQUIRED');
    expect(failureFor(404, '').code).toBe('NOT_FOUND');
    expect(failureFor(429, '').retryable).toBe(true);
    expect(failureFor(500, '').code).toBe('UPSTREAM_ERROR');
  });
});
