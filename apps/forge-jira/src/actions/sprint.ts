import {
  assessSprintHealth,
  categoryAt,
  cycleStats,
  cycleTimes,
  findBlockers,
  HealthThresholds,
  MIN_SAMPLE,
  quantile,
  round,
  sprintScope,
  timeInStatus,
  ToolFailure,
  type Sprint,
  type SprintData,
  type Warning,
  type WorkItem,
} from '@productops-mcp/core';
import type { RestJiraSource } from '../jira/restSource';
import { Session } from '../jira/session';

/**
 * The sprint tools, computed by @productops-mcp/core. Each returns a short `summary` for the
 * model to quote and `data` with every number and the issues behind it. Code computes the numbers;
 * the Rovo agent or MCP client only explains them.
 */

export const MAX_CALLS = 300;
export const BLOCKED_STATUSES = ['Blocked', 'Заблокировано', 'Blocked by'];
const THRESHOLDS = HealthThresholds.parse({});

export type SprintSelector = 'active' | 'last_closed' | { id: number };

export interface BoardInput {
  boardId?: number | undefined;
  projectKey?: string | undefined;
}

export interface ToolResult<T> {
  summary: string;
  data: T;
  warnings: Warning[];
  meta: { tool: string; computedAt: string; jiraCalls: number };
}

const evidence = (items: readonly WorkItem[]) => items.slice(0, 10).map((i) => ({ key: i.key, url: i.url }));

export function parseSprint(raw: unknown): SprintSelector {
  if (raw === undefined || raw === null || raw === '') return 'active';
  const s = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (s === 'active' || s === 'current') return 'active';
  if (s === 'last_closed' || s === 'last' || s === 'previous') return 'last_closed';
  if (/^\d+$/.test(s)) return { id: Number(s) };
  throw new ToolFailure(
    'VALIDATION_ERROR',
    `sprint must be "active", "last_closed" or a sprint id, not "${raw}".`,
  );
}

/** Picks the sprint for a selector. Sprints are oldest first. */
export function resolveSprint(sprints: readonly Sprint[], selector: SprintSelector, boardId: number): Sprint {
  let found: Sprint | undefined;
  if (selector === 'active') found = sprints.filter((s) => s.state === 'active').at(-1);
  else if (selector === 'last_closed') {
    found = sprints
      .filter((s) => s.state === 'closed')
      .sort((a, b) => (a.completeDate ?? a.endDate ?? '').localeCompare(b.completeDate ?? b.endDate ?? ''))
      .at(-1);
  } else found = sprints.find((s) => s.id === selector.id);
  if (!found) {
    const what =
      typeof selector === 'string' ? `${selector.replace('_', ' ')} sprint` : `sprint ${selector.id}`;
    throw new ToolFailure('NOT_FOUND', `No ${what} on board ${boardId}.`, {
      hint:
        selector === 'active'
          ? 'Ask about the last closed sprint for a retrospective.'
          : 'Check the board id with List boards.',
    });
  }
  return found;
}

/** The newest `count` closed sprints that started before `before` (all when omitted), newest first. */
export function lastClosed(sprints: readonly Sprint[], count: number, before?: Sprint): Sprint[] {
  const start = before?.startDate ?? '9999';
  return sprints
    .filter((s) => s.state === 'closed' && s.id !== before?.id && (s.startDate ?? '') < start)
    .sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? ''))
    .slice(0, count);
}

/** A board id from the input, or the first Scrum board of the given project. */
export async function resolveBoard(
  source: RestJiraSource,
  input: BoardInput,
  session: Session,
): Promise<number> {
  if (input.boardId !== undefined && Number.isInteger(input.boardId)) return input.boardId;
  if (input.projectKey) {
    const [project] = await source.projects(session, input.projectKey.toUpperCase());
    const boards = project?.boards ?? [];
    const board = boards.find((b) => b.type === 'scrum') ?? boards[0];
    if (!board) throw new ToolFailure('NOT_FOUND', `Project ${input.projectKey} has no board.`);
    if (boards.length > 1) {
      session.warnOnce(
        'BOARD_GUESSED',
        `Project ${input.projectKey} has ${boards.length} boards; used "${board.name}" (id ${board.id}).`,
      );
    }
    return board.id;
  }
  throw new ToolFailure('VALIDATION_ERROR', 'Give a board id or a project key.', {
    hint: 'List boards shows the boards you can see.',
  });
}

function finish<T>(
  tool: string,
  session: Session,
  summary: string,
  data: T,
  extra: Warning[] = [],
): ToolResult<T> {
  return {
    summary,
    data,
    warnings: [...session.allWarnings(), ...extra],
    meta: { tool, computedAt: new Date().toISOString(), jiraCalls: session.calls },
  };
}

// ---------- list_boards ----------

export async function listBoards(source: RestJiraSource, input: { projectKey?: string | undefined }) {
  const session = new Session(MAX_CALLS);
  const projects = await source.projects(session, input.projectKey?.toUpperCase());
  const lines = projects.flatMap((p) =>
    p.boards.map((b) => `${p.key}: board ${b.id} "${b.name}" (${b.type})`),
  );
  return finish('list_boards', session, lines.length ? lines.join('\n') : 'No boards found.', { projects });
}

// ---------- assess_sprint_health ----------

export async function sprintHealth(
  source: RestJiraSource,
  input: BoardInput & { sprint?: unknown; baselineSprints?: number | undefined },
) {
  const session = new Session(MAX_CALLS);
  const boardId = await resolveBoard(source, input, session);
  const baselineCount = clampInt(input.baselineSprints, 1, 6, 3);
  const sprints = await source.sprints(boardId, session);
  const sprint = resolveSprint(sprints, parseSprint(input.sprint), boardId);
  const current: SprintData = { sprint, items: await source.sprintItems(boardId, sprint.id, session) };
  const baseline: SprintData[] = [];
  for (const s of lastClosed(sprints, baselineCount, sprint)) {
    baseline.push({ sprint: s, items: await source.sprintItems(boardId, s.id, session) });
  }
  const health = assessSprintHealth({
    current,
    baseline,
    now: source.now(),
    thresholds: THRESHOLDS,
    staleDays: 3,
    blockedStatuses: BLOCKED_STATUSES,
  });
  const checks = health.checks.map((c) => ({ ...c, evidence: evidence(c.evidence) }));
  const flagged = checks.filter((c) => c.status !== 'ok');
  const summary =
    `${sprint.name} (board ${boardId}): health ${health.healthScore}/100, ${health.elapsedPct}% of time elapsed, ` +
    `${health.metrics.completionPct}% completed.\n` +
    (flagged.length
      ? flagged
          .map(
            (c) =>
              `${c.status.toUpperCase()} ${c.id} = ${c.value} (warn ${c.threshold.warn}, risk ${c.threshold.risk}); issues: ${c.evidence.map((e) => e.key).join(', ') || 'none'}`,
          )
          .join('\n')
      : 'All checks ok.');
  return finish(
    'assess_sprint_health',
    session,
    summary,
    {
      boardId,
      sprint: {
        id: sprint.id,
        name: sprint.name,
        state: sprint.state,
        startDate: sprint.startDate,
        endDate: sprint.endDate,
        goal: sprint.goal,
      },
      elapsedPct: health.elapsedPct,
      metrics: health.metrics,
      checks,
      healthScore: health.healthScore,
      scoring: 'healthScore = 100 − 7 per warn − 15 per risk',
    },
    health.warnings,
  );
}

// ---------- find_blockers ----------

export async function blockers(
  source: RestJiraSource,
  input: BoardInput & { sprint?: unknown; staleDays?: number | undefined; limit?: number | undefined },
) {
  const session = new Session(MAX_CALLS);
  const boardId = await resolveBoard(source, input, session);
  const sprints = await source.sprints(boardId, session);
  const sprint = resolveSprint(sprints, parseSprint(input.sprint), boardId);
  const items = await source.sprintItems(boardId, sprint.id, session);
  const site = await source.site(session);
  const scope = sprintScope(items, sprint, source.now());
  const found = findBlockers(scope.members, {
    now: new Date(scope.evaluatedAt),
    staleDays: clampInt(input.staleDays, 1, 30, 3),
    blockedStatuses: BLOCKED_STATUSES,
  });
  const limit = clampInt(input.limit, 1, 50, 20);
  const shown = found.slice(0, limit).map((b) => ({
    key: b.item.key,
    url: b.item.url,
    summary: b.item.summary,
    status: b.item.status,
    signals: b.signals,
    blockedBy: b.blockedBy.map((l) => ({ ...l, url: `${site}/browse/${l.key}` })),
    daysInCurrentStatus: b.daysInCurrentStatus,
    severity: b.severity,
  }));
  const lines = shown.map((b) => `${b.severity.toUpperCase()} ${b.key}: ${b.signals.join(', ')}`);
  return finish(
    'find_blockers',
    session,
    `${found.length} possible blocker(s) in ${sprint.name}\n${lines.join('\n')}`.trim(),
    {
      boardId,
      sprint: { id: sprint.id, name: sprint.name },
      blockers: shown,
      truncated: found.length > shown.length,
    },
  );
}

// ---------- analyze_cycle_time ----------

export async function cycleTime(
  source: RestJiraSource,
  input: BoardInput & { lastSprints?: number | undefined; groupBy?: string | undefined },
) {
  const session = new Session(MAX_CALLS);
  const boardId = await resolveBoard(source, input, session);
  const now = source.now();
  const sprints = await source.sprints(boardId, session);
  const picked = lastClosed(sprints, clampInt(input.lastSprints, 1, 12, 3));
  const extra: Warning[] = [];
  if (picked.length === 0) {
    extra.push({
      code: 'NO_CLOSED_SPRINTS',
      message: `Board ${boardId} has no closed sprint yet, so there is no completed work to measure.`,
    });
  }
  const byKey = new Map<string, WorkItem>();
  for (const s of picked) {
    const scope = sprintScope(await source.sprintItems(boardId, s.id, session), s, now);
    for (const i of scope.members) if (categoryAt(i, scope.evaluatedAt) === 'done') byKey.set(i.key, i);
  }
  const { records, population } = cycleTimes([...byKey.values()]);
  const days = records.map((r) => r.days);
  const percentiles = [50, 85, 95];
  const overall = cycleStats(days, percentiles);
  if (records.length < MIN_SAMPLE) {
    extra.push({
      code: 'SMALL_SAMPLE',
      message: `Only ${records.length} completed item(s); percentiles are not computed.`,
    });
  }
  const groupBy = input.groupBy === 'assignee' || input.groupBy === 'none' ? input.groupBy : 'type';
  const groupKey = (i: WorkItem) =>
    groupBy === 'type' ? i.type : groupBy === 'assignee' ? (i.assignee ?? 'unassigned') : 'all';
  const groups =
    groupBy === 'none'
      ? []
      : [...new Set(records.map((r) => groupKey(r.item)))].sort().map((key) => ({
          key,
          stats: cycleStats(
            records.filter((r) => groupKey(r.item) === key).map((r) => r.days),
            percentiles,
          ),
        }));
  const p95 = records.length >= MIN_SAMPLE ? quantile(days, 0.95) : Infinity;
  const outliers = records
    .filter((r) => r.days > p95)
    .sort((a, b) => b.days - a.days)
    .slice(0, 10)
    .map((r) => ({ key: r.item.key, url: r.item.url, days: round(r.days, 2) }));
  const tis = timeInStatus(records);
  const pText = Object.entries(overall.p)
    .map(([k, v]) => `${k} ${v ?? 'n/a'}`)
    .join(', ');
  return finish(
    'analyze_cycle_time',
    session,
    `Cycle time of ${population.completed} completed item(s) over ${picked.length} sprint(s), working days: ${pText}. ` +
      `${population.excludedNoStart} never started, ${population.reopened} reopened.` +
      (tis[0] ? ` Most time in "${tis[0].status}" (${tis[0].sharePct}%).` : ''),
    { boardId, sprints: picked.map((s) => s.id), population, overall, groups, timeInStatus: tis, outliers },
    extra,
  );
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
