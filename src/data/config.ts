import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  copyFileSync,
  rmSync,
  renameSync,
} from "node:fs";
import { dirname } from "node:path";
import { normalizeProxyUrl } from "../net/proxy.js";
import type { BotAccess, GuestPermissions } from "./permissions.js";
import { GUEST_PERMISSION_FLAGS } from "./permissions.js";

export interface GuestModeConfig {
  enabled: boolean;
  bots: BotAccess; // "all" | string[]
  permissions: GuestPermissions;
}

export interface SpotifyConfig {
  enabled: boolean;
  backend: "auto" | "go-librespot" | "librespot";
  clientId: string;
  clientSecret: string;
  deviceName: string;
  bitrate: number;
}

export interface JellyfinConfig {
  /** Base URL of the Jellyfin server, e.g. "https://jellyfin.example.com". */
  serverUrl: string;
  authMode: "userpass" | "apikey";
  // userpass mode
  username: string;
  password: string;
  // apikey mode: admin API key + the user whose library/favorites/playlists are used
  apiKey: string;
  userId: string;
}

/**
 * Per-provider audio quality (音质), persisted so a restart keeps the user's
 * choice instead of resetting each provider to its in-memory default (#125).
 * The values are the same strings the WebUI/REST `POST /api/music/quality`
 * endpoint sends and each provider's setQuality() accepts; on startup they are
 * replayed onto the (shared, process-wide) providers. Providers ignore/normalize
 * unknown values, so a stale/hand-edited entry can never break playback.
 */
export interface AudioQualityConfig {
  netease: string;
  qq: string;
  bilibili: string;
  kugou: string;
  jellyfin: string;
}

export interface VoiceDuckingConfig {
  enabled: boolean;
  /** Percentage of the normal playback volume retained while someone speaks. */
  volumePercent: number;
  /**
   * Minimum speech energy for an incoming voice frame to count as "someone
   * is talking", in dBFS (negative; 0 = full scale). Frames quieter than
   * this — fan noise, hum, a keyboard across the room — never trigger
   * ducking. Default -50.
   */
  thresholdDbfs: number;
  /**
   * How long above-threshold audio must persist (ms) before ducking starts.
   * Momentary noises (a bumped mic, a keyboard click) do not last this long,
   * so they no longer duck the music. 0 restores the legacy instant attack.
   * Default 200.
   */
  confirmMs: number;
}

/** Safe voice-ducking defaults shared by getDefaultConfig(), loadConfig()
 * sanitization and every caller that needs a complete VoiceDuckingConfig. */
export const DEFAULT_VOICE_DUCKING: VoiceDuckingConfig = {
  enabled: false,
  volumePercent: 30,
  thresholdDbfs: -50,
  confirmMs: 200,
};

/** Default keep-warm grace period (minutes) after an auto-pause. Shared by
 * getDefaultConfig(), loadConfig() sanitization and the settings API's
 * fallback for legacy configs without the key. 0 = feature off. */
export const DEFAULT_KEEP_WARM_MINUTES = 10;

/** Accepted ranges for the two trigger fields, the single source of truth for
 * loadConfig(), POST /api/bot/settings and the ducking controller. Values
 * outside them are treated as invalid (defaults / ignored), never clamped
 * silently at the persistence layer. */
export const VOICE_DUCKING_RANGES = {
  thresholdDbfs: { min: -100, max: 0 },
  confirmMs: { min: 0, max: 1000 },
} as const;

/**
 * Providers gated by `enabledProviders`. Not listed here:
 *  - "local"   → governed by the existing `localAudioEnabled` flag
 *  - "spotify" → governed by the existing `spotify.enabled` flag
 */
export const GATEABLE_PROVIDERS = [
  "jellyfin",
  "netease",
  "qq",
  "bilibili",
  "youtube",
  "ytmusic",
  "kugou",
  "radio",
] as const;
export type GateableProvider = (typeof GATEABLE_PROVIDERS)[number];

/** Whether a platform may be used for search/playback under the current config. */
export function isProviderEnabled(config: BotConfig, platform: string): boolean {
  if (platform === "local") return config.localAudioEnabled !== false;
  if (platform === "spotify") return config.spotify.enabled;
  return config.enabledProviders.includes(platform as GateableProvider);
}

/**
 * The default platform for !play/!add/!playlist/!album and all REST/WebUI calls.
 *
 * An explicit user preference (`config.defaultPlatform`) wins whenever it points
 * at a source that is currently enabled — this lets e.g. a Bilibili-loving server
 * set B站 as the default so `!play <歌名>` needs no `-b` flag (issue #126). The
 * enabled-guard here matters at runtime too: if the operator later disables the
 * preferred source, we must fall through instead of returning a dead default.
 *
 * With no (usable) preference we fall back to the first enabled provider in a
 * fixed priority order (netease with the default config; jellyfin ranks after
 * the online music platforms because it is an opt-in source, but ahead of the
 * video sites for users who run it as their only music library). Falls back to
 * "netease" when nothing is enabled so callers always get a provider — the
 * enabled-gate then produces the friendly error.
 */
export function defaultPlatform(config: BotConfig): GateableProvider {
  const pref = config.defaultPlatform;
  if (pref && config.enabledProviders.includes(pref)) return pref;
  for (const p of ["netease", "qq", "kugou", "jellyfin", "bilibili", "youtube", "ytmusic"] as const) {
    if (config.enabledProviders.includes(p)) return p;
  }
  return "netease";
}

export interface BotConfig {
  webPort: number;
  /**
   * Address the WebUI HTTP server binds to. Defaults to loopback so a fresh
   * install is not reachable from the LAN; set to "0.0.0.0" (or a specific
   * interface address) to expose it.
   */
  webHost: string;
  locale: "zh" | "en";
  theme: "dark" | "light";
  commandPrefix: string;
  commandAliases: Record<string, string>;
  neteaseApiPort: number;
  qqMusicApiPort: number;
  adminPassword: string;
  adminGroups: number[];
  autoReturnDelay: number;
  autoPauseOnEmpty: boolean;
  /**
   * Clients whose presence should NOT count as a listener for occupancy
   * detection ("频道无人时自动暂停" + idle disconnect). Each entry matches a
   * client's UID (exact) or nickname (case-insensitive). Bot connections from
   * this project are always excluded automatically (ManagedVoiceClientRegistry),
   * even when not listed here. Default empty — nobody is ignored.
   */
  ignoreClientsForOccupancy: string[];
  /** Lower music volume while voice from another client is being received. */
  voiceDucking: VoiceDuckingConfig;
  idleTimeoutMinutes: number;
  /**
   * Keep-warm grace period (minutes) after an auto-pause (autoPauseOnEmpty).
   *
   * While the window is open the auto-paused stream stays completely intact
   * (decoder + upstream connection kept, paused position preserved), so a
   * listener returning within the window resumes near-instantly on the fast
   * path. When the window expires with the channel still empty, the stream is
   * released ("cold pause") and a later resume goes through the stream
   * recovery path (fresh URL + re-position). 0 = off: no window, no
   * proactive release (the legacy behavior).
   *
   * Only the auto-pause path and only tracks with a stream-recovery path
   * (netease/qq/bilibili/kugou, never live radio) are affected; manual
   * pauses never keep warm. Default 10.
   */
  keepWarmMinutes: number;
  /** Enable uploading and playback of server-stored local audio files. */
  localAudioEnabled: boolean;
  /**
   * Enable named save/load of queues (chat + web) AND auto-restore of the live
   * queue across a restart. Admin-controlled; default false so nothing is
   * persisted/restored until an operator opts in.
   */
  savedQueuesEnabled: boolean;
  /**
   * Per-user music accounts (admin-controlled, default false). When on, a web
   * user who linked their own platform account (Settings → 我的音乐账号) reads
   * search results, playlists and recommendations through their linked account
   * or an account assigned by an admin. Room playback uses the shared account.
   */
  perUserMusicAccounts: boolean;
  /**
   * When true, a single-song immediate !play (chat) / play-song (web) inserts
   * after the current track and jumps to it instead of clearing the queue, so
   * the rest of the queue survives and continues afterwards. Default false
   * keeps today's clear-and-play behavior.
   */
  playKeepsQueue: boolean;
  /**
   * Extra attempts to re-resolve a playable URL before a track is reported as
   * unplayable.
   *
   * NetEase intermittently answers `url: null` for a song that resolves fine a
   * second later (upstream risk-control / edge jitter), which users experienced
   * as "click once → 无法播放（区域/版权限制）, click again → works". Retrying
   * silently inside one request turns that into a normal play.
   *
   * 0 disables retries (fail fast, pre-existing behaviour). Clamped to 0..5 so
   * a hand-edited config cannot turn every failed track into a long stall.
   */
  playUrlRetries: number;
  // Public base URL used when generating share links (e.g. the bot专属链接).
  // Leave empty to use the browser's current origin. Example:
  //   "https://music.example.com" or "http://1.2.3.4:3000"
  publicUrl: string;
  // When true, Express trusts X-Forwarded-* headers from a reverse proxy
  // (nginx/Caddy/Cloudflare). Required for correct protocol/host detection
  // behind HTTPS-terminating proxies.
  trustProxy: boolean;
  guestMode: GuestModeConfig;
  spotify: SpotifyConfig;
  jellyfin: JellyfinConfig;
  /** Persisted per-provider audio quality (音质), restored on startup (#125). */
  audioQuality: AudioQualityConfig;
  /**
   * Which gateable providers are active (see GATEABLE_PROVIDERS). Default is
   * the online sources (NetEase/QQ/Bilibili/YouTube/YouTube Music/Kugou); jellyfin is an
   * opt-in extra that must be listed here (Settings → Jellyfin 音乐库 toggles
   * it). Sources not listed stay disabled — the NetEase/QQ embedded sidecar
   * API servers must not start (or bind ports 3001/3200) unless enabled.
   */
  enabledProviders: GateableProvider[];
  /**
   * Optional operator-chosen default source for commands/REST/WebUI calls that
   * omit a platform (issue #126). When set to an enabled gateable provider it
   * overrides the fixed priority order in defaultPlatform(); `null` (the default)
   * keeps that priority order. loadConfig cleans stale/unknown/disabled values
   * back to null.
   */
  defaultPlatform: GateableProvider | null;
  /**
   * 【本地新增，非上游】网络电台专用出站代理，例如 `http://127.0.0.1:7897`。
   *
   * 只管电台这一路：目录查询（radio-browser 镜像）、在线探测、ICY 曲目信息，
   * 以及 ffmpeg 拉直播流时给的 `http_proxy`/`https_proxy`。网易云 / QQ / 酷狗
   * 一律不受影响——它们对境外出口做地区判断，走代理反而放不出歌。
   *
   * 空串（默认）= 直连。只接受 http(s):// URL，别的（socks 等）按没配处理。
   */
  radioProxy: string;
  /**
   * 【本地新增，非上游】YouTube 专用出站代理，例如 `http://127.0.0.1:7897`。
   *
   * 只管 YouTube 这一路：yt-dlp 子进程（搜索 / 取流 / 直播解析）的
   * HTTP(S)_PROXY 环境变量，以及 youtube 平台播放流（googlevideo.com）
   * 拉取时的 ffmpeg 子进程代理。境内直连 YouTube 不可达，必须经代理出口。
   *
   * 网易云 / QQ / 酷狗 / B站 一律不受影响——它们对境外出口做地区判断，
   * 走代理反而放不出歌（systemd unit 故意不设全局 HTTP_PROXY 正是此因）。
   *
   * 空串（默认）= 行为与没有这个字段时完全一致（yt-dlp 继承进程环境，
   * 拉流直连）。只接受 http(s):// URL，别的（socks 等）按没配处理。
   * YouTube 直播解析在本字段为空时回退 radioProxy（保持旧行为可用）。
   */
  youtubeProxy: string;
  /**
   * 【本地新增，非上游】YouTube cookie 文件路径（Netscape 格式，yt-dlp
   * `--cookies` 原生可读），例如 `data/cookies/youtube.txt`。非空且文件
   * 存在时，所有 yt-dlp 调用追加 `--cookies <路径>`——出口 IP 被 YouTube
   * 风控（"Sign in to confirm you are not a bot"）时用于带上登录态。
   *
   * cookie 文件属于凭据：只存路径进 config，内容绝不进日志 / 错误信息 /
   * 仓库（data/ 已 gitignore）。空串（默认）= 不传 --cookies，行为不变。
   */
  youtubeCookies: string;
}

export function getDefaultConfig(): BotConfig {
  return {
    webPort: 3000,
    // Loopback by default: the WebUI must never be exposed to the LAN unless
    // the operator explicitly opts in by setting webHost.
    webHost: "127.0.0.1",
    locale: "zh",
    theme: "dark",
    commandPrefix: "!",
    commandAliases: { p: "play", s: "skip", n: "next" },
    neteaseApiPort: 3001,
    qqMusicApiPort: 3200,
    adminPassword: "",
    adminGroups: [],
    autoReturnDelay: 300,
    // Default OFF: occupancy detection relies on the full-client `clientlist`
    // command, which is unreliable on some servers (it can time out when other
    // clients are present). Users can opt in from the web UI.
    autoPauseOnEmpty: false,
    // Nobody is ignored by default. Legacy config.json files without the key
    // load as [] (loadConfig sanitizes below).
    ignoreClientsForOccupancy: [],
    voiceDucking: { ...DEFAULT_VOICE_DUCKING },
    idleTimeoutMinutes: 0,
    keepWarmMinutes: DEFAULT_KEEP_WARM_MINUTES,
    localAudioEnabled: true,
    savedQueuesEnabled: false,
    perUserMusicAccounts: false,
    playKeepsQueue: false,
    // Two extra attempts: enough to ride out a transient NetEase hiccup without
    // making a genuinely unlicensed track feel stuck (~1s of backoff total).
    playUrlRetries: 2,
    publicUrl: "",
    trustProxy: false,
    guestMode: {
      enabled: false,
      bots: "all",
      permissions: {
        addToQueue: true,
        playNext: false,
        playNow: false,
        skip: false,
        transport: false,
        removeClear: false,
        playMode: false,
        playCollection: false,
      },
    },
    spotify: {
      enabled: false,
      backend: "auto",
      clientId: "",
      clientSecret: "",
      deviceName: "TSMusicBot",
      bitrate: 320,
    },
    jellyfin: {
      serverUrl: "",
      authMode: "userpass",
      username: "",
      password: "",
      apiKey: "",
      userId: "",
    },
    // Mirrors each provider's own in-memory default quality; overwritten on
    // startup once the user has changed a quality (persisted via #125).
    audioQuality: {
      netease: "exhigh",
      qq: "exhigh",
      bilibili: "high",
      kugou: "128",
      jellyfin: "direct",
    },
    enabledProviders: ["netease", "qq", "bilibili", "youtube", "ytmusic", "kugou"],
    defaultPlatform: null,
    radioProxy: "",
    youtubeProxy: "",
    youtubeCookies: "",
  };
}

/**
 * Move an unusable config aside to a timestamped `*.corrupt-*` backup so the data
 * stays recoverable (it is NEVER deleted), for both the corrupt-JSON case and the
 * parses-but-not-an-object case. Prefer an atomic same-dir rename; if that fails,
 * copy instead. If it can't be preserved at all, rethrow rather than let the caller
 * overwrite unrecoverable data.
 */
function backupCorruptConfig(path: string): void {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, backup);
  } catch {
    try {
      copyFileSync(path, backup);
    } catch (backupErr) {
      throw backupErr;
    }
  }
}

export function loadConfig(path: string): BotConfig {
  const defaults = getDefaultConfig();

  // Distinguish the three failure modes so a *real* on-disk config is NEVER
  // silently replaced with defaults (the caller saveConfig()s right after load,
  // which would otherwise erase spotify creds / adminPassword / adminGroups /
  // guestMode permanently):
  //   (a) file ABSENT (ENOENT) — normal first run → defaults.
  //   (b) any OTHER read error (EBUSY/EACCES/EPERM/EISDIR/…) on an existing file —
  //       rethrow (fail-fast at boot). A loud crash beats silent credential loss.
  //   (c) file readable but JSON.parse fails (corrupt) — back the file up first
  //       (never delete it), THEN return defaults so boot can proceed.
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return defaults; // (a) missing file — first run
    }
    throw err; // (b) transient/permission error on an existing file — do not clobber it
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // (c) Corrupt content: move the unreadable file aside to a timestamped backup
    // so the data stays recoverable, then fall back to defaults.
    backupCorruptConfig(path);
    return defaults;
  }

  // (d) Parses cleanly but is NOT a non-null object (e.g. `null`, `42`, `"str"`,
  // `[]`). The per-field sanitize below assumes an object and would throw a raw
  // TypeError (or silently spread junk), bypassing the corrupt-backup path. Treat
  // it EXACTLY like corrupt JSON: back it up (never delete), then return defaults.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    backupCorruptConfig(path);
    return defaults;
  }
  const partial = parsed as Partial<BotConfig>;

  {
    // Normalize/sanitize guestMode on load. The WRITE path (POST /api/bot/settings)
    // sanitizes too, but a hand-edited/legacy/corrupt config.json reaches the gate
    // directly — so coerce it here as well, mirroring that write-path logic.
    const partialGm = (partial.guestMode ?? {}) as Partial<GuestModeConfig>;
    const gm: GuestModeConfig = {
      ...defaults.guestMode,
      ...partialGm,
      // bots → "all" | string[]; anything else falls back to the default ("all").
      bots:
        partialGm.bots === "all"
          ? "all"
          : Array.isArray(partialGm.bots)
            ? partialGm.bots.filter((id): id is string => typeof id === "string")
            : defaults.guestMode.bots,
      // permissions → defaults, then spread ONLY a plain object, then strict-coerce
      // each known flag to a boolean (drops index keys + non-boolean values).
      permissions: { ...defaults.guestMode.permissions },
    };
    const partialPerms = partialGm.permissions;
    if (
      partialPerms !== null &&
      typeof partialPerms === "object" &&
      !Array.isArray(partialPerms)
    ) {
      Object.assign(gm.permissions, partialPerms);
    }
    for (const f of GUEST_PERMISSION_FLAGS) {
      gm.permissions[f] = gm.permissions[f] === true;
    }

    // Sanitize adminGroups on load too: the WebUI write path filters it, but a
    // hand-edited / legacy / corrupt config.json reaches the command gate
    // directly. Keep only non-negative integers; a non-array falls back to the
    // default []. Mirrors the guestMode sanitization above.
    const adminGroups = Array.isArray(partial.adminGroups)
      ? partial.adminGroups.filter(
          (g): g is number => typeof g === "number" && Number.isInteger(g) && g >= 0,
        )
      : defaults.adminGroups;

    const partialSp = (partial.spotify ?? {}) as Partial<SpotifyConfig>;
    const validBackends = ["auto", "go-librespot", "librespot"] as const;
    const validBitrates = [96, 160, 320];
    const spotify: SpotifyConfig = {
      enabled: partialSp.enabled === true,
      backend: (validBackends as readonly string[]).includes(partialSp.backend as string)
        ? (partialSp.backend as SpotifyConfig["backend"])
        : defaults.spotify.backend,
      clientId: typeof partialSp.clientId === "string" ? partialSp.clientId : defaults.spotify.clientId,
      clientSecret:
        typeof partialSp.clientSecret === "string" ? partialSp.clientSecret : defaults.spotify.clientSecret,
      deviceName:
        typeof partialSp.deviceName === "string" && partialSp.deviceName.trim()
          ? partialSp.deviceName
          : defaults.spotify.deviceName,
      bitrate: validBitrates.includes(partialSp.bitrate as number)
        ? (partialSp.bitrate as number)
        : defaults.spotify.bitrate,
    };

    // Sanitize the jellyfin block on load, mirroring the spotify handling: a
    // hand-edited/legacy config.json must never smuggle wrong shapes past the
    // gate. Unknown/invalid sub-fields fall back to defaults.
    const partialJf = (partial.jellyfin ?? {}) as Partial<JellyfinConfig>;
    const jellyfin: JellyfinConfig = {
      serverUrl:
        typeof partialJf.serverUrl === "string"
          ? partialJf.serverUrl.trim().replace(/\/+$/, "")
          : defaults.jellyfin.serverUrl,
      authMode:
        partialJf.authMode === "apikey" ? "apikey" : defaults.jellyfin.authMode,
      username:
        typeof partialJf.username === "string" ? partialJf.username : defaults.jellyfin.username,
      password:
        typeof partialJf.password === "string" ? partialJf.password : defaults.jellyfin.password,
      apiKey: typeof partialJf.apiKey === "string" ? partialJf.apiKey : defaults.jellyfin.apiKey,
      userId: typeof partialJf.userId === "string" ? partialJf.userId : defaults.jellyfin.userId,
    };

    // enabledProviders → known providers only; a non-array falls back to the
    // default (online sources, jellyfin off). An explicitly-empty array is
    // respected (operator chose to disable every gateable source).
    const enabledProviders = Array.isArray(partial.enabledProviders)
      ? partial.enabledProviders.filter((p): p is GateableProvider =>
          (GATEABLE_PROVIDERS as readonly string[]).includes(p as string),
        )
      : defaults.enabledProviders;

    // 【本地新增】电台出站代理：只留合法 http(s) URL，socks / 乱码 / 非字符串
    // 一律回落直连，别让手改坏的 config.json 把电台整路打死。
    const radioProxy = normalizeProxyUrl(partial.radioProxy);

    // 【本地新增】YouTube 专用代理：与 radioProxy 同口径（只留合法 http(s) URL）。
    // cookie 只存路径字符串（trim 后），非字符串回落空串——路径存在性由使用方
    // （yt-dlp 调用处）在运行时判断，这里不碰文件系统。
    const youtubeProxy = normalizeProxyUrl(partial.youtubeProxy);
    const youtubeCookies =
      typeof partial.youtubeCookies === "string" ? partial.youtubeCookies.trim() : "";

    // WebUI bind address. Missing key (every existing config.json) and any
    // non-string / blank value fall back to the loopback default — a hand-edited
    // `null` or `3000` must never make the server bind to something unexpected.
    const webHost =
      typeof partial.webHost === "string" && partial.webHost.trim()
        ? partial.webHost.trim()
        : defaults.webHost;

    // Strict-coerce the two feature flags exactly like spotify.enabled so a
    // hand-edited / legacy / corrupt config.json can never silently enable
    // them (`"yes"`, `1`, `null` → false; only a literal `true` enables).
    const savedQueuesEnabled = partial.savedQueuesEnabled === true;
    const playKeepsQueue = partial.playKeepsQueue === true;
    // Same strict-coercion rule: a legacy config without the key, or a
    // hand-edited `"yes"`/`1`, must never turn account isolation on by accident.
    const perUserMusicAccounts = partial.perUserMusicAccounts === true;

    // Play-URL retry budget. Anything non-numeric (legacy config, `"3"`,
    // `null`) falls back to the default instead of disabling the retry, because
    // "no retries" is the surprising outcome here — the feature exists to hide
    // upstream flakiness from users.
    const rawRetries = partial.playUrlRetries;
    const playUrlRetries =
      typeof rawRetries === "number" && Number.isFinite(rawRetries)
        ? Math.min(5, Math.max(0, Math.trunc(rawRetries)))
        : defaults.playUrlRetries;

    // Keep-warm grace minutes. A legacy config without the key loads as the
    // default (10); a non-numeric / non-finite value falls back the same way;
    // a negative number clamps to 0 (off) — the safe direction, mirroring
    // playUrlRetries' lower clamp. Fractions are kept (the timer arithmetic
    // is float-safe), matching idleTimeoutMinutes' un-truncated tolerance.
    const rawKeepWarm = partial.keepWarmMinutes;
    const keepWarmMinutes =
      typeof rawKeepWarm === "number" && Number.isFinite(rawKeepWarm)
        ? Math.max(0, rawKeepWarm)
        : defaults.keepWarmMinutes;

    // Occupancy ignore list (UID / nickname entries). Legacy config.json
    // without the key loads as [] ; junk shapes (hand-edited `null`, a bare
    // string) fall back to the default too, and non-string / blank entries are
    // dropped — mirrors how adminGroups and guestMode.bots sanitize on load.
    const ignoreClientsForOccupancy = Array.isArray(partial.ignoreClientsForOccupancy)
      ? partial.ignoreClientsForOccupancy
          .filter((v): v is string => typeof v === "string")
          .map((v) => v.trim())
          .filter((v) => v.length > 0)
      : defaults.ignoreClientsForOccupancy;

    // Voice ducking is opt-in and the retained-volume percentage is consumed
    // directly by the audio path. Only a plain-object block with correctly
    // typed, finite and in-range fields may override the safe defaults.
    const rawVoiceDucking = partial.voiceDucking;
    const partialVoiceDucking =
      rawVoiceDucking !== null &&
      typeof rawVoiceDucking === "object" &&
      !Array.isArray(rawVoiceDucking)
        ? (rawVoiceDucking as Partial<VoiceDuckingConfig>)
        : {};
    const rawVolumePercent = partialVoiceDucking.volumePercent;
    // Trigger threshold (dBFS, -100..0) and confirmation window (ms, 0..1000):
    // legacy config.json files predate both fields and load as the defaults;
    // out-of-range or non-finite values fall back the same way.
    const rawThresholdDbfs = partialVoiceDucking.thresholdDbfs;
    const rawConfirmMs = partialVoiceDucking.confirmMs;
    const voiceDucking: VoiceDuckingConfig = {
      enabled:
        typeof partialVoiceDucking.enabled === "boolean"
          ? partialVoiceDucking.enabled
          : defaults.voiceDucking.enabled,
      volumePercent:
        typeof rawVolumePercent === "number" &&
        Number.isFinite(rawVolumePercent) &&
        rawVolumePercent >= 0 &&
        rawVolumePercent <= 100
          ? rawVolumePercent
          : defaults.voiceDucking.volumePercent,
      thresholdDbfs:
        typeof rawThresholdDbfs === "number" &&
        Number.isFinite(rawThresholdDbfs) &&
        rawThresholdDbfs >= VOICE_DUCKING_RANGES.thresholdDbfs.min &&
        rawThresholdDbfs <= VOICE_DUCKING_RANGES.thresholdDbfs.max
          ? rawThresholdDbfs
          : defaults.voiceDucking.thresholdDbfs,
      confirmMs:
        typeof rawConfirmMs === "number" &&
        Number.isFinite(rawConfirmMs) &&
        rawConfirmMs >= VOICE_DUCKING_RANGES.confirmMs.min &&
        rawConfirmMs <= VOICE_DUCKING_RANGES.confirmMs.max
          ? rawConfirmMs
          : defaults.voiceDucking.confirmMs,
    };

    // defaultPlatform → an explicit operator default (issue #126). Keep it only
    // when it names a KNOWN gateable provider that is ALSO currently enabled;
    // anything else (unknown value, disabled source, wrong type, missing) becomes
    // null so defaultPlatform() falls back to the fixed priority order.
    const rawDefault = partial.defaultPlatform;
    const defaultPlatformPref: GateableProvider | null =
      typeof rawDefault === "string" &&
      (GATEABLE_PROVIDERS as readonly string[]).includes(rawDefault) &&
      enabledProviders.includes(rawDefault as GateableProvider)
        ? (rawDefault as GateableProvider)
        : null;

    // Normalize the two numeric QQ bitrates accepted by older settings APIs.
    // Other missing, blank or non-string qualities use provider defaults.
    const partialAq = (partial.audioQuality ?? {}) as Partial<AudioQualityConfig>;
    const coerceQuality = (v: unknown, fallback: string): string =>
      typeof v === "string" && v.trim() ? v : fallback;
    const qqQuality: unknown = partialAq.qq;
    const audioQuality: AudioQualityConfig = {
      netease: coerceQuality(partialAq.netease, defaults.audioQuality.netease),
      qq: qqQuality === 128 || qqQuality === 320 ? String(qqQuality) : coerceQuality(qqQuality, defaults.audioQuality.qq),
      bilibili: coerceQuality(partialAq.bilibili, defaults.audioQuality.bilibili),
      kugou: coerceQuality(partialAq.kugou, defaults.audioQuality.kugou),
      jellyfin: coerceQuality(partialAq.jellyfin, defaults.audioQuality.jellyfin),
    };

    return {
      ...defaults,
      ...partial,
      webHost,
      adminGroups,
      guestMode: gm,
      spotify,
      jellyfin,
      audioQuality,
      enabledProviders,
      radioProxy,
      youtubeProxy,
      youtubeCookies,
      savedQueuesEnabled,
      perUserMusicAccounts,
      playKeepsQueue,
      playUrlRetries,
      keepWarmMinutes,
      voiceDucking,
      defaultPlatform: defaultPlatformPref,
      ignoreClientsForOccupancy,
    };
  }
}

export function saveConfig(path: string, config: BotConfig): void {
  mkdirSync(dirname(path), { recursive: true });
  const json = JSON.stringify(config, null, 2);

  // Atomic write: serialize to a sibling temp file in the SAME directory, then
  // rename it onto the final path. rename is an atomic replace on POSIX and modern
  // Windows, so a crash / power loss / ENOSPC mid-write can never leave config.json
  // truncated — a reader always sees either the previous file or the fully-written
  // new one, never a partial. The temp lives in the same dir so the rename stays on
  // one filesystem (a cross-device rename would fail); pid + timestamp keep
  // concurrent writers from colliding on the temp name.
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, json, "utf-8");
    renameSync(tmp, path);
  } catch (err) {
    // Never leave a partial temp file behind on failure.
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

/**
 * One-time migration for the config location fix (#86).
 *
 * Older versions wrote config.json to the app/repo ROOT, which is NOT inside the
 * persisted data directory (the Docker volume is mounted at data/). That meant the
 * file never landed in the volume on first run and a manually-placed data/config.json
 * was ignored. config.json now lives under the data dir alongside the DB/cookies/logs.
 *
 * If a legacy root-level config exists and the new data-dir config does not yet exist,
 * move it so existing local installs keep their customized settings. Best-effort:
 * any failure is swallowed and loadConfig falls back to defaults.
 *
 * @returns true if a legacy config was migrated, false otherwise.
 */
export function migrateLegacyConfig(legacyPath: string, newPath: string): boolean {
  try {
    if (legacyPath === newPath) return false;
    if (existsSync(newPath)) return false; // new location already populated — leave it
    if (!existsSync(legacyPath)) return false; // nothing to migrate
    mkdirSync(dirname(newPath), { recursive: true });
    copyFileSync(legacyPath, newPath); // copy first (works across filesystems)
    try {
      rmSync(legacyPath);
    } catch {
      /* leave the legacy file if it can't be removed; the new one wins */
    }
    return true;
  } catch {
    return false;
  }
}
