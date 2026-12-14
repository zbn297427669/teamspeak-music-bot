export type PlayerStateName = "idle" | "playing" | "paused";
export type OccupancyAction = "pause" | "resume" | "none";

/**
 * The slice of a channel client (a `ClientEntry` from `getClientsInChannel()`,
 * or a clientEnter/clientMoved push event — both carry these fields) that the
 * occupancy filtering looks at.
 */
export interface OccupancyClientInfo {
  /** Connection-scoped client id (`ClientEntry.id`); lets the bot exclude itself. */
  readonly id?: number;
  /** Client nickname — matched against the ignore list case-insensitively. */
  readonly nickname?: string;
  /** Stable unique identifier (`ClientEntry.uid`); absent for clients without one. */
  readonly uid?: string;
}

/**
 * Whether an ignore-list entry names this client.
 *
 * Each entry matches EITHER the client's UID (exact, case-sensitive — UIDs are
 * base64-ish tokens where case matters) OR its nickname (case-insensitive, so
 * "MusicBot" and "musicbot" both hit). Blank entries never match anything.
 */
function matchesIgnoreEntry(client: OccupancyClientInfo, entry: string): boolean {
  const needle = entry.trim();
  if (!needle) return false;
  const uid = typeof client.uid === "string" ? client.uid.trim() : "";
  if (uid && uid === needle) return true;
  const nickname = typeof client.nickname === "string" ? client.nickname.trim() : "";
  return nickname.length > 0 && nickname.toLowerCase() === needle.toLowerCase();
}

/**
 * Whether a client is on the operator's "ignore for occupancy" list
 * (`config.ignoreClientsForOccupancy`). Ignored clients do not count as
 * listeners, so a channel containing only ignored clients reads as empty and
 * the auto-pause fires — that is the whole point of the list.
 */
export function isIgnoredForOccupancy(
  client: OccupancyClientInfo,
  ignoreList: readonly string[],
): boolean {
  return ignoreList.some((entry) => matchesIgnoreEntry(client, entry));
}

/**
 * Count the *real* listeners in a channel client list for the auto-pause /
 * idle decision, excluding:
 *  - the bot itself (matched by its connection client id),
 *  - clients on `config.ignoreClientsForOccupancy` (UID exact / nickname
 *    case-insensitive),
 *  - other bot connections owned by this process (`isManagedUid` — the
 *    ManagedVoiceClientRegistry shared by every BotInstance), so two instances
 *    of this project in one channel no longer "keep each other company".
 *
 * Preserves the `occupancyFromClientList` empty-means-unknown rule: a connected
 * bot is always in its own channel, so an EMPTY raw list can only mean the
 * underlying `clientlist` query failed → return `null` (occupancy unknown,
 * callers skip the decision) instead of 0. A NON-empty list whose every client
 * is excluded is a legitimate count of 0 — the channel truly has no listeners
 * and the auto-pause should fire.
 */
export function countOccupancyListeners(
  clients: readonly OccupancyClientInfo[],
  opts: {
    /** The bot's own connection client id, excluded from the count. */
    selfClientId?: number;
    /** Operator ignore list (UID / nickname entries). */
    ignoreList?: readonly string[];
    /** Returns true for UIDs owned by a bot connection in this process. */
    isManagedUid?: (uid: string | undefined) => boolean;
  } = {},
): number | null {
  if (clients.length === 0) return null; // query failed → occupancy unknown
  let count = 0;
  for (const client of clients) {
    if (opts.selfClientId !== undefined && client.id === opts.selfClientId) continue;
    if (opts.isManagedUid?.(client.uid)) continue;
    if (opts.ignoreList?.length && isIgnoredForOccupancy(client, opts.ignoreList)) continue;
    count += 1;
  }
  return count;
}

/**
 * Convert a channel client-list length into the number of *other* users, or
 * `null` when occupancy can't be determined.
 *
 * A connected bot is always a member of its own channel, so a valid query
 * returns at least 1 (the bot itself). A length of 0 therefore does NOT mean
 * "empty channel" — it means the underlying `clientlist` query failed (e.g. the
 * full-client `clientlist` command times out when other clients are present,
 * and `getClientsInChannel()` returns `[]` on error). Treating that failure as
 * "empty" is what caused playback to auto-pause within seconds whenever a
 * listener was actually in the channel. When the result is indeterminate we
 * return `null` so callers skip the auto-pause/idle decision entirely rather
 * than mis-reading an unknown state as empty.
 */
export function occupancyFromClientList(clientCount: number): number | null {
  if (clientCount <= 0) return null; // query failed → occupancy unknown
  return clientCount - 1; // exclude the bot itself
}

/**
 * Decide what auto-pause should do given channel occupancy.
 * - empty (userCount <= 0): pause iff enabled and currently playing.
 * - re-populated (userCount > 0): resume iff we previously auto-paused and are still paused.
 * `autoPaused` distinguishes our auto-pause from a user pause, so user pauses are never resumed.
 */
export function decideOccupancyAction(
  playerState: PlayerStateName,
  autoPaused: boolean,
  enabled: boolean,
  userCount: number,
): OccupancyAction {
  const empty = userCount <= 0;
  if (empty) {
    if (enabled && playerState === "playing") return "pause";
    return "none";
  }
  if (autoPaused && playerState === "paused") return "resume";
  return "none";
}

/**
 * Whether a confirmed arrival in the bot's channel should resume playback.
 * An arrival does not resume a pause requested manually.
 */
export function shouldResumeOnReturn(
  autoPaused: boolean,
  playerState: PlayerStateName,
): boolean {
  return autoPaused && playerState === "paused";
}
