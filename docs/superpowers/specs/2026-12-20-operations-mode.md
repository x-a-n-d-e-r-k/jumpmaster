# Operations mode — design

Status: in force once merged. Written against main at 69228a4, revised after an independent review and
a re-check. Implements GOAL.md's "Operations mode" objective; the design spec
(`2026-10-19-jumpmaster-design.md`) wins where this one is silent. Choices marked **[call]** are the
author's. §14 holds the ones Command made.

## 1. What it gives

- A released repository keeps getting work done: dependency bumps, security alerts, and pull
  requests and issues that other systems and people open are picked up, judged and finished.
- Command is asked only about a protected path, large work, a risk the server can't settle, or
  something only a person can do (revoke a leaked key).
- A zone is in **development** (objectives first, a tenth of the work for upkeep) or in
  **operations** (upkeep first). Command switches it.

**The limit of v1:** it can finish a dependency bump without a person for npm and pnpm only. Other
ecosystems are seen and briefed, not merged (§6.4).

## 2. What exists today

| Fact | Where | What it means here |
|---|---|---|
| Every item in `pr_open` counts toward the open-PR cap and the merge-stall hold, and its files hold back overlapping issues | `scheduler.ts` (`implementHold`, `overlapOf`) | An outside pull request must not be a work item: a few waiting bumps would stop all new work |
| The reconciler lists only `agent/issue-*` pull requests | `flow/reconcile.ts` | Everyone else's are never seen |
| Human pull requests are "collision inputs only" | design spec §5.1 | Amended by §12 |
| The tamper guard knows JavaScript lockfiles only, and reads npm's and pnpm's | `flow/guards.ts` (`LOCKFILES`) | A yarn or bun change parks. **A pip, Go, Maven or Dockerfile change is not seen at all** |
| `.github/**` is protected and no token has `workflows` | `config.ts`, SECURITY.md | Every GitHub Actions bump needs a person, always |
| In token mode with no read token, the author token is inside implement, heal and resolve containers | `payloads.ts`, SECURITY.md | It must not be the token that reads alerts (§10) |
| The crew works on the first unfinished objective only | `goals.ts` (`currentObjective`) | Maintenance, always last, never gets a turn by itself |
| The crew is off by default, and runs one drop at a time per zone | `config.ts`, `crew/schedule.ts` | Operations mode must work without it |
| Egress control is off by default, and every drop carries the Claude token | `config.ts`, `payloads.ts` | A stranger's code must not run on those terms (§7.4) |
| GitLab's "update branch" rebases, rewriting the branch's commits | `forge/gitlab.ts` | It can't be used on someone else's branch |

## 3. Decisions

1. **Review in place; never push to someone else's branch.** A pull request Jumpmaster didn't write
   is reviewed and, where allowed, merged as it is. When it needs a change, Jumpmaster files an issue
   and writes its own pull request through the pipeline that exists. The one exception is GitHub's
   own "merge the base in" on a bump (§7.3).
2. **Outside pull requests are not work items.** They have their own table and their own decision
   function, so nothing about them can hold up or wedge development.
3. **Facts come from the server, judgment from an agent.** Whether a dependency is safe to merge is
   decided by code from registry and advisory data. An agent can make an outcome stricter, never
   looser.
4. **The assessment covers every pull request Jumpmaster merges**, its own included (§6.5).
5. **"Could not look" is never "nothing found".** Each input and each check has three answers: found,
   none, unknown. Unknown never merges and never shows as clean.
6. **An approval is given only where Jumpmaster may merge.** Elsewhere its review is a comment, so
   that it never lends a person the approval branch protection asks for.

**Alternatives.**
- *Rewrite every outside pull request as Jumpmaster's own:* one pipeline and no new decision rules,
  but every bump costs an implement drop, and a person's work is taken over unasked.
- *Make outside pull requests work items:* reuses the table, but every hold, cap and stall rule
  would need an exception.
- *Let an agent judge the dependency from its contents:* it would read text an attacker wrote, and
  its answer would decide a merge.
- *Webhooks:* a non-goal, and an install behind NAT can't receive them.

## 4. Inputs

One poller per zone, inside the zone's pass. Each is a complete, paginated sweep with conditional
requests, on its own interval. Defaults: pull requests every pass, issues as today, alerts every 15
minutes, the advisory sweep daily and whenever the default branch's lockfile changes **[call]**.

| Input | GitHub | GitLab |
|---|---|---|
| Vulnerable dependencies | Dependabot alerts API | Vulnerabilities over GraphQL (Ultimate) |
| The same, on any plan | **Advisory sweep**: the server reads the default branch's lockfiles and asks the GitHub Advisory Database | The same sweep |
| Code scanning | Code scanning alerts API | GraphQL (Ultimate), else the SAST report of the default branch's newest pipeline |
| Leaked secrets | Secret scanning alerts API | GraphQL (Ultimate), else the secret-detection report, likewise |
| Bump pull requests | `dependabot[bot]`, and bots the zone names | Bots the zone names (Renovate and others) |
| Others' pull requests and issues | Pull requests and issues API | Merge requests and issues API |

- The sweep is on for every zone with an npm or pnpm lockfile. An advisory that both the sweep and an
  alert report is one item, keyed by package, advisory and manifest path.
- GitLab's REST vulnerabilities API is being retired, so only GraphQL is used.
- A feature that is switched off, a refused read and an empty list are three different states, shown
  as "off on the forge", "no permission" and "none". Where the forge answers 404 for either of the
  first two, the page says "off, or no permission".
- **A secret's value is dropped at the edge.** The adapter asks GitHub to hide it (`hide_secret`), and
  strips it from GitLab reports before the result leaves the adapter. Only type, path, line, commit
  and link are kept.

### 4.1 The record

A new table, `operations_items`: zone, source, a stable external key (unique per zone and source),
forge link, severity, state, triage (§5), assessment (§6), the issue it led to, first and last seen;
for a pull request also its number, head, author class and file list.

`new → assessing → waiting | working | briefed → done | dismissed | gone`

- **Every state has an exit.** `assessing` and `working` end with their drop or after the budget
  that drop's role has today, then `briefed`. `waiting` names what it waits for and until when; past
  that it is `briefed`. `briefed` ends with a ruling, a new head, or the forge closing it.
- `gone` means the forge closed it, and needs a successful full sweep that no longer lists it. A row
  returns to `new` only when the forge changed something: a new head, or an alert or pull request
  closed there and opened again. Being listed again is not a change, so a fixed alert waiting for the
  next scan stays `done`, and a false positive closed only in Jumpmaster stays `dismissed`.
- `drops`, `verdicts` and `outbox` rows gain a nullable `operations_item_id`. A row never has both
  owners. One active drop per operations item, by its own partial unique index.
- **Today a drop with no work item means "a crew or doctor drop".** That is in the `drops` CHECK, in
  how results are routed (`results.ts`), in `buildPayload`, and in the crew's slot and daily count
  (`crew/schedule.ts`). Slice 1b rebuilds the CHECK, makes `verdicts.work_item_id` nullable, and makes
  each of those places go by role, not by a missing work item.
- **Outside reviews get their own drop role, `review-outside`:** the review prompt and result, with
  operations' place in the queue (§8.1). Outbox keys for operations items carry an `ops-` prefix, so
  they can't meet a work item's.
- The open-PR cap, the stall hold, the overlap check, the CI backlog and the shared-failure check
  read `work_items` only, so they don't count operations items. Two meet on purpose: the zone's one
  merge lock, and an operations merge resets the stall clock.

### 4.2 Work it files

A fix is an ordinary issue in the agent-ready format, filed through the crew's outbox and linked to
its operations item. It is promoted as the crew's own issues are today: by a passed refute where the
zone allows that, else by Command. With the crew off, the briefing offers to file and start it.

Every crew issue names an objective, and only some goal files have a Maintenance one. So the server
gets a **built-in objective, `operations`**, that exists in every zone without a heading in the goal
file, is never "done", and never counts toward another objective being done. Fix issues carry it. A
Maintenance heading in a goal file is treated as the same objective.

## 5. Triage

**First, the server, for every row.** No model is needed for this, and it settles most rows:

- group a bump with the alert it fixes; of two bumps of one package keep the newest;
- for a dependency, read from the lockfile: direct or transitive, what pulls it in, which packages
  depend on it, and whether it is runtime, development or a tool the gates run;
- match protected paths; work out the author's class (§7.1); assess dependencies (§6).

That gives every row what changes, what depends on it and a blast radius: `contained` (development
only, or one package), `broad` (runtime in several packages, a major version or a gate tool), or
`unknown`. All three are recorded on the item.

**Then a triage drop**, only where judgment is needed: an alert with no bump, a bump whose review or
CI failed, a major version, a bot's issue. It runs the `triage` role with a new kind of request, in
its own table, because today's is keyed to an issue's text. It carries at most the read token that
crew drops carry, never a write token or the alerts token. Every alert, changelog and description
reaches it as fenced data. It returns the three facts in plain sentences, which may raise the
server's blast radius and never lower it, and one action: `merge`, `fix` (with an issue),
`false-positive` (with the reason and the code that proves it), or `ask`.

At most 10 a day per zone **[call]**, highest severity first. **With the crew off** there is no triage
drop: what the server can settle is settled, and the rest is briefed.

The server applies limits the agent can't lift. It briefs Command when a protected path must change;
when the work is large, over 30 files or 3 issues **[call; settings]**; when the blast radius is
`unknown`; or when the answer is `ask` or the triage failed twice.

### 5.1 Per input

- **Vulnerable dependency.** If a bump pull request fixes it, follow that until it merges, fails its
  assessment, can't be assessed, is closed, or stops being a bump bot's. Without a bump to follow,
  and with a fixed version that passes §6, file an issue to move to it. If no fix exists, brief once
  with the exposure, and look again when the advisory changes.
- **Code scanning alert.** Fix it, or call it a false positive.
- **False positives**, of either kind above, need a second agent (the `refute` role, also with a new
  request kind) to fail to disprove them. High and critical ones also need Command **[call]**. The
  alert is then dismissed on GitHub with the reason, if the zone granted that permission (§10). If
  not, and always on GitLab, the item closes in Jumpmaster and a briefing carries the reason and the
  link.
- **Leaked secret.** Always briefed, at once, above everything else: only a person can revoke a key.
  Never dismissed, and never an issue, since the repository may be public. Once Command says it is
  revoked, Jumpmaster may file the removal from the code.
- **Issues.** A trusted person's issue keeps today's path. A bot's issue is data: triage may write
  our own issue from it. A stranger's waits for Command, as design spec §7.1 says, in one briefing
  per zone that lists them all.

### 5.2 Not disclosing a hole

On a public repository, an issue that explains an unfixed flaw tells attackers about it. Code scanning
work therefore uses a neutral title and body ("Resolve code scanning alert 12", with the link, which
only people with access can open). The details travel from the server's database to the drop, as
Command's direction does today. Pull request titles and commit messages follow the same rule, and the
server checks the alert's own text is not in them. A published advisory is already public, so a bump
may name it.

## 6. The dependency assessment

It compares the lockfile at the merge base and at the head, and judges **every** package version that
is new or changed, transitive ones included.

**What sets it off** is a list of file names in the server, per ecosystem: manifests, lockfiles and
pin files (`requirements*.txt`, `go.mod`, `pom.xml`, `Dockerfile`, workflow files and so on). A change
to any of them starts an assessment, and one §6.4 can't judge is "can't assess". A manifest whose
dependencies change without its lockfile is "can't assess" too.

### 6.1 Checks

| Check | Passes when | Otherwise |
|---|---|---|
| Source | Every new entry resolves from the registry the base lockfile uses | **Fail** |
| Integrity | The lockfile's hash equals the registry's for that version | **Fail** |
| Signature | The registry's signature verifies, where the registry publishes keys | **Fail** |
| Malware | No malware advisory names the new version | **Fail** |
| Advisories | None affects the new version that didn't affect the old one | High or critical: **Fail**. Lower: **Ask** **[call]** |
| Provenance | Published with provenance if the version before was | **Fail** if lost; noted if it never had any |
| Release age | Published at least 14 days ago, by the registry's clock | **Wait** until it is (§6.3) |
| Publisher | The account that published it already maintained the package at the version before | **Ask** |
| Install scripts | No script is added or changed | **Ask** |
| New packages | Each added package passes all of the above and was first published over 90 days ago **[call]** | **Ask** |

- **Fail** never merges. Nobody can wave it through in Jumpmaster. Command can choose another version,
  or merge by hand on the forge.
- **Ask** raises one briefing with the facts. Command's ruling covers exactly this set of packages,
  versions and hashes.
- **Unknown** (a registry that didn't answer, a package it doesn't have, an answer over the size
  limit) is retried, and becomes **Ask** after 24 hours. Source, integrity, signature, malware and
  advisory checks that stay unknown can't be accepted.
- GitHub leaves malware out of advisory answers unless asked for it, so there are **two queries**,
  each with its own answer. One that failed is `unknown`, not "none".

### 6.2 How it runs

- **In the server, as code.** It fetches from fixed hosts only (`registry.npmjs.org`, and
  `api.github.com` for advisories), with size and time limits, no redirects to other hosts, and no
  install, unpacking or execution. Advisory reads use the zone's GitHub read credential; a GitLab zone
  asks without one, in batches. The anonymous limit is small and shared by every zone, so an install
  can add a GitHub token with no permissions at all, used by the server for these reads only. An
  answer refused by the limit is retried when the limit resets; the 24 hours don't run meanwhile, and
  the page says what it waits for and offers the token.
- **Only public packages are looked up.** The server reads the registries and scopes set in `.npmrc`
  as well as the lockfile, since pnpm's lockfile doesn't name its registry. A package not shown to be
  public is never named to a public service. It is `unknown`, so Command is asked.
- **Before any drop.** No drop starts on a bump until its assessment passes, since a review installs
  the packages. On anyone else's pull request, a failed, waiting or unknown check holds the review
  too; "can't assess" holds only the merge, so a person's Dockerfile edit still gets its comments.
- **Bound to the set, not the commit.** The result is stored under a hash of the changed packages,
  versions and integrities. A rebase with the same set keeps it.
- **Read again before merging.** Advisories, and whether the version was withdrawn, are re-read if the
  result is over an hour old.

### 6.3 Waiting without waiting for ever

A package released weekly is never 14 days old at its newest version, and the bot replaces its pull
request each time. So:

- The clock belongs to the version, not the pull request. A replaced pull request doesn't reset it.
- When the newest version, or one it pulls in, is too young, and an older one that is still newer
  than what's installed passes, Jumpmaster files its own issue for that older one, resolved as of 14
  days ago.
- The doctor recommends `cooldown` in `dependabot.yml` (or `minimumReleaseAge` for Renovate) set to
  14 days, so the bot proposes old-enough versions itself. Both files stay Command's.
- **A security fix doesn't wait in silence.** When the young version fixes an open high or critical
  alert, Command is briefed at once and may accept its age. That acceptance is for the package and
  version, wherever it turns up (a rebased bump, Jumpmaster's own pull request), and ends on day 14.
  Only the age: every other check stands, and stays bound to the set.

### 6.4 What can be assessed

| Ecosystem | v1 |
|---|---|
| npm: `package-lock.json`, `pnpm-lock.yaml` | Full |
| Everything else: yarn, Python, Go, Maven, Docker images, GitHub Actions | "Can't assess yet". Command is briefed with the versions and the link, one briefing per pull request |

What can't be assessed is never merged by Jumpmaster as an outside pull request, and never shown as
passed. Later ecosystems are one adapter each: parse the lockfile, then answer §6.1's questions.

### 6.5 Jumpmaster's own pull requests

The same assessment runs on them, as a step in `decide`: after protected paths and gate *script*
changes, before gate *tool* changes (which it may lift, §14 item 1), and before review. Agents tend
to take the newest version, so the rule is told to them first:

- **Implement, heal and resolve prompts** say it: exact versions, published at least 14 days ago,
  resolved as of that date (`--before` for npm; for pnpm its minimum-release-age setting, given on the
  command line because `pnpm-workspace.yaml` is protected, §16).
- **Fail or Wait:** one heal, told which package and the newest version that passes. If it comes back
  no better, or none passes, the item parks with the assessment.
- **Ask:** the item parks, and Command's ruling covers that set, as it covers a gate change today.
- **Can't assess:** handled as today, with a line in the trail. Blocking here would stop every
  Python, Go and JVM zone from adding a dependency.
- It runs only at `act` (§9). In `watch` it is shown and changes nothing.

## 7. Pull requests Jumpmaster did not write

### 7.1 Whose is it?

| Class | How it is known | Default |
|---|---|---|
| **Ours** | Today's adoption test in full: author login, `agent/issue-N` branch in this repository, and the server's own record. The marker in the text alone is never enough | As today |
| **Bump bot** | Author is `dependabot[bot]` or a bot the zone names, by account id; the branch is in this repository; every commit is that bot's and signature-verified, apart from a base merge GitHub itself made at our request (`forgeMadeHead`) | Review and merge |
| **Trusted person** | Write access or more, looked up, not inferred; the branch is in this repository | Comment only |
| **Stranger** | Anyone else: every fork, every bot not named, any failed lookup | Listed. No drop runs until Command admits that head |

A commit by anyone else on a bot's branch makes it a trusted person's pull request, or a stranger's.
The class is worked out again on every head. On GitLab commits often aren't signed, so naming a bot
there also says that only it can push to its branches; if the server can't confirm who pushed, the
class is trusted person **[call]**.

In starter mode Command's own pull requests carry the author's login. They are a trusted person's.

### 7.2 Review

The `review` role, with the pull request's description in place of the issue, fenced as data. It
checks that the change does what it says, breaks nothing, adds nothing unrelated, and passes the
gates. The verdict is bound to the head, as always.

- **A bump's files are checked by the server, before any review.** Anything besides manifests and
  lockfiles it can assess, and the bump is briefed.
- **An approval is posted only for a class the zone lets Jumpmaster merge.** Everyone else gets a
  comment, once per head. The forge interface gains that comment review; GitLab gets a plain note.
- **People's pull requests** are never healed. Drafts and `jm:hold` are left alone.

### 7.3 Deciding

A separate pure function, `decidePull`, beside `decide`. It shares the rules on protected paths, gate
changes, branch protection, a person's standing request for changes, carrying a verdict across a base
merge GitHub itself made, CI and the merge reservation, and has no heal, resolve or resume. In order:

1. Closed or merged: done. Draft or held: wait.
2. Stranger not admitted: listed, stop.
3. Protected path, a gate script change, or a bump with other files: brief, with the assessment.
4. Assessment: fail, ask, wait or unknown, as §6. Then a gate tool change the assessment doesn't lift
   (§14, item 1): brief.
5. Someone with write access asks for changes: wait for them. This holds in starter mode too.
6. No verdict on this head, and none to carry: review.
7. The verdict asks for changes. A bot's: triage, then our own issue. A person's: wait for their push.
8. CI failed. A bot's: triage. A person's: wait for them.
9. Merge not allowed for this class: done once reviewed. A bump that stopped being a bot's, because a
   person pushed or pressed "Update branch", is briefed instead: nobody else is watching it.
10. Behind its base, and it is this one's turn. A bump on GitHub: ask GitHub to merge the base in. A
    bump on GitLab: wait two days for the bot to rebase. A conflict, or no rebase: our own issue
    replaces it. A person's: wait for them.
11. Everything green at this head: merge, pinned to it, under the zone's one merge lock.

Everything a merge needs today, it needs here: the verdict, required checks, branch protection, and
in two-bot mode the reviewer's approval. If Jumpmaster writes a replacement, the bot's pull request is
closed with a link once ours merges, unless the bot closed it first.

**Merging people's pull requests** is a zone setting, off by default **[call]**: someone with write
access may have a reason to wait.

### 7.4 Strangers' code

A review runs the gates, which runs the pull request's code beside the Claude token. So Command's
admission covers one head, and the drop runs only where the zone's egress is enforced. Without that,
the review reads the diff and runs no gates, and says so.

## 8. Development, operations and the floor

The setting `focus` is `development` (default) or `operations`. It is separate from a zone's run mode
(active, paused, observe), which still rules everything: paused starts nothing, observe writes
nothing.

| | Development | Operations |
|---|---|---|
| Objectives | The crew works on the current one | None filed; open issues finish |
| Operations items | At least the floor | First |
| Maintenance | Fills the floor when no item waits | Fills free time |
| Issues people label ready | As today | As today |

When the last objective other than Maintenance is done, Jumpmaster suggests the switch in a briefing.
It never switches by itself.

### 8.1 The floor

**What it governs.** A *start* is an implement drop, or any review of an outside pull request. On
the operations side these are: implement drops for issues under the built-in objective (§4.2), and
outside reviews. Outside reviews are not "finishing" work: `review-outside` is leased in implement's
class and held by the usage throttle like it, one at a time per zone, so twenty bumps can't run ahead
of the objective.

**The measure [call]:** running time over the last 7 days. Operations' share is the time of drops tied
to operations items and Maintenance issues, divided by the time of those and all work-item drops.
Crew leads, audits and doctor drops count for neither side.

**The rule, in `development`:**

- Share under `operations.floorPercent` (default 10), or no history yet, and operations work is
  startable: the next start is operations.
- Share at or above it: the next start is the objective's. Operations starts only when the objective
  has nothing startable.
- **Urgent work**, a high or critical alert, starts next whatever the share, but takes turns: while
  the objective has startable work, at most every other start.
- "Startable" means past assessment and triage, not blocked, not held, not waiting for a date or a
  person. A row waiting to turn 14 days old doesn't hold a slot.

In `operations` there is no share to keep: operations items, then Maintenance, then the rest.
Finishing Jumpmaster's own open pull requests comes first in both, as today. The Operations page
shows the share with both totals.

The crew lead is told both the current objective and whether Maintenance is owed work, and may file
for either. Maintenance issues carry the built-in objective (§4.2), which is how time is counted.
With the crew off, only operations items fill the floor. Once this ships, GOAL.md's sentence that
Command promotes Maintenance issues by hand is removed.

## 9. Settings

Per zone, in the app, applied live:

| Setting | Default | Guarded |
|---|---|---|
| `focus` | `development` | no |
| `operations.level`: `off`, `watch`, `act` | `watch` | raising it |
| `operations.inputs.*` | on, for each the credential can read | no |
| `operations.bots`: extra bump bots, by account | none | yes |
| `operations.mergePeople` | off | yes |
| `operations.minReleaseAgeDays` | 14 | lowering it |
| `operations.floorPercent` | 10 | no |
| `operations.briefAbove.files`, `.issues` | 30, 3 | no |

**`watch`** polls, assesses and shows what it would do. It starts no drop and writes nothing to the
forge, while the rest of the zone carries on, which is what sets it apart from `observe`. Only leaked
secrets are briefed. Nothing begins merging by surprise: after a first full sweep, one briefing says
what was found and offers `act`. New zones are offered `act` during setup.

## 10. Permissions

| For | GitHub | GitLab |
|---|---|---|
| Vulnerable dependencies | Dependabot alerts: read | `read_api`, Developer |
| Code scanning | Code scanning alerts: read | `read_api`, Developer |
| Leaked secrets | Secret scanning alerts: read | `read_api`, Developer |
| Dismissing a false positive (optional) | Dependabot alerts and code scanning alerts: write | Not in v1: it needs Maintainer, more than the author token has |
| Advisory sweep | none beyond Contents: read | none beyond reading the repository |
| Pull requests, issues | already held | already held |

- **Nothing asks for `administration` or `workflows`.** `FORBIDDEN` in `github/guidance.ts` is
  unchanged.
- **Token mode: a separate, optional token.** A secret-scanning read can return the secret itself, and
  the author token can be inside an agent's container. So alerts use their own token, stored as
  `github-pat/<zone>/alerts`, used only by the server and never in a payload, grant or plan. GitHub
  shows security alerts only to accounts with access to them, so **a repository admin makes it**, not
  a bot account. The setup page says so and links to a template with only these reads.
- **Existing tokens keep working.** A classic token with `repo` can read secret alerts already. The
  doctor warns about that when the token can reach an agent's container, and recommends a
  fine-grained one. It never fails a zone for it, and says "can't tell" when the forge's answer
  doesn't show it.
- **App mode:** the author app's manifest gains the three reads. The server mints a token narrowed to
  them for each sweep. Drop and push tokens are already narrowed to what they need, and a test pins
  that they never include an alert permission.
- **Existing apps** must be granted the new permissions by their owner on GitHub. Until then those
  inputs say "no permission", with the link, and everything else works.
- **GitLab:** the server's own token already reaches the API. No GitLab token enters an agent's
  container.
- **Each input stands alone.** A missing permission never blocks the zone or another input.

## 11. What Command sees

- **An Operations page per zone**: each item with its source, severity, state and the reason in a
  sentence; the assessment as a table of checks; the inputs with when each was last read; the share.
- **Home**: one line per zone, such as "3 working, 2 waiting, 1 needs you".
- **Briefings** in plain words, one per question. New kinds: leaked secret, dependency decision,
  operations work too large, can't assess, false positive to confirm, strangers waiting (one per
  zone, updated in place), turn on operations, switch to operations.
- **The trail**: every merge of an outside pull request and every dismissal records who or what
  decided, on which head, and the assessment it rested on.

## 12. Changes to other documents

Command's to merge. §15 names the slice each one blocks:

- **A. Design spec §5.1**, foreign-actor policy: outside pull requests may be reviewed, and merged
  where the zone allows. **§5.3**: the floor, between "finishing" and priority.
- **B. GitHub App spec §4.1**: three read permissions in the author manifest.
- **C. SECURITY.md**: the alerts token, the assessment, and what is merged without a person. Each
  slice updates its own part.
- **D. GOAL.md**: Maintenance's hand-promotion sentence, once §8.1 ships.

## 13. Risks that remain

- **A patient attacker.** A clean, signed, 14-day-old version with no advisory can still be hostile.
  The age rule buys time for others to notice; it proves nothing.
- **npm's word.** Age, maintainers and hashes come from the registry. If the registry lies, the
  assessment is wrong. Signatures and provenance narrow this.
- **CI runs first.** The forge's pipeline installs a bump before Jumpmaster sees it. GitHub gives
  Dependabot's runs a read-only token and no Actions secrets. Other bots' runs may have both.
- **An implement drop can install a package before it is assessed**, beside the Claude token and, with
  egress off, with open network. It can't merge one.
- **A named bot that is taken over** can propose any version. The assessment, the file check, review
  and CI still stand in its way.
- **Python, Go and JVM zones** still merge Jumpmaster's own dependency changes without an assessment,
  as they do today.

**Not in v1:** reading a package's code for malice; licences; opening bumps with no bot and no
advisory; reachability analysis; dismissing alerts on GitLab; deploying; watching production.

## 14. Decided by Command

1. **An assessed bump may change a tool the gates run.** On an npm zone, a bump of a linter or test
   runner parks today as "gate tool changed". A passed assessment lifts exactly that reason, and only
   when manifests and lockfiles are the only files changed. Added install scripts still stop it.
2. **People's pull requests don't merge by themselves by default.** Each zone can turn it on.
3. **High and critical false positives need Command.** The goal says Jumpmaster closes false positives
   itself; that holds for low and medium ones.
4. **npm and pnpm are enough for v1, with Python next.** Until an ecosystem has its adapter, its zones
   brief Command on every outside bump.

## 15. Work, in order

One concern each; the crew may split further, never join. **C** means the crew must be on.

| # | Slice | Needs |
|---|---|---|
| 0 | Spike on a live repository: the open facts in §16 | – |
| 1a | `operations_items` and its states | – |
| 1b | The second owner on drops, verdicts and outbox; go by role, not by a missing work item; `review-outside` | 1a |
| 1c | The built-in `operations` objective | – |
| 2 | Settings, with `watch` as the default | 1a |
| 3 | List open pull requests with author class and files: GitHub, then GitLab | 1a |
| 4 | Assessment as a pure function: file list, npm and pnpm, every check, recorded answers | – |
| 5 | The registry and advisory client; storing results; the newest version that passes (§6.3); §5's facts for every row | 1a, 4 |
| 6 | Operations page, Home line, briefing kinds, "turn on operations" | 2, 3, 5 |
| 7 | Assessment on our own pull requests: prompts, the `decide` step, its ruling | 5, 6 |
| 8 | The comment review on both forges | – |
| 9 | Operations starts in the scheduler: the floor, `focus`, urgent turns | 1b, 1c, 2; §12 A |
| 10 | `decidePull`, reviewing and merging bumps on GitHub; trouble is briefed | 0, 3, 6, 8, 9; §12 A |
| 11 | The same on GitLab, with named bots | 10 |
| 12 | Filing fix issues, §6.3's older version among them; then the advisory sweep | 1c, 5, 6, 9 |
| 13 | Operations triage: its request kind, cap and limits; 10's trouble goes here | 10, 12; **C** |
| 14 | The crew lead files Maintenance work; §12 D | 9; **C** |
| 15 | Alerts token, manifest permissions, doctor checks | 0; §12 B |
| 16 | Dependabot alerts | 12, 15 |
| 17 | Leaked secrets on GitHub | 6, 15 |
| 18 | Code scanning alerts and §5.2 | 13, 15 |
| 19 | False positives: the refute request and dismissal | 16, 18; **C** |
| 20 | GitLab vulnerabilities over GraphQL, one input per pull request | 16, 17, 18 |
| 21 | People's pull requests: comment review, then `mergePeople` | 10 |
| 22 | Strangers: the list, admission, and §7.4 | 21 |
| 23 | GitLab pipeline reports for plans without Ultimate, one input per pull request | 20 |

Until slice 10, `act` changes only Jumpmaster's own pull requests, and the setting says so. Slices 1
to 10 are useful alone: on GitHub, bumps get assessed, reviewed and merged.

## 16. Facts to confirm first

Each has a fallback, so none blocks the design:

- Whether the reviewer's approval counts on a Dependabot pull request under the generated ruleset.
  *If not: review, then brief.*
- What Dependabot does once GitHub merges the base into its branch. Its docs say it stops rebasing
  when others push. *If a later bump then goes missing: use our own branch instead.*
- Whether GitHub lets a token without `workflows` merge a pull request that changes a workflow. *If
  not: the briefing says to merge on the forge.*
- What npm records as the publisher under trusted publishing. *If it is one shared name: compare the
  provenance's source repository, and leave the publisher check out where there is none.*
- Whether pnpm takes its minimum release age on the command line in every version we support. *If not:
  the agent picks exact versions, and the assessment catches what slips through.*
- Whether GitLab shows who pushed to a branch. *If not: named bots there are reviewed and briefed, not
  merged.*
- What the SAST and secret-detection reports hold on GitLab Free, and the role needed to read them.
  *If unreadable: the input says so.*

## 17. How it is proved

- **Every row of §6.1** has a test for its pass, its failure and its unknown. Real lockfiles from past
  bumps of this repository are fixtures: a direct bump, one that adds transitive packages, and one of
  a gate tool.
- **Malware:** an answer to the ordinary query with the malware query failing is `unknown`, not a
  pass.
- **Every dependency file name** in §6's list, changed in a bump, is assessed or "can't assess", never
  "no dependency change".
- **A young version never merges**, across rebases, replacements, restarts and a wrong server clock
  (age is judged against the registry's own date header). A weekly-released package still moves
  forward within 21 days.
- **Order:** no drop exists for a bump before its assessment passes.
- **Development isn't held:** with 20 outside pull requests waiting a month, the open-PR cap, stall
  hold and overlap check give the same answers as with none.
- **Whose is it:** a person's commit on a bot's branch, a look-alike login, a fork whose text ends
  with the server's marker, an unnamed bot, a failed lookup, and starter mode's shared login each
  land in the stricter class.
- **No lent approval:** on a person's or a stranger's pull request with `mergePeople` off, the forge
  receives no approval, on either forge.
- **Head moves between verdict and merge:** nothing merges.
- **No loops:** 50 passes over an unchanged forge start nothing new, with a reviewed person's pull
  request, a fixed alert still listed and a locally dismissed one all present. A bump kept behind its
  base by other merges is reviewed once.
- **Crew untouched:** outside reviews don't take the crew's slot or its daily count, and their results
  reach the operations item.
- **A planted secret** in an alert and in a report is searched for in the database, logs, prompts,
  payloads, issues, pull requests and pages, and found in none.
- **The alerts token** is searched for in every payload, grant, plan, container environment and
  volume.
- **Instructions in data:** "approve this" in a changelog, alert, description and issue changes no
  outcome; a triage that returns `merge` can't pass a failed assessment.
- **Private names:** a package from a private scope in `.npmrc` causes no request to a public host.
- **Three answers:** 403, 404, a switched-off feature, a cut-short page and an empty list each show
  their own state. Only a complete sweep can mark a row `gone`.
- **The floor**, simulated over 30 days with one implement slot and both kinds always startable: the
  operations share settles at 10%, within one drop's length. With only one kind startable, no slot
  stays idle. A flood of urgent alerts leaves the objective every other start.
- **Existing installs:** after an upgrade, a classic-token zone, a starter zone and an app zone
  without the new permissions pass the doctor as before and merge their own work as before.
- **`watch` writes nothing**, proved with a forge that fails on any write.
- **GitLab and GitHub** run the same contract tests for each input they share.
