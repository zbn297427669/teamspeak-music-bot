import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { join } from "node:path";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { getDefaultConfig, loadConfig, saveConfig, migrateLegacyConfig, defaultPlatform, DEFAULT_VOICE_DUCKING, DEFAULT_KEEP_WARM_MINUTES } from "./config.js";

// Wrap the fs functions config.ts uses in call-through spies so the atomic-write
// and transient-read-error paths can be observed/forced. Everything else (mkdtemp,
// rmSync, existsSync, …) is the real implementation via `...actual`, so all other
// tests keep their real filesystem behavior. `vi.spyOn` can't be used here because
// the node:fs ESM namespace is non-configurable in this setup.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

describe("config", () => {
  const dirs: string[] = [];

  function makeTmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "tsmusicbot-test-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true });
    }
    dirs.length = 0;
  });

  it("returns default config when file does not exist", () => {
    const config = loadConfig("/nonexistent/path/config.json");
    expect(config).toEqual(getDefaultConfig());
  });

  it("defaults voice ducking to disabled at 30 percent with a -50 dBFS trigger and 200 ms confirmation", () => {
    expect(getDefaultConfig().voiceDucking).toEqual({
      enabled: false,
      volumePercent: 30,
      thresholdDbfs: -50,
      confirmMs: 200,
    });
  });

  it("defaults webHost to loopback", () => {
    expect(getDefaultConfig().webHost).toBe("127.0.0.1");
  });

  it("falls back to the loopback webHost when the key is absent", () => {
    const dir = makeTmpDir();
    // Mirrors the live data/config.json: webPort + publicUrl, no webHost.
    const path = join(dir, "legacy-no-webhost.json");
    writeFileSync(path, JSON.stringify({ webPort: 3000, publicUrl: "" }));
    const loaded = loadConfig(path);
    expect(loaded.webPort).toBe(3000);
    expect(loaded.webHost).toBe("127.0.0.1");
  });

  it("honors an explicit webHost and sanitizes malformed values", () => {
    const dir = makeTmpDir();
    const customPath = join(dir, "custom-webhost.json");
    writeFileSync(customPath, JSON.stringify({ webHost: " 0.0.0.0 " }));
    expect(loadConfig(customPath).webHost).toBe("0.0.0.0");

    const badValues: unknown[] = [null, 3000, "", "   ", ["0.0.0.0"]];
    for (const [i, bad] of badValues.entries()) {
      const path = join(dir, `bad-webhost-${i}.json`);
      writeFileSync(path, JSON.stringify({ webHost: bad }));
      expect(loadConfig(path).webHost).toBe("127.0.0.1");
    }
  });

  it("fills voiceDucking defaults for legacy and partial configs", () => {
    const dir = makeTmpDir();
    // A pre-threshold config.json (no voiceDucking at all, or only some
    // fields) loads with the full default block, trigger fields included.
    const legacyPath = join(dir, "legacy.json");
    writeFileSync(legacyPath, JSON.stringify({ webPort: 4000 }));
    expect(loadConfig(legacyPath).voiceDucking).toEqual({ ...DEFAULT_VOICE_DUCKING });

    const partialPath = join(dir, "partial.json");
    writeFileSync(partialPath, JSON.stringify({ voiceDucking: { enabled: true } }));
    expect(loadConfig(partialPath).voiceDucking).toEqual({
      ...DEFAULT_VOICE_DUCKING,
      enabled: true,
    });

    const volumeOnlyPath = join(dir, "volume-only.json");
    writeFileSync(
      volumeOnlyPath,
      JSON.stringify({ voiceDucking: { enabled: true, volumePercent: 20 } }),
    );
    expect(loadConfig(volumeOnlyPath).voiceDucking).toEqual({
      ...DEFAULT_VOICE_DUCKING,
      enabled: true,
      volumePercent: 20,
    });
  });

  it("loadConfig preserves valid voiceDucking values including range endpoints", () => {
    const dir = makeTmpDir();
    for (const volumePercent of [0, 37.5, 100]) {
      const path = join(dir, `voice-ducking-${volumePercent}.json`);
      writeFileSync(
        path,
        JSON.stringify({ voiceDucking: { enabled: true, volumePercent } }),
      );
      expect(loadConfig(path).voiceDucking).toEqual({
        ...DEFAULT_VOICE_DUCKING,
        enabled: true,
        volumePercent,
      });
    }

    // The trigger fields survive on their own, at both range endpoints.
    const triggerPath = join(dir, "voice-ducking-trigger.json");
    writeFileSync(
      triggerPath,
      JSON.stringify({
        voiceDucking: { enabled: true, thresholdDbfs: -100, confirmMs: 1000 },
      }),
    );
    expect(loadConfig(triggerPath).voiceDucking).toEqual({
      ...DEFAULT_VOICE_DUCKING,
      enabled: true,
      thresholdDbfs: -100,
      confirmMs: 1000,
    });
  });

  it("loadConfig strictly sanitizes malformed voiceDucking values", () => {
    const dir = makeTmpDir();
    const malformed: Array<{ name: string; json: string; enabledSurvives: boolean }> = [
      { name: "null-block", json: JSON.stringify({ voiceDucking: null }), enabledSurvives: false },
      { name: "array-block", json: JSON.stringify({ voiceDucking: [true, 10] }), enabledSurvives: false },
      { name: "string-block", json: JSON.stringify({ voiceDucking: "on" }), enabledSurvives: false },
      {
        name: "wrong-types",
        json: JSON.stringify({ voiceDucking: { enabled: "yes", volumePercent: "25" } }),
        enabledSurvives: false,
      },
      {
        name: "below-range",
        json: JSON.stringify({ voiceDucking: { enabled: true, volumePercent: -1 } }),
        enabledSurvives: true,
      },
      {
        name: "above-range",
        json: JSON.stringify({ voiceDucking: { enabled: true, volumePercent: 101 } }),
        enabledSurvives: true,
      },
      // JSON.parse("1e309") produces Infinity, exercising the finite-number guard.
      {
        name: "non-finite",
        json: '{"voiceDucking":{"enabled":true,"volumePercent":1e309}}',
        enabledSurvives: true,
      },
      {
        name: "threshold-wrong-type",
        json: JSON.stringify({ voiceDucking: { enabled: true, thresholdDbfs: "-45" } }),
        enabledSurvives: true,
      },
      {
        name: "threshold-above-range",
        json: JSON.stringify({ voiceDucking: { enabled: true, thresholdDbfs: 1 } }),
        enabledSurvives: true,
      },
      {
        name: "threshold-below-range",
        json: JSON.stringify({ voiceDucking: { enabled: true, thresholdDbfs: -101 } }),
        enabledSurvives: true,
      },
      {
        name: "threshold-non-finite",
        json: '{"voiceDucking":{"enabled":true,"thresholdDbfs":1e309}}',
        enabledSurvives: true,
      },
      {
        name: "confirm-negative",
        json: JSON.stringify({ voiceDucking: { enabled: true, confirmMs: -5 } }),
        enabledSurvives: true,
      },
      {
        name: "confirm-above-range",
        json: JSON.stringify({ voiceDucking: { enabled: true, confirmMs: 1001 } }),
        enabledSurvives: true,
      },
      {
        name: "confirm-wrong-type",
        json: JSON.stringify({ voiceDucking: { enabled: true, confirmMs: "200" } }),
        enabledSurvives: true,
      },
    ];

    for (const testCase of malformed) {
      const path = join(dir, `${testCase.name}.json`);
      writeFileSync(path, testCase.json);
      const loaded = loadConfig(path).voiceDucking;
      if (testCase.enabledSurvives) {
        expect(loaded).toEqual({ ...DEFAULT_VOICE_DUCKING, enabled: true });
      } else {
        expect(loaded).toEqual({ ...DEFAULT_VOICE_DUCKING });
      }
    }
  });

  it("defaults to the online sources with jellyfin as opt-in (disabled)", () => {
    const config = getDefaultConfig();
    expect(config.enabledProviders).toEqual(["netease", "qq", "bilibili", "youtube", "ytmusic", "kugou"]);
    expect(config.enabledProviders).not.toContain("jellyfin");
  });

  it("keeps pre-gating behavior for legacy configs without enabledProviders", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    // A config written before enabledProviders existed: no such field.
    writeFileSync(path, JSON.stringify({ webPort: 4000 }));
    const config = loadConfig(path);
    expect(config.enabledProviders).toEqual(["netease", "qq", "bilibili", "youtube", "ytmusic", "kugou"]);
    expect(defaultPlatform(config)).toBe("netease");
  });

  it("defaultPlatform follows the fixed priority order", () => {
    const config = getDefaultConfig();
    expect(defaultPlatform(config)).toBe("netease");

    // Jellyfin ranks after the online music platforms…
    config.enabledProviders = ["netease", "jellyfin"];
    expect(defaultPlatform(config)).toBe("netease");
    // …but ahead of the video sites…
    config.enabledProviders = ["bilibili", "jellyfin", "youtube"];
    expect(defaultPlatform(config)).toBe("jellyfin");
    // …and is the default when it is the only enabled source.
    config.enabledProviders = ["jellyfin"];
    expect(defaultPlatform(config)).toBe("jellyfin");
    // Nothing enabled → netease fallback (the gate then reports it disabled).
    config.enabledProviders = [];
    expect(defaultPlatform(config)).toBe("netease");
  });

  // --- #126: an explicit operator default source ---

  it("defaultPlatform is null by default (follow the priority order)", () => {
    expect(getDefaultConfig().defaultPlatform).toBeNull();
  });

  it("defaultPlatform() honors an explicit, enabled preference over the priority order", () => {
    const config = getDefaultConfig();
    // Priority would pick netease; a Bilibili-loving server sets B站 instead (#126).
    config.defaultPlatform = "bilibili";
    expect(defaultPlatform(config)).toBe("bilibili");
  });

  it("defaultPlatform() ignores a preference whose source is not enabled", () => {
    const config = getDefaultConfig();
    config.defaultPlatform = "jellyfin"; // opt-in, not enabled in the default config
    // Falls back to the fixed priority order (netease)…
    expect(defaultPlatform(config)).toBe("netease");
    // …until the preferred source is actually enabled.
    config.enabledProviders = [...config.enabledProviders, "jellyfin"];
    expect(defaultPlatform(config)).toBe("jellyfin");
  });

  it("loadConfig keeps a valid, enabled defaultPlatform", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ defaultPlatform: "bilibili" }));
    const config = loadConfig(path);
    expect(config.defaultPlatform).toBe("bilibili");
    expect(defaultPlatform(config)).toBe("bilibili");
  });

  it("loadConfig nulls a defaultPlatform that is unknown, disabled, or the wrong type", () => {
    const dir = makeTmpDir();
    // Unknown provider name.
    const p1 = join(dir, "c1.json");
    writeFileSync(p1, JSON.stringify({ defaultPlatform: "bogus" }));
    expect(loadConfig(p1).defaultPlatform).toBeNull();
    // Known provider, but not in enabledProviders.
    const p2 = join(dir, "c2.json");
    writeFileSync(p2, JSON.stringify({ enabledProviders: ["netease"], defaultPlatform: "bilibili" }));
    expect(loadConfig(p2).defaultPlatform).toBeNull();
    // Wrong type.
    const p3 = join(dir, "c3.json");
    writeFileSync(p3, JSON.stringify({ defaultPlatform: 42 }));
    expect(loadConfig(p3).defaultPlatform).toBeNull();
  });

  it("round-trips defaultPlatform through save/load", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    saveConfig(path, { ...getDefaultConfig(), defaultPlatform: "qq" });
    expect(loadConfig(path).defaultPlatform).toBe("qq");
  });

  it("respects an explicit jellyfin-only enabledProviders from disk", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    // e.g. a config persisted by the short-lived jellyfin-by-default builds.
    writeFileSync(path, JSON.stringify({ enabledProviders: ["jellyfin"] }));
    const config = loadConfig(path);
    expect(config.enabledProviders).toEqual(["jellyfin"]);
    expect(defaultPlatform(config)).toBe("jellyfin");
  });

  // ── audioQuality persistence (#125) ─────────────────────────────────────
  it("defaults audioQuality to each provider's in-memory default", () => {
    const config = getDefaultConfig();
    expect(config.audioQuality).toEqual({
      netease: "exhigh",
      qq: "exhigh",
      bilibili: "high",
      kugou: "128",
      jellyfin: "direct",
    });
  });

  it("fills audioQuality defaults for a legacy config without the field", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ webPort: 4000 }));
    const config = loadConfig(path);
    expect(config.audioQuality).toEqual(getDefaultConfig().audioQuality);
  });

  it("round-trips a saved audioQuality through save/load", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    const config = getDefaultConfig();
    config.audioQuality = {
      netease: "lossless",
      qq: "flac",
      bilibili: "high",
      kugou: "flac",
      jellyfin: "320",
    };
    saveConfig(path, config);
    const loaded = loadConfig(path);
    expect(loaded.audioQuality).toEqual(config.audioQuality);
  });

  it("coerces missing / non-string audioQuality fields to defaults", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    // netease valid, qq blank, bilibili wrong type, kugou missing, jellyfin valid.
    writeFileSync(
      path,
      JSON.stringify({ audioQuality: { netease: "lossless", qq: "  ", bilibili: 320, jellyfin: "192" } }),
    );
    const config = loadConfig(path);
    expect(config.audioQuality).toEqual({
      netease: "lossless",
      qq: "exhigh", // blank → default
      bilibili: "high", // non-string → default
      kugou: "128", // missing → default
      jellyfin: "192",
    });
  });

  it("retains a numeric QQ bitrate saved by an older settings API", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ audioQuality: { qq: 128 } }));
    expect(loadConfig(path).audioQuality.qq).toBe("128");
  });

  it("creates config file on save", () => {
    const dir = makeTmpDir();
    const path = join(dir, "sub", "config.json");
    const config = getDefaultConfig();
    saveConfig(path, config);

    const loaded = loadConfig(path);
    expect(loaded).toEqual(config);
  });

  it("merges partial config with defaults", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");

    // Save a partial config by writing only some fields
    const partial = { webPort: 8080, locale: "en" };
    writeFileSync(path, JSON.stringify(partial), "utf-8");

    const loaded = loadConfig(path);
    expect(loaded.webPort).toBe(8080);
    expect(loaded.locale).toBe("en");
    // defaults should fill in the rest
    expect(loaded.theme).toBe("dark");
    expect(loaded.commandPrefix).toBe("!");
    // auto-pause defaults OFF (occupancy detection is unreliable on some servers)
    expect(loaded.autoPauseOnEmpty).toBe(false);
  });

  // --- #86: config.json must live under (and be created in) the persisted data dir ---

  it("first run writes config.json into the data dir and reads it back", () => {
    const root = makeTmpDir();
    const dataDir = join(root, "data");
    const configPath = join(dataDir, "config.json"); // mirrors index.ts CONFIG_PATH

    // Boot sequence: load (missing -> defaults) then save.
    const config = loadConfig(configPath);
    saveConfig(configPath, config);

    expect(existsSync(configPath)).toBe(true);
    // A subsequent hand-edited file under the SAME persisted path is honored.
    writeFileSync(configPath, JSON.stringify({ webPort: 9999 }), "utf-8");
    expect(loadConfig(configPath).webPort).toBe(9999);
  });

  it("migrates a legacy root config into the data dir, preserving values", () => {
    const root = makeTmpDir();
    const legacyPath = join(root, "config.json");
    const newPath = join(root, "data", "config.json");
    writeFileSync(legacyPath, JSON.stringify({ webPort: 4242, publicUrl: "http://x" }), "utf-8");

    const migrated = migrateLegacyConfig(legacyPath, newPath);

    expect(migrated).toBe(true);
    expect(existsSync(newPath)).toBe(true);
    expect(existsSync(legacyPath)).toBe(false); // legacy moved, not duplicated
    const loaded = loadConfig(newPath);
    expect(loaded.webPort).toBe(4242);
    expect(loaded.publicUrl).toBe("http://x");
  });

  it("does NOT overwrite an existing data-dir config during migration", () => {
    const root = makeTmpDir();
    const legacyPath = join(root, "config.json");
    const newPath = join(root, "data", "config.json");
    writeFileSync(legacyPath, JSON.stringify({ webPort: 1111 }), "utf-8");
    saveConfig(newPath, { ...getDefaultConfig(), webPort: 2222 });

    const migrated = migrateLegacyConfig(legacyPath, newPath);

    expect(migrated).toBe(false); // new location wins, untouched
    expect(loadConfig(newPath).webPort).toBe(2222);
    expect(existsSync(legacyPath)).toBe(true); // legacy left intact when not migrated
  });

  it("migration is a no-op when there is no legacy config", () => {
    const root = makeTmpDir();
    const migrated = migrateLegacyConfig(join(root, "config.json"), join(root, "data", "config.json"));
    expect(migrated).toBe(false);
  });
});

describe("guestMode config", () => {
  it("defaults to disabled, all-bots, append-only", () => {
    const c = getDefaultConfig();
    expect(c.guestMode.enabled).toBe(false);
    expect(c.guestMode.bots).toBe("all");
    expect(c.guestMode.permissions).toEqual({
      addToQueue: true, playNext: false, playNow: false,
      skip: false, transport: false, removeClear: false, playMode: false,
      playCollection: false,
    });
  });

  it("deep-merges a partial guestMode so missing sub-keys are back-filled", () => {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(p, JSON.stringify({ guestMode: { enabled: true, permissions: { playNext: true } } }));
    const c = loadConfig(p);
    expect(c.guestMode.enabled).toBe(true);
    expect(c.guestMode.bots).toBe("all"); // back-filled
    expect(c.guestMode.permissions.playNext).toBe(true);
    expect(c.guestMode.permissions.addToQueue).toBe(true); // back-filled default
    expect(c.guestMode.permissions.skip).toBe(false); // back-filled default
    rmSync(dir, { recursive: true, force: true });
  });

  // --- B1: loadConfig must sanitize a hand-edited/legacy/corrupt guestMode ---

  function loadGuestMode(raw: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(p, JSON.stringify(raw));
    try {
      return loadConfig(p).guestMode;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  describe("bots normalization", () => {
    it("a numeric bots value falls back to the default \"all\" (no crash)", () => {
      const gm = loadGuestMode({ guestMode: { bots: 5 } });
      expect(gm.bots).toBe("all");
    });
    it("an array bots value is filtered to strings only", () => {
      const gm = loadGuestMode({ guestMode: { bots: ["a", 2, "b"] } });
      expect(gm.bots).toEqual(["a", "b"]);
    });
    it("the literal \"all\" is preserved", () => {
      const gm = loadGuestMode({ guestMode: { bots: "all" } });
      expect(gm.bots).toBe("all");
    });
  });

  describe("permissions coercion", () => {
    it("a non-boolean truthy flag is coerced to false; a real true stays true", () => {
      const gm = loadGuestMode({ guestMode: { permissions: { skip: 1, playNext: true } } });
      expect(gm.permissions.skip).toBe(false);
      expect(gm.permissions.playNext).toBe(true);
    });
    it("a string permissions value yields defaults with no numeric index keys", () => {
      const gm = loadGuestMode({ guestMode: { permissions: "hacked" } });
      // all known flags present at their defaults
      expect(gm.permissions).toEqual({
        addToQueue: true, playNext: false, playNow: false,
        skip: false, transport: false, removeClear: false, playMode: false,
        playCollection: false,
      });
      // no garbage index keys leaked from spreading a string
      expect((gm.permissions as unknown as Record<string, unknown>)["0"]).toBeUndefined();
    });
  });
});

describe("adminGroups normalization", () => {
  function loadAdminGroups(raw: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(p, JSON.stringify(raw));
    try {
      return loadConfig(p).adminGroups;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("defaults to [] when absent", () => {
    expect(loadAdminGroups({})).toEqual([]);
  });
  it("keeps valid non-negative integers", () => {
    expect(loadAdminGroups({ adminGroups: [6, 8] })).toEqual([6, 8]);
  });
  it("filters out negatives, non-integers and non-numbers", () => {
    expect(loadAdminGroups({ adminGroups: [6, -1, 2.5, "8", null] })).toEqual([6]);
  });
  it("a non-array value falls back to the default [] (no crash)", () => {
    expect(loadAdminGroups({ adminGroups: "6" })).toEqual([]);
  });
});

describe("spotify config", () => {
  it("defaults are present and disabled", () => {
    const c = getDefaultConfig();
    expect(c.spotify).toEqual({
      enabled: false,
      backend: "auto",
      clientId: "",
      clientSecret: "",
      deviceName: "TSMusicBot",
      bitrate: 320,
    });
  });

  it("loadConfig coerces bad spotify values back to safe defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(
      p,
      JSON.stringify({
        spotify: { enabled: "yes", backend: "bogus", bitrate: 7, clientId: 5 },
      })
    );
    const c = loadConfig(p);
    expect(c.spotify.enabled).toBe(false); // non-boolean → false
    expect(c.spotify.backend).toBe("auto"); // invalid enum → auto
    expect(c.spotify.bitrate).toBe(320); // invalid → 320
    expect(c.spotify.clientId).toBe(""); // non-string → ""
    expect(c.spotify.deviceName).toBe("TSMusicBot"); // missing → default
  });

  it("loadConfig preserves valid spotify values", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(
      p,
      JSON.stringify({
        spotify: {
          enabled: true,
          backend: "librespot",
          clientId: "abc",
          clientSecret: "def",
          deviceName: "MyBot",
          bitrate: 160,
        },
      })
    );
    const c = loadConfig(p);
    expect(c.spotify).toEqual({
      enabled: true,
      backend: "librespot",
      clientId: "abc",
      clientSecret: "def",
      deviceName: "MyBot",
      bitrate: 160,
    });
  });
});

// --- R2-1: saveConfig must write atomically (temp file + rename), never truncate ---

describe("saveConfig atomic write", () => {
  const dirs: string[] = [];
  function makeTmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-atomic-"));
    dirs.push(dir);
    return dir;
  }
  beforeEach(() => {
    vi.clearAllMocks(); // reset call history, keep the call-through implementations
  });
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("round-trips (save then load equals) and leaves NO .tmp file behind", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    const config = { ...getDefaultConfig(), webPort: 4567, adminPassword: "pw" };

    saveConfig(path, config);

    expect(loadConfig(path)).toEqual(config);
    // No temp remnants in the target directory.
    expect(readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  it("writes via a same-dir temp file then renameSync onto the final path", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");

    saveConfig(path, getDefaultConfig());

    expect(vi.mocked(renameSync)).toHaveBeenCalled();
    const [from, to] = vi.mocked(renameSync).mock.calls[0] as [string, string];
    expect(to).toBe(path); // renamed ONTO the real path
    expect(String(from)).not.toBe(path); // ...from a distinct temp file
    expect(join(String(from), "..")).toBe(join(path, "..")); // ...in the SAME directory
  });

  it("does not corrupt a pre-existing valid config when saving over it", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    saveConfig(path, { ...getDefaultConfig(), adminPassword: "first", webPort: 1234 });

    // Overwrite with a different, fully-formed config.
    saveConfig(path, { ...getDefaultConfig(), adminPassword: "second", webPort: 9999 });

    const loaded = loadConfig(path);
    expect(loaded.adminPassword).toBe("second");
    expect(loaded.webPort).toBe(9999);
    // The on-disk file is a single complete JSON document (no partial/truncated write).
    expect(() => JSON.parse(readFileSync(path, "utf-8"))).not.toThrow();
    expect(readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  it("cleans up the temp file (no .tmp remnant) when the rename fails", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error("rename boom");
    });

    expect(() => saveConfig(path, getDefaultConfig())).toThrow(/rename boom/);
    // The failed write left no temp file lying around.
    expect(readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);
  });
});

// --- R2-2: loadConfig must not treat a transient/corrupt read as "missing" ---

describe("loadConfig error handling", () => {
  const dirs: string[] = [];
  function makeTmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-load-"));
    dirs.push(dir);
    return dir;
  }
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("(a) ENOENT (missing file) returns defaults — unchanged first-run behavior", () => {
    const dir = makeTmpDir();
    expect(loadConfig(join(dir, "config.json"))).toEqual(getDefaultConfig());
  });

  it("(b) a non-ENOENT read error (EBUSY) rethrows instead of returning defaults", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    // A REAL config exists on disk; a transient lock must NOT collapse to defaults
    // (the caller would otherwise overwrite this real config with defaults).
    saveConfig(path, { ...getDefaultConfig(), adminPassword: "keep-me" });
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
      err.code = "EBUSY";
      throw err;
    });

    expect(() => loadConfig(path)).toThrow(/EBUSY/);
    // The on-disk config is untouched and still readable once the lock clears.
    expect(loadConfig(path).adminPassword).toBe("keep-me");
  });

  it("(c) corrupt JSON returns defaults AND backs up the original to *.corrupt-*", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    const garbage = "{ not: valid json, ";
    writeFileSync(path, garbage, "utf-8");

    const loaded = loadConfig(path);

    expect(loaded).toEqual(getDefaultConfig());
    const backups = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
    expect(backups.length).toBeGreaterThan(0);
    // The corrupt original is preserved verbatim (recoverable, never deleted).
    expect(readFileSync(join(dir, backups[0]), "utf-8")).toBe(garbage);
  });

  // (d)/(e) Valid JSON that is NOT a non-null object (null / [] / 42 / "str") passes
  // JSON.parse but would throw a raw TypeError in the per-field sanitize block
  // (property access on a non-object), bypassing the corrupt-backup path. It must be
  // treated EXACTLY like corrupt JSON: back up to *.corrupt-* (original preserved),
  // return defaults — NOT a thrown TypeError, and NOT a silent defaults-with-no-backup.
  it("(d) a `null` config is treated as corrupt: defaults + *.corrupt-* backup (original preserved)", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    writeFileSync(path, "null", "utf-8");

    let loaded: ReturnType<typeof getDefaultConfig>;
    expect(() => {
      loaded = loadConfig(path);
    }).not.toThrow();

    expect(loaded!).toEqual(getDefaultConfig());
    const backups = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
    expect(backups.length).toBeGreaterThan(0);
    expect(readFileSync(join(dir, backups[0]), "utf-8")).toBe("null");
  });

  it("(e) a non-object config (`[]` / `42`) is backed up + defaults, not a thrown TypeError", () => {
    for (const content of ["[]", "42"]) {
      const dir = makeTmpDir();
      const path = join(dir, "config.json");
      writeFileSync(path, content, "utf-8");

      let loaded: ReturnType<typeof getDefaultConfig>;
      expect(() => {
        loaded = loadConfig(path);
      }).not.toThrow();

      expect(loaded!).toEqual(getDefaultConfig());
      const backups = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
      expect(backups.length).toBeGreaterThan(0);
      expect(readFileSync(join(dir, backups[0]), "utf-8")).toBe(content);
    }
  });

  it("defaults savedQueuesEnabled and playKeepsQueue to false", () => {
    const c = getDefaultConfig();
    expect(c.savedQueuesEnabled).toBe(false);
    expect(c.playKeepsQueue).toBe(false);
  });

  it("coerces non-boolean savedQueues/playKeepsQueue values to false on load", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ savedQueuesEnabled: "yes", playKeepsQueue: 1 }));
    const c = loadConfig(path);
    expect(c.savedQueuesEnabled).toBe(false);
    expect(c.playKeepsQueue).toBe(false);
  });

  it("preserves savedQueues/playKeepsQueue true when explicitly enabled", () => {
    const dir = makeTmpDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ savedQueuesEnabled: true, playKeepsQueue: true }));
    const c = loadConfig(path);
    expect(c.savedQueuesEnabled).toBe(true);
    expect(c.playKeepsQueue).toBe(true);
  });
});

// 【本地新增】电台出站代理（config.radioProxy）。口径：只留合法 http(s) URL，
// 其余一律回落直连——手改坏的 config.json 不能把电台整路打死。
describe("radioProxy config", () => {
  function loadRadioProxy(raw: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(p, JSON.stringify(raw));
    try {
      return loadConfig(p).radioProxy;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("缺省是空串（直连）", () => {
    expect(loadRadioProxy({})).toBe("");
  });
  it("保留合法 http(s) 代理，顺手去掉首尾空格", () => {
    expect(loadRadioProxy({ radioProxy: "http://127.0.0.1:7897" })).toBe("http://127.0.0.1:7897");
    expect(loadRadioProxy({ radioProxy: "  http://gw:3128  " })).toBe("http://gw:3128");
  });
  it("socks / 乱码 / 非字符串一律回落直连", () => {
    expect(loadRadioProxy({ radioProxy: "socks5://127.0.0.1:1080" })).toBe("");
    expect(loadRadioProxy({ radioProxy: "不是地址" })).toBe("");
    expect(loadRadioProxy({ radioProxy: 7897 })).toBe("");
    expect(loadRadioProxy({ radioProxy: null })).toBe("");
  });
});

// 【本地新增】YouTube 源配置（config.youtubeProxy / config.youtubeCookies）。
// youtubeProxy 与 radioProxy 同口径；youtubeCookies 只存路径字符串，
// 文件存在性由使用方运行时判断，loadConfig 不碰文件系统。
describe("youtubeProxy / youtubeCookies config", () => {
  function loadYouTubeFields(raw: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(p, JSON.stringify(raw));
    try {
      const c = loadConfig(p);
      return { youtubeProxy: c.youtubeProxy, youtubeCookies: c.youtubeCookies };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("缺省都是空串（行为与没有这两个字段时完全一致）", () => {
    expect(loadYouTubeFields({})).toEqual({ youtubeProxy: "", youtubeCookies: "" });
    const defaults = getDefaultConfig();
    expect(defaults.youtubeProxy).toBe("");
    expect(defaults.youtubeCookies).toBe("");
  });

  it("youtubeProxy 只留合法 http(s) URL，顺手去掉首尾空格", () => {
    expect(loadYouTubeFields({ youtubeProxy: "http://127.0.0.1:7897" }).youtubeProxy)
      .toBe("http://127.0.0.1:7897");
    expect(loadYouTubeFields({ youtubeProxy: "  http://gw:3128  " }).youtubeProxy)
      .toBe("http://gw:3128");
  });

  it("youtubeProxy 的 socks / 乱码 / 非字符串一律回落直连", () => {
    expect(loadYouTubeFields({ youtubeProxy: "socks5://127.0.0.1:1080" }).youtubeProxy).toBe("");
    expect(loadYouTubeFields({ youtubeProxy: "不是地址" }).youtubeProxy).toBe("");
    expect(loadYouTubeFields({ youtubeProxy: 7897 }).youtubeProxy).toBe("");
    expect(loadYouTubeFields({ youtubeProxy: null }).youtubeProxy).toBe("");
  });

  it("youtubeCookies 保留去空格后的路径字符串，非字符串回落空串", () => {
    expect(loadYouTubeFields({ youtubeCookies: "data/cookies/youtube.txt" }).youtubeCookies)
      .toBe("data/cookies/youtube.txt");
    expect(loadYouTubeFields({ youtubeCookies: "  /srv/yt.txt  " }).youtubeCookies)
      .toBe("/srv/yt.txt");
    expect(loadYouTubeFields({ youtubeCookies: 42 }).youtubeCookies).toBe("");
    expect(loadYouTubeFields({ youtubeCookies: null }).youtubeCookies).toBe("");
  });

  it("两个字段互不影响，也不影响 radioProxy", () => {
    const got = loadYouTubeFields({
      youtubeProxy: "http://127.0.0.1:7897",
      youtubeCookies: "data/cookies/youtube.txt",
      radioProxy: "http://127.0.0.1:7898",
    });
    expect(got).toEqual({
      youtubeProxy: "http://127.0.0.1:7897",
      youtubeCookies: "data/cookies/youtube.txt",
    });
    const dir = mkdtempSync(join(tmpdir(), "tsmb-cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(p, JSON.stringify({ youtubeProxy: "http://127.0.0.1:7897" }));
    try {
      expect(loadConfig(p).radioProxy).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 占用忽略名单（config.ignoreClientsForOccupancy）：旧 config.json 没有该
// 字段时兼容为 []；非法形状回落默认；数组内只保留去空格后的非空字符串。
describe("ignoreClientsForOccupancy config", () => {
  function loadIgnoreClients(raw: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-cfg-"));
    const p = join(dir, "config.json");
    writeFileSync(p, JSON.stringify(raw));
    try {
      return loadConfig(p).ignoreClientsForOccupancy;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("defaults to [] in a fresh config", () => {
    expect(getDefaultConfig().ignoreClientsForOccupancy).toEqual([]);
  });
  it("legacy config.json without the key loads as [] (compat)", () => {
    expect(loadIgnoreClients({ autoPauseOnEmpty: true })).toEqual([]);
  });
  it("keeps valid string entries, trimming whitespace", () => {
    expect(loadIgnoreClients({ ignoreClientsForOccupancy: ["uid-1", " MusicBot "] })).toEqual([
      "uid-1",
      "MusicBot",
    ]);
  });
  it("drops non-string and blank entries", () => {
    expect(
      loadIgnoreClients({ ignoreClientsForOccupancy: ["ok", 42, null, "", "   ", {}] }),
    ).toEqual(["ok"]);
  });
  it("a non-array value falls back to the default [] (no crash)", () => {
    expect(loadIgnoreClients({ ignoreClientsForOccupancy: "uid-1" })).toEqual([]);
    expect(loadIgnoreClients({ ignoreClientsForOccupancy: null })).toEqual([]);
    expect(loadIgnoreClients({ ignoreClientsForOccupancy: { uid: "x" } })).toEqual([]);
  });
});

// --- Keep-warm grace minutes (config.keepWarmMinutes) ---------------------
describe("keep-warm config", () => {
  function loadKeepWarm(raw: unknown): number {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-kw-"));
    const p = join(dir, "config.json");
    writeFileSync(p, JSON.stringify(raw));
    try {
      return loadConfig(p).keepWarmMinutes;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("defaults to 10 minutes", () => {
    expect(DEFAULT_KEEP_WARM_MINUTES).toBe(10);
    expect(getDefaultConfig().keepWarmMinutes).toBe(10);
    // A config file with no mention of the key (every pre-existing install)
    // loads as the default — the feature is on out of the box.
    expect(loadKeepWarm({ autoPauseOnEmpty: true })).toBe(10);
    expect(loadKeepWarm({})).toBe(10);
  });

  it("keeps valid values, including 0 (off) and fractional minutes", () => {
    expect(loadKeepWarm({ keepWarmMinutes: 0 })).toBe(0);
    expect(loadKeepWarm({ keepWarmMinutes: 1 })).toBe(1);
    expect(loadKeepWarm({ keepWarmMinutes: 30 })).toBe(30);
    expect(loadKeepWarm({ keepWarmMinutes: 2.5 })).toBe(2.5);
  });

  it("clamps a negative value to 0 (off) — the safe direction", () => {
    expect(loadKeepWarm({ keepWarmMinutes: -5 })).toBe(0);
    expect(loadKeepWarm({ keepWarmMinutes: -0.5 })).toBe(0);
  });

  it("falls back to the default for malformed values", () => {
    expect(loadKeepWarm({ keepWarmMinutes: "10" })).toBe(10);
    expect(loadKeepWarm({ keepWarmMinutes: null })).toBe(10); // JSON cannot carry NaN; it serializes to null
    expect(loadKeepWarm({ keepWarmMinutes: { v: 10 } })).toBe(10);
    expect(loadKeepWarm({ keepWarmMinutes: [10] })).toBe(10);
  });

  it("round-trips through saveConfig/loadConfig", () => {
    const dir = mkdtempSync(join(tmpdir(), "tsmb-kw-rt-"));
    const p = join(dir, "config.json");
    try {
      saveConfig(p, { ...getDefaultConfig(), keepWarmMinutes: 45 });
      expect(loadConfig(p).keepWarmMinutes).toBe(45);
      saveConfig(p, { ...getDefaultConfig(), keepWarmMinutes: 0 });
      expect(loadConfig(p).keepWarmMinutes).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
