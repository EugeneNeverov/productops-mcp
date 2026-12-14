# ProductOps for Jira (Forge app)

Sprint health, blockers and cycle time inside Jira, computed by the tested
[`@productops-mcp/core`](../../packages/core) library. One set of Forge actions serves three surfaces:

- **Sprint Doctor**, a Rovo agent (`rovo:agent`), prompt in [`static/agent/prompt.md`](static/agent/prompt.md).
- **Atlassian MCP tools** (`rovo:mcp`), the same actions for Claude, Cursor and other MCP clients.
- Rovo Chat and Rovo Studio, through the same `action` modules.

Code computes every number; the model only explains it. Jira text (summaries, sprint goals) is
sanitized and flagged when it looks like instructions to a model.

## Actions

| Action key             | What it returns                                                         |
| ---------------------- | ----------------------------------------------------------------------- |
| `list-boards`          | Projects and boards the user can see, with board ids and types          |
| `assess-sprint-health` | Health score 0–100 and 7 checks with thresholds and evidence issues     |
| `find-blockers`        | Flagged, link-blocked, stale and Blocked-status issues with severity    |
| `analyze-cycle-time`   | p50/p85/p95 cycle time of the last closed sprints, per type or assignee |

Each takes `boardId` or `projectKey` (in Rovo Chat inside a project, the project key comes from the context).
Jira is read with `asUser()`, so results follow the caller's Jira permissions.

## Layout

```
manifest.yml           modules, scopes, runtime
src/index.ts           Forge function handlers (errors returned as data for the agent)
src/actions/sprint.ts  the four tools on top of @productops-mcp/core
src/jira/restSource.ts Jira REST → WorkItem mapping (status categories, sprint history, links)
src/jira/forgeApi.ts   requestJira calls, every path built with `route`
test/                  fake Jira site with REST response shapes; 16 tests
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

1. Rovo Chat → Sprint Doctor → "How is the current sprint going?"
2. MCP: an admin enables the app's tools for external clients in Atlassian Administration →
   Connected apps; then add `https://mcp.atlassian.com/forge/<appId>` (the UUID part of `app.id`)
   to an MCP client and complete the OAuth consent.

Demo data: `node ../../scripts/seed-jira-demo.mjs --project <KEY>` (dry run by default, `--apply` writes).

## Known limits

- Issues removed from a sprint are not visible to Jira search, so scope change counts added work only
  (the result carries a `REMOVED_ITEMS_UNKNOWN` warning).
- `app.rovo` metadata becomes mandatory for `rovo:mcp` apps on 5 January 2027, but the current manifest
  schema (Forge CLI 16.1.0) rejects it. The block is ready, commented out in `manifest.yml`.
- Budget: at most 300 Jira calls per action.
