import {
  compareRankings,
  FIB_SCALE,
  IMPACT_SCALE,
  Initiative,
  rank,
  riceScore,
  round,
  simulateCapacity,
  ToolFailure,
  wsjfScore,
  type Warning,
} from '@productops-mcp/core';
import type { JiraApi, Json } from '../jira/api';
import { Session } from '../jira/session';
import type { ToolResult } from './sprint';

/**
 * RICE and WSJF for Jira issues. The inputs a team enters live in one issue property per issue;
 * the app recomputes every score from those inputs with @productops-mcp/core and never trusts a
 * stored score. The scores are also written to the property so the jira:entityProperty module can
 * index them for JQL (productopsRice, productopsWsjf).
 */

export const SCORE_PROPERTY = 'productops-scores';
export const MAX_ISSUES = 200;
const MAX_CALLS = 20;
const PAGE = 50;

export interface RiceInputs {
  reach: number;
  impact: number;
  confidence: number;
  effort: number;
}

export interface WsjfInputs {
  businessValue: number;
  timeCriticality: number;
  riskReductionOpportunity: number;
  jobSize: number;
}

export interface IssueScores {
  version: 1;
  rice?: RiceInputs & { score: number };
  wsjf?: WsjfInputs & { score: number };
  updatedAt: string;
}

export type Method = 'RICE' | 'WSJF';

const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,19}$/;

export function checkIssueKey(raw: unknown): string {
  const key = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!ISSUE_KEY.test(key)) {
    throw new ToolFailure('VALIDATION_ERROR', `issueKey must look like PAY-12, not "${String(raw ?? '')}".`);
  }
  return key;
}

const num = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(String(v).replace('%', '').trim());
  return Number.isFinite(n) ? n : NaN;
};

/**
 * Validates RICE inputs against the scales core uses. Confidence accepts 0..1 or a percentage
 * (80 or "80%" become 0.8). Returns null when every field is empty; throws when only some are set
 * or a value is off the scale, listing every problem at once.
 */
export function parseRice(raw: Record<string, unknown> | undefined): RiceInputs | null {
  const r = raw ?? {};
  const reach = num(r.reach);
  const impact = num(r.impact);
  let confidence = num(r.confidence);
  const effort = num(r.effort);
  if ([reach, impact, confidence, effort].every((v) => v === undefined)) return null;
  if (confidence !== undefined && confidence > 1 && confidence <= 100) confidence = confidence / 100;
  const problems: string[] = [];
  if (reach === undefined || Number.isNaN(reach) || reach < 0) problems.push('reach: a number of 0 or more');
  if (impact === undefined || !(IMPACT_SCALE as readonly number[]).includes(impact))
    problems.push(`impact: one of ${IMPACT_SCALE.join(', ')}`);
  if (confidence === undefined || Number.isNaN(confidence) || confidence < 0 || confidence > 1)
    problems.push('confidence: 0 to 1, or a percentage such as 80');
  if (effort === undefined || Number.isNaN(effort) || effort <= 0)
    problems.push('effort: a number above 0 (person-months)');
  if (problems.length > 0) {
    throw new ToolFailure('VALIDATION_ERROR', `RICE needs every field: ${problems.join('; ')}.`, {
      details: { problems },
    });
  }
  return { reach: reach!, impact: impact!, confidence: confidence!, effort: effort! };
}

/** Validates WSJF inputs: each on the modified Fibonacci scale. Null when every field is empty. */
export function parseWsjf(raw: Record<string, unknown> | undefined): WsjfInputs | null {
  const r = raw ?? {};
  const fields = ['businessValue', 'timeCriticality', 'riskReductionOpportunity', 'jobSize'] as const;
  const values = fields.map((f) => num(r[f]));
  if (values.every((v) => v === undefined)) return null;
  const problems = fields
    .filter((_, i) => values[i] === undefined || !(FIB_SCALE as readonly number[]).includes(values[i]!))
    .map((f) => `${f}: one of ${FIB_SCALE.join(', ')}`);
  if (problems.length > 0) {
    throw new ToolFailure('VALIDATION_ERROR', `WSJF needs every field: ${problems.join('; ')}.`, {
      details: { problems },
    });
  }
  const [businessValue, timeCriticality, riskReductionOpportunity, jobSize] = values as number[];
  return {
    businessValue: businessValue!,
    timeCriticality: timeCriticality!,
    riskReductionOpportunity: riskReductionOpportunity!,
    jobSize: jobSize!,
  };
}

const pickRice = (v: RiceInputs | undefined): RiceInputs | null =>
  v ? { reach: v.reach, impact: v.impact, confidence: v.confidence, effort: v.effort } : null;
const pickWsjf = (v: WsjfInputs | undefined): WsjfInputs | null =>
  v
    ? {
        businessValue: v.businessValue,
        timeCriticality: v.timeCriticality,
        riskReductionOpportunity: v.riskReductionOpportunity,
        jobSize: v.jobSize,
      }
    : null;

const riceOf = (i: RiceInputs) => round(riceScore(Initiative.parse({ id: 'x', title: 'x', ...i })).score!, 2);
const wsjfOf = (i: WsjfInputs) => round(wsjfScore(Initiative.parse({ id: 'x', title: 'x', ...i })).score!, 2);

/**
 * Reads a stored property value defensively. Anyone with edit rights can write an issue property,
 * so inputs are re-validated, scores recomputed, and anything malformed is dropped.
 */
export function readScores(value: Json): IssueScores | null {
  if (!value || typeof value !== 'object') return null;
  const safe = <T>(f: () => T | null): T | null => {
    try {
      return f();
    } catch {
      return null;
    }
  };
  const rice = safe(() => parseRice(value.rice));
  const wsjf = safe(() => parseWsjf(value.wsjf));
  if (!rice && !wsjf) return null;
  return {
    version: 1,
    ...(rice ? { rice: { ...rice, score: riceOf(rice) } } : {}),
    ...(wsjf ? { wsjf: { ...wsjf, score: wsjfOf(wsjf) } } : {}),
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
  };
}

export async function getIssueScores(api: JiraApi, issueKey: string): Promise<IssueScores | null> {
  const key = checkIssueKey(issueKey);
  const prop = await api.issueProperty(key, SCORE_PROPERTY);
  if (prop === null) await api.issue(key); // NOT_FOUND / PERMISSION_DENIED when the issue itself is the problem
  return readScores(prop?.value);
}

export interface ScoreInput {
  issueKey: string;
  rice?: Record<string, unknown> | undefined;
  wsjf?: Record<string, unknown> | undefined;
  /** 'RICE' or 'WSJF' clears that method's inputs. */
  clear?: Method | undefined;
}

/**
 * Validates and saves one issue's inputs, merged with what is already stored, and returns the
 * stored value with fresh scores. Runs as the calling user, so Jira's Edit issues permission applies.
 */
export async function saveIssueScores(
  api: JiraApi,
  input: ScoreInput,
  clock: () => Date = () => new Date(),
): Promise<ToolResult<{ issueKey: string; scores: IssueScores | null; jql: Record<Method, string> }>> {
  const key = checkIssueKey(input.issueKey);
  const rice = parseRice(input.rice);
  const wsjf = parseWsjf(input.wsjf);
  if (!rice && !wsjf && !input.clear) {
    throw new ToolFailure('VALIDATION_ERROR', 'Give RICE inputs, WSJF inputs, or both.');
  }
  const current = (await api.issueProperty(key, SCORE_PROPERTY)) ?? null;
  if (current === null) await api.issue(key);
  const existing = readScores(current?.value);
  const keepRice = input.clear === 'RICE' ? null : (rice ?? pickRice(existing?.rice));
  const keepWsjf = input.clear === 'WSJF' ? null : (wsjf ?? pickWsjf(existing?.wsjf));
  const next: IssueScores = {
    version: 1,
    ...(keepRice ? { rice: { ...keepRice, score: riceOf(keepRice) } } : {}),
    ...(keepWsjf ? { wsjf: { ...keepWsjf, score: wsjfOf(keepWsjf) } } : {}),
    updatedAt: clock().toISOString(),
  };
  await api.setIssueProperty(key, SCORE_PROPERTY, next);
  const parts = [
    next.rice ? `RICE ${next.rice.score}` : null,
    next.wsjf ? `WSJF ${next.wsjf.score}` : null,
  ].filter(Boolean);
  return {
    summary: parts.length ? `${key} saved: ${parts.join(', ')}.` : `${key}: scores cleared.`,
    data: { issueKey: key, scores: next.rice || next.wsjf ? next : null, jql: SORT_JQL },
    warnings:
      next.rice && next.rice.confidence < 0.5
        ? [{ code: 'LOW_CONFIDENCE', message: 'Confidence below 50%: treat the RICE score as rough.' }]
        : [],
    meta: { tool: 'score_issue', computedAt: next.updatedAt, jiraCalls: current === null ? 3 : 2 },
  };
}

/** JQL that sorts by the indexed scores (search aliases from the jira:entityProperty module). */
export const SORT_JQL: Record<Method, string> = {
  RICE: 'productopsRice > 0 ORDER BY productopsRice DESC',
  WSJF: 'productopsWsjf > 0 ORDER BY productopsWsjf DESC',
};

export interface ScopeInput {
  projectKey?: string | undefined;
  jql?: string | undefined;
  limit?: number | undefined;
}

interface ScoredIssue {
  initiative: Initiative;
  url: string;
}

function scopeJql(input: ScopeInput): string {
  const jql = input.jql?.trim();
  if (jql) {
    if (jql.length > 2000) throw new ToolFailure('INPUT_TOO_LARGE', 'jql is longer than 2000 characters.');
    return jql;
  }
  const key = String(input.projectKey ?? '')
    .trim()
    .toUpperCase();
  if (!key) {
    throw new ToolFailure('VALIDATION_ERROR', 'Give projectKey or jql.', {
      hint: 'For example projectKey "PAY", or jql "project = PAY AND sprint in openSprints()".',
    });
  }
  if (!PROJECT_KEY.test(key))
    throw new ToolFailure('VALIDATION_ERROR', `"${key}" is not a Jira project key.`);
  return `project = "${key}" AND statusCategory != Done ORDER BY Rank ASC`;
}

/** Issues in scope with their stored inputs, as core Initiatives keyed by issue key. */
async function loadScored(
  api: JiraApi,
  input: ScopeInput,
  session: Session,
): Promise<{ scored: ScoredIssue[]; unscored: string[]; jql: string; truncated: boolean }> {
  const jql = scopeJql(input);
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? MAX_ISSUES), 1), MAX_ISSUES);
  session.reserve(1, 'site info');
  session.spend(1);
  const base = String((await api.serverInfo())?.baseUrl ?? '').replace(/\/+$/, '');
  const issues: Json[] = [];
  let nextPageToken: string | undefined;
  let truncated = false;
  for (let guard = 0; guard < 10; guard++) {
    session.reserve(1, 'issues');
    session.spend(1);
    const page: Json = await api.search({
      jql,
      fields: ['summary'],
      properties: [SCORE_PROPERTY],
      maxResults: Math.min(PAGE, limit - issues.length),
      ...(nextPageToken ? { nextPageToken } : {}),
    });
    const batch: Json[] = Array.isArray(page?.issues) ? page.issues : [];
    issues.push(...batch);
    nextPageToken = page?.nextPageToken ?? undefined;
    if (page?.isLast === true || !nextPageToken || batch.length === 0) break;
    if (issues.length >= limit) {
      truncated = true;
      break;
    }
  }
  const scored: ScoredIssue[] = [];
  const unscored: string[] = [];
  for (const issue of issues) {
    const key = String(issue?.key ?? '');
    if (!ISSUE_KEY.test(key)) continue;
    const scores = readScores(issue?.properties?.[SCORE_PROPERTY]);
    if (!scores) {
      unscored.push(key);
      continue;
    }
    const title = session.text(String(issue?.fields?.summary ?? key), key).text.slice(0, 200) || key;
    scored.push({
      initiative: Initiative.parse({
        id: key,
        title,
        ...(pickRice(scores.rice) ?? {}),
        ...(pickWsjf(scores.wsjf) ?? {}),
      }),
      url: base ? `${base}/browse/${key}` : '',
    });
  }
  return { scored, unscored, jql, truncated };
}

function scopeWarnings(unscored: string[], truncated: boolean, method?: Method): Warning[] {
  const out: Warning[] = [];
  if (unscored.length > 0) {
    out.push({
      code: 'UNSCORED',
      message: `${unscored.length} issue(s) in scope have no ${method ?? 'RICE or WSJF'} inputs yet and are not ranked.`,
      itemIds: unscored.slice(0, 20),
    });
  }
  if (truncated) {
    out.push({
      code: 'TRUNCATED',
      message: `Only the first ${MAX_ISSUES} issues in scope were read. Narrow the JQL for the rest.`,
    });
  }
  return out;
}

export interface RankedIssue {
  rank: number;
  key: string;
  title: string;
  url: string;
  score: number;
  components: Record<string, number>;
}

/** Ranks the issues in scope by RICE or WSJF. Ties break by smaller effort or job size, then key. */
export async function rankIssues(
  api: JiraApi,
  method: Method,
  input: ScopeInput,
  clock: () => Date = () => new Date(),
): Promise<
  ToolResult<{ method: Method; formula: string; jql: string; items: RankedIssue[]; sortJql: string }>
> {
  const session = new Session(MAX_CALLS);
  const { scored, unscored, jql, truncated } = await loadScored(api, input, session);
  const urls = new Map(scored.map((s) => [s.initiative.id, s.url]));
  const raw = scored.map((s) => (method === 'RICE' ? riceScore(s.initiative) : wsjfScore(s.initiative)));
  const ranked = rank(raw);
  const items: RankedIssue[] = [];
  for (const r of ranked) {
    if (r.score === null || r.rank === null) {
      unscored.push(r.item.id);
      continue;
    }
    items.push({
      rank: r.rank,
      key: r.item.id,
      title: r.item.title,
      url: urls.get(r.item.id) ?? '',
      score: round(r.score, 2),
      components: Object.fromEntries(Object.entries(r.components).map(([k, v]) => [k, round(v, 2)])),
    });
  }
  const warnings = scopeWarnings(unscored, truncated, method);
  if (method === 'RICE') {
    const low = items.filter((i) => (i.components.confidence ?? 1) < 0.5).map((i) => i.key);
    if (low.length > 0)
      warnings.push({
        code: 'LOW_CONFIDENCE',
        message: 'Confidence below 50%: treat these scores as rough.',
        itemIds: low,
      });
  }
  const top = items
    .slice(0, 5)
    .map((i) => `${i.rank}. ${i.key} ${i.score}`)
    .join('; ');
  return {
    summary:
      items.length === 0
        ? `No issue in scope has ${method} inputs yet. Score issues in the ProductOps panel or with score_issue.`
        : `${method} ranking of ${items.length} issue(s). Top: ${top}.`,
    data: {
      method,
      formula:
        method === 'RICE'
          ? '(reach × impact × confidence) / effort'
          : '(business value + time criticality + risk reduction) / job size',
      jql,
      items,
      sortJql: SORT_JQL[method],
    },
    warnings: [...warnings, ...session.allWarnings()],
    meta: {
      tool: method === 'RICE' ? 'calculate_rice' : 'calculate_wsjf',
      computedAt: clock().toISOString(),
      jiraCalls: session.calls,
    },
  };
}

/** Ranks the same issues by RICE and WSJF and reports where the two methods disagree. */
export async function compareIssues(
  api: JiraApi,
  input: ScopeInput & { topN?: number | undefined },
  clock: () => Date = () => new Date(),
) {
  const session = new Session(MAX_CALLS);
  const { scored, unscored, jql, truncated } = await loadScored(api, input, session);
  const topN = Math.min(Math.max(Math.trunc(input.topN ?? 5), 1), 50);
  const result = compareRankings(
    scored.map((s) => s.initiative),
    ['RICE', 'WSJF'],
    topN,
  );
  const byKey = new Map(scored.map((s) => [s.initiative.id, s]));
  const pair = result.agreement.pairs[0];
  const compared = scored.length - result.excluded.length;
  const warnings = scopeWarnings(unscored, truncated);
  if (result.excluded.length > 0) {
    warnings.push({
      code: 'EXCLUDED_INCOMPLETE',
      message: `${result.excluded.length} issue(s) have inputs for only one method and were left out of the comparison.`,
      itemIds: result.excluded,
    });
  }
  if (compared > 0 && compared < 3) {
    warnings.push({
      code: 'SMALL_SAMPLE',
      message: 'Fewer than 3 issues have both RICE and WSJF inputs; agreement figures mean little.',
    });
  }
  return {
    summary:
      compared === 0
        ? 'No issue in scope has both RICE and WSJF inputs, so there is nothing to compare.'
        : `RICE vs WSJF over ${compared} issue(s): Kendall tau ${pair?.kendallTau}, top-${topN} overlap ${pair?.topNOverlap}. ` +
          `${result.disagreements.length} strong disagreement(s). Both put first: ${result.consensusTop.join(', ') || 'none'}.`,
    data: {
      jql,
      compared,
      rankings: result.rankings,
      agreement: result.agreement,
      disagreements: result.disagreements.map((d) => ({ ...d, url: byKey.get(d.id)?.url ?? '' })),
      consensusTop: result.consensusTop,
      excluded: result.excluded,
    },
    warnings: [...warnings, ...session.allWarnings()],
    meta: { tool: 'compare_initiatives', computedAt: clock().toISOString(), jiraCalls: session.calls },
  };
}

export interface CapacityScopeInput extends ScopeInput {
  /** Capacity of the shared pool, in the same unit as RICE effort (person-months). */
  capacity?: number | undefined;
  /** Percent added to every effort in a second "buffer" scenario, e.g. 30 for estimates 30% too low. */
  effortBuffer?: number | undefined;
}

/**
 * Fits the backlog, ranked by RICE or WSJF, into one shared capacity pool and shows what a
 * buffer on the estimates would push out. Effort comes from each issue's RICE effort.
 */
export async function simulateIssues(
  api: JiraApi,
  method: Method,
  input: CapacityScopeInput,
  clock: () => Date = () => new Date(),
) {
  const capacity = Number(input.capacity);
  if (!Number.isFinite(capacity) || capacity <= 0 || capacity > 10000) {
    throw new ToolFailure('VALIDATION_ERROR', 'capacity must be a number above 0, in person-months.', {
      hint: 'For example 6 for three people over two months.',
    });
  }
  const buffer = input.effortBuffer === undefined ? 0 : Number(input.effortBuffer);
  if (!Number.isFinite(buffer) || buffer < 0 || buffer > 200) {
    throw new ToolFailure('VALIDATION_ERROR', 'effortBuffer must be a percentage from 0 to 200.');
  }
  const session = new Session(MAX_CALLS);
  const { scored, unscored, jql, truncated } = await loadScored(api, input, session);
  const usable = scored.filter((s) => {
    const i = s.initiative;
    const ranked = method === 'RICE' ? i.reach !== undefined : i.businessValue !== undefined;
    return ranked && i.effort !== undefined;
  });
  const skipped = scored.filter((s) => !usable.includes(s)).map((s) => s.initiative.id);
  const warnings = scopeWarnings(unscored, truncated, method);
  if (skipped.length > 0) {
    warnings.push({
      code: 'NO_EFFORT',
      message: `${skipped.length} issue(s) lack ${method} inputs or a RICE effort, so they were left out of the plan.`,
      itemIds: skipped,
    });
  }
  const base = { forceInclude: [], forceExclude: [], capacityMultiplier: 1 };
  const scenarios = [
    { ...base, name: 'Plan', effortMultiplier: 1 },
    ...(buffer > 0 ? [{ ...base, name: `Effort +${buffer}%`, effortMultiplier: 1 + buffer / 100 }] : []),
  ];
  const coreWarnings: Warning[] = [];
  const result =
    usable.length === 0
      ? { scenarios: [], diffVsFirst: [] }
      : simulateCapacity({
          items: usable.map((s) => s.initiative),
          rankBy: method,
          capacity: [{ team: '*', amount: capacity }],
          scenarios,
          respectDependencies: false,
          warn: (w) => coreWarnings.push(w),
        });
  const titles = new Map(usable.map((s) => [s.initiative.id, { title: s.initiative.title, url: s.url }]));
  const withTitles = result.scenarios.map((s) => ({
    ...s,
    included: s.included.map((i) => ({ ...i, effort: round(i.effort, 2), ...titles.get(i.id) })),
    deferred: s.deferred.map((d) => ({ ...d, ...titles.get(d.id) })),
  }));
  const lines = withTitles.map(
    (s) =>
      `${s.name}: ${s.includedCount} fit (${s.included.map((i) => i.id).join(', ') || 'none'}), ` +
      `${s.deferredCount} deferred${s.deferred.length ? ` (${s.deferred.map((d) => d.id).join(', ')})` : ''}`,
  );
  return {
    summary:
      usable.length === 0
        ? `No issue in scope has ${method} inputs and a RICE effort, so there is nothing to plan.`
        : `Capacity ${capacity} person-month(s), ranked by ${method}. ${lines.join('. ')}.`,
    data: { method, jql, capacity, scenarios: withTitles, diffVsFirst: result.diffVsFirst },
    warnings: [...warnings, ...coreWarnings, ...session.allWarnings()],
    meta: { tool: 'simulate_capacity', computedAt: clock().toISOString(), jiraCalls: session.calls },
  };
}
