import { EventEmitter } from "node:events";
import {
  TS3Client,
  type TS3ClientOptions,
  type TS3PluginCommand,
  type TS3TextMessage,
  type TS3VoiceActivity,
  type TS3VoiceSendFailure,
} from "../ts-protocol/client.js";
import { OpenProtocolManager } from "../ts-protocol/open-protocol.js";
import { AudioPlayer } from "../audio/player.js";
import { blocksProviderForAdvance, resolveUrlWithRetry } from "./url-retry.js";
import { RISK_CONTROL_CODE, RiskControlError, toPlayFailure } from "../music/provider.js";
import { PlayQueue, PlayMode, type QueuedSong } from "../audio/queue.js";
import type { MusicProvider, Platform, PlayFailure, Song, SongUrlResult } from "../music/provider.js";
import { musicRequestError } from "../music/request-error.js";
import { prewarmNextQueueAudio } from "../music/prewarm.js";
import {
  parseCommand,
  canRunCommand,
  type ParsedCommand,
} from "./commands.js";
import {
  parseSongRef,
  parseSelectionIndex,
  parsePlaylistRef,
  findShareShortLink,
  resolveShareLink,
} from "./song-ref.js";
import { splitTextIntoChunks } from "./text-chunk.js";
import type { Logger } from "../logger.js";
import {
  DEAD_MIN_AUDIBLE_SEC,
  SHORT_SEGMENT_STREAK,
  type StationHealthSink,
} from "../data/station-health.js";
import { SHARED_QUEUE_OWNER, type BotDatabase, type ProfileConfig, type StoredSong } from "../data/database.js";
import {
  isProviderEnabled,
  defaultPlatform,
  DEFAULT_VOICE_DUCKING,
  type BotConfig,
  type SpotifyConfig,
  type VoiceDuckingConfig,
} from "../data/config.js";
import type { JellyfinPlaybackReporter } from "../music/jellyfin.js";
import { BotProfileManager } from "./profile.js";
import type { AvatarStore } from "../data/avatars.js";
import {
  countOccupancyListeners,
  decideOccupancyAction,
  isIgnoredForOccupancy,
  shouldResumeOnReturn,
} from "./auto-pause.js";
import {
  isKeepWarmEligible,
  isKeepWarmEnabled,
  nextKeepWarm,
  type KeepWarmEvent,
  type KeepWarmPhase,
} from "./keep-warm.js";
import { isSpotifyUri } from "../music/spotify/webapi.js";
import path from "node:path";
import { SpotifyController } from "../music/spotify/controller.js";
import type { SpotifyTrackEndedEvent } from "../music/spotify/backend.js";
import type { SpotifyOAuth } from "../music/spotify/spotify-oauth.js";
import { VoiceDuckingController } from "./voice-ducking.js";
import {
  ManagedVoiceClientRegistry,
  type ManagedVoiceClientOwnerToken,
  type ManagedVoiceClientScope,
} from "./managed-voice-clients.js";

/** Reply sent when a non-admin invokes an admin-only chat command. */
export const COMMAND_DENIED_MESSAGE = "⛔ 需要管理员权限（该命令仅限管理员服务器组）";

async function startTrackForCommand(bot: BotInstance, song: QueuedSong | null): Promise<string | undefined> {
  if (!song) return "No track to play";
  let reason: string | undefined;
  const started = await bot.resolveAndPlay(song, failure => { reason = failure.message; });
  if (!started) return reason ? `Cannot play: ${song.name} — ${reason}` : `Cannot play: ${song.name}`;
}

/** Maps the persisted / command-line play-mode string to the PlayMode enum.
 *  Shared by the !mode command and the restart-restore path (#125). */
const PLAY_MODE_BY_VALUE: Record<string, PlayMode> = {
  seq: PlayMode.Sequential,
  loop: PlayMode.Loop,
  random: PlayMode.Random,
  rloop: PlayMode.RandomLoop,
};

// Keep a disconnected bot id classified as managed briefly so UDP packets
// already in flight cannot make another local bot duck during teardown.
const MANAGED_VOICE_CLIENT_RELEASE_GRACE_MS = 1_000;

/**
 * Auto-reconnect backoff for unexpected TeamSpeak drops (network death, TS
 * server restart, this machine rebooting). Starts at 5s, doubles per failed
 * attempt up to 60s, ±20% jitter, retried forever until a connect succeeds.
 */
const RECONNECT_BASE_MS = 5_000;
const RECONNECT_MAX_MS = 60_000;
const RECONNECT_JITTER_RATIO = 0.2;
/**
 * After a dropped connection the TS server keeps the zombie session alive for
 * a while and refuses the same identity with error 521 "too many clones
 * already connected" until it reaps it. Retrying sooner just bounces off the
 * same refusal, so a 521 forces the next backoff to at least this long.
 */
const RECONNECT_CLONE_WAIT_MS = 60_000;

/**
 * Whether a connect failure is the TS server's transient "521 too many clones
 * already connected" refusal (old session not reaped yet). Checks the SDK's
 * ServerError code first, then the wire/server text so wrapped or stringified
 * forms still match. Distinct from permanent refusals (ban, wrong password),
 * which the caller keeps retrying at the normal backoff anyway.
 */
export function isTooManyClonesError(err: unknown): boolean {
  let current: unknown = err;
  // Bounded walk of the cause chain — errors wrap at most a few layers deep.
  for (let depth = 0; depth < 5 && current; depth++) {
    const e = current as {
      code?: unknown;
      message?: unknown;
      serverMessage?: unknown;
      cause?: unknown;
    };
    if (e.code === 521) return true;
    for (const text of [e.message, e.serverMessage]) {
      if (typeof text !== "string") continue;
      if (/too many clones/i.test(text)) return true;
      // TS3 wire form ("id=521") and ServerError's "(code 521)" suffix.
      if (/\b(?:id=|code )521\b/.test(text)) return true;
    }
    current = e.cause;
  }
  return false;
}

/** Fallback message when Spotify audio can't be served (backend unavailable
 *  OR a per-track playTrack failure against a dead/failed sidecar). */
const SPOTIFY_UNAVAILABLE_MESSAGE =
  "⚠️ Spotify 播放尚未启用（需要 librespot 音频后端，将在后续版本支持）。";

/** FNV-1a deterministic string hash (unsigned 32-bit). Stable across restarts
 *  and processes, unlike a random/insertion-order value — used to derive
 *  per-bot go-librespot ports. */
function stableHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * STABLE per-bot go-librespot ports derived from the bot id, kept fixed across
 * restarts. The two ranges (37xx / 87xx) are disjoint so a single bot's API and
 * callback ports never clash with each other.
 *
 * NOTE: the hash (`% 1000`) only REDUCES collisions between bots — it does NOT
 * guarantee uniqueness. Two Spotify-enabled bots whose ids collide mod 1000
 * (birthday-bound: likely well below 1000 bots) get IDENTICAL ports; the second
 * bot's go-librespot sidecar then fails to bind 127.0.0.1:<apiPort>, start()
 * throws, and that bot's Spotify stays permanently unavailable. Proper fix (out
 * of scope here): assign each Spotify-enabled bot a unique free port —
 * manager-coordinated allocation or bind-retry on EADDRINUSE — instead of a
 * pure hash.
 */
export function spotifyPortsForBotId(id: string): { apiPort: number; callbackPort: number } {
  const off = stableHash(id) % 1000;
  return { apiPort: 3700 + off, callbackPort: 8700 + off };
}

export interface BotInstanceOptions {
  id: string;
  name: string;
  tsOptions: TS3ClientOptions;
  neteaseProvider: MusicProvider;
  qqProvider: MusicProvider;
  bilibiliProvider: MusicProvider;
  youtubeProvider: MusicProvider;
  /** 【本地新增】YouTube Music 源；与 youtubeProvider 同一套 yt-dlp 底座。 */
  ytmusicProvider: MusicProvider;
  localProvider?: MusicProvider;
  kugouProvider?: MusicProvider;
  spotifyProvider?: MusicProvider;
  jellyfinProvider?: MusicProvider;
  radioProvider?: MusicProvider;
  database: BotDatabase;
  config: BotConfig;
  logger: Logger;
  avatarStore: AvatarStore;
  /** Shared across one manager so its bots do not trigger one another. */
  managedVoiceClients?: ManagedVoiceClientRegistry;
  /** Base dir (under DATA_DIR) for per-bot go-librespot work/config trees. */
  spotifyDataDir?: string;
  /** Process-wide shared Spotify OAuth (single account); injected into the
   *  SpotifyController so web-login authorization is visible to playback (C3.1). */
  spotifyOAuth?: SpotifyOAuth;
  /** Test seam: build a fake controller instead of a real go-librespot one. */
  spotifyControllerFactory?: (o: {
    config: SpotifyConfig;
    workDir: string;
    configDir: string;
    logger: Logger;
    instanceId: string;
    apiPort: number;
    callbackPort: number;
    oauth?: SpotifyOAuth;
  }) => SpotifyController;
  /**
   * 【本地新增】B站直播台名节流刷新（结构化子集：只取 refreshAtPlayback）。
   * 起播成功后调用：距该台名称上次成功拉取 ≥ 刷新间隔（默认 24h）才在后台
   * 刷新一次持久化台名 + 时间戳，未满间隔零接口调用（resolve null）。本次
   * 刷新实际拉取成功时 Promise 以新显示名「标题 · UP名」resolve，起播路径
   * 据此把**当前正在播放条目**的显示名同步过去并广播 stateChange（身份校验：
   * 已切歌则不动；其余队列条目保持入队时名字）。真实 BiliStationNameSync 直接
   * 可用；缺席 = 不做名称刷新。方法契约：同步返回、Promise 永不 reject、永不
   * throw、绝不阻塞播放。
   */
  biliNameSync?: {
    refreshAtPlayback(stationuuid: string, roomId: string): Promise<string | null>;
  };
  /**
   * 【本地新增】死台健康层：失败计数（解析失败/超时、秒断）、判死阈值
   * （连续 2 次或 24h 窗口内 3 次）、健康播放重置、冷却到期惰性解除、队列
   * 推进自动跳过死台。结构化类型（StationHealthSink 子集），测试可传假件、
   * 真实 StationHealthStore 直接可用；缺席 = 不做死台检测（行为与引入前
   * 完全一致，现有测试不受影响）。
   */
  stationHealth?: StationHealthSink;
}

export interface BotStatus {
  id: string;
  name: string;
  connected: boolean;
  playing: boolean;
  paused: boolean;
  currentSong: QueuedSong | null;
  queueSize: number;
  volume: number;
  playMode: PlayMode;
  elapsed: number; // ground truth elapsed seconds from frame count
  /** 当前曲实际播放时长（秒）。试听片段=试听秒数；完整曲=duration。缺失时前端回退 currentSong.duration。 */
  effectiveDuration?: number;
  /** Endless live stream (internet radio). The UI hides the progress bar and
   *  seek control; `elapsed` still counts up as "time listened". */
  isLive?: boolean;
}

async function sendTextReply(
  tsClient: Pick<TS3Client, "sendTextMessage">,
  msg: TS3TextMessage,
  text: string,
): Promise<void> {
  if (msg.targetMode === 1) {
    const targetClientId = Number(msg.invokerId);
    if (Number.isInteger(targetClientId) && targetClientId > 0) {
      await tsClient.sendTextMessage(text, 1, targetClientId);
    }
    return;
  }
  await tsClient.sendTextMessage(text);
}

/**
 * 【本地新增】按曲目决定这一路的 ffmpeg 子进程走不走出站代理（`config.radioProxy`）。
 *
 * 只有网络电台与 YouTube 走代理：直播流大多在境外，YouTube 的
 * googlevideo.com 境内直连不可达。国内音源必须显式清空——代理是给子进程的
 * 环境变量，留着会让下一首网易云/QQ 的歌也从境外出去，那边按出口 IP 判地区，
 * 直接放不出。（【本地新增】YouTube 源解析结果带 requireProxy，挂
 * config.youtubeProxy，未配置回退 radioProxy。）
 *
 * 写成模块函数而不是私有方法：本仓库不少测试是按字段拼的假 BotInstance（原型方法
 * 逐个 bind），私有方法在那些对象上根本不存在。同理 player 也常是只带几个方法的
 * stub，所以这里用可选调用；config 整个缺席也当没配。真正的 AudioPlayer 一定有
 * 这个方法（src/audio/player.ts 里是实打实的字段）。
 */
function applyStreamProxy(
  player: Pick<AudioPlayer, "setStreamProxy">,
  song: QueuedSong,
  config?: { radioProxy?: string; youtubeProxy?: string },
  /** 解析器标记：bypassProxy=强制直连（国内源）；requireProxy=强制走代理
   *  （【本地新增】YouTube 流，googlevideo.com 境内直连不可达）。
   *  两者互斥，同时出现时 bypassProxy 优先（直连更保守）。 */
  marks?: { bypassProxy?: boolean; requireProxy?: boolean },
): void {
  // 国内直播源：即使它是 radio/live 台、即使配了代理，也强制直连。
  if (marks?.bypassProxy) {
    player.setStreamProxy?.(null);
    return;
  }
  // 【本地新增】YouTube 源：必须经代理。优先专用 youtubeProxy；未配置时回退
  // radioProxy——YouTube 直播旧行为就是经 radioProxy 拉流，回退保持其可用；
  // 两者都空则直连（与没有这个标记时的行为一致，国内平台不受影响）。
  if (marks?.requireProxy) {
    const proxy = (config?.youtubeProxy || "").trim() || (config?.radioProxy || "").trim();
    player.setStreamProxy?.(proxy || null);
    return;
  }
  const isRadio = song.live === true || song.platform === "radio";
  player.setStreamProxy?.(isRadio ? (config?.radioProxy || null) : null);
}

/**
 * 【本地新增】队列条目是否属于死台检测的对象：radio 平台（目录电台 / 本地电台 /
 * B站直播 / YouTube 直播都投影为它）或显式标记 live。写成模块函数而不是私有
 * 方法——同 applyStreamProxy 的理由：本仓库不少测试是按字段拼的假 BotInstance。
 */
function isLiveTrackForHealth(song: QueuedSong | null | undefined): boolean {
  return !!song && (song.platform === "radio" || song.live === true);
}

export class BotInstance extends EventEmitter {
  readonly id: string;
  name: string;

  private tsClient: TS3Client;
  private openProtocol: OpenProtocolManager;
  private player: AudioPlayer;
  private voiceDucking: VoiceDuckingController;
  private managedVoiceClients: ManagedVoiceClientRegistry;
  private readonly configuredVoiceServerScope: ManagedVoiceClientScope;
  private voiceServerScope: ManagedVoiceClientScope;
  private registeredVoiceClientId = 0;
  private registeredVoiceClientOwner: ManagedVoiceClientOwnerToken | null = null;
  private registeredVoiceClientScope: ManagedVoiceClientScope | null = null;
  private registeredVoiceClientUid: string | null = null;
  private spotifyController: SpotifyController;
  private queue: PlayQueue;
  private neteaseProvider: MusicProvider;
  private qqProvider: MusicProvider;
  private bilibiliProvider: MusicProvider;
  private youtubeProvider: MusicProvider;
  /** 【本地新增】YouTube Music 源；getProviderFor("ytmusic") 映射到它。 */
  private ytmusicProvider: MusicProvider;
  private localProvider: MusicProvider;
  private kugouProvider: MusicProvider;
  private spotifyProvider: MusicProvider;
  private jellyfinProvider: MusicProvider;
  private radioProvider: MusicProvider;
  private database: BotDatabase;
  private config: BotConfig;
  private logger: Logger;
  private avatarStore: AvatarStore;
  private connected = false;
  /** Fences async work and timers from earlier TeamSpeak connections. */
  private lifecycleGeneration = 0;
  private occupancyRequest = 0;
  private disconnectEmitted = false;
  /**
   * True from connect() until an explicit disconnect(). An unexpected "disconnected"
   * event arms a backoff reconnect only while this is set; every user-initiated
   * stop path (WebUI stop, stopBot, removeBot, shutdown) goes through disconnect(),
   * which clears this first — so "the user stopped the bot" never becomes a
   * background reconnect loop.
   */
  private autoReconnectEnabled = false;
  /** Pending auto-reconnect timer; at most one is ever armed (scheduling is idempotent). */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Pre-jitter base for the next reconnect attempt (5s→10s→…→60s cap). Reset to
   *  RECONNECT_BASE_MS on every successful connect. */
  private reconnectDelayMs = RECONNECT_BASE_MS;
  private voteSkipUsers = new Set<string>();
  private isAdvancing = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private channelUserCount = 0;
  private autoPaused = false;
  /**
   * Keep-warm grace window state (see keep-warm.ts): "warm" while an
   * auto-paused eligible track is being kept resumable, "off" otherwise.
   */
  private keepWarmPhase: KeepWarmPhase = "off";
  /** Pending grace-expiry timer; at most one is ever armed (arming always
   *  replaces), generation-fenced and unref'd like the reconnect timer. */
  private keepWarmTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while the audible track is served by the Spotify sidecar (external
   *  PCM mode) — drives fence/handoff decisions in resolveAndPlay + cmdStop. */
  private currentSourceIsSpotify = false;
  private profileManager: BotProfileManager;
  private isFmMode = false;
  private fmProvider: MusicProvider | null = null;
  private resolveFmProvider?: () => MusicProvider;
  private fmRequesterName: string | undefined;
  /** Results of the most recent !search, for "#N" selection (issue #90). */
  private lastSearchResults: Song[] = [];
  private playbackRequest?: symbol;
  /** 当前曲实际播放时长（试听片段秒数或完整 duration）；resolveAndPlay 赋值。 */
  private effectiveDuration: number | undefined;
  /** Format metadata belongs to the selected queue entry and its current URL. */
  private currentStream?: { song: QueuedSong; url: string; quality?: string; isTrial: boolean };
  /** Resume attempts for the current song's stream (#161); see resumeInterruptedStream.
   *  `session` is the playback session that ended; it doubles as the "this
   *  reconnect worked" marker for live stations, which have no position to
   *  measure progress against. `failedHosts` remembers CDN hosts that already
   *  failed for this song so a later lookup avoids them. */
  private streamRecovery: {
    song: QueuedSong;
    attempts: number;
    position: number;
    session: number;
    generation: number;
    pauseRequested: boolean;
    inFlight: boolean;
    failedHosts: Set<string>;
    /** Live (radio) re-dial: there is no position to resume from, only re-connect. */
    live: boolean;
    /** 【本地新增】死台检测（per-outage）：连续秒断段计数，以及本曲是否已记过
     *  失败（判据 A/B 共享，防同一次断流重复计）。 */
    shortStreak: number;
    failNoted: boolean;
  } | null = null;
  private playGate: Promise<unknown> = Promise.resolve();
  /** Per-bot Jellyfin playback-report session (start / ~10s progress / stop).
   *  null when the wired provider has no reporting capability. */
  private jellyfinReporter: JellyfinPlaybackReporter | null = null;
  /** Debounce handle for the live-queue snapshot writer (Feature 2, #119). */
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 【本地新增】B站直播台名节流刷新（结构化，只取 refreshAtPlayback）。起播
   * 成功后按 24h 节流在后台刷新持久化台名；null = 不刷新。见 BotInstanceOptions。
   */
  private biliNameSync: BotInstanceOptions["biliNameSync"] | null = null;
  /**
   * 【本地新增】最近一次直播放弃重连的原因，供死台健康层区分「未开播（不计）」与
   * 「解析硬失败/直播已结束（计）」。每次起播重置为 null。
   */
  private liveGiveupReason: "not-live" | "resolve-failed" | null = null;
  /**
   * 【本地新增】死台健康层；null = 不做死台检测（失败不计、队列不跳过）。
   * 见 BotInstanceOptions.stationHealth。
   */
  private stationHealth: StationHealthSink | null = null;

  constructor(options: BotInstanceOptions) {
    super();
    this.id = options.id;
    this.name = options.name;
    this.neteaseProvider = options.neteaseProvider;
    this.qqProvider = options.qqProvider;
    this.bilibiliProvider = options.bilibiliProvider;
    this.youtubeProvider = options.youtubeProvider;
    this.ytmusicProvider = options.ytmusicProvider;
    this.localProvider = options.localProvider ?? options.neteaseProvider;
    this.kugouProvider = options.kugouProvider ?? options.neteaseProvider;
    this.spotifyProvider = options.spotifyProvider ?? options.neteaseProvider;
    this.jellyfinProvider = options.jellyfinProvider ?? options.neteaseProvider;
    this.radioProvider = options.radioProvider ?? options.neteaseProvider;
    this.database = options.database;
    this.config = options.config;
    this.logger = options.logger.child({ botId: this.id });
    this.avatarStore = options.avatarStore;
    this.biliNameSync = options.biliNameSync ?? null;
    this.stationHealth = options.stationHealth ?? null;

    this.tsClient = new TS3Client(options.tsOptions, this.logger);
    this.openProtocol = new OpenProtocolManager({
      transport: this.tsClient,
      getConfig: () => ({
        locale: this.config.locale,
        commandPrefix: this.config.commandPrefix,
      }),
      logger: this.logger,
    });
    this.player = new AudioPlayer(this.logger);
    this.voiceDucking = new VoiceDuckingController(
      this.player,
      this.config.voiceDucking ?? { ...DEFAULT_VOICE_DUCKING },
    );
    this.managedVoiceClients =
      options.managedVoiceClients ?? new ManagedVoiceClientRegistry();
    this.configuredVoiceServerScope = {
      host: options.tsOptions.host,
      voicePort: options.tsOptions.port,
    };
    this.voiceServerScope = { ...this.configuredVoiceServerScope };
    this.queue = new PlayQueue();

    // Restore persisted per-bot player settings (#125): volume + play mode
    // survive restarts. getPlayerSettings returns validated values (the in-memory
    // defaults when the row/column is absent), so this is a harmless no-op for a
    // brand-new bot and reproduces the saved state for an existing one.
    try {
      const settings = this.database.getPlayerSettings(this.id);
      this.player.setVolume(settings.volume);
      const restoredMode = PLAY_MODE_BY_VALUE[settings.playMode];
      if (restoredMode) this.queue.setMode(restoredMode);
    } catch (err) {
      this.logger.warn({ err }, "Failed to restore player settings — using defaults");
    }

    // Structural typing (like localProvider.sweepUnreferenced): only the real
    // JellyfinProvider exposes createPlaybackReporter, so the netease fallback
    // provider simply leaves reporting off.
    const jfReportable = this.jellyfinProvider as MusicProvider & {
      createPlaybackReporter?: () => JellyfinPlaybackReporter;
    };
    this.jellyfinReporter = jfReportable.createPlaybackReporter?.() ?? null;

    // One long-lived Spotify sidecar controller per bot. Construction is
    // cheap and side-effect-free — nothing spawns until ensureStarted().
    const spotifyBase =
      options.spotifyDataDir ?? path.join(process.cwd(), "data", "spotify");
    const spotifyWorkDir = path.join(spotifyBase, this.id, "work");
    const spotifyConfigDir = path.join(spotifyBase, this.id, "config");
    // Stable per-bot ports for the go-librespot control API / OAuth callback.
    // These only reduce (not eliminate) cross-bot collisions: two bot ids that
    // hash to the same % 1000 bucket share ports and the second sidecar fails to
    // bind — see spotifyPortsForBotId() for the recommended per-bot free-port fix.
    const { apiPort: spotifyApiPort, callbackPort: spotifyCallbackPort } =
      spotifyPortsForBotId(this.id);
    const buildController =
      options.spotifyControllerFactory ??
      ((o) => new SpotifyController({ ...o }));
    this.spotifyController = buildController({
      config: this.config.spotify,
      workDir: spotifyWorkDir,
      configDir: spotifyConfigDir,
      logger: this.logger,
      // Per-bot id → unique Spotify Connect device name ("<base>-<id>"), so two
      // bots under the one shared account never register the same name and
      // misroute Connect commands (corner-case R2-5).
      instanceId: this.id,
      apiPort: spotifyApiPort,
      callbackPort: spotifyCallbackPort,
      oauth: options.spotifyOAuth,
    });

    const profileConfig = this.database.getProfileConfig(this.id);
    this.profileManager = new BotProfileManager(
      this.tsClient,
      this.logger,
      profileConfig,
      options.tsOptions.nickname,
      // 【本地新增】封面下载兜底代理 getter：i.ytimg.com 直连间歇 ECONNRESET，
      // 下载失败时经 config.youtubeProxy 再试一次（只挂那一次请求的 axios
      // proxy 选项，不设全局 env）。getter 形态与 OpenProtocolManager 的
      // getConfig 同理：调用时读共享 config 对象，缺席 / 空串 = 纯直连不变。
      () => this.config?.youtubeProxy ?? "",
    );

    // Best-effort: a corrupted/locked avatar file must not block bot startup.
    try {
      const relPath = this.database.getCustomAvatarPath(this.id);
      if (relPath) {
        const buf = this.avatarStore.read(relPath);
        // loadCustomAvatar, NOT setCustomAvatar (#148): we are still in the
        // constructor, so tsClient has not connected. setCustomAvatar would
        // start a file transfer right here and fail. profileManager.onConnect()
        // uploads it for real once the handshake completes.
        // `length > 0` because avatarStore.write is delete-then-write, so a
        // crash mid-write leaves a 0-byte file that is truthy as a Buffer.
        if (buf && buf.length > 0) this.profileManager.loadCustomAvatar(buf);
      }
    } catch (err) {
      this.logger.warn({ err }, "Failed to load custom avatar — skipping");
    }

    this.setupPlayerEvents();
    this.setupTsEvents();

    // Feature 2 (#119): persist a debounced snapshot of the live queue whenever
    // it changes, so it can be restored + resumed after a restart. Inert unless
    // config.savedQueuesEnabled is on (checked inside the scheduler).
    this.on("stateChange", () => this.scheduleQueueSnapshot());
  }

  private setupPlayerEvents(): void {
    this.player.on("frame", (opusFrame: Buffer) => {
      const result = this.tsClient.sendVoiceData(opusFrame);
      // A terminal fault can outlive a pause, queue change, or URL recovery.
      // Retry the actual send first so a repaired transport can clear it.
      if (result === "failed" && this.connected && this.player.getState() === "playing") {
        this.logger.warn("Voice transport is still failing; playback paused");
        this.cmdPause();
      }
    });

    this.player.on("trackEnd", () => {
      const endedSong = this.queue.current();
      const endedSession = this.player.getPlaybackSessionId();
      this.resumeInterruptedStream()
        .catch(() => {
          this.logger.warn({ sessionId: endedSession, reason: "recovery-error" }, "Stream resume failed");
          return false;
        })
        .then((resumed) => {
          if (resumed) return;
          // A pending command may replace, stop, or restart the same queue
          // song before this continuation. Only advance the session that ended.
          if (
            !this.connected ||
            this.queue.current() !== endedSong ||
            this.player.getPlaybackSessionId() !== endedSession ||
            this.player.getState() !== "idle" ||
            (this.streamRecovery?.song === endedSong && this.streamRecovery.session === endedSession &&
              (this.streamRecovery.pauseRequested || this.streamRecovery.inFlight))
          ) return;
          this.logger.debug("Track ended, advancing queue");
          return this.playNext();
        })
        .catch((err) => {
          this.logger.error({ err }, "playNext failed after trackEnd");
        });
    });

    this.player.on("error", (err: Error) => {
      this.logger.error({ err }, "Player error");
      // A live station that fails to (re)start is recoverable: retrying the dial
      // is what the listener wants, whereas playNext() would silently replace
      // their radio station with the next queue entry. Every other platform
      // keeps the old behaviour (advance) — its errors are not stream drops.
      const song = this.queue.current();
      const live = !!song && (song.live === true || song.platform === "radio");
      if (!live) {
        this.playNext().catch((err2) => {
          this.logger.error({ err: err2 }, "playNext failed after player error");
        });
        return;
      }
      this.resumeInterruptedStream()
        .then((handled) => (handled ? undefined : this.playNext()))
        .catch((err2) => {
          this.logger.error({ err: err2 }, "playNext failed after player error");
        });
    });

    // Spotify advances exclusively via the sidecar's WebSocket "trackEnded"
    // (the continuous go-librespot→ffmpeg pipe never EOFs per track, so the
    // player's own underrun "trackEnd" is suppressed in external mode). Guard
    // on the current song being spotify so a stray event can't double-advance
    // a URL track; playNext()'s isAdvancing guard covers any residual race.
    this.spotifyController.on("trackEnded", (_e: SpotifyTrackEndedEvent) => {
      if (this.queue.current()?.platform !== "spotify") return;
      this.logger.debug("Spotify track ended, advancing queue");
      this.playNext().catch((err) => {
        this.logger.error({ err }, "playNext failed after spotify trackEnded");
      });
    });
  }

  isLocalAudioEnabled(): boolean {
    return this.config.localAudioEnabled !== false;
  }

  /**
   * Reference-aware cleanup of uploaded local audio files. Delegates to the
   * local provider, which deletes a file only when it has been played AND is
   * no longer referenced by ANY bot's queue — so loop replays, prev, the song
   * being re-started, and the same upload queued on another bot are all safe.
   * Call this AFTER the queue mutation, so released songs are unreferenced
   * (and deleted) while songs that remain queued are preserved.
   */
  cleanupQueuedLocalSongs(reason: string): void {
    this.sweepLocalAudio(reason);
  }

  private sweepLocalAudio(reason: string): void {
    const provider = this.localProvider as MusicProvider & {
      sweepUnreferenced?: () => string[];
    };
    if (typeof provider.sweepUnreferenced !== "function") return;
    try {
      const deleted = provider.sweepUnreferenced();
      if (deleted.length) {
        this.logger.info({ count: deleted.length, reason }, "Cleaned up local audio files");
      }
    } catch (err) {
      this.logger.warn({ err, reason }, "Local audio cleanup failed");
    }
  }

  private isSameSong(a: QueuedSong | Song | null | undefined, b: QueuedSong | Song | null | undefined): boolean {
    return !!a && !!b && a.platform === b.platform && a.id === b.id;
  }

  private setupTsEvents(): void {
    this.tsClient.on("voiceSendFailed", (failure: TS3VoiceSendFailure) => {
      if (!this.connected) return;
      const recovery = this.streamRecovery;
      const pendingRecovery = this.player.getState() === "idle" && recovery &&
        recovery.song === this.queue.current() && recovery.generation === this.lifecycleGeneration &&
        recovery.session === this.player.getPlaybackSessionId();
      if (this.player.getState() !== "playing" && !pendingRecovery) return;
      this.logger.warn(
        { code: failure.code, consecutiveFailures: failure.consecutiveFailures, durationMs: failure.durationMs },
        "Voice transmission failed; playback paused. Restore the connection before resuming",
      );
      // Preserve the queue and seek position. Use the normal pause path so
      // Spotify also pauses and occupancy cannot resume a broken transport.
      this.cmdPause();
    });

    this.tsClient.on("textMessage", (msg: TS3TextMessage) => {
      this.handleTextMessage(msg).catch((err) => {
        this.logger.error({ err }, "Unhandled error in text message handler");
      });
    });

    this.tsClient.on("pluginCommand", (cmd: TS3PluginCommand) => {
      this.openProtocol?.handlePluginCommand(cmd).catch((err) => {
        this.logger.debug({ err }, "OpenProtocol plugin command handler failed");
      });
    });

    this.tsClient.on("disconnected", () => {
      // Always reset local state — covers the case where connect() never
      // completed (hanging handshake → 60s library idle timeout) and
      // this.connected was never flipped to true. Previously this handler
      // short-circuited on !this.connected, leaving player stuck as "playing".
      this.lifecycleGeneration++;
      this.connected = false;
      this.openProtocol?.reset();
      this._cancelIdleTimer();
      // A lifecycle change also ends any keep-warm window: its timer must not
      // fire against a dead connection, and the queue is about to be cleared.
      this._applyKeepWarm("end");
      this.unregisterManagedVoiceClient(MANAGED_VOICE_CLIENT_RELEASE_GRACE_MS);
      this.voiceDucking.reset(true);
      // Cancel any pending live-queue snapshot BEFORE clearing the queue: a
      // debounced snapshot firing after clear() would persist an empty queue
      // (clearQueueState), wiping the state we want to restore on reconnect —
      // and since a manual stop→start reuses the same botId, that would clobber
      // the new instance's restored row (#119).
      if (this.snapshotTimer) {
        clearTimeout(this.snapshotTimer);
        this.snapshotTimer = null;
      }
      this.spotifyController.stop();
      this.currentSourceIsSpotify = false;
      this.player.stop();
      this.jellyfinReporter?.onStop();
      this.queue.clear();
      this.sweepLocalAudio("disconnected");
      // A lifecycle change must not leave a stale auto-resume armed.
      this.autoPaused = false;
      // Unexpected drop (network death, TS server restart, kick): arm the
      // backoff reconnect so the bot recovers on its own. Explicit stop paths
      // clear autoReconnectEnabled in disconnect() before this event arrives,
      // so they never schedule anything here.
      if (this.autoReconnectEnabled) this.scheduleReconnect();
      // Only emit externally once per lifecycle so clients don't see a
      // duplicate "disconnected" after an explicit disconnect() call.
      if (this.disconnectEmitted) return;
      this.disconnectEmitted = true;
      this.emit("disconnected");
    });

    this.tsClient.on("connected", () => {
      this.lifecycleGeneration++;
      // A successful (re)connect ends the backoff cycle — the next drop starts
      // again from the 5s base.
      this.reconnectDelayMs = RECONNECT_BASE_MS;
      this._cancelIdleTimer();
      // Fresh connection — clear any stale auto-pause flag from a prior session.
      this.autoPaused = false;
      // Same for a stale keep-warm window: the prior session's stream is gone.
      this._applyKeepWarm("end");
      this._startIdlePoller();
      this._startJellyfinReportPoller();
      // 可选调用：本仓库不少测试是按字段拼的假 BotInstance（见 applyStreamProxy
      // 注释），新增私有方法在那些对象上不存在；缺席 = 不做死台健康轮询。
      this._startStationHealthPoller?.();
      this.openProtocol?.scheduleAnnounce();
    });

    this.tsClient.on("voiceActivity", (activity: TS3VoiceActivity) => {
      if (!this.connected) return;
      if (
        this.managedVoiceClients.hasClientUid(activity.clientUid) ||
        this.managedVoiceClients.has(this.voiceServerScope, activity.clientId)
      ) {
        return;
      }
      // The frame payload (and its codec) lets the controller classify the
      // packet — energy threshold, confirmation window, end-of-speech marker.
      // Events without a payload (hand-built in tests) keep the historical
      // unconditional behaviour.
      if (activity.data) {
        this.voiceDucking.handleVoiceActivity(activity.clientId, {
          data: activity.data,
          codec: activity.codec,
        });
      } else {
        this.voiceDucking.handleVoiceActivity(activity.clientId);
      }
    });

    // React near-instantly to channel membership changes. The 30s idle
    // poller remains the fallback if any of these events are missed.
    //
    // Enter and move events can confirm a listener's arrival even if the
    // occupancy query fails. Only arrivals in this channel can resume playback.
    // An arrival that is on the operator's ignore list (or another bot
    // connection of this process) does NOT resume — it is not a listener.
    this.tsClient.on(
      "clientEnter",
      (event: { id: number; channelID: bigint; nickname?: string; uid?: string }) => {
        if (this._presenceIsListener(event)) {
          this._resumeIfReturning(event.id, event.channelID);
        }
        void this.refreshOccupancy();
      },
    );
    this.tsClient.on("clientLeave", (event: { id: number }) => {
      this.voiceDucking.removeSpeaker(event.id);
      void this.refreshOccupancy();
    });
    this.tsClient.on("clientMoved", (event: { id: number; targetChannelID: bigint }) => {
      if (event.id === this.tsClient.getClientId()) {
        // Moving the bot invalidates every activity deadline from its old
        // channel even if no individual leave events arrive.
        this.voiceDucking.reset(false);
        // Carry the now-playing channel description over to the new
        // channel instead of leaving it stale in the old one (#159).
        this.profileManager.onChannelMoved(event.targetChannelID).catch((err) => {
          this.logger.warn({ err }, "Channel description move update failed");
        });
        this.openProtocol?.scheduleAnnounce();
      } else {
        this.voiceDucking.removeSpeaker(event.id);
        // Move events carry no uid/nickname, so the ignore-list half of the
        // check cannot apply here; managed bot connections (our own multi-
        // instance) are still excluded via the scope+clientId registry.
        if (this._presenceIsListener(event)) {
          this._resumeIfReturning(event.id, event.targetChannelID);
        }
      }
      void this.refreshOccupancy();
    });
  }

  private registerManagedVoiceClient(): void {
    this.unregisterManagedVoiceClient();
    const clientId = this.tsClient.getClientId();
    if (!Number.isSafeInteger(clientId) || clientId <= 0) return;

    const owner = {};
    const scope = { ...this.voiceServerScope };
    const clientUid = this.tsClient.getClientUid();
    if (this.managedVoiceClients.register(scope, clientId, owner, clientUid)) {
      this.registeredVoiceClientId = clientId;
      this.registeredVoiceClientOwner = owner;
      this.registeredVoiceClientScope = scope;
      this.registeredVoiceClientUid = clientUid;
    }
  }

  private unregisterManagedVoiceClient(graceMs = 0): void {
    const clientId = this.registeredVoiceClientId;
    const owner = this.registeredVoiceClientOwner;
    const clientUid = this.registeredVoiceClientUid ?? undefined;
    const scope = this.registeredVoiceClientScope
      ? { ...this.registeredVoiceClientScope }
      : { ...this.voiceServerScope };
    this.registeredVoiceClientId = 0;
    this.registeredVoiceClientOwner = null;
    this.registeredVoiceClientScope = null;
    this.registeredVoiceClientUid = null;
    if (clientId <= 0 || owner === null) return;

    const unregister = () => {
      this.managedVoiceClients.unregister(scope, clientId, owner, clientUid);
    };
    if (graceMs > 0) {
      const timer = setTimeout(unregister, graceMs);
      timer.unref?.();
    } else {
      unregister();
    }
  }

  /**
   * Whether a channel-presence push (clientEnter / clientMoved) represents an
   * arrival that should be allowed to trigger the auto-resume.
   *
   * Clients that never count as listeners for occupancy must not revive an
   * auto-pause either — otherwise an ignored arrival would play for up to 30s
   * until the next poll pauses it again:
   *  - managed bot connections of this process (multi-instance "keeping each
   *    other company"), matched by stable uid and, for events without one
   *    (clientMoved), by scope+clientId;
   *  - clients on the operator's ignore list (config.ignoreClientsForOccupancy),
   *    matched by uid / nickname — only where the event actually carries them.
   * A client we cannot identify at all defaults to counting as a listener:
   * resuming is the safe direction and the 30s poll corrects any mistake.
   */
  private _presenceIsListener(event: { id?: number; nickname?: string; uid?: string }): boolean {
    const clientId = Number(event.id);
    if (Number.isSafeInteger(clientId) && clientId > 0) {
      if (this.managedVoiceClients.has(this.voiceServerScope, clientId)) return false;
    }
    if (this.managedVoiceClients.hasClientUid(event.uid)) return false;
    return !isIgnoredForOccupancy(event, this.config.ignoreClientsForOccupancy ?? []);
  }

  /** Resume an automatic pause after a listener arrives in the bot's channel. */
  private _resumeIfReturning(listenerId: number, channelId: bigint): void {
    if (!this.connected || listenerId <= 0 || listenerId === this.tsClient.getClientId() ||
        channelId === 0n || channelId !== this.tsClient.getChannelId()) return;
    if (shouldResumeOnReturn(this.autoPaused, this.player.getState())) {
      this.handleOccupancy(1);
    }
  }

  private async refreshOccupancy(): Promise<void> {
    if (!this.connected) return;
    const request = ++this.occupancyRequest;
    const generation = this.lifecycleGeneration;
    const client = this.tsClient;
    try {
      const clients = await client.getClientsInChannel();
      if (!this.connected || this.lifecycleGeneration !== generation ||
          this.occupancyRequest !== request || this.tsClient !== client) return;
      // A 0-length result means the clientlist query failed (the bot is always
      // in its own channel) — occupancy is unknown, so don't act. Acting on it
      // would mis-read it as "empty" and falsely auto-pause / idle-disconnect.
      // Beyond that raw-query rule the count excludes the bot itself, the
      // operator's ignore list (config.ignoreClientsForOccupancy) and this
      // process's other bot instances — a non-empty list whose every client is
      // excluded is a real 0 and DOES pause (see countOccupancyListeners).
      const userCount = countOccupancyListeners(clients, {
        selfClientId: client.getClientId(),
        ignoreList: this.config.ignoreClientsForOccupancy,
        isManagedUid: (uid) => this.managedVoiceClients.hasClientUid(uid),
      });
      if (userCount !== null) this.handleOccupancy(userCount);
    } catch {
      // ignore — the 30s poll is the fallback
    }
  }

  async connect(): Promise<void> {
    this.lifecycleGeneration++;
    this._cancelIdleTimer();
    this.disconnectEmitted = false;
    // From here on, an unexpected drop should self-heal. A failed connect leaves
    // this set; the caller (manager autoStart retry, or the user via Settings)
    // decides what happens next. A manual connect also cancels any pending
    // background retry so the two paths can never double-connect.
    this.autoReconnectEnabled = true;
    this._cancelReconnect();
    await this.tsClient.connect();
    const resolvedEndpoint = this.tsClient.getResolvedVoiceEndpoint();
    this.voiceServerScope = {
      host:
        resolvedEndpoint?.host ?? this.configuredVoiceServerScope.host,
      voicePort:
        resolvedEndpoint?.port ?? this.configuredVoiceServerScope.voicePort,
    };
    // Race guard: if disconnect() was called while the handshake was
    // awaiting, don't flip connected back to true — that would leave the
    // bot in an inconsistent state (externally "connected" but the tsClient
    // has already been torn down).
    if (this.disconnectEmitted) {
      throw new Error("Connect aborted by concurrent disconnect");
    }
    this.connected = true;
    // Register only after the outer lifecycle race guard succeeds. The TS
    // wrapper emits its own "connected" event before connect() resolves, so
    // registering in that callback could let a cancelled, late handshake
    // overwrite a newer instance that reused the same client id.
    this.voiceDucking.reset(true);
    this.registerManagedVoiceClient();
    this.profileManager.onConnect();
    this.emit("connected");
    // Feature 2 (#119): restore + resume the live queue persisted before the
    // last shutdown. Best-effort and gated on savedQueuesEnabled; runs after
    // the bot is fully connected so resolveAndPlay can actually push audio.
    void this.restoreQueueFromSnapshot();
  }

  disconnect(): void {
    this.lifecycleGeneration++;
    // User-initiated stop (also the teardown path for stopBot/removeBot/shutdown):
    // never auto-reconnect after this, and drop any pending retry attempt.
    this.autoReconnectEnabled = false;
    this._cancelReconnect();
    this._cancelIdleTimer();
    // Timer hygiene: the keep-warm grace timer must not survive an explicit
    // stop (it also covers the idle-timeout disconnect, which routes here).
    this._applyKeepWarm("end");
    this.voiceDucking.reset(true);
    // Cancel any pending live-queue snapshot before clearing so it can't fire
    // afterwards and persist an empty queue over the state we keep for restore
    // (#119). The disconnected handler cancels too, but do it here as well for
    // the path where tsClient.disconnect() doesn't re-emit "disconnected".
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    this.spotifyController.stop();
    this.currentSourceIsSpotify = false;
    this.player.stop();
    this.jellyfinReporter?.onStop();
    this.queue.clear();
    this.sweepLocalAudio("disconnected");
    this.connected = false;
    if (!this.disconnectEmitted) {
      this.disconnectEmitted = true;
      this.emit("disconnected");
    }
    this.openProtocol?.reset();
    this.tsClient.disconnect();
    // Stop outbound PCM and initiate the TeamSpeak disconnect before removing
    // our id from the shared registry, minimizing the window in which another
    // managed bot could mistake our final packet for a human speaker.
    this.unregisterManagedVoiceClient(MANAGED_VOICE_CLIENT_RELEASE_GRACE_MS);
  }

  /**
   * Arm one backoff reconnect attempt. Idempotent: a pending timer is never
   * stacked, and nothing is scheduled while connected or after an explicit
   * disconnect(). `failure` is the error that ended the previous attempt (or a
   * failed autoStart connect); a TS 521 "too many clones already connected"
   * refusal pushes the next attempt out to at least RECONNECT_CLONE_WAIT_MS,
   * because the server still holds the zombie session until it reaps it.
   *
   * Public because the manager routes a failed boot-time autoStart connect
   * through here — the retry machinery must stay in one place.
   */
  scheduleReconnect(failure?: unknown): void {
    if (!this.autoReconnectEnabled || this.connected || this.reconnectTimer !== null) return;
    let base = Math.min(this.reconnectDelayMs, RECONNECT_MAX_MS);
    if (failure !== undefined && isTooManyClonesError(failure)) {
      base = Math.max(base, RECONNECT_CLONE_WAIT_MS);
    }
    // Advance the sequence for the NEXT failure: 5→10→20→40→60→60…
    this.reconnectDelayMs = Math.min(base * 2, RECONNECT_MAX_MS);
    // ±20% jitter so a server reboot that dropped every bot does not produce a
    // synchronised reconnect stampede. Upper bound stays ≤ 60s × 1.2.
    const jitter = 1 + RECONNECT_JITTER_RATIO * (Math.random() * 2 - 1);
    const delayMs = Math.round(base * jitter);
    this.logger.info(
      { delayMs, nextBaseMs: this.reconnectDelayMs },
      "Scheduling TeamSpeak reconnect attempt"
    );
    this.reconnectTimer = setTimeout(() => {
      void this._runReconnectAttempt();
    }, delayMs);
    // Never hold the process open for a pending retry (the web server keeps it
    // alive in production; tests and shutdown paths must not hang on this).
    this.reconnectTimer.unref?.();
  }

  private _cancelReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * One reconnect attempt on the backoff schedule. Reuses this bot's existing
   * tsOptions (host/port/identity/channel live on the TS3Client and are re-joined
   * by its connect()), so a successful retry lands back in the same channel.
   * A failed attempt re-arms the next (longer) backoff — the loop only ends on
   * success or an explicit disconnect().
   */
  private async _runReconnectAttempt(): Promise<void> {
    this.reconnectTimer = null;
    if (!this.autoReconnectEnabled || this.connected) return;
    try {
      await this.connect();
      this.logger.info("Reconnected to TeamSpeak server");
    } catch (err) {
      // The user stopped the bot while the attempt was in flight (disconnect()
      // also cancels this timer, but the in-flight promise still lands here).
      if (!this.autoReconnectEnabled) return;
      this.logger.warn({ err }, "TeamSpeak reconnect failed; will retry with backoff");
      this.scheduleReconnect(err);
    }
  }

  /** 外部更新 idleTimeoutMinutes（由 API 保存时调用） */
  updateIdleTimeout(minutes: number): void {
    this.config.idleTimeoutMinutes = minutes;
    if (minutes === 0) this._cancelIdleTimer();
  }

  /** 外部更新 autoPauseOnEmpty（由 API 保存时调用） */
  updateAutoPause(enabled: boolean): void {
    this.config.autoPauseOnEmpty = enabled;
    if (!enabled) {
      // The feature is off: end any keep-warm window (no cold pause — the
      // stream keeps today's passive behavior), then apply the legacy
      // un-pause of an auto-paused track.
      this._applyKeepWarm("end");
      if (this.autoPaused && this.player.getState() === "paused") {
        this.player.resume();
        if (this.queue.current()?.platform === "spotify") {
          this.spotifyController.resume().catch((err) =>
            this.logger.warn({ err }, "Spotify resume failed (auto-pause disabled)"));
        }
        this.autoPaused = false;
        this.emit("stateChange");
      }
    }
  }

  /**
   * 外部更新 keepWarmMinutes（由 API 保存时调用）。0（或任何非正数）= 关闭：
   * 取消进行中的保温窗口（流保持现状 = 现行行为，不做冷暂停）。非零新值只对
   * 下一次自动暂停生效——进行中的窗口保持其原有到期时间，不在保存瞬间重排。
   */
  updateKeepWarm(minutes: number): void {
    this.config.keepWarmMinutes = minutes;
    if (!isKeepWarmEnabled(minutes)) this._applyKeepWarm("end");
  }

  /** Hot-apply voice ducking without mutating the user's base player volume. */
  updateVoiceDucking(settings: VoiceDuckingConfig): void {
    this.config.voiceDucking = { ...settings };
    this.voiceDucking.updateSettings(settings);
  }

  /**
   * 外部更新 ignoreClientsForOccupancy（由 API 保存时调用）。新名单改变了
   * "谁算听众"，立即重估一次占用，不必等下一个事件 / 30 秒轮询。
   */
  updateIgnoreClients(list: string[]): void {
    this.config.ignoreClientsForOccupancy = [...list];
    void this.refreshOccupancy();
  }

  private _startIdlePoller(): void {
    const generation = this.lifecycleGeneration;
    // 每 30 秒检查一次频道人数
    const poll = async () => {
      if (!this.connected || this.lifecycleGeneration !== generation) return;
      await this.refreshOccupancy();
      if (this.connected && this.lifecycleGeneration === generation) setTimeout(poll, 30_000);
    };
    setTimeout(poll, 30_000);
  }

  private handleOccupancy(userCount: number): void {
    // idle-disconnect (unchanged behavior)
    if (userCount <= 0) this._scheduleIdleCheck();
    else this._cancelIdleTimer();
    // auto-pause
    const action = decideOccupancyAction(
      this.player.getState(),
      this.autoPaused,
      this.config.autoPauseOnEmpty,
      userCount,
    );
    if (action === "pause") {
      // Instrumentation: the occupancy path was previously silent, so resume
      // latency reports ("回来之后半天才响") had no timestamps to measure
      // against. Log the trigger, the listener count and the playback position.
      this.logger.info(
        { userCount, elapsed: Math.round(this.player.getElapsed()) },
        "Auto-paused: channel empty",
      );
      this.player.pause();
      // Occupancy paths drive player.pause()/resume() DIRECTLY (bypassing the
      // cmd handlers), so they must ALSO stop/resume the sidecar — else it
      // keeps decoding into an empty channel.
      if (this.queue.current()?.platform === "spotify") {
        this.spotifyController.pause().catch((err) =>
          this.logger.warn({ err }, "Spotify pause failed (occupancy)"));
      }
      this.autoPaused = true;
      // Keep-warm grace window (config.keepWarmMinutes): only the auto-pause
      // path opens one, and only for tracks with a stream-recovery path.
      this._applyKeepWarm("autoPause");
      this.emit("stateChange");
    } else if (action === "resume") {
      this.logger.info(
        { userCount, elapsed: Math.round(this.player.getElapsed()) },
        "Auto-resumed: listener returned",
      );
      this.player.resume();
      if (this.queue.current()?.platform === "spotify") {
        this.spotifyController.resume().catch((err) =>
          this.logger.warn({ err }, "Spotify resume failed (occupancy)"));
      }
      this.autoPaused = false;
      // The episode ended on the fast path — the window served its purpose.
      this._applyKeepWarm("end");
      this.emit("stateChange");
    }
  }

  private _cancelKeepWarmTimer(): void {
    if (this.keepWarmTimer) {
      clearTimeout(this.keepWarmTimer);
      this.keepWarmTimer = null;
    }
  }

  /**
   * Run one keep-warm state-machine event (keep-warm.ts) and execute its
   * transition: arm/cancel the grace timer, cold-pause the stream, log.
   *
   * `episodeStillActive` is only consulted by graceExpiry: the timer firing
   * is not enough — the auto-paused episode must still be the live world
   * state (connected + still autoPaused + player still paused). A stale
   * timer (e.g. one that survived a path we did not wire) ends silently
   * instead of releasing a stream that belongs to a newer episode.
   */
  private _applyKeepWarm(event: KeepWarmEvent): void {
    const song = this.queue.current();
    const live = !!song && (song.live === true || song.platform === "radio");
    const episodeStillActive =
      this.connected && this.autoPaused && this.player.getState() === "paused";
    const transition = nextKeepWarm(event, {
      phase: this.keepWarmPhase,
      enabled: isKeepWarmEnabled(this.config.keepWarmMinutes),
      eligible: isKeepWarmEligible(song?.platform, live),
      episodeStillActive,
    });
    if (
      transition.phase === this.keepWarmPhase &&
      !transition.armTimer &&
      !transition.cancelTimer &&
      !transition.coldPause
    ) {
      return; // no-op event (e.g. "end" while already off)
    }
    this.keepWarmPhase = transition.phase;
    if (transition.cancelTimer) this._cancelKeepWarmTimer();
    if (transition.coldPause) {
      const released = this.player.coldPause();
      this.logger.info(
        {
          released,
          elapsed: Math.round(this.player.getElapsed()),
          songId: song?.id,
          platform: song?.platform,
        },
        event === "graceExpiry"
          ? "Keep-warm grace expired — channel still empty, released the paused stream (cold pause)"
          : "Keep-warm ended by manual pause — released the paused stream (cold pause)",
      );
    }
    if (transition.armTimer) {
      const minutes = this.config.keepWarmMinutes;
      const generation = this.lifecycleGeneration;
      this.keepWarmTimer = setTimeout(() => {
        this.keepWarmTimer = null;
        // Generation + connection fence: a disconnect/reconnect between arming
        // and firing must not cold-pause a stream of a newer lifecycle.
        if (!this.connected || this.lifecycleGeneration !== generation) return;
        this._applyKeepWarm("graceExpiry");
      }, minutes * 60 * 1000);
      // Never hold the process open for a pending window (the web server keeps
      // it alive in production; tests and shutdown paths must not hang).
      this.keepWarmTimer.unref?.();
      this.logger.info(
        { keepWarmMinutes: minutes, songId: song?.id, platform: song?.platform },
        "Keep-warm window opened after auto-pause",
      );
    }
  }

  /**
   * ~10s Jellyfin progress reporting, following the _startIdlePoller pattern:
   * a self-rescheduling timeout guarded by this.connected, so it needs no
   * explicit teardown. When the current track is not (or no longer) a jellyfin
   * item, onStop() idempotently closes any open report session.
   */
  private _startJellyfinReportPoller(): void {
    if (!this.jellyfinReporter) return;
    const tick = () => {
      if (!this.connected) return;
      const reporter = this.jellyfinReporter!;
      const current = this.queue.current();
      const state = this.player.getState();
      if (current?.platform === "jellyfin" && (state === "playing" || state === "paused")) {
        reporter.onTick(current.id, this.player.getElapsed(), state === "paused");
      } else {
        reporter.onStop();
      }
      setTimeout(tick, 10_000);
    };
    setTimeout(tick, 10_000);
  }

  /**
   * 【本地新增】~10s 死台健康轮询：电台稳定播满 LIVE_STABLE_S 即视为健康证据
   * （重置连续失败计数；已标记则提前解除复活）。reconnectLiveStream 的段末钩子
   * 只覆盖「断了又重连」的路径；一直不断流的台需要这个轮询给出健康证明。
   * 仿 _startJellyfinReportPoller：自续 timeout、由 this.connected 守护，无需
   * 显式拆除。每个播放会话至多记一次健康（noteHealthy 本身幂等，这里只是
   * 避免无意义的磁盘读）。
   */
  private _startStationHealthPoller(): void {
    const health = this.stationHealth;
    if (!health) return;
    let notedSession = -1;
    const tick = () => {
      if (!this.connected) return;
      const current = this.queue.current();
      if (
        isLiveTrackForHealth(current) &&
        this.player.getState() === "playing" &&
        this.player.getElapsed() >= BotInstance.LIVE_STABLE_S
      ) {
        const session = this.player.getPlaybackSessionId();
        if (session !== notedSession) {
          notedSession = session;
          health.noteHealthy(current!.id);
        }
      }
      setTimeout(tick, 10_000);
    };
    setTimeout(tick, 10_000);
  }

  private _scheduleIdleCheck(): void {
    if (this.idleTimer !== null) return; // 已经在倒计时，不重复创建
    const minutes = this.config.idleTimeoutMinutes ?? 0;
    if (!this.connected || minutes <= 0) return;
    const generation = this.lifecycleGeneration;
    this.idleTimer = setTimeout(() => {
      if (!this.connected || this.lifecycleGeneration !== generation) return;
      this.logger.info({ idleMinutes: minutes }, "Channel empty, disconnecting due to idle timeout");
      this.disconnect();
    }, minutes * 60 * 1000);
  }

  private _cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async handleTextMessage(msg: TS3TextMessage): Promise<void> {
    const parsed = parseCommand(
      msg.message,
      this.config.commandPrefix,
      this.config.commandAliases
    );
    if (!parsed) return;

    // A numeric invoker ID only belongs to this TeamSpeak connection.
    const generation = this.lifecycleGeneration;
    const isCurrent = () => this.lifecycleGeneration === generation;
    const allowed = await this.isCommandAllowed(parsed.name, msg);
    if (!isCurrent()) return;

    if (!allowed) {
      this.logger.info(
        { command: parsed.name, invoker: msg.invokerName },
        "Command denied: invoker not in adminGroups"
      );
      try {
        await sendTextReply(this.tsClient, msg, COMMAND_DENIED_MESSAGE);
      } catch (sendErr) {
        this.logger.error({ err: sendErr }, "Failed to send permission-denied message to chat");
      }
      return;
    }

    this.logger.info(
      { command: parsed.name, args: parsed.args, invoker: msg.invokerName },
      "Command received"
    );

    try {
      const response = await this.executeCommand(parsed, msg);
      if (response) {
        // A single long reply (e.g. full lyrics) would exceed TeamSpeak's
        // per-message byte cap, so split it and send the chunks in order.
        for (const chunk of splitTextIntoChunks(response)) {
          if (!isCurrent()) return;
          await sendTextReply(this.tsClient, msg, chunk);
        }
      }
    } catch (err) {
      if (!isCurrent()) return;
      this.logger.error({ err, command: parsed.name }, "Command execution error");
      try {
        await sendTextReply(this.tsClient, msg, `Error: ${(err as Error).message}`);
      } catch (sendErr) {
        this.logger.error({ err: sendErr }, "Failed to send error message to chat");
      }
    }
  }

  /**
   * Decide whether a chat command may run for this sender. Reads adminGroups
   * live from this.config. Public commands and the enforcement-off case are
   * allowed with NO query. For an ENFORCED admin command we resolve the
   * sender's CURRENT server groups with a targeted server-wide lookup rather
   * than trusting the text event's cached groups — those are empty for
   * out-of-channel senders and stale after a live promotion/demotion. Fails
   * closed when the groups can't be determined.
   */
  private async isCommandAllowed(commandName: string, msg: TS3TextMessage): Promise<boolean> {
    const adminGroups = this.config.adminGroups;
    // Public command, or enforcement off → allow without any lookup.
    // (canRunCommand with empty groups is true iff the command is public OR
    // adminGroups is empty.)
    if (canRunCommand(commandName, [], adminGroups)) return true;
    // Enforced admin command: authoritative decision uses freshly-resolved,
    // server-wide groups. Fail closed if they can't be determined.
    const groups = await this.lookupInvokerGroups(msg.invokerId);
    return canRunCommand(commandName, groups, adminGroups);
  }

  /**
   * Resolve the sender's current server groups by client id, server-wide.
   * Returns [] on a bad id or query failure (→ fail-closed deny upstream).
   */
  private async lookupInvokerGroups(invokerId: string): Promise<string[]> {
    const clid = Number(invokerId);
    if (!Number.isFinite(clid) || clid <= 0) return [];
    try {
      return await this.tsClient.getClientServerGroups(clid);
    } catch {
      return [];
    }
  }

  async executeCommand(
    cmd: ParsedCommand,
    msg?: TS3TextMessage,
    requesterName = this.requesterNameFromMessage(msg),
  ): Promise<string | null> {
    // Reject commands that would push audio when the bot isn't connected:
    // otherwise ffmpeg spawns and voice goes to a half-initialized or
    // torn-down TS client, leaving player.state="playing" on a disconnected
    // bot. Config-only commands (vol, mode, clear, stop, queue, now) are
    // still allowed so the UI stays usable while the bot is offline.
    const AUDIO_COMMANDS = new Set([
      "play",
      "add",
      "playnext",
      "pn",
      "next",
      "skip",
      "prev",
      "playlist",
      "album",
      "fm",
      "artist",
    ]);
    if (!this.connected && AUDIO_COMMANDS.has(cmd.name)) {
      throw new Error("Bot is not connected to TeamSpeak");
    }
    switch (cmd.name) {
      case "search":
      case "find":
        return this.cmdSearch(cmd);
      case "play":
        return this.cmdPlay(cmd, requesterName);
      case "add":
        return this.cmdAdd(cmd, requesterName);
      case "playnext":
      case "pn":
        return this.cmdPlayNext(cmd, requesterName);
      case "pause":
        return this.cmdPause();
      case "resume":
        return this.cmdResume();
      case "stop":
        return this.cmdStop();
      case "next":
      case "skip":
        return (await this.skipToNext()).message;
      case "prev":
        return this.cmdPrev();
      case "vol":
        return this.cmdVol(cmd);
      case "now":
        return this.cmdNow();
      case "queue":
      case "list":
        return this.cmdQueue();
      case "clear":
        return this.cmdClear();
      case "remove":
        return this.cmdRemove(cmd);
      case "mode":
        return this.cmdMode(cmd);
      case "playlist":
        return this.cmdPlaylist(cmd, requesterName);
      case "album":
        return this.cmdAlbum(cmd, requesterName);
      case "fm":
        return this.cmdFm(cmd, requesterName);
      case "artist":
        return this.cmdArtist(cmd, requesterName);
      case "vote":
        return this.cmdVote(msg);
      case "lyrics":
        return this.cmdLyrics();
      case "move":
        return this.cmdMove(cmd);
      case "follow":
        return this.cmdFollow(msg);
      case "save":
        return this.cmdSaveQueue(cmd);
      case "load":
        return this.cmdLoadQueue(cmd);
      case "queues":
        return this.cmdListQueues();
      case "help":
        return this.cmdHelp();
      default:
        return `Unknown command: ${cmd.name}. Type ${this.config.commandPrefix}help for help.`;
    }
  }

  getProviderFor(platform: Platform): MusicProvider {
    if (platform === "bilibili") return this.bilibiliProvider;
    if (platform === "youtube") return this.youtubeProvider;
    if (platform === "ytmusic") return this.ytmusicProvider;
    if (platform === "local") return this.localProvider;
    if (platform === "kugou") return this.kugouProvider;
    if (platform === "spotify") return this.spotifyProvider;
    if (platform === "jellyfin") return this.jellyfinProvider;
    if (platform === "radio") return this.radioProvider;
    return platform === "qq" ? this.qqProvider : this.neteaseProvider;
  }

  /** Friendly gate for user-selected platforms (flags / URLs / REST params). */
  assertProviderEnabled(platform: Platform): void {
    if (!isProviderEnabled(this.config, platform)) {
      throw new Error(
        `音源未启用：${platform}（provider disabled — 需在配置 enabledProviders 中开启）`,
      );
    }
  }

  private disableFmMode(): void {
    this.isFmMode = false;
    this.fmProvider = null;
    this.resolveFmProvider = undefined;
    this.fmRequesterName = undefined;
  }

  /** Chat-command source flags. No flag → the configured default platform
   *  (netease in the default config; otherwise the first enabled source by
   *  fixed priority — see defaultPlatform()). */
  private static readonly FLAG_PLATFORMS: ReadonlyArray<[string, Platform]> = [
    ["b", "bilibili"],
    ["q", "qq"],
    ["y", "youtube"],
    ["k", "kugou"],
    ["s", "spotify"],
    ["n", "netease"],
    ["j", "jellyfin"],
    ["r", "radio"],
  ];

  private getProvider(flags: Set<string>): MusicProvider {
    for (const [flag, platform] of BotInstance.FLAG_PLATFORMS) {
      if (flags.has(flag)) {
        this.assertProviderEnabled(platform);
        return this.getProviderFor(platform);
      }
    }
    const def = defaultPlatform(this.config);
    this.assertProviderEnabled(def);
    return this.getProviderFor(def);
  }

  private requesterNameFromMessage(msg?: TS3TextMessage): string | undefined {
    const name = msg?.invokerName?.trim();
    return name || undefined;
  }

  private withRequester<T extends Song | QueuedSong>(
    song: T,
    requesterName?: string,
  ): T & { requestedBy?: string } {
    const requestedBy = requesterName?.trim();
    return requestedBy ? { ...song, requestedBy } : { ...song };
  }

  /** Resolve the URL and start playback if this request still owns the queue. */
  async resolveAndPlay(
    song: QueuedSong,
    onFailure?: (failure: PlayFailure) => void,
    commitQueue?: () => void,
  ): Promise<boolean> {
    // Starting (or restarting) a track ends any keep-warm episode: the new
    // playback supersedes the paused one. Covers !play/!playnext/!add jumps,
    // web play/skip, playlists, FM and prev — every path that lands here.
    this._applyKeepWarm("end");
    const request = Symbol();
    this.playbackRequest = request;
    const generation = this.lifecycleGeneration;
    const current = this.queue.current();
    const isCancelled = () => !this.connected || this.lifecycleGeneration !== generation ||
      this.playbackRequest !== request || this.queue.current() !== current;
    const fail = (message: string) => onFailure?.({
      platform: song.platform,
      songId: song.id,
      code: "unknown",
      message,
    });
    if (!this.connected) {
      fail("机器人未连接");
      return false;
    }
    if (song.platform === "local" && !this.isLocalAudioEnabled()) {
      fail("该机器人已关闭本地音频播放");
      return false;
    }
    try {
      const provider = this.getProviderFor(song.platform);
      if (song.platform === "bilibili" && (!song.id.includes("?p=") || song.duration === 0)) {
        // Detail is metadata only (duration / canonical id). A failure here used
        // to abort the whole resolve before the retry budget even started, so a
        // transient 4xx turned into an instant 「无法播放」.
        try {
          const detail = await provider.getSongDetail(song.id);
          if (isCancelled()) return false;
          if (detail) {
            song.duration = detail.duration;
            song.name = detail.name;
            song.id = detail.id;
          }
        } catch (err) {
          this.logger.warn({ err, songId: song.id }, "Song detail lookup failed — continuing with queued metadata");
        }
      }
      // Retries happen here (not in the provider) so every queue path — web
      // click, chat !play, auto-advance, FM — shares the same budget. The
      // policy lives in url-retry.ts so it is unit tested without a bot; a
      // config without the field means 0 retries, i.e. the previous behaviour.
      let selectedQuality: string | undefined;
      const result = await resolveUrlWithRetry({
        retries: this.config?.playUrlRetries,
        resolve: (quality) => {
          selectedQuality = quality;
          return provider.getSongUrl(song.id, quality);
        },
        // NetEase's quality ladder is not continuous: a track can play at 192k
        // while both 320k and 128k return null, so every lower level is tried.
        // Providers without a quality knob return [] and keep one attempt.
        fallbacks: provider.getFallbackQualities?.() ?? [],
        // Stop / disconnect must abort the budget: retrying into a dead
        // connection only delays the queue.
        isCancelled,
        onAttemptFailed: ({ attempt, total, quality, error }) => {
          const fields = { songId: song.id, name: song.name, attempt, total, quality };
          if (error instanceof RiskControlError) {
            // -460 is NetEase refusing the IP, not this track. Say so, otherwise
            // the log reads like the song is unavailable and people go hunting
            // for a copyright problem that does not exist.
            this.logger.warn(
              { ...fields, code: RISK_CONTROL_CODE, reason: error.message },
              "URL resolve hit NetEase risk control (-460) — backing off",
            );
          } else if (error) {
            this.logger.warn({ ...fields, err: error }, "URL resolve attempt failed");
          } else if (attempt < total) {
            this.logger.debug(fields, "URL resolve returned no URL — retrying");
          }
        },
        // Once per track, and with the reason named. The old log line was
        // `No URL available` with no cause, which is what sent three separate
        // investigations after a copyright problem that was never there.
        onExhausted: ({ quality, error }) => {
          const failure = error
            ? toPlayFailure(provider.platform, song.id, error)
            : {
                platform: provider.platform,
                songId: song.id,
                code: "unknown" as const,
                message: `没有拿到播放地址（${quality ?? "默认音质"}）`,
              };
          onFailure?.(failure);
          this.logger.warn(
            {
              songId: song.id,
              name: song.name,
              platform: provider.platform,
              code: failure.code,
              quality: quality ?? "default",
              upstream: failure.upstream,
              reason: failure.message,
            },
            "No URL available, skipping",
          );
          // 【本地新增】死台检测：电台流地址解析失败/超时（含硬超时）计一次
          // 失败。notLive / noRetry 终态不走本回调——未开播不计（主播下播还
          // 会复活），解析硬失败在下方单独计。
          if (this.stationHealth && isLiveTrackForHealth(song)) {
            this.stationHealth.noteFailure(song.id, "流 URL 解析失败/超时");
          }
        },
      });
      // 直播台的两种终态（解析器已耗尽其内部双通道/风控重试，通用预算不再重复）：
      //  - notLive：未开播。不是失败——不计死台标记，提示后跳过（房间随时会复活）。
      //  - noRetry：解析硬失败。给出原因后跳过（死台计数在健康层按失败处理）。
      if (result?.notLive) {
        this.logger.info({ songId: song.id, name: song.name }, "直播间未开播 — 跳过");
        onFailure?.({
          platform: song.platform,
          songId: song.id,
          code: "stream_not_live",
          message: "主播未开播",
        });
        return false;
      }
      if (!result?.url) {
        if (result?.noRetry) {
          this.logger.warn(
            { songId: song.id, name: song.name, reason: result.error },
            "直播流解析失败 — 跳过",
          );
          onFailure?.({
            platform: song.platform,
            songId: song.id,
            code: "unknown",
            message: "直播流解析失败",
            upstream: { reason: result.error },
          });
          // 【本地新增】死台检测：直播流解析硬失败（如 YouTube 直播已结束）
          // 计一次失败；未开播（notLive）不计。
          if (this.stationHealth && isLiveTrackForHealth(song)) {
            this.stationHealth.noteFailure(
              song.id,
              result.error ? `直播流解析失败：${result.error}` : "直播流解析失败",
            );
          }
        }
        return false;
      }
      if (isCancelled()) return false;
      // Stage 2: a `spotify:` sentinel URI means the go-librespot sidecar
      // serves the audio, NOT ffmpeg. Start the per-bot sidecar on demand; if
      // it can't run (disabled / non-Linux / binary missing) keep the Stage-1
      // fallback message + skip so the queue keeps moving.
      if (isSpotifyUri(result.url)) {
        const ready = await this.spotifyController.ensureStarted();
        if (isCancelled()) return false;
        if (!ready) {
          this.logger.info({ songId: song.id, name: song.name }, "Spotify backend unavailable — skipping");
          fail(SPOTIFY_UNAVAILABLE_MESSAGE);
          await this.tsClient.sendTextMessage(SPOTIFY_UNAVAILABLE_MESSAGE);
          return false;
        }
        // `spotify:track:<id>` is the URI. go-librespot decodes into a SINGLE
        // continuous FIFO/PCM stream, so per-track playback is just a REST
        // playTrack — the stream keeps flowing. A false result means the
        // sidecar failed the play (dead/errored backend): never attach the
        // player to a dead stream — send the same fallback and skip.
        const played = await this.spotifyController.playTrack(result.url);
        if (isCancelled()) return false;
        if (!played) {
          this.logger.info({ songId: song.id, name: song.name }, "Spotify playTrack failed — skipping");
          fail(SPOTIFY_UNAVAILABLE_MESSAGE);
          await this.tsClient.sendTextMessage(SPOTIFY_UNAVAILABLE_MESSAGE);
          return false;
        }
        // Only ATTACH the persistent PCM stream when the player is NOT already
        // attached to it. Gate on the player's ACTUAL external state, not the
        // currentSourceIsSpotify flag: command paths (cmdPlay/cmdPlaylist/…)
        // call player.stop() (which detaches the external stream) WITHOUT
        // clearing the flag, so a stale-true flag would skip the re-attach and
        // silence playback. playPcmStream internally fences the prior url-ffmpeg
        // (so NO player.stop() here). On the gapless auto-advance path the
        // player is still attached (isExternalActive() === true) so we do NOT
        // re-attach — the sidecar rolls the SAME FIFO into the next track.
        // KNOWN LIMITATION: on a gapless spotify->spotify advance the player's
        // frame counter is not reset, so player.getElapsed() over-reads for the
        // 2nd+ consecutive Spotify track. Cosmetic only — the authoritative
        // elapsed shown to users is status.track.position from the backend poll.
        if (commitQueue) this.player.resetFailures();
        if (commitQueue || !this.player.isExternalActive()) {
          this.player.playPcmStream(this.spotifyController.getPcmStream(), {
            // The sidecar PCM pipe is long-lived; per-track end arrives via the
            // controller "trackEnded" WS event, not stream EOF. A real EOF here
            // means the sidecar died mid-session — RECOVER instead of emitting
            // silence forever (which would also leave the player stuck in
            // externalMode, so the re-attach gate skips every future track).
            // Tear the controller down (next ensureStarted() rebuilds a fresh
            // backend), stop the player (drop external mode so it re-attaches),
            // and clear the flag so a non-spotify track isn't mis-handled.
            onExternalEnd: () => {
              this.logger.warn("Spotify PCM stream ended unexpectedly — recovering");
              this.spotifyController.stop();
              this.player.stop();
              this.currentSourceIsSpotify = false;
            },
          });
        } else {
          // External-stream-reuse path: the persistent PCM stream is still
          // attached (e.g. we arrived here via pause → skip-within-spotify,
          // where the stream stays attached through the pause). playPcmStream —
          // which is what puts the player into the 'playing' state — is skipped,
          // so without this the player would stay 'paused' and emit silence
          // while the sidecar decodes the new track (corner-case R3-3). resume()
          // is a no-op on an already-playing player, so the normal (non-paused)
          // spotify→spotify handoff is unaffected.
          this.player.resume();
        }
        this.currentSourceIsSpotify = true;
        // Spotify has no preview clip or URL stall watchdog.
        this.effectiveDuration = song.duration;
      } else {
        // Pause the sidecar before URL playback reclaims the PCM buffer.
        if (this.currentSourceIsSpotify) {
          this.spotifyController.pause().catch((err) =>
            this.logger.warn({ err }, "Failed to pause Spotify sidecar on source switch"));
          this.currentSourceIsSpotify = false;
        }
        if (commitQueue) this.player.resetFailures();
        // 试听片段用试听时长（让 player nearEnd 正确触发自动切歌）；完整曲回退 song.duration
        // Live (radio) streams carry duration 0 and must be marked so the player
        // skips EOF detection, seeking and seek-style resume.
        const isLive = song.live === true || song.platform === "radio";
        this.effectiveDuration = isLive ? 0 : (result.trialDuration ?? song.duration);
        // B站直播等国内源标记 bypassProxy：拉流子进程强制直连；
        // YouTube 源标记 requireProxy：拉流子进程必走代理（youtubeProxy）。
        applyStreamProxy(this.player, song, this.config, {
          bypassProxy: result.bypassProxy,
          requireProxy: result.requireProxy,
        });
        // 直播 CDN 要求的请求头（UA/Referer/buvid3）随解析结果带给 ffmpeg；
        // 每首起播前都先设/清一次，避免上一首直播的头残留到这首上。
        this.player.setStreamHeaders?.(result.headers ?? null);
        this.player.play(result.url, 0, this.effectiveDuration, isLive);
      }
      song.url = result.url;
      this.currentStream = { song, url: result.url, quality: selectedQuality, isTrial: result.trialDuration !== undefined };
      // B站直播：起播成功后触发送台名节流刷新（距上次拉取 ≥ 24h 才在后台拉一次，
      // 更新持久化台名 + 时间戳）。本次刷新实际拉取成功（Promise resolve 出新显示
      // 名「标题 · UP名」）时，把**当前正在播放条目**的显示名同步过去并经
      // stateChange 广播（Web 前端立刻可见）——身份校验：已切歌则不动，其余队列
      // 条目保持入队时名字。契约：同步返回、永不 throw、绝不阻塞播放；缺席
      // biliNameSync / 返回非 Promise（测试假件）= 不刷新 / 不同步。
      if (result.biliLiveRoomId) {
        const refreshed = this.biliNameSync?.refreshAtPlayback(song.id, result.biliLiveRoomId);
        if (refreshed && typeof refreshed.then === "function") {
          refreshed
            .then((display) => {
              if (!display) return; // 跳过 / 拉取失败：台名、时间戳、正在播放三不动。
              try {
                // 身份校验：刷新落定时队列可能已切歌——只动起播时那条，旧条目不碰。
                if (this.queue.current() !== song) return;
                if (song.name === display) return; // 名字未变：无需广播。
                song.name = display;
                this.emit("stateChange");
              } catch (err) {
                this.logger.warn({ err, songId: song.id }, "B站正在播放显示名同步失败 — 忽略");
              }
            })
            .catch((err) => {
              // 契约保证 Promise 永不 reject；此处兜底坏假件 / 意外，绝不影响播放。
              this.logger.warn({ err, songId: song.id }, "B站台名刷新通知异常 — 忽略");
            });
        }
      }
    } catch (err) {
      if (isCancelled()) return false;
      this.logger.error({ err, songId: song.id }, "Failed to resolve URL");
      onFailure?.(toPlayFailure(song.platform, song.id, err));
      return false;
    }

    // A direct play request commits its queue only after playback starts.
    commitQueue?.();
    this.voteSkipUsers.clear();
    // Playback has started. Failures in bookkeeping must not skip a track
    // or turn an otherwise successful playback request into an error.
    this.autoPaused = false;
    // Jellyfin playback reporting: open a session for jellyfin tracks (the
    // reporter closes the previous one itself); close any open session when
    // playback moves to another source. Fire-and-forget — never blocks play.
    try {
      if (song.platform === "jellyfin") this.jellyfinReporter?.onTrackStart(song.id);
      else this.jellyfinReporter?.onStop();
    } catch (err) {
      this.logger.warn({ err, songId: song.id }, "Failed to report playback session");
    }
    try {
      this.database.addPlayHistory({
        botId: this.id,
        songId: song.id,
        songName: song.name,
        artist: song.artist,
        album: song.album,
        platform: song.platform,
        coverUrl: song.coverUrl,
        requestedBy: song.requestedBy,
      });
    } catch (err) {
      this.logger.warn({ err, songId: song.id }, "Failed to save play history");
    }
    this.emit("stateChange");
    // Profile uploads can outlive a short track. Let the queue advance while
    // the profile manager's generation checks discard superseded updates.
    void this.syncProfileToSong(song);
    // 【本地新增】队列预热：当前曲已成功开播，fire-and-forget 预取队列下一首
    // 的流地址（仅 youtube/ytmusic 且缓存未命中、全局并发 1、失败静默——见
    // music/prewarm.ts）。下一首开播即命中 ytdlp 取流缓存（~12s → 0ms）。
    // 写成模块函数调用、内部全容忍：假 BotInstance / 假 queue（无 peekNext）
    // 的测试对象上也不炸、绝不阻塞播放。
    prewarmNextQueueAudio(this.queue, this.logger);
    return true;
  }

  private static readonly RESUMABLE_PLATFORMS: ReadonlySet<Platform> = new Set(["bilibili", "netease", "qq", "kugou"]);
  /** A track that ends within this many seconds of its duration ended normally. */
  private static readonly STREAM_END_TOLERANCE_S = 30;
  private static readonly MAX_STREAM_RESUMES = 3;
  private static readonly MAX_STREAM_URL_LOOKUPS = 3;

  /**
   * Called when the player reports a track end. Two different failures hide
   * behind that event:
   *
   *  - A VOD stream (B站) ended long before its known duration: the CDN dropped
   *    it (#161). Fetch a fresh URL, seek to the audio clock at EOF and continue
   *    from where it stopped instead of skipping the rest of a 2-3 hour video.
   *  - A LIVE stream (radio) stopped at all: it has no end. The player only
   *    reports one when ffmpeg died (network drop) or went silent for the dead
   *    -stream window, and the fix in both cases is to dial the station again.
   *    Advancing the queue here is exactly the false skip the live mode exists
   *    to prevent.
   *
   * Gives up after MAX_STREAM_RESUMES attempts that make no real progress, so a
   * truly broken source still advances the queue. That same budget bounds
   * restarts that make no progress.
   *
   * Returns true when it handled the end (resumed, or a newer track has
   * already taken over), false when the caller should advance the queue.
   */
  private async resumeInterruptedStream(): Promise<boolean> {
    const song = this.queue.current();
    if (!song || !this.connected) return false;
    const live = song.live === true || song.platform === "radio";
    if (!live && !BotInstance.RESUMABLE_PLATFORMS.has(song.platform)) {
      return false;
    }
    if (live) return this.reconnectLiveStream(song);
    const bilibili = song.platform === "bilibili";
    const source = song.url ? URL.parse(song.url) : null;
    const playback = this.currentStream?.song === song && this.currentStream.url === song.url
      ? this.currentStream : undefined;
    const duration = this.effectiveDuration ?? song.duration;
    const elapsed = this.player.getElapsed();
    const position = bilibili ? Math.floor(elapsed) : elapsed;
    const endedSession = this.player.getPlaybackSessionId();
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) || position < 0 ||
        duration - position <= BotInstance.STREAM_END_TOLERANCE_S) {
      return false;
    }
    // Music previews can start at a different offset than the full song.
    if (!bilibili && (playback?.isTrial || position <= 0 ||
        (source?.protocol !== "http:" && source?.protocol !== "https:"))) return false;
    if (this.player.getState() !== "idle") return true;
    const generation = this.lifecycleGeneration;

    const recovery = this.streamRecovery;
    if (
      !recovery ||
      recovery.song !== song ||
      recovery.session !== endedSession ||
      recovery.generation !== generation ||
      position - recovery.position > BotInstance.STREAM_END_TOLERANCE_S
    ) {
      this.streamRecovery = {
        song, attempts: 0, position, session: endedSession, generation,
        pauseRequested: false, inFlight: false, failedHosts: new Set(), live: false,
        shortStreak: 0, failNoted: false,
      };
    }
    const state = this.streamRecovery!;
    if (state.inFlight) return true;
    if (state.attempts >= BotInstance.MAX_STREAM_RESUMES) {
      this.logger.warn(
        { songId: song.id, position, duration, attempts: state.attempts },
        "Stream keeps ending early — giving up and advancing",
      );
      this.streamRecovery = null;
      return false;
    }
    state.position = position;
    const failedHost = source?.hostname.replace(/\.$/, "");
    if (bilibili && failedHost) state.failedHosts.add(failedHost);

    this.logger.warn(
      { platform: song.platform, songId: song.id, position, duration, attempt: state.attempts + 1 },
      "Stream ended before the track did — resuming with a fresh URL",
    );
    state.inFlight = true;
    const isCurrent = () => this.connected && this.lifecycleGeneration === generation &&
      this.streamRecovery === state && this.queue.current() === song &&
      this.player.getPlaybackSessionId() === endedSession && this.player.getState() === "idle";
    const cancelled = () => {
      if (this.streamRecovery === state) this.streamRecovery = null;
      return true;
    };
    try {
      for (let lookup = 0; lookup < BotInstance.MAX_STREAM_URL_LOOKUPS; lookup++) {
        if (!isCurrent()) return cancelled();
        if (lookup > 0) {
          await new Promise<void>(resolve => setTimeout(resolve, lookup * 1000));
          if (!isCurrent()) return cancelled();
        }
        let result: Awaited<ReturnType<MusicProvider["getSongUrl"]>> = null;
        let reason = "no-url";
        try {
          result = await this.getProviderFor(song.platform).getSongUrl(
            song.id, playback?.quality, bilibili ? { avoidHosts: state.failedHosts } : { refresh: true },
          );
        } catch (err) {
          if (!isCurrent()) return cancelled();
          if (blocksProviderForAdvance(toPlayFailure(song.platform, song.id, err).code)) return false;
          reason = "lookup-error";
        }
        // Skip, stop, reconnect, or a new playback session supersedes the lookup.
        if (!isCurrent()) return cancelled();
        if (result?.url) {
          if (!bilibili) {
            const stream = URL.parse(result.url);
            if (result.trialDuration !== undefined || (stream?.protocol !== "http:" && stream?.protocol !== "https:")) {
              this.logger.warn({ platform: song.platform, songId: song.id }, "Fresh URL cannot resume the full track");
              return false;
            }
          }
          // Lookup retries do not consume the actual decoder resume budget.
          state.attempts++;
          song.url = result.url;
          if (playback) playback.url = result.url;
          // 断流恢复重解析：YouTube 源的 fresh 结果同样带 requireProxy，
          // 必须随新 URL 一起挂上代理（其余平台行为不变，不传 bypassProxy）。
          applyStreamProxy(this.player, song, this.config, {
            requireProxy: result.requireProxy,
          });
          this.player.setStreamHeaders?.(null);
          this.player.play(result.url, position, duration);
          state.session = this.player.getPlaybackSessionId();
          if (state.pauseRequested) this.player.pause();
          this.emit("stateChange");
          return true;
        }
        this.logger.warn(
          { platform: song.platform, sessionId: endedSession, position, duration, lookupAttempt: lookup + 1, reason },
          "Fresh stream URL lookup failed",
        );
      }
      return false;
    } finally {
      state.inFlight = false;
    }
  }

  /** Retry budget for re-dialling a live station (radio). A live stream has no
   *  natural end, so any trackEnd it produces is a network failure; 5 attempts
   *  with the backoff below rides out ~35s of outage before the queue moves on. */
  private static readonly MAX_LIVE_RECONNECTS = 5;
  /** How long a re-dialled station must play before it counts as recovered.
   *  Without this a station that dies again after one second would look healthy
   *  and reset its retry budget forever. */
  private static readonly LIVE_STABLE_S = 60;

  /**
   * Re-dial the current live station after the player reported an end.
   *
   * Two failure shapes reach here, and both have the same fix:
   *  - the decoder process died, so the player's "no ffmpeg + empty buffer"
   *    branch fires trackEnd immediately;
   *  - the stream went silent for the dead-stream window (MAX_LIVE_STALL).
   *
   * Unlike the VOD path there is no position to resume from: `play()` restarts
   * at the live edge, which is exactly what the listener wants. The station URL
   * is re-resolved first so a rotated CDN endpoint is picked up, but a failed
   * lookup is not fatal — the previously resolved URL is usually still good,
   * and radio has no login/token to expire.
   */
  private async reconnectLiveStream(song: QueuedSong): Promise<boolean> {
    const endedSession = this.player.getPlaybackSessionId();
    const generation = this.lifecycleGeneration;
    const recovery = this.streamRecovery;
    const isSameStation = !!recovery && recovery.live &&
      recovery.song === song && recovery.generation === generation;
    if (!isSameStation) {
      this.streamRecovery = {
        song, attempts: 0, position: 0, session: endedSession,
        generation, pauseRequested: false, inFlight: false,
        failedHosts: new Set(), live: true,
        shortStreak: 0, failNoted: false,
      };
    }
    const state = this.streamRecovery!;
    if (state.inFlight) return true;
    // 【本地新增】死台检测（段末评估，对应 kook _dead_segment_outcome）：
    // elapsed = 刚结束一段的实际播放时长（play() 会重置帧计数）。
    //  - 稳定播满一段（≥ LIVE_STABLE_S）：健康证据 → noteHealthy 重置连续
    //    失败计数（已标记的台稳定播放 = 复活，提前解除）；只打断秒断连击，
    //    不清 failNoted（一次起播至多记一次失败，与 kook 一致）。
    //  - 秒断段（< DEAD_MIN_AUDIBLE_SEC）：连续 SHORT_SEGMENT_STREAK 段且
    //    本曲未记过 → 先记一次失败（判据 B，不等重连预算耗尽）。
    //  - 出声达标但未稳定：只打断连击。
    if (this.stationHealth && isLiveTrackForHealth(song)) {
      const segElapsed = this.player.getElapsed();
      if (segElapsed >= BotInstance.LIVE_STABLE_S) {
        this.stationHealth.noteHealthy(song.id);
        state.shortStreak = 0;
      } else if (segElapsed < DEAD_MIN_AUDIBLE_SEC) {
        state.shortStreak++;
        if (state.shortStreak >= SHORT_SEGMENT_STREAK && !state.failNoted) {
          state.failNoted = true;
          this.stationHealth.noteFailure(
            song.id,
            `秒断：连续 ${state.shortStreak} 段出声 < ${DEAD_MIN_AUDIBLE_SEC}s`,
          );
        }
      } else {
        state.shortStreak = 0;
      }
    }
    // Budget is per outage, not per lifetime: a re-dial that actually played on
    // for a while means this is a new interruption, so the station may retry
    // that many times over again. Elapsed is the marker rather than the session
    // id because play() always bumps the session — even when the fresh decoder
    // dies instantly — which would otherwise look like success on every try and
    // turn a dead station into an endless reconnect loop.
    if (isSameStation && this.player.getElapsed() >= BotInstance.LIVE_STABLE_S) {
      state.attempts = 0;
    }
    if (state.attempts >= BotInstance.MAX_LIVE_RECONNECTS) {
      // 【本地新增】死台判据 A（对应 kook _dead_giveup_outcome）：预算耗尽
      // 且本段出声低于阈值 → 记一次秒断失败；本曲已记过（判据 B）不重复计。
      if (this.stationHealth && isLiveTrackForHealth(song) && !state.failNoted) {
        const segElapsed = this.player.getElapsed();
        if (segElapsed < DEAD_MIN_AUDIBLE_SEC) {
          this.stationHealth.noteFailure(
            song.id,
            `秒断：重连预算耗尽，本段仅出声 ${segElapsed.toFixed(1)}s`,
          );
        }
      }
      this.logger.warn(
        { songId: song.id, attempts: state.attempts },
        "Live stream keeps dying — giving up and advancing",
      );
      this.streamRecovery = null;
      return false;
    }

    state.inFlight = true;
    const isCurrent = () => this.connected && this.lifecycleGeneration === generation &&
      this.streamRecovery === state && this.queue.current() === song &&
      this.player.getPlaybackSessionId() === endedSession &&
      this.player.getState() === "idle";
    const cancelled = () => {
      if (this.streamRecovery === state) this.streamRecovery = null;
      return true;
    };

    try {
      // Back off between attempts (1s, 2s, 3s, …) so a station that is truly
      // down does not spin. The first attempt is immediate: a single dropped
      // socket should reconnect with no audible gap.
      await new Promise<void>((resolve) => setTimeout(resolve, state.attempts * 1000));
      if (!isCurrent()) return cancelled();

      let url = (song.url ?? "").trim();
      // 直播重连必须重解析：B站的流 URL 约 1 小时过期，YouTube 直播同理。
      // 重解析同时带回新的请求头与直连标记；解析器给出的终态（未开播 / 硬失败）
      // 立即放弃重连，不再烧预算。
      let freshHeaders: Record<string, string> | undefined;
      let freshBypass: boolean | undefined;
      let freshRequire: boolean | undefined;
      let gaveUpReason: "not-live" | "resolve-failed" | null = null;
      try {
        const fresh = await this.getProviderFor(song.platform).getSongUrl(song.id);
        if (fresh?.notLive) {
          // B站：主播下播 / 未开播（两通道一致确认）。不是失败，放弃重连。
          gaveUpReason = "not-live";
        } else if (fresh?.noRetry) {
          // YouTube 直播已结束等硬终态：放弃重连（是否计死台由健康层判定）。
          gaveUpReason = "resolve-failed";
        } else if (fresh?.url) {
          url = fresh.url;
          freshHeaders = fresh.headers;
          freshBypass = fresh.bypassProxy;
          freshRequire = fresh.requireProxy;
        }
      } catch {
        // Keep the last known URL; the directory or mirror may be down while
        // the station itself is still streaming.
      }
      if (!isCurrent()) return cancelled();
      if (gaveUpReason) {
        // 【本地新增】死台计数：重连时解析硬失败（如 YouTube 直播已结束）计
        // 一次失败；未开播（B站主播下播）不计——房间随时会复活。
        if (
          gaveUpReason === "resolve-failed" &&
          this.stationHealth &&
          isLiveTrackForHealth(song)
        ) {
          this.stationHealth.noteFailure(song.id, "直播已结束（重连解析失败）");
        }
        this.logger.info(
          { songId: song.id, name: song.name, reason: gaveUpReason },
          "Live stream ended for good — stopping reconnect",
        );
        this.liveGiveupReason = gaveUpReason;
        return false;
      }
      if (!url) return false;

      state.attempts++;
      song.url = url;
      this.logger.warn(
        { songId: song.id, name: song.name, attempt: state.attempts },
        "Live stream dropped — reconnecting",
      );
      this.effectiveDuration = 0;
      applyStreamProxy(this.player, song, this.config, {
        bypassProxy: freshBypass,
        requireProxy: freshRequire,
      });
      // 重解析拿到新头就更新；解析失败沿用旧 URL 时保留旧头（同一首直播）。
      if (freshHeaders) this.player.setStreamHeaders?.(freshHeaders);
      this.player.play(url, 0, 0, true);
      state.session = this.player.getPlaybackSessionId();
      if (state.pauseRequested) this.player.pause();
      this.emit("stateChange");
      return true;
    } finally {
      state.inFlight = false;
    }
  }

  private async syncProfileToSong(song: QueuedSong | null): Promise<void> {
    try {
      await this.profileManager.onSongChange(song);
    } catch (err) {
      this.logger.warn({ err }, "Profile update failed after song change");
    }
  }

  /**
   * Resolve a !play/!add/!playnext argument into a single Song, supporting three
   * forms (issue #90):
   *   1) "#N"           — the Nth result of the previous !search
   *   2) id <id> / URL  — an exact song (disambiguates same-name songs)
   *   3) plain text     — search, returning the single most-popular hit (legacy)
   */
  private async resolvePlayQuery(cmd: ParsedCommand): Promise<{ song?: Song; error?: string }> {
    const args = (cmd.args ?? "").trim();
    const p = this.config.commandPrefix;

    // 1) "#N" — pick from the previous !search.
    const sel = parseSelectionIndex(args);
    if (sel !== null) {
      if (this.lastSearchResults.length === 0)
        return { error: `No recent search. Use ${p}search <name> first.` };
      if (sel > this.lastSearchResults.length)
        return { error: `Invalid selection #${sel}. ${p}search returned ${this.lastSearchResults.length} results.` };
      let song = this.lastSearchResults[sel - 1];
      if (song.platform === "bilibili") {
        const detail = await this.getProviderFor("bilibili").getSongDetail(song.id);
        if (detail) song = { ...detail, platform: "bilibili" };
      }
      return { song };
    }

    // 2) id/URL — fetch that exact song.
    const ref = parseSongRef(args);
    if (ref) {
      if (ref.platform) this.assertProviderEnabled(ref.platform);
      const provider = ref.platform ? this.getProviderFor(ref.platform) : this.getProvider(cmd.flags);
      const song = await provider.getSongDetail(ref.id);
      if (!song) return { error: `No song found for ${ref.platform ?? provider.platform} id: ${ref.id}` };
      return { song: { ...song, platform: provider.platform } };
    }

    // 3) Plain search term — single most-popular hit (historical behavior).
    const provider = this.getProvider(cmd.flags);
    const result = await provider.search(args, 1);
    if (result.songs.length === 0) return { error: `No results found for: ${args}` };
    let song = result.songs[0];
    if (provider.platform === "bilibili") {
      const detail = await provider.getSongDetail(song.id);
      if (detail) song = detail;
    }
    return { song: { ...song, platform: provider.platform } };
  }

  private async cmdSearch(cmd: ParsedCommand): Promise<string> {
    const p = this.config.commandPrefix;
    if (!cmd.args) return `Usage: ${p}search <name> [-q|-k|-b|-y]`;
    const provider = this.getProvider(cmd.flags);
    const result = await provider.search(cmd.args, 8);
    if (result.songs.length === 0) return `No results found for: ${cmd.args}`;
    this.lastSearchResults = result.songs.map((s) => ({ ...s, platform: provider.platform }));
    const lines = this.lastSearchResults.map(
      (s, i) => `${i + 1}. ${s.name} - ${s.artist}${s.album ? ` 《${s.album}》` : ""} [id:${s.id}]`,
    );
    return [
      `搜索结果（用 ${p}play #序号 播放，或 ${p}play id <id>）:`,
      ...lines,
    ].join("\n");
  }

  private async cmdPlay(cmd: ParsedCommand, requesterName?: string): Promise<string> {
    if (!cmd.args) return `Usage: ${this.config.commandPrefix}play <song name | #N | id <id> | URL>`;
    const { song, error } = await this.resolvePlayQuery(cmd);
    if (error) return error;
    const song0 = song!;
    let why: string | undefined;
    const ok = await this.playSingleSong(song0, requesterName, (failure, currentTrackContinues) => {
      why = currentTrackContinues
        ? `Could not restart ${song0.name}. The current track is still playing: ${failure.message}`
        : `Cannot play: ${song0.name} — ${failure.message}`;
    });
    if (!ok) return why ?? `Cannot play: ${song0.name}`;
    return `Now playing: ${song0.name} - ${song0.artist}`;
  }

  /** Start the requested song before changing the queue or stopping FM. */
  async playSingleSong(
    song: QueuedSong,
    requesterName?: string,
    onFailure?: (failure: PlayFailure, currentTrackContinues?: boolean) => void,
  ): Promise<boolean> {
    const requested = this.withRequester(song, requesterName);
    const previous = this.queue.current();
    const previousSession = this.isSameSong(previous, requested) ? this.player.getPlaybackSessionId() : undefined;
    const keepQueue = this.config.playKeepsQueue && !this.queue.isEmpty();
    let failure: PlayFailure | undefined;
    const started = await this.resolveAndPlay(requested, reason => { failure = reason; }, () => {
      this.disableFmMode();
      if (keepQueue) {
        const currentIndex = this.queue.getCurrentIndex();
        const index = currentIndex < 0 ? this.queue.size() : currentIndex + 1;
        this.queue.addNext(requested);
        this.queue.playAt(index);
      } else {
        this.queue.clear();
        this.queue.add(requested);
        this.queue.play();
      }
    });
    if (!started) {
      const currentTrackContinues = previousSession !== undefined &&
        this.queue.current() === previous && this.player.getPlaybackSessionId() === previousSession &&
        this.player.getState() === "playing";
      onFailure?.(failure ?? {
        platform: song.platform,
        songId: song.id,
        code: "unknown",
        message: "播放请求已取消",
      }, currentTrackContinues);
      return false;
    }
    if (!keepQueue) this.sweepLocalAudio("replaced");
    return true;
  }

  /**
   * Load a saved song list into this bot's queue (#119). `replace` clears +
   * plays from the first track (exits FM, like a fresh collection load);
   * `append` adds to the end and only starts playing if the bot was idle
   * (never interrupts a playing track). Loaded songs are re-tagged with the
   * loader's name so play-history attribution stays correct.
   */
  async loadSavedQueue(
    songs: StoredSong[],
    mode: "replace" | "append",
    requesterName?: string,
  ): Promise<void> {
    const tagged = songs.map((s) =>
      this.withRequester({ ...(s as QueuedSong) }, requesterName),
    );
    if (mode === "replace") {
      this.player.stop();
      this.queue.clear();
      this.disableFmMode();
      for (const s of tagged) this.queue.add(s);
      this.sweepLocalAudio("queue_replaced");
      const first = this.queue.play();
      this.player.resetFailures();
      if (first) await this.resolveAndPlay(first);
    } else {
      const wasIdle = this.player.getState() === "idle";
      const startAt = this.queue.size();
      for (const s of tagged) this.queue.add(s);
      if (wasIdle && this.queue.size() > startAt) {
        this.queue.playAt(startAt);
        this.player.resetFailures();
        await this.resolveAndPlay(this.queue.current()!);
      }
    }
    this.emit("stateChange");
  }

  private async cmdAdd(cmd: ParsedCommand, requesterName?: string): Promise<string> {
    if (!cmd.args) return `Usage: ${this.config.commandPrefix}add <song name | #N | id <id> | URL>`;
    const { song, error } = await this.resolvePlayQuery(cmd);
    if (error) return error;
    const s = song!;

    const wasIdle = this.player.getState() === "idle";
    this.queue.add(this.withRequester(s, requesterName));

    // If nothing was playing, start this newly-added song immediately.
    // Matches /api/player/:id/add-by-id behavior so both add paths feel
    // the same to the user (add to idle bot → plays now).
    if (wasIdle) {
      this.queue.playAt(this.queue.size() - 1);
      this.player.resetFailures();
      const failure = await startTrackForCommand(this, this.queue.current());
      this.emit("stateChange");
      return failure ?? `Now playing: ${s.name} - ${s.artist}`;
    }

    this.emit("stateChange");
    return `Added to queue: ${s.name} - ${s.artist} (position ${this.queue.size()})`;
  }

  private async cmdPlayNext(cmd: ParsedCommand, requesterName?: string): Promise<string> {
    if (!cmd.args) return `Usage: ${this.config.commandPrefix}playnext <song name | #N | id <id> | URL>`;
    const { song, error } = await this.resolvePlayQuery(cmd);
    if (error) return error;
    const s = song!;

    const wasIdle = this.player.getState() === "idle";
    // Capture the slot addNext WILL insert at, before mutating the queue.
    // addNext pushes when currentIndex<0 (slot = size); otherwise splices
    // at currentIndex+1. Using size-1 after addNext was wrong when the
    // queue had stale currentIndex>=0 while the player was idle (e.g.,
    // after natural track end without queue.clear()).
    const insertedAt =
      this.queue.getCurrentIndex() < 0
        ? this.queue.size()
        : this.queue.getCurrentIndex() + 1;
    this.queue.addNext(this.withRequester(s, requesterName));

    if (wasIdle) {
      this.queue.playAt(insertedAt);
      this.player.resetFailures();
      const failure = await startTrackForCommand(this, this.queue.current());
      this.emit("stateChange");
      return failure ?? `Now playing: ${s.name} - ${s.artist}`;
    }

    this.emit("stateChange");
    return `Up next: ${s.name} - ${s.artist}`;
  }

  private cmdPause(): string {
    const recovery = this.streamRecovery;
    if (recovery && recovery.song === this.queue.current() && this.player.getState() === "idle") {
      recovery.pauseRequested = true;
    }
    this.player.pause();
    if (this.queue.current()?.platform === "spotify") {
      this.spotifyController.pause().catch((err) =>
        this.logger.warn({ err }, "Spotify pause failed"));
    }
    // User-initiated pause — clear auto-pause so occupancy won't auto-resume it.
    this.autoPaused = false;
    // A manual pause during a keep-warm window ends the episode immediately
    // as a COLD pause (the user asked to stop; nothing stays warm). While no
    // window is open this is a no-op — manual pauses never release the stream.
    this._applyKeepWarm("manualPause");
    this.emit("stateChange");
    return "Paused";
  }

  private cmdResume(): string {
    const recovery = this.streamRecovery;
    const retryInterrupted = recovery && recovery.song === this.queue.current() &&
      recovery.session === this.player.getPlaybackSessionId() && !recovery.inFlight &&
      recovery.pauseRequested && this.player.getState() === "idle";
    if (recovery) recovery.pauseRequested = false;
    this.player.resume();
    // A lookup that failed while paused has no stream to resume. Re-enter
    // the bounded end/recovery handler instead of reporting success forever idle.
    if (retryInterrupted) this.player.emit("trackEnd");
    if (this.queue.current()?.platform === "spotify") {
      this.spotifyController.resume().catch((err) =>
        this.logger.warn({ err }, "Spotify resume failed"));
    }
    // User-initiated resume — drop any auto-pause flag.
    this.autoPaused = false;
    // A manual resume ends the window too: if it was open, the stream was
    // still warm, so player.resume() above took the fast path.
    this._applyKeepWarm("end");
    this.emit("stateChange");
    return "Resumed";
  }

  private cmdStop(): string {
    // Read the current song BEFORE queue.clear() so we can tell whether the
    // sidecar needs stopping.
    const isSpotify = this.queue.current()?.platform === "spotify";
    if (isSpotify) {
      this.spotifyController.stop();
    }
    this.currentSourceIsSpotify = false;
    if (isSpotify) this.player.stop();
    else this.player.stopWithFade();
    this.jellyfinReporter?.onStop();
    this.autoPaused = false;
    // Stop ends the episode: the player is being torn down, no window may
    // outlive it (its timer must not cold-pause a stopped player later).
    this._applyKeepWarm("end");
    this.queue.clear();
    this.sweepLocalAudio("stopped");
    this.disableFmMode();
    this.profileManager.onSongChange(null).catch((err) => {
      this.logger.warn({ err }, "Profile restore failed on stop");
    });
    this.emit("stateChange");
    return "Stopped and queue cleared";
  }

  async skipToNext(): Promise<{ ok: boolean; message: string }> {
    if (!this.connected) throw new Error("Bot is not connected to TeamSpeak");
    if (this.isAdvancing) return { ok: false, message: "正在切歌，请稍后" };
    let reason: string | undefined;
    const started = await this.playNext(3, failure => { reason = failure.message; });
    const current = this.queue.current();
    if (started && current) {
      return { ok: true, message: `Now playing: ${current.name} - ${current.artist}` };
    }
    return { ok: false, message: reason ?? (current ? "没有可播放的下一首" : "队列为空") };
  }

  private async cmdPrev(): Promise<string> {
    // Retry-skip up to 4 attempts: history can include failed songs
    // that playNext's auto-advance retry-skipped past, so a single
    // prev would otherwise land on an unplayable song and leave the
    // queue's currentIndex stuck mid-failure.
    for (let i = 0; i < 4; i++) {
      const prev = this.queue.prev();
      if (!prev) return "No previous song";
      const ok = await this.resolveAndPlay(prev);
      if (ok) return `Now playing: ${prev.name} - ${prev.artist}`;
    }
    return "Cannot play any previous songs (all failed to resolve)";
  }

  private cmdVol(cmd: ParsedCommand): string {
    const vol = parseInt(cmd.args, 10);
    if (isNaN(vol) || vol < 0 || vol > 100) return "Usage: !vol <0-100>";
    this.player.setVolume(vol);
    // Persist so the volume survives a restart (#125). Both the chat !vol command
    // and the WebUI/REST volume endpoint funnel through here, so one write covers
    // every entry point. Only volume is written — play mode is saved independently.
    this.persistVolume();
    this.emit("stateChange");
    return `Volume set to ${vol}%`;
  }

  /** Persist the current volume (#125). Best-effort: a DB error must never break
   *  the volume change itself. */
  private persistVolume(): void {
    try {
      this.database.saveVolume(this.id, this.player.getVolume());
    } catch (err) {
      this.logger.warn({ err }, "Failed to persist volume");
    }
  }

  /** Persist the current play mode (#125). Best-effort, mirrors persistVolume.
   *  Called ONLY from the explicit !mode command — NOT from FM/artist mode, whose
   *  Random/Loop switch is a transient side effect that must not overwrite the
   *  user's saved preference. */
  private persistPlayMode(): void {
    try {
      this.database.savePlayMode(this.id, this.queue.getMode());
    } catch (err) {
      this.logger.warn({ err }, "Failed to persist play mode");
    }
  }

  private cmdNow(): string {
    const song = this.queue.current();
    if (!song) return "Nothing is playing";
    return `Now playing: ${song.name} - ${song.artist} [${song.album}] (${song.platform})`;
  }

  private cmdQueue(): string {
    const songs = this.queue.list();
    if (songs.length === 0) return "Queue is empty";
    const currentIdx = this.queue.getCurrentIndex();
    const lines = songs.map((s, i) => {
      const marker = i === currentIdx ? "▶ " : "  ";
      return `${marker}${i + 1}. ${s.name} - ${s.artist}`;
    });
    return `Queue (${songs.length} songs, mode: ${this.queue.getMode()}):\n${lines.join("\n")}`;
  }

  private cmdClear(): string {
    this.spotifyController.stop();
    this.currentSourceIsSpotify = false;
    this.player.stop();
    this.jellyfinReporter?.onStop();
    // The queue and the player are gone — end any keep-warm window with them.
    this._applyKeepWarm("end");
    this.queue.clear();
    this.sweepLocalAudio("queue_cleared");
    this.disableFmMode();
    this.profileManager.onSongChange(null).catch((err) => {
      this.logger.warn({ err }, "Profile restore failed on clear");
    });
    this.emit("stateChange");
    return "Queue cleared";
  }

  private async cmdRemove(cmd: ParsedCommand): Promise<string> {
    const index = parseInt(cmd.args, 10) - 1;
    if (isNaN(index) || index < 0) return "Usage: !remove <number>";
    // Capture BEFORE the splice whether we're removing the currently-playing
    // Spotify track: queue.remove() decrements currentIndex, so getCurrentIndex()
    // is only meaningful pre-remove.
    const removingCurrentSpotify =
      index === this.queue.getCurrentIndex() && this.currentSourceIsSpotify;
    const removed = this.queue.remove(index);
    if (!removed) return "Invalid position";
    // Corner-case R3-2: removing the track the Spotify sidecar is decoding
    // right now leaves it running while queue.current() is no longer that
    // track. Since a spotify track has NO player self-EOF advance path, the
    // controller "trackEnded" handler would return early (current is no longer
    // spotify) and the bot would wedge in silence. Reconcile like cmdStop/skip:
    // tear the sidecar down, then advance to whatever is now current — or stop
    // cleanly if the queue is now empty (playNext's exhausted branch stops the
    // player). Non-current or non-spotify removals are untouched (a URL current
    // track self-heals via its own EOF).
    if (removingCurrentSpotify) {
      this.spotifyController.stop();
      this.currentSourceIsSpotify = false;
      this.player.stop();
      await this.playNext();
    }
    // Sweep after the entry is gone — the file is deleted only if no other
    // queue position (or bot) still references this upload.
    this.sweepLocalAudio("removed_from_queue");
    this.emit("stateChange");
    return `Removed: ${removed.name}`;
  }

  private cmdMode(cmd: ParsedCommand): string {
    const mode = PLAY_MODE_BY_VALUE[cmd.args];
    if (mode === undefined) return "Usage: !mode <seq|loop|random|rloop>";
    this.queue.setMode(mode);
    // Persist so the play mode survives a restart (#125). The chat !mode command
    // and the WebUI/REST mode endpoint both funnel through here.
    this.persistPlayMode();
    this.emit("stateChange");
    return `Play mode set to: ${cmd.args}`;
  }

  private async cmdPlaylist(cmd: ParsedCommand, requesterName?: string): Promise<string> {
    if (!cmd.args) return "Usage: !playlist <playlist name, ID or link>";

    // A playlist link (#160) names its own platform, so it wins over flags.
    // App share short links are followed one hop to the real URL first.
    let ref = parsePlaylistRef(cmd.args);
    if (!ref) {
      const shortLink = findShareShortLink(cmd.args);
      if (shortLink) {
        const target = await resolveShareLink(shortLink);
        ref = target ? parsePlaylistRef(target) : null;
        if (!ref) return "Could not open that share link — paste the full playlist link or its ID instead";
      }
    }
    if (ref) this.assertProviderEnabled(ref.platform);
    const provider = ref ? this.getProviderFor(ref.platform) : this.getProvider(cmd.flags);

    // Determine if input is a direct ID (numeric / Jellyfin GUID) or a name search
    const id = this.extractId(cmd.args);
    const isDirectId = this.looksLikeCollectionId(cmd.args);

    let playlistId: string;

    if (ref) {
      playlistId = ref.id;
    } else if (isDirectId || id !== cmd.args) {
      // Input is a direct ID or URL containing an ID — use existing logic
      playlistId = id;
    } else {
      // Name-based search
      const result = await provider.search(cmd.args);
      let playlists = result.playlists ?? [];

      // Also search user's personal playlists if logged in
      if (provider.getUserPlaylists) {
        try {
          const userPlaylists = await provider.getUserPlaylists();
          const query = cmd.args.toLowerCase();
          const matched = userPlaylists.filter(
            p => p.name.toLowerCase().includes(query)
          );
          // Merge: public results first (API-ranked), then user matches
          playlists = [...playlists, ...matched];
        } catch {
          // User playlists unavailable — continue with public results
        }
      }

      if (playlists.length === 0)
        return `No playlists found for: ${cmd.args}`;
      playlistId = playlists[0].id;
    }

    const songs = await provider.getPlaylistSongs(playlistId);
    if (songs.length === 0) return "Playlist is empty or not found";

    this.player.stop();
    this.queue.clear();
    this.disableFmMode();
    for (const song of songs) {
      this.queue.add(this.withRequester({ ...song, platform: provider.platform }, requesterName));
    }
    const first = this.queue.play();
    const failure = await startTrackForCommand(this, first);
    this.sweepLocalAudio("queue_replaced");
    this.emit("stateChange");
    return failure ?? `Loaded ${songs.length} songs. Now playing: ${first?.name ?? "unknown"}`;
  }

  private async cmdAlbum(cmd: ParsedCommand, requesterName?: string): Promise<string> {
    if (!cmd.args) return "Usage: !album <album name or ID>";
    const provider = this.getProvider(cmd.flags);

    const id = this.extractId(cmd.args);
    const isDirectId = this.looksLikeCollectionId(cmd.args);

    let albumId: string;

    if (isDirectId || id !== cmd.args) {
      // Input is a direct ID (numeric / Jellyfin GUID) or URL containing an ID — use directly
      albumId = id;
    } else {
      // Name-based search
      const result = await provider.search(cmd.args);
      const albums = result.albums ?? [];
      if (albums.length === 0)
        return `No albums found for: ${cmd.args}`;
      albumId = albums[0].id;
    }

    const songs = await provider.getAlbumSongs(albumId);
    if (songs.length === 0) return "Album is empty or not found";

    this.player.stop();
    this.queue.clear();
    this.disableFmMode();
    for (const song of songs) {
      this.queue.add(this.withRequester({ ...song, platform: provider.platform }, requesterName));
    }
    const first = this.queue.play();
    const failure = await startTrackForCommand(this, first);
    this.sweepLocalAudio("queue_replaced");
    this.emit("stateChange");
    return failure ?? `Loaded ${songs.length} songs. Now playing: ${first?.name ?? "unknown"}`;
  }

  private async cmdFm(cmd: ParsedCommand, requesterName?: string): Promise<string> {
    return this.startFm(this.getProvider(cmd.flags), requesterName);
  }

  async startFm(
    provider: MusicProvider = this.neteaseProvider,
    requesterName?: string,
    resolveProvider?: () => MusicProvider,
  ): Promise<string> {
    // Match the !fm chat-command guard: refuse before mutating the queue when
    // offline, so the web /fm route can't wipe the queue + flip into FM mode
    // while nothing can actually play.
    if (!this.connected) {
      return "Bot is not connected to TeamSpeak";
    }
    if (!provider.getPersonalFm) {
      return `Personal FM is not available for ${provider.platform}`;
    }
    const songs = await provider.getPersonalFm();
    if (songs.length === 0) {
      // Radio needs no account: telling a user to log in would send them to a
      // login flow that does not exist for it. What actually empties a radio FM
      // is the directory being unreachable and no stations imported locally.
      return provider.platform === "radio"
        ? "No radio stations available — the directory is unreachable and no stations are imported"
        : "No FM songs available (need to login first)";
    }

    this.player.stop();
    this.queue.clear();
    for (const song of songs) {
      this.queue.add(this.withRequester({ ...song, platform: provider.platform }, requesterName));
    }
    this.queue.setMode(PlayMode.Random);
    this.isFmMode = true;
    this.fmProvider = provider;
    this.resolveFmProvider = resolveProvider;
    this.fmRequesterName = requesterName?.trim() || undefined;
    this.player.resetFailures();

    const first = this.queue.play();
    const failure = await startTrackForCommand(this, first);
    this.sweepLocalAudio("queue_replaced");
    this.emit("stateChange");
    const label = provider.platform === "qq" ? "QQ Radar FM" : "Personal FM";
    return failure ?? `${label} started: ${first?.name ?? "unknown"} - ${first?.artist ?? ""}`;
  }

  private async cmdArtist(cmd: ParsedCommand, requesterName?: string): Promise<string> {
    if (!cmd.args) return "Usage: !artist <artist name>";
    const provider = this.getProvider(cmd.flags);
    const result = await provider.search(cmd.args, 50);
    if (result.songs.length === 0)
      return `No results found for artist: ${cmd.args}`;

    const query = cmd.args.toLowerCase();
    let filtered = result.songs.filter(
      s => s.artist.toLowerCase().includes(query)
    );

    // Fallback to unfiltered results if filtering drops everything
    if (filtered.length === 0) {
      filtered = result.songs.slice(0, 20);
    }

    this.player.stop();
    this.queue.clear();
    this.disableFmMode();
    for (const song of filtered) {
      this.queue.add(this.withRequester({ ...song, platform: provider.platform }, requesterName));
    }
    this.queue.setMode(PlayMode.Loop);
    this.player.resetFailures();

    const first = this.queue.play();
    const failure = await startTrackForCommand(this, first);
    this.sweepLocalAudio("queue_replaced");
    this.emit("stateChange");
    return failure ?? `Artist mode: ${cmd.args} — ${filtered.length} songs loaded. Now playing: ${first?.name ?? "unknown"}`;
  }

  private async refillFm(): Promise<void> {
    if (!this.isFmMode || !this.fmProvider) return;
    const resolveProvider = this.resolveFmProvider;
    try {
      const current = this.fmProvider;
      const resolved = resolveProvider?.() ?? current;
      // Keep a provider's FM cursor while its login remains unchanged.
      const provider = resolved !== current && resolved.getCookie() !== current.getCookie() ? resolved : current;
      this.fmProvider = provider;
      if (!provider.getPersonalFm) return;
      const songs = await provider.getPersonalFm();
      if (!this.isFmMode || this.fmProvider !== provider || this.resolveFmProvider !== resolveProvider || songs.length === 0) return;
      for (const song of songs) {
        this.queue.add(this.withRequester({ ...song, platform: provider.platform }, this.fmRequesterName));
      }
      this.logger.debug({ count: songs.length, platform: provider.platform }, "FM queue refilled");
    } catch (err) {
      this.logger.error({ err: musicRequestError(err) }, "Failed to refill FM queue");
    }
  }

  private async cmdVote(msg?: TS3TextMessage): Promise<string> {
    if (!msg) return "Vote can only be used in TeamSpeak";
    this.voteSkipUsers.add(msg.invokerUid);
    const clients = await this.tsClient.getClientsInChannel();
    const totalUsers = clients.length - 1; // exclude the bot itself
    // At least 1 vote is always required — otherwise a single voter in an
    // otherwise empty channel (or a transient clients.length=1 race) could
    // unanimously "win" with needed=0.
    const needed = Math.max(1, Math.ceil(totalUsers / 2));
    const votes = this.voteSkipUsers.size;

    if (votes >= needed) {
      this.voteSkipUsers.clear();
      this.playNext().catch((err) => {
        this.logger.error({ err }, "playNext failed after vote skip");
      });
      return `Vote passed (${votes}/${needed}). Skipping to next song.`;
    }
    return `Vote to skip: ${votes}/${needed} (need ${needed - votes} more)`;
  }

  private async cmdLyrics(): Promise<string> {
    const song = this.queue.current();
    if (!song) return "Nothing is playing";
    const provider = this.getProviderFor(song.platform);
    const lyrics = await provider.getLyrics(song.id);
    if (lyrics.length === 0) return "No lyrics available";
    // Include the FULL lyrics (the send path chunks them under the message
    // cap). Cap only to avoid pathological spam — far above any normal song.
    const MAX_LYRIC_LINES = 200;
    const lines = lyrics.slice(0, MAX_LYRIC_LINES).map((l) => l.text);
    return `Lyrics for ${song.name}:\n${lines.join("\n")}`;
  }

  private async cmdMove(cmd: ParsedCommand): Promise<string> {
    if (!cmd.args) return "Usage: !move <channel name or ID>";
    await this.tsClient.joinChannel(cmd.args);
    return `Moved to channel: ${cmd.args}`;
  }

  private async cmdFollow(msg?: TS3TextMessage): Promise<string> {
    if (!msg) return "Follow can only be used in TeamSpeak";
    return "Following you to your channel";
  }

  // ─── Saved queues (chat side, #119) ──────────────────────────────────────
  // TeamSpeak users have no WebUI account, so chat save/load always uses the
  // reserved SHARED_QUEUE_OWNER bucket. All three commands are inert (reply
  // "此功能未启用") unless the admin enabled savedQueuesEnabled.

  private savedQueuesGuard(): string | null {
    return this.config.savedQueuesEnabled ? null : "此功能未启用";
  }

  private cmdSaveQueue(cmd: ParsedCommand): string {
    const off = this.savedQueuesGuard();
    if (off) return off;
    const name = cmd.args.trim();
    if (!name) return `Usage: ${this.config.commandPrefix}save <名称>`;
    const songs = this.queue.list();
    if (songs.length === 0) return "队列为空，无法保存";
    try {
      const saved = this.database.saveQueue(SHARED_QUEUE_OWNER, name, songs);
      return `已保存队列「${name}」（${saved.songCount} 首）`;
    } catch (err) {
      return `保存失败：${(err as Error).message}`;
    }
  }

  private async cmdLoadQueue(cmd: ParsedCommand): Promise<string> {
    const off = this.savedQueuesGuard();
    if (off) return off;
    const name = cmd.args.trim();
    if (!name) return `Usage: ${this.config.commandPrefix}load [-a] <名称>`;
    const meta = this.database
      .listSavedQueues(SHARED_QUEUE_OWNER, false)
      .find((q) => q.name === name);
    const full = meta ? this.database.getSavedQueue(meta.id) : null;
    if (!full) return `找不到已保存队列「${name}」`;
    const mode = cmd.flags.has("a") ? "append" : "replace";
    await this.loadSavedQueue(full.songs, mode);
    return mode === "append"
      ? `已追加「${name}」（${full.songs.length} 首）到队列`
      : `已加载「${name}」（${full.songs.length} 首）`;
  }

  private cmdListQueues(): string {
    const off = this.savedQueuesGuard();
    if (off) return off;
    const list = this.database.listSavedQueues(SHARED_QUEUE_OWNER, false);
    if (list.length === 0) return "还没有已保存的队列";
    return ["已保存队列：", ...list.map((q) => `• ${q.name}（${q.songCount} 首）`)].join("\n");
  }

  // ─── Live-queue persistence (Feature 2, #119) ────────────────────────────

  /** Synchronous snapshot writer. Persists the live queue (or clears the row
   *  when empty). Best-effort — a DB failure logs and never interrupts play. */
  private persistQueueSnapshot(): void {
    if (!this.config.savedQueuesEnabled) return;
    try {
      const snap = this.queue.snapshot();
      if (snap.songs.length === 0) {
        this.database.clearQueueState(this.id);
        return;
      }
      this.database.saveQueueState({
        botId: this.id,
        songs: snap.songs,
        currentIndex: snap.currentIndex,
        mode: snap.mode,
        isFmMode: this.isFmMode,
        fmPlatform: this.isFmMode && this.fmProvider ? this.fmProvider.platform : "",
      });
    } catch (err) {
      this.logger.warn({ err }, "queue snapshot persist failed");
    }
  }

  /** Debounce the snapshot writer (~1s) off the stateChange firehose. */
  private scheduleQueueSnapshot(): void {
    if (!this.config.savedQueuesEnabled) return;
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => this.persistQueueSnapshot(), 1000);
    // Don't keep the event loop alive just for a pending snapshot.
    this.snapshotTimer.unref?.();
  }

  /** Restore + resume the live queue after (re)connect. Best-effort: resumes
   *  the current track from its START (URLs are re-resolved; no persisted
   *  elapsed). Spotify resume depends on the sidecar being available. */
  private async restoreQueueFromSnapshot(): Promise<void> {
    if (!this.config.savedQueuesEnabled) return;
    let st;
    try {
      st = this.database.getQueueState(this.id);
    } catch (err) {
      this.logger.warn({ err }, "queue snapshot restore failed to read state");
      return;
    }
    if (!st || st.songs.length === 0) return;
    this.queue.restore({
      songs: st.songs,
      currentIndex: st.currentIndex,
      mode: st.mode as PlayMode,
    });
    if (st.isFmMode && st.fmPlatform) {
      this.isFmMode = true;
      this.fmProvider = this.getProviderFor(st.fmPlatform as Platform);
      this.resolveFmProvider = undefined;
    }
    const current = this.queue.current();
    if (current) {
      this.player.resetFailures();
      await this.resolveAndPlay(current);
    }
    this.logger.info(
      { count: st.songs.length, index: st.currentIndex },
      "Restored live queue from snapshot",
    );
  }

  private cmdHelp(): string {
    const p = this.config.commandPrefix;
    const def = defaultPlatform(this.config);
    // Only advertise source flags whose provider is actually enabled.
    const flagHelp = BotInstance.FLAG_PLATFORMS.filter(([, platform]) =>
      isProviderEnabled(this.config, platform),
    )
      .map(([flag, platform]) => `-${flag}=${platform}`)
      .join(" ");
    return [
      "TSMusicBot Commands:",
      `${p}play <song>  — Search and play (default source: ${def})`,
      ...(flagHelp ? [`  Source flags: ${flagHelp}`] : []),
      `${p}search <name> — List top matches to pick a specific (same-name) song`,
      `${p}play #N       — Play the Nth result of the last ${p}search`,
      `${p}play id <id> — Play an exact song by id / URL`,
      `${p}add <song>   — Add to queue (also accepts #N / id <id> / URL)`,
      `${p}playnext <song> — Insert as next song (alias: ${p}pn)`,
      `${p}pause/resume — Pause/resume`,
      `${p}next/prev    — Next/previous`,
      `${p}stop         — Stop and clear queue`,
      `${p}vol <0-100>  — Set volume`,
      `${p}queue        — Show queue`,
      `${p}remove <pos> — Remove song at position (see ${p}queue)`,
      `${p}mode <seq|loop|random|rloop> — Play mode`,
      `${p}playlist <name or id> — Load playlist by name or ID`,
      `${p}album <name or id> — Load album`,
      `${p}fm           — Personal FM (default source: ${def}; source flags work too)`,
      `${p}artist <name> — Play songs by artist (loop)`,
      ...(this.config.savedQueuesEnabled
        ? [
            `${p}save <名称>  — Save current queue`,
            `${p}load [-a] <名称> — Load a saved queue (-a appends)`,
            `${p}queues       — List saved queues`,
          ]
        : []),
      `${p}vote         — Vote to skip`,
      `${p}lyrics       — Show lyrics`,
      `${p}now          — Current song info`,
      `${p}help         — This help message`,
    ].join("\n");
  }

  /**
   * Advance the queue and play the next song. If the resolved URL fails
   * (e.g., copyright/region restrictions for QQ), skips up to `maxRetries`
   * more songs looking for a playable one. Public so REST endpoints that
   * seed the queue can fall back to this retry-skip behavior.
   *
   * Returns true if a song actually started playing, false otherwise.
   */
  async playNext(maxRetries = 3, onFailure?: (failure: PlayFailure) => void): Promise<boolean> {
    if (this.isAdvancing || !this.connected) return false;
    // Advancing the queue (user skip, or an end-of-track continuation) ends
    // the keep-warm episode even when no candidate resolves: the paused stream
    // this window was protecting is about to be stopped or replaced. (Auto-
    // advance can never reach here while a window is open — end-of-stream
    // detection is gated on state "playing", and a window implies "paused".)
    this._applyKeepWarm("end");
    this.isAdvancing = true;
    let started = false;
    const blockedProviders = new Set<string>();
    const captureFailure = (failure: PlayFailure) => {
      if (blocksProviderForAdvance(failure.code)) blockedProviders.add(failure.platform);
      onFailure?.(failure);
    };
    const nextCandidate = (): QueuedSong | null => {
      if (blockedProviders.size === 0) return this.queue.next();
      const sequential = this.queue.getMode() === PlayMode.Sequential;
      const currentIndex = this.queue.getCurrentIndex();
      if (!this.queue.list().some((track, index) =>
        (!sequential || index > currentIndex) && !blockedProviders.has(track.platform),
      )) return null;
      // Do not spend URL attempts on a blocked source. Allow for crossing a
      // shuffle boundary, but always terminate in looping modes.
      for (let i = 0; i < this.queue.size() * 2; i++) {
        const candidate = this.queue.next();
        if (!candidate || !blockedProviders.has(candidate.platform)) return candidate;
      }
      return null;
    };
    // 【本地新增】死台跳过（自动推进路径，对应 kook 取歌时的死台过滤）：避开
    // 已标记死台（目录电台 / 本地电台 / B站直播 / YouTube 直播都算）；队列全
    // 死时照播——「绝不 fail to play」兜底。明确点台播放（cmdPlay / web play
    // 路径）不走这里，死台仍可被明确点开（点开且稳定播放会触发复活）。
    // 返回的候选必须与队列指针一致（resolveAndPlay / unchanged 守卫读
    // queue.current()）：正常路径下返回值就是队列最后一次抽取；全死兜底时若
    // 指针被 blocked-platform 抽取带走，用 playAt 修回将播的死台。
    const health = this.stationHealth;
    const isDeadTrack = (t: QueuedSong | null): boolean =>
      !!health && !!t && isLiveTrackForHealth(t) && health.isDead(t.id);
    const takeCandidate = (): QueuedSong | null => {
      const first = nextCandidate();
      if (!first || !isDeadTrack(first)) return first;
      this.logger.info(
        { songId: first.id, name: first.name },
        "队列推进跳过死台（已标记，自动避开）",
      );
      let lastDead: QueuedSong = first;
      for (let i = 0; i < this.queue.size() * 2; i++) {
        const alt = nextCandidate();
        if (!alt) break;
        if (!isDeadTrack(alt)) return alt;
        this.logger.info({ songId: alt.id, name: alt.name }, "队列推进跳过死台（已标记，自动避开）");
        lastDead = alt;
      }
      this.logger.info(
        { songId: lastDead.id, name: lastDead.name },
        "队列全为死台，照播（死台兜底：绝不 fail to play）",
      );
      const idx = this.queue.list().indexOf(lastDead);
      if (idx >= 0 && this.queue.getCurrentIndex() !== idx) this.queue.playAt(idx);
      return lastDead;
    };
    const generation = this.lifecycleGeneration;
    const unchanged = (song: QueuedSong, request: symbol | undefined) =>
      this.connected && this.lifecycleGeneration === generation &&
      this.queue.current() === song && this.playbackRequest === request;
    try {
      if (this.player.getState() !== "idle") this.player.stop(true);
      this.voteSkipUsers.clear();
      const next = takeCandidate();
      if (next) {
        const playback = this.resolveAndPlay(next, captureFailure);
        const request = this.playbackRequest;
        started = await playback;
        if (!started && !unchanged(next, request)) return false;
        if (!started) {
          for (let i = 0; i < maxRetries && this.connected; i++) {
            const retry = takeCandidate();
            if (!retry) break;
            const retryPlayback = this.resolveAndPlay(retry, captureFailure);
            const retryRequest = this.playbackRequest;
            if (await retryPlayback) {
              started = true;
              break;
            }
            if (!unchanged(retry, retryRequest)) return false;
          }
        }
        if (!started) {
          this.player.stop();
          this.profileManager.onSongChange(null).catch(() => {});
        } else if (this.isFmMode && this.queue.unplayedCount() <= 3) {
          // Proactive refill: when queue is running low, fetch more FM songs
          this.refillFm().catch(err => this.logger.error({ err }, "Proactive FM refill failed"));
        }
      } else {
        // Queue exhausted — in FM Random mode, refill and continue
        if (this.isFmMode) {
          await this.refillFm();
          const refillNext = takeCandidate();
          if (refillNext) {
            const refillPlayback = this.resolveAndPlay(refillNext, captureFailure);
            const refillRequest = this.playbackRequest;
            started = await refillPlayback;
            if (!started && !unchanged(refillNext, refillRequest)) return false;
          }
          if (!started) {
            this.player.stop();
            this.profileManager.onSongChange(null).catch(() => {});
          }
        } else {
          // Queue exhausted on a non-FM source (skip-past-end or natural
          // last-track end via trackEnded→playNext). If the ending track was
          // served by the Spotify sidecar, tear it down like cmdStop —
          // otherwise the go-librespot Connect device stays active with the
          // track loaded (decoding into a detached/backpressured stream) and
          // currentSourceIsSpotify stays stale (corner-case R3-6).
          if (this.currentSourceIsSpotify) {
            this.spotifyController.stop();
            this.currentSourceIsSpotify = false;
          }
          this.player.stop();
          this.profileManager.onSongChange(null).catch(() => {});
        }
      }
      this.emit("stateChange");
      return started;
    } finally {
      // Reference-aware sweep: a finished local song that still sits in the
      // queue (sequential history, loop/repeat, or queued on another bot) is
      // preserved; only uploads no longer referenced anywhere are deleted.
      this.sweepLocalAudio("playback_finished");
      this.isAdvancing = false;
    }
  }

  private extractId(input: string): string {
    const match = input.match(/[?&]id=(\d+)/);
    if (match) return match[1];
    const pathMatch = input.match(/\/(\d+)/);
    if (pathMatch) return pathMatch[1];
    return input;
  }

  /** Direct collection ids: numeric (NetEase/QQ) or Jellyfin GUID ItemIds
   *  (32 hex chars, optionally dashed) — never treat those as name searches. */
  private looksLikeCollectionId(raw: string): boolean {
    const t = raw.trim();
    return (
      /^\d+$/.test(t) ||
      /^[0-9a-fA-F]{32}$/.test(t) ||
      /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/.test(t)
    );
  }

  /** Serialize queue-mutation + play sequences so concurrent requests can't
   *  interleave (audible track must match queue.currentIndex). */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.playGate.then(fn, fn);
    this.playGate = next.catch(() => {});
    return next;
  }

  getStatus(): BotStatus {
    const playerState = this.player.getState();
    const recovery = this.streamRecovery;
    const recoveryPaused = playerState === "idle" && recovery?.pauseRequested &&
      recovery.song === this.queue.current() && recovery.generation === this.lifecycleGeneration &&
      recovery.session === this.player.getPlaybackSessionId();
    return {
      id: this.id,
      name: this.name,
      connected: this.connected,
      playing: playerState === "playing",
      paused: playerState === "paused" || !!recoveryPaused,
      currentSong: this.queue.current(),
      queueSize: this.queue.size(),
      volume: this.player.getVolume(),
      playMode: this.queue.getMode(),
      elapsed: this.player.getElapsed(),
      effectiveDuration: this.effectiveDuration,
      isLive: this.queue.current()?.live === true || this.queue.current()?.platform === "radio",
    };
  }

  getQueue(): QueuedSong[] {
    return this.queue.list();
  }

  getPlayer(): AudioPlayer {
    return this.player;
  }

  /** The per-bot Spotify sidecar controller. Exposed like getPlayer()/
   *  getQueueManager() so the shared, process-wide OAuth threaded in at
   *  construction (C3.1) is observable to callers/tests via getOAuth(). */
  getSpotifyController(): SpotifyController {
    return this.spotifyController;
  }

  /**
   * Route a seek to the Spotify sidecar for a spotify track (its PCM stream is
   * external — AudioPlayer.seek would respawn ffmpeg on the `spotify:` sentinel
   * and collide with the running stream), otherwise to the URL player.
   */
  seek(seconds: number): void {
    if (this.queue.current()?.platform === "spotify") {
      // The web route + AudioPlayer.seek are seconds-based, but
      // SpotifyController.seek expects milliseconds — convert here.
      this.spotifyController.seek(seconds * 1000).catch((err) =>
        this.logger.warn({ err }, "Spotify seek failed"));
      return;
    }
    this.player.seek(seconds);
  }

  getQueueManager(): PlayQueue {
    return this.queue;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getProfileManager(): BotProfileManager {
    return this.profileManager;
  }

  getIdentityExport(): string | undefined {
    return this.tsClient.getIdentityExport();
  }
}
