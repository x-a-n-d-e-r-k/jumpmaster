/**
 * The forge a zone lives on (spec §5.5, issue #667). A zone without `forge` is a GitHub zone, as
 * every zone was before GitLab: nothing fills the key in, so a stored document stays as it was.
 */
export const FORGE_KINDS = ['github', 'gitlab'] as const;
export type ForgeKind = (typeof FORGE_KINDS)[number];

/** The zone's effective forge: `github` unless it says `gitlab`. */
export function forgeKind(zone: { forge?: ForgeKind | undefined }): ForgeKind {
  return zone.forge === 'gitlab' ? 'gitlab' : 'github';
}

/**
 * Why a GitLab zone gets no forge pair: it has no `gitlab-pat/<zone>/author` token (issue #1005).
 * Names the zone id, which `ZONE_ID` limits to lower-case letters, digits and inner dashes, but
 * never a token, the base URL or the project path.
 */
export function gitlabNoAuthorToken(zoneId?: string): string {
  return `this GitLab project has no author token: set gitlab-pat/${zoneId ?? '<zone>'}/author`;
}

/** Why a GitLab zone gets no GitHub setup guidance. Fixed: never the base URL or project path. */
export const GITLAB_NO_GITHUB_GUIDANCE = 'GitHub setup guidance does not apply to a GitLab project';

/**
 * Whether `s` is an `https://` origin, with at most a trailing slash: no credentials, path, query
 * or fragment.
 */
export function isHttpsOrigin(s: string): boolean {
  if (typeof s !== 'string' || !/^https:\/\//i.test(s)) return false;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return false;
  const bare = s.endsWith('/') ? s.slice(0, -1) : s;
  return bare.toLowerCase() === u.origin.toLowerCase();
}
