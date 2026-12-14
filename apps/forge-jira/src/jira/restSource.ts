import {
  ToolFailure,
  type Project,
  type Sprint,
  type SprintChange,
  type StatusCategory,
  type Transition,
  type WorkItem,
  type WorkLink,
} from '@productops-mcp/core';
import type { JiraApi, Json } from './api';
import type { Session } from './session';

/**
 * Reads Jira through its REST API (Forge `requestJira`) and maps it to the tracker-neutral
 * WorkItem model of @productops-mcp/core. This is the only file that knows Jira REST shapes.
 * The mapping follows the Atlassian MCP adapter of @productops-mcp/jira, minus its MCP envelope.
 */

const PAGE = 50;
const CHANGELOG_PAGE = 100;
const CONCURRENCY = 6;
const SPRINT_FIELD_TYPE = 'com.pyxis.greenhopper.jira:gh-sprint';
const STORY_POINT_NAMES = ['story point estimate', 'story points'];
const BASE_FIELDS = [
  'summary',
  'status',
  'issuetype',
  'assignee',
  'created',
  'resolutiondate',
  'issuelinks',
  'parent',
];

export interface SourceOptions {
  /** Custom field id holding story points; found by name when unset. */
  storyPointsField?: string;
  people?: 'displayName' | 'none';
}

interface FieldIds {
  sprint: string | undefined;
  points: string[];
  flagged: string | undefined;
}

export class RestJiraSource {
  private siteUrl: string | undefined;
  private fieldIds: FieldIds | undefined;
  private statusCategories: Map<string, StatusCategory> | undefined;
  private boardProjects = new Map<number, string>();

  constructor(
    private readonly api: JiraApi,
    private readonly options: SourceOptions = {},
    private readonly clock: () => Date = () => new Date(),
  ) {}

  now(): Date {
    return this.clock();
  }

  async site(session: Session): Promise<string> {
    if (this.siteUrl) return this.siteUrl;
    session.reserve(1, 'site info');
    session.spend(1);
    const info: Json = await this.api.serverInfo();
    this.siteUrl = String(info?.baseUrl ?? '').replace(/\/+$/, '');
    if (!this.siteUrl) throw new ToolFailure('UPSTREAM_ERROR', 'Jira did not return the site URL.');
    return this.siteUrl;
  }

  /** Projects the user can browse, each with its boards. */
  async projects(session: Session, onlyKey?: string): Promise<Project[]> {
    const site = await this.site(session);
    const projects = onlyKey
      ? [{ key: onlyKey, name: onlyKey }]
      : await this.paged(session, 'projects', (s) => this.api.projectsPage(s, PAGE));
    const out: Project[] = [];
    for (const p of projects) {
      const key = String(p.key);
      const boards = await this.paged(session, `boards of ${key}`, (s) => this.api.boardsPage(key, s, PAGE));
      for (const b of boards) this.boardProjects.set(Number(b.id), key);
      out.push({
        key,
        name: String(p.name ?? key),
        url: `${site}/browse/${key}`,
        boards: boards.map((b) => ({
          id: Number(b.id),
          name: String(b.name ?? b.id),
          type: boardType(b.type),
        })),
      });
    }
    return out;
  }

  /** The project key a board belongs to. */
  async boardProject(boardId: number, session: Session): Promise<string> {
    const known = this.boardProjects.get(boardId);
    if (known) return known;
    session.reserve(1, `board ${boardId}`);
    session.spend(1);
    const board: Json = await this.api.board(boardId);
    const key = board?.location?.projectKey;
    if (!key) throw new ToolFailure('NOT_FOUND', `Board ${boardId} has no project.`);
    this.boardProjects.set(boardId, String(key));
    return String(key);
  }

  /** All sprints of a board, oldest first. */
  async sprints(boardId: number, session: Session): Promise<Sprint[]> {
    const raw = await this.paged(session, `sprints of board ${boardId}`, (s) =>
      this.api.sprintsPage(boardId, s, PAGE),
    );
    return raw
      .map((s): Sprint => ({
        id: Number(s.id),
        name: String(s.name ?? `Sprint ${s.id}`),
        state: s.state === 'active' || s.state === 'closed' ? s.state : 'future',
        startDate: isoOrNull(s.startDate),
        endDate: isoOrNull(s.endDate),
        completeDate: isoOrNull(s.completeDate),
        goal: s.goal ? session.text(String(s.goal), `sprint:${s.id}`) : null,
      }))
      .sort((a, b) => (a.startDate ?? '9999').localeCompare(b.startDate ?? '9999') || a.id - b.id);
  }

  /** Items currently in the sprint, with history. Items removed from it are not listed (see warning). */
  async sprintItems(boardId: number, sprintId: number, session: Session): Promise<WorkItem[]> {
    const issues = await this.search(
      `sprint = ${Number(sprintId)} ORDER BY key`,
      session,
      `sprint ${sprintId}`,
    );
    session.warnOnce(
      'REMOVED_ITEMS_UNKNOWN',
      'Jira search cannot list issues removed from a sprint; scope change counts added work only.',
    );
    return this.toWorkItems(issues, session, sprintId);
  }

  /** Items of the board's project whose last move to done falls in [from, to). */
  async completedItems(boardId: number, from: Date, to: Date, session: Session): Promise<WorkItem[]> {
    const project = await this.boardProject(boardId, session);
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const jql = `project = ${jqlString(project)} AND statusCategory = Done AND updated >= "${day(from)}" ORDER BY key`;
    const items = await this.toWorkItems(
      await this.search(jql, session, `completed items of ${project}`),
      session,
    );
    return items.filter((i) => {
      const done = [...i.transitions].reverse().find((t) => t.toCategory === 'done');
      const at = done ? new Date(done.at).getTime() : NaN;
      return at >= from.getTime() && at < to.getTime();
    });
  }

  // ---------- reading ----------

  private async fields(session: Session): Promise<FieldIds> {
    if (this.fieldIds) return this.fieldIds;
    session.reserve(1, 'field list');
    session.spend(1);
    const raw: Json = await this.api.fields();
    const all: Json[] = Array.isArray(raw) ? raw : [];
    // Sites in other languages translate field names ("Спринт", "Помечено"); custom fields keep the
    // English name in untranslatedName, so match either.
    const norm = (v: unknown) =>
      String(v ?? '')
        .trim()
        .toLowerCase();
    const byName = (names: string[]) =>
      all
        .filter((f) => names.includes(norm(f?.untranslatedName)) || names.includes(norm(f?.name)))
        .map((f) => String(f.id));
    this.fieldIds = {
      sprint: all.find((f) => f?.schema?.custom === SPRINT_FIELD_TYPE)?.id,
      points: this.options.storyPointsField ? [this.options.storyPointsField] : byName(STORY_POINT_NAMES),
      flagged: byName(['flagged'])[0],
    };
    return this.fieldIds;
  }

  private async categories(session: Session): Promise<Map<string, StatusCategory>> {
    if (this.statusCategories) return this.statusCategories;
    session.reserve(1, 'status list');
    session.spend(1);
    const raw: Json = await this.api.statuses();
    const map = new Map<string, StatusCategory>();
    for (const s of Array.isArray(raw) ? raw : []) {
      const cat = categoryOf(s?.statusCategory);
      if (!cat) continue;
      if (s.id !== undefined && s.id !== null) map.set(String(s.id), cat);
      if (s.name) map.set(nameKey(s.name), cat);
    }
    this.statusCategories = map;
    return map;
  }

  /** Pages through `startAt/maxResults/isLast/total` results, one budgeted call per page. */
  private async paged(
    session: Session,
    what: string,
    fetch: (startAt: number) => Promise<Json>,
  ): Promise<Json[]> {
    const out: Json[] = [];
    for (let startAt = 0, guard = 0; guard < 100; guard++) {
      session.reserve(1, what);
      session.spend(1);
      const page: Json = await fetch(startAt);
      const values: Json[] = Array.isArray(page?.values) ? page.values : [];
      out.push(...values);
      const total = Number(page?.total);
      if (page?.isLast === true || values.length === 0 || (Number.isFinite(total) && out.length >= total))
        break;
      if (page?.isLast !== false && !Number.isFinite(total)) break;
      startAt += values.length;
    }
    return out;
  }

  private async search(jql: string, session: Session, what: string): Promise<Json[]> {
    const ids = await this.fields(session);
    await this.categories(session);
    const fields = [...BASE_FIELDS, ...ids.points];
    if (ids.sprint) fields.push(ids.sprint);
    if (ids.flagged) fields.push(ids.flagged);
    const issues: Json[] = [];
    let nextPageToken: string | undefined;
    for (let guard = 0; guard < 40; guard++) {
      session.reserve(1, what);
      session.spend(1);
      const page: Json = await this.api.search({
        jql,
        fields,
        expand: 'changelog',
        maxResults: PAGE,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      const batch: Json[] = Array.isArray(page?.issues) ? page.issues : [];
      issues.push(...batch);
      nextPageToken = page?.nextPageToken ?? undefined;
      if (page?.isLast === true || !nextPageToken || batch.length === 0) break;
    }
    return issues;
  }

  /** Search returns a capped changelog; fetch the full one only for issues where it was cut. */
  private async fullHistories(issues: Json[], session: Session): Promise<Json[][]> {
    const histories: Json[][] = issues.map((i) =>
      Array.isArray(i?.changelog?.histories) ? i.changelog.histories : [],
    );
    const cut = issues
      .map((i, idx) => ({ idx, total: Number(i?.changelog?.total) }))
      .filter(({ idx, total }) => Number.isFinite(total) && total > (histories[idx]?.length ?? 0));
    if (cut.length === 0) return histories;
    session.reserve(cut.length, 'issue changelogs');
    let next = 0;
    const worker = async () => {
      while (next < cut.length) {
        const { idx } = cut[next++]!;
        histories[idx] = await this.paged(session, 'issue changelog', (s) =>
          this.api.changelogPage(String(issues[idx].key), s, CHANGELOG_PAGE),
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, cut.length) }, worker));
    return histories;
  }

  private async toWorkItems(issues: Json[], session: Session, sprintId?: number): Promise<WorkItem[]> {
    const site = await this.site(session);
    const ids = await this.fields(session);
    const cats = await this.categories(session);
    const histories = await this.fullHistories(issues, session);
    return issues.map((issue, i) =>
      toWorkItem(issue, histories[i] ?? [], {
        site,
        ids,
        cats,
        session,
        sprintId,
        people: this.options.people,
      }),
    );
  }
}

// ---------- pure mapping (exported for tests) ----------

interface MapContext {
  site: string;
  ids: FieldIds;
  cats: Map<string, StatusCategory>;
  session: Session;
  sprintId?: number | undefined;
  people?: 'displayName' | 'none' | undefined;
}

export function toWorkItem(issue: Json, histories: Json[], ctx: MapContext): WorkItem {
  const f: Json = issue?.fields ?? {};
  const key = String(issue?.key);
  const status: Json = f.status ?? {};
  const known =
    categoryOf(status.statusCategory) ??
    ctx.cats.get(String(status.id)) ??
    ctx.cats.get(nameKey(status.name));
  const statusCategory = known ?? guessCategory(status.name);
  if (!known)
    ctx.session.warnOnce(
      'UNKNOWN_STATUS_CATEGORY',
      'Status category of some issues was guessed from the status name.',
      key,
    );

  const transitions: Transition[] = [];
  const sprintHistory: SprintChange[] = [];
  const seen = new Set<string>();
  const sorted = [...histories].sort((a, b) => String(a?.created).localeCompare(String(b?.created)));
  for (const entry of sorted) {
    const at = isoOrNull(entry?.created);
    if (!at) continue;
    if (entry.id !== undefined) {
      if (seen.has(String(entry.id))) continue;
      seen.add(String(entry.id));
    }
    for (const item of entry.items ?? []) {
      const fieldId = String(item?.fieldId ?? '');
      const field = String(item?.field ?? '').toLowerCase();
      if (field === 'status' || fieldId === 'status') {
        const toId = item.to === null || item.to === undefined ? '' : String(item.to);
        const toName = String(item.toString ?? toId);
        transitions.push({
          at,
          from: String(item.fromString ?? item.from ?? ''),
          to: toName,
          toCategory: ctx.cats.get(toId) ?? ctx.cats.get(nameKey(toName)) ?? guessCategory(toName),
        });
      } else if ((ctx.ids.sprint && fieldId === ctx.ids.sprint) || field === 'sprint') {
        const from = idList(item.from);
        const to = idList(item.to);
        const added = to.filter((s) => !from.includes(s));
        const removed = from.filter((s) => !to.includes(s));
        if (added.length || removed.length) sprintHistory.push({ at, added, removed });
      }
    }
  }

  // An issue created straight into a sprint has no Sprint changelog entry: add it at creation.
  const createdAt = isoOrNull(f.created) ?? new Date(0).toISOString();
  const current = ctx.ids.sprint && Array.isArray(f[ctx.ids.sprint]) ? f[ctx.ids.sprint] : [];
  for (const s of current) {
    const sid = String(s?.id);
    if (!sprintHistory.some((c) => c.added.includes(sid)))
      sprintHistory.unshift({ at: createdAt, added: [sid], removed: [] });
  }
  if (ctx.sprintId !== undefined && !sprintHistory.some((c) => c.added.includes(String(ctx.sprintId)))) {
    sprintHistory.unshift({ at: createdAt, added: [String(ctx.sprintId)], removed: [] });
  }

  const points = ctx.ids.points.map((id) => f[id]).find((v) => typeof v === 'number');
  const flaggedValue = ctx.ids.flagged ? f[ctx.ids.flagged] : undefined;
  const lastDone =
    statusCategory === 'done' ? [...transitions].reverse().find((t) => t.toCategory === 'done') : undefined;

  return {
    id: String(issue?.id ?? key),
    key,
    url: `${ctx.site}/browse/${key}`,
    type: String(f.issuetype?.name ?? 'Issue'),
    summary: ctx.session.text(String(f.summary ?? ''), key),
    status: String(status.name ?? 'Unknown'),
    statusCategory,
    assignee: ctx.people === 'none' ? null : (f.assignee?.displayName ?? null),
    estimate: typeof points === 'number' ? { value: points, unit: 'story_points' } : null,
    createdAt,
    resolvedAt: isoOrNull(f.resolutiondate) ?? lastDone?.at ?? null,
    transitions,
    sprintHistory,
    links: links(f.issuelinks),
    flagged: Array.isArray(flaggedValue) ? flaggedValue.length > 0 : Boolean(flaggedValue),
    parentKey: f.parent?.key ? String(f.parent.key) : null,
  };
}

export function categoryOf(cat: Json): StatusCategory | undefined {
  const key = String(cat?.key ?? '').toLowerCase();
  if (key === 'done') return 'done';
  if (key === 'indeterminate') return 'in_progress';
  if (key === 'new') return 'todo';
  return undefined;
}

/** Last resort for statuses never seen with a category (English and Russian defaults). */
export function guessCategory(name: unknown): StatusCategory {
  const n = String(name ?? '').toLowerCase();
  if (/done|closed|resolved|complete|готово|выполнено|закрыт|решен/.test(n)) return 'done';
  if (/to ?do|open|backlog|new|selected|к выполнению|открыт|бэклог|нов/.test(n)) return 'todo';
  return 'in_progress';
}

/** Changelog Sprint values are comma-separated sprint ids ("12, 13"). */
export function idList(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
}

export function links(raw: Json): WorkLink[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((l): WorkLink[] => {
    const isBlocks =
      /^blocks$/i.test(String(l?.type?.name ?? '')) || /block/i.test(String(l?.type?.outward ?? ''));
    const target = l?.inwardIssue ?? l?.outwardIssue;
    if (!target?.key) return [];
    const cat = categoryOf(target.fields?.status?.statusCategory);
    const type: WorkLink['type'] = isBlocks
      ? l.inwardIssue
        ? 'is_blocked_by'
        : 'blocks'
      : /relat/i.test(String(l?.type?.name ?? ''))
        ? 'relates'
        : 'other';
    return [{ type, key: String(target.key), targetDone: cat ? cat === 'done' : null }];
  });
}

function nameKey(name: unknown): string {
  return `name:${String(name ?? '')
    .trim()
    .toLowerCase()}`;
}

function boardType(t: unknown): Project['boards'][number]['type'] {
  return t === 'scrum' || t === 'kanban' || t === 'simple' ? t : 'other';
}

function isoOrNull(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function jqlString(s: string): string {
  return `"${s.replace(/["\\]/g, '\\$&')}"`;
}
