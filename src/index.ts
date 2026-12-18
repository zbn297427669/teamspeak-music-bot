import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, saveConfig, migrateLegacyConfig, isProviderEnabled } from "./data/config.js";
import { createDatabase } from "./data/database.js";
import { createLogger } from "./logger.js";
import { createApiServerManager } from "./music/api-server.js";
import { NeteaseProvider } from "./music/netease.js";
import { QQMusicProvider } from "./music/qq.js";
import { createQqLoginClient } from "./music/qq-login.js";
import { createQqSessionStore, QQManagedSession } from "./music/qq-session.js";
import { BiliBiliProvider } from "./music/bilibili.js";
import { LocalMusicProvider } from "./music/local.js";
import { KugouProvider } from "./music/kugou.js";
import { JellyfinProvider } from "./music/jellyfin.js";
import { RadioProvider } from "./music/radio.js";
import { LocalRadioStore } from "./music/radio-local.js";
import { StationHealthStore } from "./data/station-health.js";
import { BiliLiveResolver } from "./music/bilibili-live.js";
import { BiliStationNameSync, biliNameRefreshIntervalMs } from "./music/bili-name-sync.js";
import { YouTubeLiveResolver, configureYouTubeSource } from "./music/youtube.js";
import { SpotifyProvider } from "./music/spotify/provider.js";
import { SpotifyOAuth, createFileOAuthTokenStore } from "./music/spotify/spotify-oauth.js";
import { createCookieStore } from "./music/auth.js";
import { createAvatarStore } from "./data/avatars.js";
import { createPermissionStore } from "./data/permissions.js";
import { BotManager } from "./bot/manager.js";
import { createWebServer } from "./web/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
// config.json lives under the persisted data dir (the Docker volume) alongside the
// DB/cookies/logs, so it survives container restarts and manual edits take effect
// (#86). LEGACY_CONFIG_PATH is the old root-level location we migrate from once.
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const LEGACY_CONFIG_PATH = path.join(ROOT_DIR, "config.json");
const DB_PATH = path.join(DATA_DIR, "tsmusicbot.db");
const LOG_DIR = path.join(DATA_DIR, "logs");
const COOKIE_DIR = path.join(DATA_DIR, "cookies");
const AVATAR_DIR = path.join(DATA_DIR, "avatars");
const LOCAL_AUDIO_DIR = path.join(DATA_DIR, "local-audio");
const LOCAL_RADIO_PATH = path.join(DATA_DIR, "local-radio.json");
// 【本地新增】死台健康层持久化文件（失败计数 / 死台标记），与 local-radio.json
// 同目录同风格：原子写、可手读、重启不丢。
const STATION_HEALTH_PATH = path.join(DATA_DIR, "station-health.json");
const SPOTIFY_DATA_DIR = path.join(DATA_DIR, "spotify");
const STATIC_DIR = path.join(ROOT_DIR, "web", "dist");

async function main() {
  // Migrate a pre-#86 root-level config.json into the data dir so existing
  // installs keep their settings; no-op if already migrated or none exists.
  migrateLegacyConfig(LEGACY_CONFIG_PATH, CONFIG_PATH);
  const config = loadConfig(CONFIG_PATH);
  saveConfig(CONFIG_PATH, config);

  const logger = createLogger(LOG_DIR);

  // Prevent unhandled errors from crashing the process
  process.on("uncaughtException", (err) => {
    logger.error({ err }, "Uncaught exception");
  });
  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "Unhandled promise rejection");
  });
  const db = createDatabase(DB_PATH);

  const apiServer = createApiServerManager(
    {
      neteasePort: config.neteaseApiPort,
      qqMusicPort: config.qqMusicApiPort,
      // Provider gating: a sidecar only starts (and binds 3001/3200) when its
      // source is listed in enabledProviders — both are on in the default config.
      neteaseEnabled: isProviderEnabled(config, "netease"),
      qqEnabled: isProviderEnabled(config, "qq"),
    },
    logger
  );
  await apiServer.start();

  const neteaseProvider = new NeteaseProvider(apiServer.getNeteaseBaseUrl(), logger);
  const bilibiliProvider = new BiliBiliProvider();
  const localProvider = new LocalMusicProvider(LOCAL_AUDIO_DIR);
  const kugouProvider = new KugouProvider();
  const spotifyProvider = new SpotifyProvider();
  // Safety gate (spec §7): the source is inert unless EXPLICITLY enabled.
  // Only feed credentials when enabled — otherwise the provider has no creds,
  // hasCreds() is false, search returns empty, and getAuthStatus() is loggedIn:false,
  // so setting a Client ID/Secret alone (enabled:false) never activates Spotify.
  if (config.spotify.enabled && config.spotify.clientId) {
    spotifyProvider.setCreds(config.spotify.clientId, config.spotify.clientSecret);
  }

  const qqStore = createQqSessionStore(path.join(COOKIE_DIR, "qq-session.json"), path.join(COOKIE_DIR, "qq.json"));
  const cookieStore = createCookieStore(COOKIE_DIR, qqStore);
  const avatarStore = createAvatarStore(AVATAR_DIR);
  const neteaseCookie = cookieStore.load("netease");
  if (neteaseCookie) neteaseProvider.setCookie(neteaseCookie);
  const qqSession = (process.env.QQ_MUSIC_MANAGED_SESSION ?? "1") === "1" && isProviderEnabled(config, "qq")
    ? new QQManagedSession(createQqLoginClient(), qqStore, logger)
    : undefined;
  const qqProvider = new QQMusicProvider(apiServer.getQQMusicBaseUrl(), qqSession, apiServer.assertQqMusicApiPort);
  if (!qqSession) {
    try {
      const cookie = cookieStore.load("qq");
      if (cookie) qqProvider.setCookie(cookie);
    } catch {
      logger.warn("Could not read QQ session");
    }
  }
  const bilibiliCookie = cookieStore.load("bilibili");
  if (bilibiliCookie) bilibiliProvider.setCookie(bilibiliCookie);
  const kugouCookie = cookieStore.load("kugou");
  if (kugouCookie) kugouProvider.setCookie(kugouCookie);

  // Jellyfin: admin-configured connection (no QR). The persisted blob carries
  // AccessToken + User.Id + DeviceId and lives alongside the other platform
  // cookies; a Jellyfin server that is unreachable at boot must not block
  // startup — the provider authenticates lazily on first use.
  const jellyfinProvider = new JellyfinProvider(logger);
  jellyfinProvider.configure(config.jellyfin);
  const jellyfinAuth = cookieStore.load("jellyfin");
  if (jellyfinAuth) jellyfinProvider.setCookie(jellyfinAuth);
  jellyfinProvider.setPersist((serialized) => cookieStore.save("jellyfin", serialized));

  // Internet radio: the directory is anonymous, so there is nothing to
  // configure. Creating it unconditionally is harmless — the provider is inert
  // until "radio" is listed in enabledProviders. Operator-imported stations
  // (M3U/URL) come from a JSON file next to config.json so they survive
  // restarts and container rebuilds with the rest of the persisted data.
  const radioLocalStore = new LocalRadioStore(LOCAL_RADIO_PATH, logger);
  // 【本地新增】死台自动标记：电台（目录 / 本地导入 / B站直播 / YouTube 直播）
  // 解析失败、秒断累计到阈值即标记死台，队列推进自动跳过；健康播放重置计数，
  // 24h 冷却到期或手动解除后复活。所有方法不抛异常，文件故障降级为「无标记」。
  const stationHealth = new StationHealthStore(STATION_HEALTH_PATH, logger);
  // 【本地新增】B站直播间解析器：主通道纯音频 API + yt-dlp 兜底，强制直连
  // （国内源）。buvid3 持久化在数据目录（.gitignore 已排除 /data/），绝不写
  // 真实账号信息。给 RadioProvider 解析流地址，并作为台名节流的拉取器。
  const biliLiveResolver = new BiliLiveResolver({
    logger,
    buvid3Path: path.join(DATA_DIR, "bilibili-buvid3.txt"),
  });
  // 【本地新增】B站直播台名节流（owner 决策）：导入时存名 + 起播 24h 低频刷新，
  // 不再每次起播实时拉「标题 · UP名」。名称与拉取时间戳持久化在 local-radio.json
  // 的台记录上（biliNameFetchedAt）；刷新间隔环境变量 BILI_NAME_REFRESH_INTERVAL_S
  // （秒）可调，默认 86400。同一个实例既给导入接口（存名），也透传给每个
  // BotInstance（起播节流刷新）。
  const biliNameSync = new BiliStationNameSync({
    logger,
    fetcher: biliLiveResolver,
    store: radioLocalStore,
    intervalMs: biliNameRefreshIntervalMs(),
  });
  // 【本地新增】YouTube 源配置注入：yt-dlp 子进程专用代理（config.youtubeProxy）
  // 与 cookie 文件路径（config.youtubeCookies，只存路径、绝不打印内容）。只作用
  // 于 YouTube 这一路的 yt-dlp 子进程；国内平台（网易云/QQ/酷狗/B站）路径不变
  // ——systemd unit 故意不设全局 HTTP_PROXY，正是为了不让境外出口污染国内音源。
  configureYouTubeSource({
    proxy: config.youtubeProxy,
    cookiesPath: config.youtubeCookies,
  });
  // 【本地新增】YouTube 直播解析器：yt-dlp 单通道，必须走代理（境内直连不可达）。
  // 解析子进程代理优先级：config.youtubeProxy（YouTube 专用）> config.radioProxy
  // （电台复用，youtubeProxy 未配置时保持旧行为可用）。拉流侧解析结果带
  // requireProxy，applyStreamProxy 按同一优先级挂 ffmpeg 子进程代理，两路一致。
  const ytLiveResolver = new YouTubeLiveResolver({
    logger,
    proxy: config.youtubeProxy || config.radioProxy,
  });
  // 【本地】radioProxy 只作用电台这一路（目录、探测、ICY、ffmpeg 拉流），
  // 空串就是直连；国内音源不受影响。B站直播解析器自带强制直连，不受此代理影响。
  const radioProvider = new RadioProvider({
    logger,
    localStations: radioLocalStore,
    proxy: config.radioProxy,
    liveResolvers: [biliLiveResolver, ytLiveResolver],
  });

  // Restore the persisted per-provider audio quality (#125) onto the shared,
  // process-wide providers so a restart keeps the user's choice. setQuality()
  // normalizes/ignores unknown values, so a stale entry can never break playback.
  neteaseProvider.setQuality(config.audioQuality.netease);
  qqProvider.setQuality(config.audioQuality.qq);
  bilibiliProvider.setQuality(config.audioQuality.bilibili);
  kugouProvider.setQuality(config.audioQuality.kugou);
  jellyfinProvider.setQuality(config.audioQuality.jellyfin);

  const permissions = createPermissionStore(db.db);

  // Single process-wide Spotify authorization (one Premium account for Stage 3).
  // Threaded into BOTH the web OAuth router and every bot's SpotifyController so
  // a web login immediately authorizes playback (C3.1). Own-app clientId => the
  // redirect points at this bot's web callback; empty clientId leaves OAuth
  // disabled (isAuthorized() stays false and the Rust backend never starts).
  const spotifyOAuthClientId = config.spotify.clientId.trim();
  const spotifyOAuth = new SpotifyOAuth({
    clientId: spotifyOAuthClientId || undefined,
    redirectUri: spotifyOAuthClientId
      ? `http://127.0.0.1:${config.webPort}/api/spotify/callback`
      : undefined,
    store: createFileOAuthTokenStore(
      path.join(SPOTIFY_DATA_DIR, "oauth", "oauth-tokens.json"),
    ),
  });

  const botManager = new BotManager(
    neteaseProvider,
    qqProvider,
    bilibiliProvider,
    db,
    config,
    logger,
    avatarStore,
    permissions,
    CONFIG_PATH,
    localProvider,
    kugouProvider,
    spotifyProvider,
    SPOTIFY_DATA_DIR,
    spotifyOAuth,
    jellyfinProvider,
    radioProvider,
    biliNameSync,
    stationHealth
  );
  await botManager.loadSavedBots();

  const webServer = createWebServer({
    port: config.webPort,
    host: config.webHost,
    botManager,
    neteaseProvider,
    qqProvider,
    bilibiliProvider,
    localProvider,
    kugouProvider,
    spotifyProvider,
    jellyfinProvider,
    radioProvider,
    radioLocalStore,
    biliNameSync,
    stationHealth,
    database: db,
    avatarStore,
    config,
    configPath: CONFIG_PATH,
    logger,
    cookieStore,
    staticDir: STATIC_DIR,
    spotifyOAuth,
  });
  await webServer.start();

  logger.info(
    { webPort: config.webPort, webHost: config.webHost },
    "TSMusicBot started",
  );
  const publicUrl = (config.publicUrl ?? "").trim().replace(/\/+$/, "");
  // Print an address that matches the real bind. A wildcard bind ("0.0.0.0" /
  // "::") or loopback has no better user-facing name than localhost; bind to a
  // specific interface address and that address is used instead.
  let urlHost = "localhost";
  if (
    config.webHost !== "127.0.0.1" &&
    config.webHost !== "0.0.0.0" &&
    config.webHost !== "::"
  ) {
    urlHost = config.webHost.includes(":") ? `[${config.webHost}]` : config.webHost;
  }
  const bindNote = publicUrl ? "" : ` (bound to ${config.webHost})`;
  logger.info(`WebUI: ${publicUrl || `http://${urlHost}:${config.webPort}`}${bindNote}`);

  const shutdown = () => {
    logger.info("Shutting down...");
    qqSession?.stop();
    botManager.shutdown();
    webServer.stop();
    apiServer.stop();
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
