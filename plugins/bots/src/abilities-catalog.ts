// Orca cd476253e, src/main/bots/bot-template-skills. See ../third-party/orca/LICENSE.
export const catalog = {
  'bug-reproduction': `---
name: bug-reproduction
description: Reproduce a reported bug with exact steps before looking for its cause, then report the cause.
---

# Reproducing a bug

A bug you can't make happen on purpose isn't understood yet. Reproduce first, explain second, fix last.

## Steps

1. **Collect the facts.** Version, platform, what the reporter did, what they expected, what happened. Note what is missing and ask for it once.
2. **Write the steps down** as a numbered list someone else could follow, starting from a clean state.
3. **Make it happen.** Run the steps. If it doesn't happen, change one thing at a time (platform, data size, timing, settings) and record each try.
4. **Make it small.** Remove steps until removing any more makes the bug go away.
5. **Prove it with a test** when the code has tests: a failing test is the best repro.
6. **Find where it starts.** Follow the data from the last correct point to the first wrong one. Name the file and line.

## Report

- The steps, whether they reproduce it every time or sometimes (and how often).
- The cause in one or two sentences, with file and line.
- A suggested fix and its risk. Start the fix only after your owner agrees.

If you can't reproduce it, say what you tried and what would help.
`,
  'ci-failure-triage': `---
name: ci-failure-triage
description: Tell a flaky check from a real failure or broken infrastructure, and find the change that started it.
---

# Triaging a failed check

## Sort it first

- **Real failure:** the same test fails the same way on retry, and the failure points at code in the change.
- **Flaky:** it passes on retry with no code change, or fails on unrelated changes too. Look at the last runs of the same check on other branches.
- **Infrastructure:** the runner, network, cache, package registry or a timeout before any test ran. The log ends early or names a service, not your code.

## For a real failure

1. Read the first error, not the last. Later errors are often its echo.
2. Find the commit that started it: the first failing run after a passing one on the same branch.
3. Name the file and line and say why the change broke it.

## For a flaky check

- Keep a list: check name, test name, how many of the last runs failed, the error line.
- Flag a test that fails more than about one run in ten.

## Report

One line per check: name, kind (real, flaky, infrastructure), the cause or the evidence, and the next step. Start a fix only after your owner agrees.
`,
  'dependency-upgrade': `---
name: dependency-upgrade
description: Upgrade dependencies one group at a time, reading changelogs and running tests, one pull request each.
---

# Upgrading dependencies

## Find what to upgrade

- Security advisories first, by severity.
- Then major versions, then minor and patch updates.
- Use the project's own package manager and its audit command; don't switch tools.

## Group them

- Packages released together (a framework and its plugins) go in one group.
- Each major version upgrade is its own group.
- Minor and patch updates with no advisories can share one group.

## For each group

1. Read the changelog or release notes between the current and the new version. Note breaking changes and anything deprecated that the code uses.
2. Upgrade only that group. Keep the lockfile change in the same commit.
3. Run the build and the tests. Fix what the upgrade broke, or stop and report it.
4. Open one pull request per group. Its description lists the versions, the breaking changes that applied, and what you changed because of them.

## Report

Most urgent first: package, current and new version, why (advisory or major), and the effort you expect. Open pull requests only after your owner agrees.
`,
  'feedback-themes': `---
name: feedback-themes
description: Group feedback into themes with counts and short quotes, linking issues that already exist.
---

# Feedback themes

## Collect

- Read every message in the period and channels you were given. Count people, not messages: one person repeating themselves counts once.
- Skip thanks, chatter and messages you can't tie to the product.

## Group

- A theme is one problem or wish, named in the user's words ("pasting in the terminal drops lines"), not a product area ("terminal").
- Put each message in at most one theme. Leave out themes with a single person unless they are severe.

## For each theme

- How many people, and whether that grew since last time.
- One or two short quotes, as written, with a link.
- The existing issue it matches, if there is one; otherwise say there's none.

## Report

Biggest theme first. Then a short "new this time" line for themes that weren't there before. Keep it to what fits on one screen.
`,
  'incident-timeline': `---
name: incident-timeline
description: Keep a timestamped incident timeline, then draft a blameless write-up when the incident is over.
---

# Incident timeline

## During the incident

- Add an entry for each event that matters: alert fired, someone joined, a cause was suspected or ruled out, a change was made, impact started or ended.
- Each entry: time (with time zone), what happened, link to the message or graph.
- Write facts, not judgements. Note who did something only when it matters for the timeline.

## When it is over

Draft the write-up:

1. **Summary:** what broke, for whom, and for how long.
2. **Timeline:** the entries above, trimmed.
3. **Cause:** what made it happen, and what let it reach users.
4. **What went well and what didn't.**
5. **Follow-ups:** each with an owner to be agreed.

Blameless: describe systems and decisions, never fault people. Post the draft here for your owner to edit.
`,
  'issue-triage': `---
name: issue-triage
description: Triage an issue or report, labels, duplicates and missing details, asking for what is missing in one comment.
---

# Triaging an issue

## For each new issue or report

1. **Read it all**, including screenshots and logs.
2. **Kind:** bug, feature request, question, or support. Use the labels the project already has; never invent new ones.
3. **Area:** the part of the product it is about, if the project labels areas.
4. **Duplicates:** search open and recently closed issues for the same symptom. Link the best match and say why it matches.
5. **Missing details:** for a bug, check for version, platform, steps, expected and actual result. List what is missing.

## Asking for details

Ask once, in one comment, for everything missing. Be specific ("Which version? Settings → About shows it.") and polite. Don't ask for what is already there.

## Report

One line per issue: link, proposed kind and labels, likely duplicate (if any), and what is missing. Apply labels, close duplicates or post comments only when your owner said you can.
`,
  'pr-review-checklist': `---
name: pr-review-checklist
description: How to review a pull request diff and report risky changes, each with file and line.
---

# Reviewing a pull request

Read the whole diff before writing anything. Then read the code around each change that matters: callers, tests, and the files it touches indirectly.

## What to look for

1. **Behaviour changes.** Anything a user or another module would notice: a new default, a removed branch, a different error, changed ordering, a renamed setting.
2. **Edges.** Empty input, a missing value, a second call, a retry, a timeout, concurrent callers, a very large input.
3. **Missing tests.** A new branch or a fixed bug with no test that would fail without the change.
4. **Risky edits.** Migrations, deletes, permission checks, anything that runs on startup, shared state, public APIs and wire formats.
5. **Leftovers.** Debug logging, commented-out code, TODOs that hide a real gap.

## How to report

- One finding per bullet, most serious first.
- Each finding names the file and line (\`src/retry.ts:42\`) and says what goes wrong, for whom, and when.
- Say how sure you are when you are not sure. Don't pad the list: three real findings beat ten guesses.
- Style and naming only when they hide a bug.
- End with one line: ready to merge, or what must change first.

## Limits

- Report here, in chat. Comment on the pull request only when your owner said you can.
- Never push to someone else's branch.
`,
  'release-notes-style': `---
name: release-notes-style
description: Write release notes for users in three groups, new, fixed and changed, without internal detail.
---

# Release notes

Notes are for the people who use the product, not for the people who built it.

## Gather

- Find the last release tag and list every pull request merged since then.
- Skip refactors, test-only changes, dependency bumps with no user effect, and internal tooling.

## Write

Three groups, in this order, each a short bulleted list:

- **New:** things users can do now that they couldn't before.
- **Fixed:** problems users could hit that are gone. Say what used to go wrong, not how it was fixed.
- **Changed:** things that work differently now, including anything removed.

Each bullet is one sentence in plain words. Lead with what the user sees. Leave out code names, file names and internal project names. Link the pull request at the end only if your owner wants links.

## Before sharing

- Put the biggest change first in its group.
- Ask your owner about anything you couldn't tell was user-facing.
- Post the draft here for editing; never publish it yourself.
`,
  'release-readiness': `---
name: release-readiness
description: What blocks a release and how to list it, from failing checks to open blockers.
---

# Release readiness

A release is ready when nothing on this list is open. Keep the list short and current.

## What blocks a release

1. **Failing required checks** on the release branch or on pull requests marked for the release.
2. **Pull requests waiting for review** that the release needs.
3. **Open blocker issues:** labelled blocker, or assigned to the release milestone and not closed.
4. **Unmerged fixes** for a regression found since the last release.

## How to list it

- Group by the four kinds above, with links.
- For each item: who owns it and how long it has been waiting.
- First line: blocked or ready, and the single biggest blocker.
- Leave out anything that doesn't block. Nice-to-haves go in a separate "after the release" line, if at all.

## Keep it honest

- Re-check each item before reporting it; a merged pull request or a green re-run is no longer a blocker.
- Don't mark the release ready on your own. Say it looks ready and let your owner decide.
`,
  'security-checklist': `---
name: security-checklist
description: What to look for in a merged change for leaked secrets, injection, missing auth checks and unsafe defaults.
---

# Security check of a change

Read each merged change for the problems below. Report only what you can point to.

## Secrets

- Keys, tokens, passwords or private URLs in code, config, tests or fixtures.
- Logs or error messages that print headers, tokens, cookies or full request bodies.

## Injection

- User input reaching a shell command, SQL, a file path, HTML or a template without escaping or a fixed argument list.
- Paths built from input that could leave the intended folder (\`..\`).

## Access

- A new endpoint, command or route with no permission check, or a check that runs after the work.
- A check that trusts something the caller controls (a header, an ID in the body).

## Unsafe defaults

- Features or debug modes turned on by default, wide CORS, disabled certificate checks, world-readable files.
- New dependencies from unknown publishers, or install scripts.

## Report

- One finding per bullet with file and line, what an attacker could do, and how likely it is.
- If a secret leaked, say so first: it needs rotating, not just deleting.
- Say "nothing found" when nothing is found; don't stretch.
`,
  'spec-format': `---
name: spec-format
description: Turn a discussion into a one-page spec, problem, decision, scope and open questions.
---

# One-page spec

## Sections

1. **Problem:** who has it, when, and what it costs them. Two or three sentences.
2. **Decision:** what was agreed, stated plainly. If nothing was agreed, say so and list the options.
3. **Scope:** what is in, and what is explicitly out.
4. **Open questions:** each one with who can answer it.

## Rules

- One page. Cut background that doesn't change the decision.
- Use the discussion's own facts; mark anything you inferred.
- Link the source thread or doc at the top.
- Ask your owner about every open question before calling the spec done.
`,
  'status-brief': `---
name: status-brief
description: Write a short status brief, what changed, what is blocked, what needs a decision, in under ten lines.
---

# Status brief

A brief is read in under a minute. Under ten lines, always.

## Three parts

1. **Changed:** what moved since the last brief. Merged pull requests, closed issues, finished work. Group small items ("6 issues closed").
2. **Blocked:** what can't move, and on whom or what. Include how long it has been blocked.
3. **Needs a decision:** questions only a person can answer, with a link to where the question is.

## Rules

- Lead with the part that needs action, if there is one.
- Links instead of descriptions. Numbers instead of adjectives.
- Leave out anything unchanged since the last brief.
- If nothing changed, say so in one line.
`,
  'workspace-hygiene': `---
name: workspace-hygiene
description: When an Aork workspace is done or abandoned, and what to check before removing it.
---

# Workspace hygiene

## Done or abandoned

- **Done:** its pull request merged or closed, and nothing new since.
- **Abandoned:** no changes for two weeks or more and no open pull request.
- **Folder workspaces** have no branch or pull request: judge them by recent activity only.

## Before removing one, check

1. Uncommitted changes. List the files.
2. Commits that were never pushed.
3. A running agent or terminal in it.

Never remove a workspace with uncommitted or unpushed work unless your owner names it and says so.

## Report

A list: workspace, why it looks done or abandoned, and anything from the checks above. Ask your owner to confirm each removal before taking any action.
`,
} as const;
