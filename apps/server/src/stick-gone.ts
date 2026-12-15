// When a stick counts as gone (#1061, #1079): one definition for the doctor, Home and the sticks
// page's upgrade status. No imports, so the database layer can read it without a cycle.

/**
 * A stick is gone when it has not asked for work for longer than this (never seen: enrolled longer
 * ago, for the doctor). Shorter is a restart or an upgrade, which is not worth a warning.
 */
export const STICK_GONE_MS = 15 * 60_000;
