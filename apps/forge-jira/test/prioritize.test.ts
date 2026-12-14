import { ToolFailure } from '@productops-mcp/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeJira, NOW, SITE } from './fakeJira';

// Same Forge mock as app.test.ts: every requestJira call goes to the fake site.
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

const { forgeJiraApi } = await import('../src/jira/forgeApi');
const { RestJiraSource } = await import('../src/jira/restSource');
const { Session } = await import('../src/jira/session');
const p = await import('../src/actions/prioritize');
const handlers = await import('../src/index');
const { definitions } = await import('../src/resolvers/index');
const model = await import('../src/frontend/model');

const api = () => forgeJiraApi();
const clock = () => NOW;

beforeEach(() => {
  jira = fakeJira();
});

describe('input parsing', () => {
  it('accepts RICE confidence as a fraction, a percentage or "80%"', () => {
    const base = { reach: '100', impact: '2', effort: '1' };
    expect(p.parseRice({ ...base, confidence: 0.8 })?.confidence).toBe(0.8);
    expect(p.parseRice({ ...base, confidence: 80 })?.confidence).toBe(0.8);
    expect(p.parseRice({ ...base, confidence: '80%' })?.confidence).toBe(0.8);
  });

  it('returns null for empty inputs and lists every problem for partial ones', () => {
    expect(p.parseRice({})).toBeNull();
    expect(p.parseRice({ reach: '', impact: undefined })).toBeNull();
    expect(p.parseWsjf(undefined)).toBeNull();
    try {
      p.parseRice({ reach: -1, impact: 4 });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ToolFailure);
      const problems = (e as ToolFailure).toBody().details?.problems as string[];
      expect(problems.map((x) => x.split(':')[0])).toEqual(['reach', 'impact', 'confidence', 'effort']);
    }
    expect(() =>
      p.parseWsjf({ businessValue: 4, timeCriticality: 3, riskReductionOpportunity: 2, jobSize: 1 }),
    ).toThrow(/businessValue/);
  });

  it('normalises issue keys and rejects anything else', () => {
    expect(p.checkIssueKey(' pay-12 ')).toBe('PAY-12');
    expect(() => p.checkIssueKey('PAY-12/../properties')).toThrow(ToolFailure);
    expect(() => p.checkIssueKey(undefined)).toThrow(/issueKey/);
  });

  it('recomputes stored scores and drops tampered or off-scale inputs', () => {
    const read = p.readScores({
      rice: { reach: 100, impact: 0.5, confidence: 1, effort: 100, score: 9999 },
      wsjf: { businessValue: 4, timeCriticality: 1, riskReductionOpportunity: 1, jobSize: 1 },
    });
    expect(read?.rice?.score).toBe(0.5);
    expect(read?.wsjf).toBeUndefined();
    expect(p.readScores('nonsense')).toBeNull();
    expect(p.readScores({ rice: { reach: 'x' } })).toBeNull();
  });
});

describe('saveIssueScores', () => {
  it('saves, merges with what is stored and clears one method', async () => {
    const first = await p.saveIssueScores(
      api(),
      { issueKey: 'PAY-24', rice: { reach: 400, impact: 1, confidence: 50, effort: 2 } },
      clock,
    );
    expect(first.summary).toBe('PAY-24 saved: RICE 100.');
    expect(first.warnings).toEqual([]);
    expect(jira.properties.get('PAY-24/productops-scores')).toMatchObject({
      version: 1,
      rice: { reach: 400, impact: 1, confidence: 0.5, effort: 2, score: 100 },
      updatedAt: NOW.toISOString(),
    });

    const second = await p.saveIssueScores(
      api(),
      {
        issueKey: 'PAY-24',
        wsjf: { businessValue: 8, timeCriticality: 5, riskReductionOpportunity: 3, jobSize: 8 },
      },
      clock,
    );
    expect(second.summary).toBe('PAY-24 saved: RICE 100, WSJF 2.');
    expect(second.data.scores?.rice?.reach).toBe(400);

    const cleared = await p.saveIssueScores(api(), { issueKey: 'PAY-24', clear: 'RICE' }, clock);
    expect(cleared.summary).toBe('PAY-24 saved: WSJF 2.');
    expect(jira.properties.get('PAY-24/productops-scores')).not.toHaveProperty('rice');
  });

  it('warns on low confidence and refuses an empty save', async () => {
    const low = await p.saveIssueScores(
      api(),
      { issueKey: 'PAY-24', rice: { reach: 10, impact: 1, confidence: 0.2, effort: 1 } },
      clock,
    );
    expect(low.warnings.map((w) => w.code)).toEqual(['LOW_CONFIDENCE']);
    await expect(p.saveIssueScores(api(), { issueKey: 'PAY-24' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('reports a missing issue as NOT_FOUND without writing anything', async () => {
    await expect(
      p.saveIssueScores(api(), {
        issueKey: 'PAY-999',
        rice: { reach: 1, impact: 1, confidence: 1, effort: 1 },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(jira.calls.some((c) => c.method === 'PUT')).toBe(false);
  });
});

describe('rankIssues', () => {
  it('ranks a project backlog by RICE from stored inputs', async () => {
    const result = await p.rankIssues(api(), 'RICE', { projectKey: 'pay' }, clock);
    expect(result.data.jql).toBe('project = "PAY" AND statusCategory != Done ORDER BY Rank ASC');
    expect(result.data.items.map((i) => [i.rank, i.key, i.score])).toEqual([
      [1, 'PAY-20', 1600],
      [2, 'PAY-21', 750],
      [3, 'PAY-22', 300],
      [4, 'PAY-23', 10],
      [5, 'PAY-25', 0.5],
    ]);
    expect(result.data.items[0]!.url).toBe(`${SITE}/browse/PAY-20`);
    const codes = result.warnings.map((w) => w.code);
    expect(codes).toContain('UNSCORED');
    expect(codes).toContain('LOW_CONFIDENCE');
    expect(result.warnings.find((w) => w.code === 'UNSCORED')?.itemIds).toEqual(['PAY-24']);
    expect(result.meta.tool).toBe('calculate_rice');
  });

  it('ranks by WSJF, leaving issues without valid WSJF inputs unranked', async () => {
    const result = await p.rankIssues(api(), 'WSJF', { jql: 'project = PAY' }, clock);
    expect(result.data.items.map((i) => [i.key, i.score])).toEqual([
      ['PAY-22', 8.67],
      ['PAY-21', 3],
      ['PAY-20', 2.6],
    ]);
    expect(result.warnings.find((w) => w.code === 'UNSCORED')?.itemIds).toEqual([
      'PAY-24',
      'PAY-23',
      'PAY-25',
    ]);
    expect(result.data.sortJql).toBe(p.SORT_JQL.WSJF);
  });

  it('pages through search results and asks Jira for the score property', async () => {
    jira = fakeJira({ searchPageSize: 2 });
    const result = await p.rankIssues(api(), 'RICE', { projectKey: 'PAY' }, clock);
    expect(result.data.items).toHaveLength(5);
    const searches = jira.calls.filter((c) => c.path === '/rest/api/3/search/jql');
    expect(searches).toHaveLength(3);
    expect((searches[0]!.body as { properties: string[] }).properties).toEqual(['productops-scores']);
  });

  it('treats an issue summary as untrusted text', async () => {
    const result = await p.rankIssues(api(), 'RICE', { projectKey: 'PAY' }, clock);
    const injected = result.data.items.find((i) => i.key === 'PAY-23');
    expect(injected?.rank).toBe(4);
  });

  it('needs a scope and rejects a bad project key', async () => {
    await expect(p.rankIssues(api(), 'RICE', {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(p.rankIssues(api(), 'RICE', { projectKey: 'PAY" OR 1=1' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(p.rankIssues(api(), 'RICE', { jql: 'x'.repeat(2001) })).rejects.toMatchObject({
      code: 'INPUT_TOO_LARGE',
    });
  });
});

describe('compareIssues', () => {
  it('compares RICE and WSJF over issues that have both', async () => {
    const result = await p.compareIssues(api(), { projectKey: 'PAY', topN: 2 }, clock);
    expect(result.data.compared).toBe(3);
    expect(result.data.excluded.sort()).toEqual(['PAY-23', 'PAY-25']);
    const codes = result.warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['UNSCORED', 'EXCLUDED_INCOMPLETE']));
    expect(codes).not.toContain('SMALL_SAMPLE');
    expect(result.summary).toMatch(/^RICE vs WSJF over 3 issue\(s\)/);
    for (const d of result.data.disagreements) expect(d.url).toMatch(`${SITE}/browse/`);
  });
});

describe('Rovo action handlers', () => {
  it('score_issue takes flat inputs and the issue from the Rovo context', async () => {
    const result = (await handlers.scoreIssueAction({
      context: { jira: { issueKey: 'PAY-24' } },
      reach: '50',
      impact: '3',
      confidence: '100',
      effort: '3',
    })) as { summary: string };
    expect(result.summary).toBe('PAY-24 saved: RICE 50.');
  });

  it('returns validation problems as an error body, not a crash', async () => {
    const result = (await handlers.scoreIssueAction({ issueKey: 'PAY-24', reach: '50' })) as {
      error: { tool: string; code: string };
    };
    expect(result.error).toMatchObject({ tool: 'score_issue', code: 'VALIDATION_ERROR' });
  });

  it('calculate_wsjf and compare_initiatives use the project from context', async () => {
    const wsjf = (await handlers.calculateWsjfAction({ context: { jira: { projectKey: 'PAY' } } })) as {
      data: { items: unknown[] };
    };
    expect(wsjf.data.items).toHaveLength(3);
    const cmp = (await handlers.compareInitiativesAction({ projectKey: 'PAY', topN: '3' })) as {
      data: { compared: number };
    };
    expect(cmp.data.compared).toBe(3);
  });
});

describe('UI resolvers', () => {
  const defs = () => definitions(api, clock);
  const issueCtx = (key: string) => ({ extension: { issue: { key } } });

  it('reads and saves scores for the issue in the Forge context, ignoring any key in the payload', async () => {
    const got = await defs().getScores({ context: issueCtx('PAY-20') });
    expect(got).toMatchObject({ ok: true, data: { scores: { rice: { score: 1600 } } } });

    const saved = await defs().saveScores({
      context: issueCtx('PAY-24'),
      payload: { issueKey: 'PAY-20', rice: { reach: '10', impact: '1', confidence: '1', effort: '1' } },
    });
    expect(saved).toMatchObject({ ok: true, data: { data: { issueKey: 'PAY-24' } } });
    expect(jira.properties.get('PAY-20/productops-scores')).toMatchObject({ rice: { reach: 2000 } });
  });

  it('turns failures into an error body', async () => {
    expect(await defs().getScores({ context: {} })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR' },
    });
    expect(
      await defs().saveScores({ context: issueCtx('PAY-24'), payload: { rice: { reach: 1 } } }),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
  });

  it('builds the sprint report for the project in context', async () => {
    const report = await defs().getSprintReport({ context: { extension: { project: { key: 'PAY' } } } });
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.data.health.data.sprint.name).toBeTruthy();
      expect(Array.isArray(report.data.blockers.data.blockers)).toBe(true);
    }
  });
});

describe('localized Jira sites', () => {
  it('finds the Sprint field by its untranslated name on a Russian site', async () => {
    jira = fakeJira({ locale: 'ru' });
    const items = await new RestJiraSource(forgeJiraApi(), {}, clock).sprintItems(7, 2, new Session(100));
    expect(items.map((i) => i.key)).toEqual(['PAY-1', 'PAY-2', 'PAY-3', 'PAY-4']);
    expect(items[0]!.sprintHistory.length).toBeGreaterThan(0);
  });
});

describe('panel model', () => {
  it('round-trips stored scores through the form', () => {
    const form = model.formFrom({ rice: { reach: 10, impact: 2, confidence: 0.8, effort: 1 } });
    expect(form.reach).toBe('10');
    expect(form.jobSize).toBe('');
    expect(model.payloadFrom(form)).toEqual({
      rice: { reach: '10', impact: '2', confidence: '0.8', effort: '1' },
    });
    expect(model.payloadFrom(model.EMPTY_FORM)).toEqual({});
  });

  it('maps option values and status colours', () => {
    expect(model.optionFor(model.CONFIDENCE_OPTIONS, '0.80')?.label).toMatch('80%');
    expect(model.optionFor(model.IMPACT_OPTIONS, '')).toBeUndefined();
    expect(model.statusAppearance('ok')).toBe('success');
    expect(model.statusAppearance('risk')).toBe('removed');
    expect(model.plain({ text: 'hi', untrusted: true })).toBe('hi');
    expect(model.errorText({ message: 'No.', hint: 'Try X.' })).toBe('No. Try X.');
  });
});

describe('simulateIssues', () => {
  it('fits the RICE-ranked backlog into capacity and shows what a buffer pushes out', async () => {
    const result = await p.simulateIssues(
      api(),
      'RICE',
      { projectKey: 'PAY', capacity: 6, effortBuffer: 50 },
      clock,
    );
    const [plan, buffered] = result.data.scenarios;
    expect(plan!.included.map((i) => i.id)).toEqual(['PAY-20', 'PAY-21', 'PAY-22']);
    expect(plan!.deferred.map((d) => [d.id, d.reason])).toEqual([
      ['PAY-23', 'CAPACITY'],
      ['PAY-25', 'CAPACITY'],
    ]);
    expect(plan!.included[0]).toMatchObject({ title: 'Saved cards', url: `${SITE}/browse/PAY-20` });
    expect(buffered!.name).toBe('Effort +50%');
    expect(buffered!.included.map((i) => i.id)).toEqual(['PAY-20', 'PAY-22', 'PAY-23']);
    expect(result.data.diffVsFirst).toEqual([
      { scenario: 'Effort +50%', added: ['PAY-23'], removed: ['PAY-21'] },
    ]);
    expect(result.summary).toMatch(/^Capacity 6 person-month\(s\), ranked by RICE\. Plan: 3 fit/);
    expect(result.meta.tool).toBe('simulate_capacity');
  });

  it('ranks by WSJF but still needs a RICE effort', async () => {
    const result = await p.simulateIssues(api(), 'WSJF', { projectKey: 'PAY', capacity: 3 }, clock);
    expect(result.data.scenarios).toHaveLength(1);
    expect(result.data.scenarios[0]!.included.map((i) => i.id)).toEqual(['PAY-22', 'PAY-20']);
    expect(result.warnings.find((w) => w.code === 'NO_EFFORT')?.itemIds).toEqual(['PAY-23', 'PAY-25']);
  });

  it('validates capacity and the buffer', async () => {
    await expect(p.simulateIssues(api(), 'RICE', { projectKey: 'PAY' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(
      p.simulateIssues(api(), 'RICE', { projectKey: 'PAY', capacity: 5, effortBuffer: 500 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('is reachable as a Rovo action with flat string inputs', async () => {
    const result = (await handlers.simulateCapacityAction({
      context: { jira: { projectKey: 'PAY' } },
      capacity: '6',
      method: 'RICE',
    })) as { data: { scenarios: unknown[] } };
    expect(result.data.scenarios).toHaveLength(1);
  });
});
