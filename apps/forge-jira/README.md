# ProductOps for Jira (Forge app)

Sprint health, blockers, cycle time and backlog prioritization (RICE, WSJF) inside Jira, computed by
the tested [`@productops-mcp/core`](../../packages/core) library. One set of Forge actions serves these surfaces:

- **Sprint Doctor**, a Rovo agent (`rovo:agent`), prompt in [`static/agent/prompt.md`](static/agent/prompt.md).
- **Atlassian MCP tools** (`rovo:mcp`), the same actions for Claude, Cursor and other MCP clients.
- Rovo Chat and Rovo Studio, through the same `action` modules.
- **ProductOps scores**, an issue panel (UI Kit) to enter RICE and WSJF inputs and see the scores.
- **Sprint health**, a project page (UI Kit) with the health checks and the blockers table.

Code computes every number; the model only explains it. Jira text (summaries, sprint goals) is
sanitized and flagged when it looks like instructions to a model.

## Actions

| Action key             | What it returns                                                         |
| ---------------------- | ----------------------------------------------------------------------- |
| `list-boards`          | Projects and boards the user can see, with board ids and types          |
| `assess-sprint-health` | Health score 0–100 and 7 checks with thresholds and evidence issues     |
| `find-blockers`        | Flagged, link-blocked, stale and Blocked-status issues with severity    |
| `analyze-cycle-time`   | p50/p85/p95 cycle time of the last closed sprints, per type or assignee |
| `calculate-rice`       | Backlog ranked by RICE from the inputs stored on each issue             |
| `calculate-wsjf`       | Backlog ranked by WSJF (modified Fibonacci scale)                       |
| `compare-initiatives`  | RICE vs WSJF: Kendall tau, top-N overlap, strongest disagreements       |
| `simulate-capacity`    | What fits into the team's capacity, with an optional estimate buffer    |
| `score-issue`          | Saves one issue's RICE and/or WSJF inputs (the only action that writes) |

The sprint actions take `boardId` or `projectKey`; the ranking actions take `projectKey` or `jql`
(in Rovo Chat inside a project, the project key comes from the context). Jira is called with
`asUser()`, so results and writes follow the caller's Jira permissions (`score-issue` needs Edit issues).

### Where scores live

Inputs and scores are stored in the issue property `productops-scores`, written as the user. Anyone
who can edit an issue can edit its properties, so the app re-validates stored inputs and recomputes
every score when reading; it never trusts a stored score. The `jira:entityProperty` module indexes the
scores for JQL, so a filter or board can sort by them:

```
productopsRice > 0 ORDER BY productopsRice DESC
productopsWsjf > 0 ORDER BY productopsWsjf DESC
```

## Layout

```
manifest.yml           modules, scopes, runtime
src/index.ts           Forge function handlers (errors returned as data for the agent)
src/actions/sprint.ts  the four sprint tools on top of @productops-mcp/core
src/actions/prioritize.ts RICE, WSJF, comparison, capacity and score storage
src/resolvers/         backend for the UI Kit panel and page (issue and project come from the Forge context)
src/frontend/          UI Kit components (panel.tsx, report.tsx) and their pure, tested model
src/jira/restSource.ts Jira REST → WorkItem mapping (status categories, sprint history, links;
                       field lookup by untranslated name, so localized sites work)
src/jira/forgeApi.ts   requestJira calls, every path built with `route`
test/                  fake Jira site with REST response shapes; 42 tests
```

## Develop

```bash
cd apps/forge-jira
npm install
npm test            # vitest, no Jira needed
npm run typecheck
```

## Deploy

Needs Forge CLI 13.3 or later and an Atlassian account.

```bash
npm install -g @forge/cli@latest
forge login                      # Atlassian API token
cd apps/forge-jira
npm install
forge register                   # writes your own app.id into manifest.yml
forge lint
forge deploy                     # development environment
forge install --product jira --site <your-site>.atlassian.net
```

Rovo agents need a site with Rovo. Free developer sites often lack Rovo Chat; use a Forge demo site.

### Try it

The full walkthrough for judges is in [TESTING.md](TESTING.md).

1. Rovo Chat → Sprint Doctor → "How is the current sprint going?"
1. Open an issue → ProductOps scores panel → enter RICE inputs → Save. Then ask Sprint Doctor
   "Which backlog items have the highest RICE score?"
1. Project sidebar → Sprint health.
1. MCP: an admin enables the app's tools for external clients in Atlassian Administration →
   Connected apps; then add `https://mcp.atlassian.com/forge/<appId>` (the UUID part of `app.id`)
   to an MCP client and complete the OAuth consent.

Demo data: `node ../../scripts/seed-jira-demo.mjs --project <KEY>` (dry run by default, `--apply` writes).

## Known limits

- Issues removed from a sprint are not visible to Jira search, so scope change counts added work only
  (the result carries a `REMOVED_ITEMS_UNKNOWN` warning).
- `app.rovo` metadata becomes mandatory for `rovo:mcp` apps on 5 January 2027, but the current manifest
  schema (Forge CLI 16.1.0) rejects it. The block is ready, commented out in `manifest.yml`.
- Budget: at most 300 Jira calls per sprint action, 20 per ranking action (up to 200 issues).
- The panel and page are written against UI Kit 12 and checked by typecheck and the manifest linter,
  but have not been rendered in Jira yet. Sorting JQL by the indexed aliases is likewise unverified on
  a live site.
