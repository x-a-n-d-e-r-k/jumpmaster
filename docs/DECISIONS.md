# Decisions

Rules the specs left open, as decided when they were built. Each names its issue.

## D-957: owner comments reach the drops that work an issue (#957)

**What drops read.** Every drop that reads an issue (implement, review, heal, resolve, triage,
refute, diagnose) gets the issue's comments after its body, oldest first, each with its author,
its creation time and, when edited, its edit time. They sit in their own data fence
(`issue-comments`), neutralised like the issue text, so a comment cannot close a fence or pass
for a heading. They never change a drop's permissions, gates, egress, tokens or protected paths:
those come from the zone's config alone.

**Whose comments.** A comment is kept only when its author has write access (`Forge.isTrusted`,
the same check as for an issue's author). Left out: GitHub `Bot` accounts, the zone's
`botLogins`, and Jumpmaster's own author and reviewer logins. Logins compare without case.

**Starter mode (#1014).** In a starter zone the author login is the operator's own account, so
leaving it out would drop every comment the owner writes. There the author login is not left
out by login: its comments are kept, except those whose last line is a Jumpmaster marker
(`<!-- jm:... -->`). Every comment Jumpmaster posts ends with one (`commentMarker`, sent only
through the outbox's `comment_issue`), and text it relays is escaped so it cannot carry one. Why
markers and not login: the login is shared, the marker is what only Jumpmaster writes; it is the
same signal `findIssueCommentByMarker` reads. Two-bot zones are unchanged.

**Size cap.** 20,000 characters of comment bodies (`MAX_ISSUE_COMMENT_CHARS`). Over it, the
oldest are left out first and the newest kept; the section says how many were left out. A newest
comment alone over the cap is cut to it.

**When they are read.** For work items, on each sync pass, and stored on the item
(`work_items.comments_json`): implement, review, heal, resolve and diagnose drops read the stored
copy. A failed read keeps the last copy. For triage and refute, fresh when the drop is queued; a
failed read queues the drop without comments.

**Not an issue-text change.** A new or edited trusted comment does not change the triage text
hash (`body_sha`) or a crew issue's refute basis: it starts no new triage or refute and does not
reset `maxTriage` or `maxRefute`. The next drop on the issue reads it. Why: any collaborator's
remark ("thanks", "+1") would otherwise re-run triage and reset its attempt budget, and the
backlog listing would cost one comment read per open issue per pass. To have triage look again,
edit the issue's title or body.

**The triage gate.** `issueGateReasons` reads the title and body only. The gate checks the issue's
format and the protected paths it names; a comment can't make an issue drop-ready, and the gate
stays a pure function of the issue text.

**GitLab.** `Forge.listIssueComments` is one method both adapters implement: GitHub's issue
comments, and GitLab's issue notes without system notes. GitLab's note author carries no account
type, so its bot users are left out by `botLogins`.
