# PMIS data agent

Keeps PMIS up to date from the workbooks Finance & Operations already maintains,
so nobody re-types them. It runs on the computer that has the files (for example
a OneDrive folder), not on the web server.

```
OneDrive workbooks ──read only──▶ agent/sync.mjs ──one workbook, PMIS template layout──▶ POST /api/agent/sync ──▶ the normal importer
```

* The agent **never writes to the source files**.
* What it sends goes through the **same importer** as an upload under Data Entry:
  every row is validated, a file with an error saves nothing, and every change is in the audit trail.
* It acts as its own Finance & Operations account (`data-agent@pmis.internal`), which has no password and cannot sign in.
* Blank cells are left alone, so forecasts, milestones and risks entered by Project Leads are not overwritten.
* Anything it cannot decide (a project label it does not know, a missing budget, a new folder) is **reported, not guessed**.
  It appears under **Administration → Data Agent**.

## What it reads

| `kind` | Layout it expects | Becomes |
|---|---|---|
| `fund-report` | A lab "Project Fund Report" sheet with the sections *1. Summary of Project Funds* and *3. Expenses – Monthly* | Monthly actuals per project, up to the last month with postings |
| `contract-list` | A sheet with the columns *Project Code* and *Contract Amount* | Each project's total budget |
| `staff-plan` | One row per month per project, one column per person (cost charged) and optionally a sheet with *Name* / *Position* | The current month's team, allocation % and monthly cost |

Figures a workbook does not state in one of these layouts can be given per project in the config (`financials`).

## Set up

1. Copy `agent/config.example.json` to `agent/config.local.json` and fill it in: where the files are, which label in
   which workbook means which PMIS project, and where PMIS runs. **This file and `agent/state/` are ignored by git —
   they hold real names, figures and the access token. Keep them out of the repository.**
2. On the PMIS server set `PMIS_AGENT_TOKEN` to a long random value (32 characters or more) and put the same value in
   the target's `token` (or in the environment variable named by `tokenEnv`). Without the variable the endpoint answers 404.
3. Create the labs, the people and the agent's account once per database:
   `DATABASE_ADMIN_URL=… node agent/bootstrap-org.mjs`
4. Run it:

```bash
npm run agent:sync -- --check     # read and validate; nothing is saved
npm run agent:sync                # import where something changed, otherwise just report in
npm run agent:sync -- --force     # import even though nothing changed
```

It prints a JSON report (also kept in `agent/state/last-report.json`) and exits with 1 if a target refused the data.
Schedule the plain command once a day; on a day with no change it records a check and changes nothing.
