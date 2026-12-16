# Changelog

## Unreleased

### Fixed

- A GitHub pull request whose required checks never started (GitHub created no workflow run when
  it opened) no longer just waits out the CI deadline and parks. Five minutes after its head was
  first seen with none of the required checks present, in any state, the server closes and
  reopens it once, adding no commit, so GitHub sends `reopened` and starts them; the CI deadline
  then counts from the reopen, and so do the status line's minutes. A close and reopen cut short
  by a stop is finished at the start of the next pass, in an active, paused or observing project,
  and three failed reopens park the item. Each Retry allows one more restart. Observe mode records
  `would_restart_checks`; GitLab merge requests are unchanged (#1082).
- An approval or a gate allowance is no longer carried to a head an agent wrote (a resolve drop,
  a heal, any other push) when that head moves an approved line, for example the same `+` line
  into another function. Only GitHub's own signed update-branch merge of the approved head and
  its recorded base is compared on the changed lines alone (#1008's comparison); every other
  head, every GitLab head included, carries only when its whole diff, context lines and hunk
  boundaries included, is the same apart from `@@` line numbers. Otherwise it is reviewed, or
  for a gate allowance parked and briefed again (#1037).
- Needs you no longer lists a parked work item twice. When a parked item has its own open
  `item:<id>` briefing in the same project, only the briefing row is listed, so Home's list and
  the top bar's badge count it once. A parked item with no listed briefing (none open, another
  zone's, or held by a paused or observing project) still gets its Parked row (#988).
