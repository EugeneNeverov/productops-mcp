# Testing ProductOps for Jira

About 10 minutes on a Jira Cloud site with Rovo (an Atlassian demo site works). The app reads Jira as
you, so it only sees what your account can see.

## 1. Install

Open the install link from the submission page and pick your site. The app asks for these scopes:
read issues, users, projects, boards and sprints, and `write:jira-work`, which is used only to save RICE/WSJF inputs
on an issue when you press Save in the panel or ask the agent to score an issue.

## 2. Get data

The app needs a Scrum board with an active sprint. Either use an existing project, or seed a demo
sprint from the repository (it writes to Jira, so use a test site):

```bash
export JIRA_SITE=https://<your-site>.atlassian.net JIRA_EMAIL=<you> JIRA_API_TOKEN=<token>
node scripts/seed-jira-demo.mjs --project <KEY>           # dry run, shows what it would create
node scripts/seed-jira-demo.mjs --project <KEY> --apply   # 22 issues, one active sprint
```

## 3. Sprint health in Rovo Chat

1. Open Rovo Chat → Agents → **Sprint Doctor**.
2. Ask: _"How is the current sprint in project <KEY> going?"_
3. Expected: a health score from 0 to 100, the checks that failed (scope change, carry-over, blockers,
   unestimated work and others), and links to the issues behind each check. Ask _"Show me the
   blockers"_ or _"How has our cycle time changed?"_ for the other tools.

Every number comes from code. Ask the same question twice and the numbers are the same.

## 4. Score and rank the backlog

1. Open three or four backlog issues. In the **ProductOps scores** panel enter RICE inputs (reach,
   impact, confidence, effort in person-months) and WSJF inputs, then press **Save**. The scores appear
   at once.
2. In the issue search (List view), run
   `project = <KEY> AND productopsRice > 0 ORDER BY productopsRice DESC`. Jira sorts by the stored score.
3. Ask Sprint Doctor: _"Which backlog items in <KEY> have the highest RICE score?"_, then _"Do RICE and
   WSJF agree?"_ and _"What fits in 4 person-months if our estimates are 30% too low?"_

## 5. Sprint health page

Open the project → sidebar → **Sprint health**. The same checks as the agent, as a table, with the
blockers below.

## 6. Optional: the same tools from Claude or Cursor (Atlassian MCP)

1. A site admin opens Atlassian Administration → Apps → Connected apps → ProductOps for Jira and
   allows its tools for external clients.
2. In the MCP client, add `https://mcp.atlassian.com/forge/<appId>` (the app id is on the submission
   page) and complete the OAuth consent.
3. Ask the client the questions from step 3. The answers match Rovo Chat, because both call the same
   Forge actions.

## What to expect when data is missing

- No active sprint: the agent says so, names the board it checked and offers the last closed sprint.
- Unscored issues: rankings list how many were left out and why.
- Text in issues that tries to instruct a model is flagged and never followed.
