# Runbook: M2 cutover

> **New install?** Start with the [install runbook](install.md): it installs a published release
> with Docker Compose. This runbook is for moving an existing project's agent work onto Jumpmaster.

Moves a real repository from another automation system onto Jumpmaster. The two systems must never
both act on one repository, so work moves in stages, and Jumpmaster only starts writing at stage 5.

Follow the [M1 loop runbook](m1-loop.md) first: it covers the build, tokens, the stick and the
ruleset. This page covers what's different for a real project.

## Controls

The server now requires `JM_OPERATOR_TOKEN`, at least 32 characters and different from every other
token. Keep it out of any container and any repository.

```sh
export JM_OPERATOR_TOKEN JM_SERVER_URL=http://127.0.0.1:7420
node apps/server/dist/ctl.js pause main     # no new work, no reviews or merges posted
node apps/server/dist/ctl.js resume main
node apps/server/dist/ctl.js observe main   # refused until the zone is drained
node apps/server/dist/ctl.js kill           # also on the home page
node apps/server/dist/ctl.js unkill
node apps/server/dist/ctl.js briefings      # open briefings with their option ids
node apps/server/dist/ctl.js rule 12 resume # rule briefing 12 with option `resume`
```

| Mode | Reads the forge | Starts work | Writes to the forge |
|---|---|---|---|
| `active` | yes | yes | yes |
| `paused` | yes | no | a running drop's push and PR only |
| `observe` | yes | no, it records what it would do | no |

A zone's `mode` in the config only applies the first time the server sees that zone. After that
the stored mode wins, including across restarts.

If you open the UI or control routes through anything but loopback, list that `host:port` in
`listen.allowedHosts`, or they're refused. Stick routes aren't affected.

### Emergency stop

The kill switch cancels every drop and refuses all new work, and it survives a restart until you
reset it. The server's own PRs, reviews and merges stop immediately. Each stick hard-kills its
container at its next heartbeat, so nothing checkpoints or pushes after that. Three limits:

- **A trooper keeps running for up to 15 seconds,** until that heartbeat, and a push it starts or
  has under way in that window will land. It can't become a PR or a merge until you reset.
- **Tokens stay valid.** Revoke them with GitHub and Anthropic if they may be compromised.
- **A stick cut off from the server** kills its own drop after `JM_LOST_SERVER_KILL_BEATS` missed
  heartbeats (default 3, about 45 seconds).

If the server itself is unreachable, stop containers on the stick's host with `docker kill`.
**Don't use `docker stop`**: it lets the trooper checkpoint and push.

`jm:hold` on a PR stops work on that PR only. See the M1 runbook.

### Lease order

Since M3, queued drops lease by role class first and age second: finishing work (`review`, `heal`,
`resolve`), then `implement`, then crew roles, then doctor drops. So a review queued after an
implement drop can lease before it. With one free slot, crew drops wait until no finishing or
implement drop is queued. Near the usage limit only finishing work and doctor drops lease.

## Zone settings for a real project

```json
{
  "image": "my-project-trooper:1",
  "mode": "observe",
  "gates": [{ "name": "test", "run": "pnpm install --frozen-lockfile && pnpm test", "timeoutMinutes": 40 }],
  "limits": { "pids": 4096, "memoryMb": 16384, "shmMb": 1024 },
  "services": [
    {
      "name": "db",
      "image": "postgres:16-alpine",
      "port": 5432,
      "env": { "POSTGRES_PASSWORD": "throwaway" }
    }
  ],
  "gateSecrets": ["TEST_DATABASE_URL"],
  "verification": [
    {
      "name": "ui",
      "paths": ["apps/web/**"],
      "run": "pnpm screenshots",
      "artifacts": "screenshots/**",
      "timeoutMinutes": 15
    }
  ],
  "adoptPulls": [],
  "maxConcurrentImplement": 1,
  "maxOpenPrs": 3,
  "reviewReadToken": true
}
```

- **Image:** derive from the trooper image, as in `images/trooper/examples/Dockerfile.pnpm`.
  Allow-list it, and every service image, with `JM_ALLOWED_IMAGES`.
  The trooper's Corepack `pnpm` and `yarn` shims live in `/opt/corepack/bin`, last on `PATH` (a
  login shell gets it back from `/etc/profile.d`), and the Node image's bundled Yarn 1 is removed.
  A repository that declares `packageManager` gets that version, fetched and checked on first use.
  A zone image may instead `npm i -g pnpm@<version>` (or yarn): it installs into `/usr/local/bin`
  without a conflict and wins for the agent and the gates (pnpm 10 still switches to a version
  `packageManager` pins; pnpm 9 doesn't). The example does this with a checksum-checked pnpm
  tarball; don't run `corepack enable` in a zone image, which puts shims back into
  `/usr/local/bin`. A toolchain a zone image adds to `PATH` with `ENV` also needs an
  `/etc/profile.d` snippet, as the go and jvm presets have, or a login shell loses it. The preset
  e2e (`images/trooper/e2e/presets.sh`) checks all of this, the example included.
- **Limits:** the default of 512 counts threads and is too low for many large test suites. A gate
  that hits it says so in its output.
- **Services:** run on an internal network for one drop. The agent and the gates get
  `JM_SERVICE_DB_HOST` and `JM_SERVICE_DB_PORT`, and the agent's system prompt names each service.
  Point the project's own variable at them in its docs (for example a test-database URL). Containers are never pulled automatically, so `docker pull` each image on
  the stick's host first.
- **Gate secrets:** each value comes from `JM_ZONE_SECRET_<ZONE>_<NAME>`. **Any PR's gate code,
  including an install script, can read and send these.** With egress `off` (the default) nothing
  limits where they go, and even under `enforce` an allowed host can carry them out (below), so
  use only throwaway or sidecar-local values, never a real credential.
- **Egress (M4):** `"egress": { "mode": "enforce", "allow": ["…"] }` on a zone gives each drop its
  own internal `/28` network with no route out, no IPv6 and no address on the host's side of the
  bridge; the only exit is a per-drop proxy that allows `CONNECT` on port 443 to listed public
  hosts (the base list, the preset's hosts and `allow`). `monitor` lets any public host through
  and lists it on the drop page, so run `monitor` first and move to `enforce` once the drop page
  shows no unlisted host. Drop networks come from `JM_DROP_SUBNET_POOL` (default
  `172.30.0.0/16`): keep it clear of the daemon's `default-address-pools` and of your LAN.
  - **Engine.** Docker Engine **27.0 or later** (tested on 29.9.2). The bridge driver accepts
    options it doesn't know without complaint, so the stick doesn't trust the option that keeps
    the host off the drop's gateway: at startup it checks it. It refuses an engine older than
    27.0; then on a real drop network it starts a listener on the host network and a container
    with a drop's settings, and requires that the gateway holds no host address, that the
    listener can't be reached at the gateway, that IPv6 is off in the container, and that the
    `jumpmaster-egress` image (`JM_EGRESS_IMAGE`) starts there and prints its ready line. Only then
    does it advertise egress; otherwise its log says `egress-v1 not advertised:` and why, and the
    zone's drops stay queued. The image workflow's egress e2e (`images/trooper/e2e/egress.sh`)
    checks the rest on each run's engine.
  - **Zone image.** Only a trooper that understands the drop's egress settings can run under
    `monitor` or `enforce`: one built before egress ignores them and would fail every drop for
    want of a network. The trooper image carries the label `org.jumpmaster.trooper.egress="1"`,
    which every image built `FROM` it inherits. Before it creates anything for an egress drop the
    stick inspects the zone's image, and if the label is missing or different (or the image can't
    be inspected) it fails the drop with `image <name> does not declare egress support …` and
    starts no network, proxy or trooper. Fix: rebuild the zone image `FROM` a current trooper image
    (`docker image inspect --format '{{ index .Config.Labels "org.jumpmaster.trooper.egress" }}'
    <image>` prints `1`), or set the zone's egress back to `off`. Drops with egress `off` are not
    checked. The egress e2e runs an unlabelled image in both modes to check the refusal.
  - **The drop page's Egress table** itemises up to 200 hosts per decision (denied, unlisted,
    allowed); the rest show as one `(N more … hosts)` row for that decision. A cap per decision
    means a flood of refusals can't hide an unlisted or allowed host, but a page with an overflow
    row is not a clean bill of health: the hosts in it were not reviewed.
  - **Proxy limits:** 128 tunnels and 256 connections per drop by default
    (`JM_EGRESS_MAX_TUNNELS`, `JM_EGRESS_MAX_CONNECTIONS` on the stick, passed to each proxy).

  What egress does not stop:
  - **Exfiltration through an allowed host.** In an implement, heal or resolve drop the trooper's
    root process holds the author token and `github.com` is allowed: that is an unbounded write
    channel to anything the token can reach (the agent itself never holds the token). The
    operator's Claude token reaches `api.anthropic.com`. Domain fronting on a shared CDN remains
    where the CDN still allows it (the proxy does not compare the TLS SNI with the CONNECT host).
  - **What each listed host accepts.** No shipped host should take writes without a credential:
    `api.anthropic.com` and `github.com` need the tokens above; the package registries and
    download hosts (`registry.npmjs.org`, `nodejs.org`, `pypi.org`, `files.pythonhosted.org`,
    `objects.githubusercontent.com`, `codeload.github.com`, the Maven and Gradle hosts,
    `proxy.golang.org`, `sum.golang.org`) serve reads; a publish needs a registry token the drop
    doesn't have. Reads still leak a little: the module path a drop asks `proxy.golang.org` for is
    fetched from that module's own host, which sees it. Generic object stores (for example
    `storage.googleapis.com`, `*.s3.amazonaws.com`) accept anonymous writes to any bucket that
    allows them: never list one. The go preset sets `GOTOOLCHAIN=local` so it needs none.
  - **Wildcard entries.** `*.example.com` lets a drop make the proxy resolve any name under
    `example.com` (a DNS side channel to whoever runs that zone) and reach any host under it on
    443. No shipped list uses a wildcard; add one only for a domain you trust that much.
  - **Your own public address.** The proxy refuses private and reserved addresses, but it can't
    know the host's public IP. In `monitor`, and in `enforce` if you list your own domain, a drop
    can reach port 443 on your own public address (a VPS, or the router in front of a home
    server).
  - **Tools that ignore the proxy** get no route at all, so they fail rather than leak.
  - **The proxy's own lookups** use the engine's DNS: in `enforce` an unlisted name is refused
    before any lookup, but in `monitor` every name a drop asks for is resolved.
  - **The services** share the drop network: a service image can use the proxy like the trooper.
    Pin service images by digest.
- **Verification:** runs during review with no credentials. A matching PR must produce at least
  one PNG, JPEG, WebP or JSON artifact, 10 at most and 5 MB each. Artifacts are stored and linked
  from the drop page, and the reviewer inspects them. Treat them as readable by anyone with access
  to that page. A browser step needs `--no-sandbox`, because the image has no setuid binaries, and
  an `shmMb` limit.
- **Concurrency:** raising `maxConcurrentImplement` adds conflicts that resolve drops must fix.
  Start at 1.
- **Open PR cap:** `maxOpenPrs` (an integer from 1 to 50; absent, the default, means no cap)
  bounds how many of the zone's items may be in `pr_open` at once. At the cap, a pass starts no
  new implement drop, and the status line (home and `ctl status`) says
  `waiting: <n> open PRs (cap <maxOpenPrs>)`. Resolve, heal, review, resume and crew drops still
  run, so open PRs keep moving toward merge; once one merges or closes, the next pass starts the
  next ready issue. Each PR that lands moves main under the others, so a small cap keeps approved
  PRs from going stale and spending their `resolve-total` budget.
- **Merge-stall hold:** `mergeStallHours` (an integer from 0 to 72, default 4; 0 turns it off).
  When the zone has 3 or more items in `pr_open` and no PR has merged for that many hours (merged
  by Jumpmaster or on the forge), a pass starts no new implement drop and the status line says
  `waiting: no merge in <H>h with <N> open PRs`. Other drops still run, and the next pass after a
  merge starts work again. When the open PR cap also applies, the cap's words are shown. The clock
  starts at the zone's last merge even when its open PRs are younger, so a zone idle past the
  threshold holds as soon as its third PR opens. With no merge ever, it starts when the earliest
  of the open PRs was first seen; new pushes to that PR (resolve, heal, base sync) do not move it,
  and a PR reopened under a new number counts from when the new PR was first seen.
- **CI backlog:** when `ciBacklogPrs` (2 to 50, default 3) or more open PRs have checks that have
  waited `ciBacklogMinutes` (0 to 1440, default 60; 0 turns the check off) for a runner, a pass
  raises one `ci_backlog` briefing naming the PRs, the stuck checks and the oldest wait, and starts
  no new implement drop (`waiting: CI backlog (<n> pull requests waiting for a runner)`; observe
  mode records `would_wait:ci_backlog`). Heals, reviews, merges and resumes still run. The
  briefing is withdrawn, and the hold lifts, on the first pass that reads every open PR's checks
  and finds the queue moving; a pass with a failed read leaves it as it is. Only the checks a PR
  waits on count: its required checks when branch rules name any, otherwise every queued check.
  It reads only what each pass already reads, so it costs no forge request. Because a head past
  `ciDeadlineMinutes` (default 45) with approved review parks on its own queued checks, set
  `ciBacklogMinutes` below `ciDeadlineMinutes` if approved PRs should count too.
- **Zone stalled:** a parked crew issue no longer holds its objective's other promotions: one
  without `after` goes ahead, and a parked issue takes no `maxConcurrentImplement` place (an
  `after` naming it still waits for it to merge; retried, it counts again). When the zone is not
  paused, no drop runs but a crew lead's or a refute's, every item is done or parked, no crew slot
  is free and there is at least one promotion and every promotion waits, for 60 minutes since the
  newest change to an item or pending crew issue, a pass raises one `zone_stalled` briefing naming
  each waiting promotion and what it waits on (a parked target with its open briefing's number).
  Slots held only by crew issues that are not promotions (say `staged` ones awaiting a ruling), or
  `maxStaged: 0`, are never a stall. It is withdrawn on the first pass the zone is no longer
  stalled; it changes nothing else. Once noted, it is not raised again while the same stall lasts;
  the first pass that finds a noted stall over ends it, and a later stall is measured afresh from
  that pass, as after a withdrawal.
- **Shared CI failure:** when 3 or more open PRs fail the same GitHub Actions check at the same
  annotated file and line set, a pass raises one `shared_failure` briefing per such signature
  naming the check, the locations and the PRs: the cause is likely on the default branch or in
  CI. While it is open those PRs get no CI heal (no heal budget is charged; they are not parked)
  and no new implement drop starts in the zone; both show
  `waiting: shared CI failure (<check>) on <n> PRs`. Reviews, resolves and merges of green PRs
  still run. Fix the cause on the default branch and re-run the PRs' CI: the briefing is
  withdrawn, and heals and implements resume, on the first pass that reads every open PR's checks
  and annotations and finds fewer than 3 carrying it; a pass with a failed read leaves it as it
  is. Ruling it `Noted` closes the row, and a later pass raises it again while the failure lasts.
  Failures with only the runner's exit-code line, and GitLab failures, carry no signature.
- **Overlap hold:** a ready issue whose `## Placement` names a file an open PR changes is not
  started while that PR is open; the next ready issue in rank starts instead. Placement paths are
  the section's inline code spans that look like repository paths (they contain `/` or end in a
  file extension); one ending in `/` is a directory and overlaps every file under it. The held
  issue's reason reads `waiting: overlaps #<pr> on <path>` on the project's **Work** tab and in the status
  line, and observe mode's Log shows "Would hold #N (waiting: overlaps #<pr> on <path>)". Each pass stores the open PR's file list
  when GitHub returns it complete; an incomplete or unread list holds nothing back, and an issue
  whose Placement names no path is never held. Neither rule touches work already running or open.
- **Attribution:** `"attribution": false` stops the agent adding Claude's co-author trailer and
  PR attribution, for projects whose policy forbids them. Jumpmaster's own PR and review text
  never carries a tool footer.
- **Memory:** `memoryMb` also caps swap for the trooper container, so it can't thrash a host it
  shares with other work. Service sidecars have no memory limit yet.
- **pnpm:** pin pnpm 10 or later in the root `package.json` (`packageManager`), run that
  version in the image, and set `"trustPnpmBuildBlocking": true`. Otherwise every new package in
  `pnpm-lock.yaml` parks `gate tool changed: dependency added: …`. Packages allowed to build are
  still reported, and every new package parks as unverifiable when a pnpmfile is present.
  Gates run with `CI=true` (frozen installs, `jest --ci`, no watch mode; `"gateCi": false` turns it
  off, see the M1 runbook). `pnpm-workspace.yaml`,
  `.pnpmfile.*`, `pnpmfile.*` and `patches/**` are protected
  paths: a PR that touches them always waits for a person.
- **Gate-change override:** a PR that parks `gate script changed` or `gate tool changed` goes on
  once someone with maintain or admin (or a login in `overrideApprovers` with write access)
  approves its current head on GitHub. Any new push needs a new approval. In starter mode the
  operator's own account is the bots' token, so the operator's approval never counts; rule
  `Allow these gate changes for <sha7>` on the item's parked briefing instead (m1-loop runbook,
  section 3). That ruling binds to the head it names: a new push parks again.
- **Git hooks:** a project's hooks (husky, lint-staged) run on the agent's commits, but not on the
  trooper's own housekeeping commits, so a hook can't fail a drop after the work is done.

## Stages

Before stage 5, rollback is: stop Jumpmaster. Nothing was written.

### 1. Prepare

Configure the zone as above with `"mode": "observe"`. For a private repository, set
`JM_GITHUB_READ_TOKEN` and `"reviewReadToken": true`. List open agent PRs in `adoptPulls`, so
observe sees PR decisions too. Each one's issue must carry the ready label, or the Log shows
"Refused to adopt a pull request (#N has no work item: …)".

**Pass:** the server starts, and the Log (`/activity/log`) fills up within a few passes.

### 2. Observe

Run this alongside the old system for at least a day. Compare the Log (`/activity/log`) to what it really
does, and investigate each difference. The Log words each entry; the bullets below quote them, with
`#N` for the issue or PR.

- "Would start reviewing #N" is the steady state for a PR, because observe never produces a verdict.
  Later decisions ("Would post the review on #N", "Would merge #N", "Would start healing #N")
  only appear for PRs with verdicts from an earlier active run.
- "Would park #N (reason)" is the most useful signal: protected paths, changed gate scripts and tools, and
  branch protection problems all show up here. A `gate tool changed: dependency added` on every
  dependency PR means pnpm is not pinned to 10 or later, or `trustPnpmBuildBlocking` is off
  (see Zone settings).
- "Would resume #N" means a ready issue has an old `agent/issue-N` branch that would be
  continued. Delete the branch or accept it for each one.
- "Refused to adopt a pull request (reason)" lists PRs that won't be adopted, and why. It
  happened, so it has no "Would".
- "Would hold #N (blocked by …)" means a ready issue has an open GitHub "blocked by" link, so it won't
  start until every blocker closes. A change to the blocker set adds a new row, so count issues,
  not rows. `unreadable blocker` means the link points at an issue the author token can't see;
  the issue waits rather than guess.

Jumpmaster reads only GitHub's native issue dependencies. It ignores labels such as `blocked`
and dependency markers in issue bodies that other tools use, so convert those to "blocked by"
links before stage 5, or the blocked issues become startable.

**Pass:** you can explain every difference.

### 3. Drain

Stop the old system and let its work finish. Refresh `adoptPulls` with the PRs still open, keeping
only one in the first batch.

**Pass:** the old system has nothing running and can't start anything.

### 4. Protect

**This binds everyone.** With no bypass list, the owner's own hand-opened PRs need an approval from
someone else too, and so do all other collaborators' PRs. Decide this deliberately.

1. Export the current settings:
   `gh api repos/OWNER/REPO/branches/main/protection > classic-protection.json`
2. Create the ruleset from section 2 of the M1 runbook, with each required check pinned to its app
   and an empty bypass list.
3. Remove the classic protection only once the ruleset is active.
4. Confirm `/` shows no `unsafe branch protection` reason, and that this reads `never` for both
   tokens: `gh api repos/OWNER/REPO/rulesets/ID --jq .current_user_can_bypass`

**Rollback:** delete the ruleset and restore the export.

### 5. Switch

1. `ctl resume main` with one adopted PR and one issue. Watch it through to a merge.
2. Add more PR numbers to `adoptPulls` in batches, restarting the server each time.
3. Release the backlog by labelling issues.

Keep the old system stopped but installed.

**Pass:** one week of normal work with no hand-merges and no unexplained parks.

**Rollback:** `ctl pause main`, then let the old system continue. Check first how it treats PRs and
markers Jumpmaster left behind, since that differs per system.

### 6. Retire

After the week holds, remove the old system and any accounts it needed.

## Next

Once the project runs on Jumpmaster, the [M3 crew runbook](m3-crew.md) adds a crew that turns the
objectives in `GOAL.md` into staged issues for you to promote.
