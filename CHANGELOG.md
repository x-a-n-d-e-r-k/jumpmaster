# Changelog

## Unreleased

### Fixed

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
