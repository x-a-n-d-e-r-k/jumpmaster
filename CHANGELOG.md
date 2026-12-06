# Changelog

## Unreleased

### Fixed

- Needs you no longer lists a parked work item twice. When a parked item has its own open
  `item:<id>` briefing in the same project, only the briefing row is listed, so Home's list and
  the top bar's badge count it once. A parked item with no listed briefing (none open, another
  zone's, or held by a paused or observing project) still gets its Parked row (#988).
