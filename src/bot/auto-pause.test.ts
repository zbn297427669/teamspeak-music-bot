import { describe, it, expect } from "vitest";
import {
  countOccupancyListeners,
  decideOccupancyAction,
  isIgnoredForOccupancy,
  occupancyFromClientList,
  shouldResumeOnReturn,
} from "./auto-pause.js";

describe("decideOccupancyAction", () => {
  it("pauses when empty while playing and enabled", () => {
    expect(decideOccupancyAction("playing", false, true, 0)).toBe("pause");
  });
  it("does not pause when the feature is disabled", () => {
    expect(decideOccupancyAction("playing", false, false, 0)).toBe("none");
  });
  it("does not pause when idle (nothing playing)", () => {
    expect(decideOccupancyAction("idle", false, true, 0)).toBe("none");
  });
  it("does not pause when already paused", () => {
    expect(decideOccupancyAction("paused", false, true, 0)).toBe("none");
  });
  it("resumes when re-populated and we auto-paused", () => {
    expect(decideOccupancyAction("paused", true, true, 2)).toBe("resume");
  });
  it("does NOT resume a user-paused track on re-population", () => {
    expect(decideOccupancyAction("paused", false, true, 2)).toBe("none");
  });
  it("does nothing when re-populated and already playing", () => {
    expect(decideOccupancyAction("playing", false, true, 2)).toBe("none");
  });
  it("resume is independent of the enabled flag (we already auto-paused)", () => {
    expect(decideOccupancyAction("paused", true, false, 1)).toBe("resume");
  });
});

describe("occupancyFromClientList", () => {
  it("returns null when the query failed (0 clients — bot itself is always present)", () => {
    // This is the bug fix: a clientlist timeout makes getClientsInChannel()
    // return [], which must be treated as "unknown", NOT as an empty channel.
    expect(occupancyFromClientList(0)).toBeNull();
  });
  it("returns 0 other users when only the bot is in the channel", () => {
    expect(occupancyFromClientList(1)).toBe(0);
  });
  it("excludes the bot itself from the count", () => {
    expect(occupancyFromClientList(2)).toBe(1);
    expect(occupancyFromClientList(5)).toBe(4);
  });
  it("never yields a negative count (guards the -1 that caused false pauses)", () => {
    expect(occupancyFromClientList(-3)).toBeNull();
  });
});

describe("shouldResumeOnReturn (event-driven auto-resume)", () => {
  it("resumes when we auto-paused and are still paused", () => {
    // The reported gap: someone returns after an auto-pause. clientlist can't
    // confirm it (it times out while they're present), so we resume from the
    // clientEnter event alone.
    expect(shouldResumeOnReturn(true, "paused")).toBe(true);
  });
  it("does NOT resume a track the user paused by hand", () => {
    expect(shouldResumeOnReturn(false, "paused")).toBe(false);
  });
  it("does nothing if already playing (e.g. the bot's own enter at connect)", () => {
    // autoPaused is cleared to false on connect, so the bot's own clientEnter
    // is a no-op; this also covers the playing/auto-paused-flag-stale case.
    expect(shouldResumeOnReturn(false, "playing")).toBe(false);
    expect(shouldResumeOnReturn(true, "playing")).toBe(false);
  });
  it("does nothing when idle (nothing to resume)", () => {
    expect(shouldResumeOnReturn(true, "idle")).toBe(false);
    expect(shouldResumeOnReturn(false, "idle")).toBe(false);
  });
});

describe("isIgnoredForOccupancy (ignore-list matching)", () => {
  it("matches a UID exactly", () => {
    expect(isIgnoredForOccupancy({ uid: "uid-bot-1" }, ["uid-bot-1"])).toBe(true);
  });
  it("does NOT match UIDs case-insensitively (UIDs are case-sensitive)", () => {
    expect(isIgnoredForOccupancy({ uid: "uid-bot-1" }, ["UID-BOT-1"])).toBe(false);
  });
  it("matches nicknames case-insensitively", () => {
    expect(isIgnoredForOccupancy({ nickname: "MusicBot" }, ["musicbot"])).toBe(true);
    expect(isIgnoredForOccupancy({ nickname: "musicbot" }, ["MUSICBOT"])).toBe(true);
    expect(isIgnoredForOccupancy({ nickname: "MusicBot" }, ["MusicBot"])).toBe(true);
  });
  it("matches a nickname even when the client also has a UID", () => {
    expect(isIgnoredForOccupancy({ uid: "u1", nickname: "DJ Bob" }, ["dj bob"])).toBe(true);
  });
  it("does not substring-match nicknames", () => {
    expect(isIgnoredForOccupancy({ nickname: "MusicBotFan" }, ["musicbot"])).toBe(false);
  });
  it("tolerates surrounding whitespace in entries and nicknames", () => {
    expect(isIgnoredForOccupancy({ nickname: " MusicBot " }, ["  musicbot  "])).toBe(true);
    expect(isIgnoredForOccupancy({ uid: " u1 " }, ["u1"])).toBe(true);
  });
  it("blank / whitespace-only entries never match", () => {
    expect(isIgnoredForOccupancy({ uid: "u1", nickname: "n" }, ["", "   "])).toBe(false);
  });
  it("a client without uid or nickname is never matched", () => {
    expect(isIgnoredForOccupancy({}, ["u1", "someone"])).toBe(false);
  });
  it("an empty list ignores nobody", () => {
    expect(isIgnoredForOccupancy({ uid: "u1", nickname: "n" }, [])).toBe(false);
  });
});

describe("countOccupancyListeners (filtered occupancy count)", () => {
  const managed = new Set(["self-uid", "sister-instance-uid"]);
  const isManagedUid = (uid: string | undefined) => !!uid && managed.has(uid);

  it("returns null when the raw list is empty (query failed → unknown, never 'empty channel')", () => {
    expect(countOccupancyListeners([], { selfClientId: 1 })).toBeNull();
    expect(countOccupancyListeners([])).toBeNull();
  });
  it("counts every client when no filters are given", () => {
    const clients = [
      { id: 1, uid: "self-uid", nickname: "Bot" },
      { id: 2, uid: "u2", nickname: "Listener" },
    ];
    expect(countOccupancyListeners(clients)).toBe(2);
  });
  it("excludes the bot itself by client id", () => {
    const clients = [
      { id: 1, uid: "whatever", nickname: "Bot" },
      { id: 2, uid: "u2", nickname: "Listener" },
    ];
    expect(countOccupancyListeners(clients, { selfClientId: 1 })).toBe(1);
  });
  it("excludes managed bot uids (other instances of this project)", () => {
    const clients = [
      { id: 1, uid: "self-uid", nickname: "Bot" },
      { id: 2, uid: "sister-instance-uid", nickname: "TSMusicBot #2" },
      { id: 3, uid: "u3", nickname: "Listener" },
    ];
    expect(
      countOccupancyListeners(clients, { selfClientId: 1, isManagedUid }),
    ).toBe(1);
  });
  it("excludes ignore-list hits (uid or nickname)", () => {
    const clients = [
      { id: 1, uid: "self-uid", nickname: "Bot" },
      { id: 2, uid: "u-radio", nickname: "RadioBot" },
      { id: 3, uid: "u3", nickname: "someone-else" },
      { id: 4, uid: "u4", nickname: "Listener" },
    ];
    expect(
      countOccupancyListeners(clients, {
        selfClientId: 1,
        ignoreList: ["u-radio", "Someone-Else"],
      }),
    ).toBe(1);
  });
  it("returns 0 (not null) when a non-empty list is fully filtered — the channel IS empty", () => {
    // This is the point of the feature: only bots (self / managed / ignored)
    // in the channel → userCount 0 → auto-pause fires.
    const clients = [
      { id: 1, uid: "self-uid", nickname: "Bot" },
      { id: 2, uid: "sister-instance-uid", nickname: "TSMusicBot #2" },
      { id: 3, uid: "u3", nickname: "RadioBot" },
    ];
    expect(
      countOccupancyListeners(clients, {
        selfClientId: 1,
        ignoreList: ["radiobot"],
        isManagedUid,
      }),
    ).toBe(0);
  });
  it("keeps counting clients that carry no uid (nickname-only matching still works)", () => {
    const clients = [
      { id: 1, nickname: "Bot" },
      { id: 2, nickname: "Listener" },
    ];
    expect(countOccupancyListeners(clients, { selfClientId: 1 })).toBe(1);
    expect(
      countOccupancyListeners(clients, { selfClientId: 1, ignoreList: ["LISTENER"] }),
    ).toBe(0);
  });
});
