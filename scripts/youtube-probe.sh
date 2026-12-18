#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# 【本地新增】YouTube 音源探测脚本：依次验证三步，打印卡在哪一步。
#
#   1. yt-dlp 可用（--version）
#   2. 搜索（ytsearch 前缀，经代理）
#   3. 取流地址（watch 页 --get-url，经代理；最容易被 YouTube 风控
#      "Sign in to confirm you are not a bot" 卡住的一步）
#   4. 流前 100KB 拉取（curl 经代理，验证 googlevideo 出口真的能出货）
#
# 配置来源（优先级：环境变量 > data/config.json）：
#   YT_PROXY    yt-dlp/curl 出站代理，如 http://127.0.0.1:7897（config: youtubeProxy）
#   YT_COOKIES  Netscape 格式 cookie 文件路径（config: youtubeCookies）。
#               只判断存在并传给 --cookies，绝不打印内容。
#   YT_DLP      yt-dlp 二进制（默认：项目 bin/yt-dlp → ~/.local/bin/yt-dlp → PATH）
#
# 用法：
#   scripts/youtube-probe.sh            # 用默认探测视频
#   scripts/youtube-probe.sh <videoIdOrUrl>
#
# 退出码：0 = 三步全过；非 0 = 卡住的步号（1/2/3/4）。
# ---------------------------------------------------------------------------
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_JSON="$ROOT_DIR/data/config.json"

fail() { echo "❌ $1"; exit "${2:-1}"; }
step() { echo; echo "── 步骤 $1：$2"; }

# --- 解析 config.json 里的 youtubeProxy / youtubeCookies（node 可用时） -----
if [ -f "$CONFIG_JSON" ] && command -v node >/dev/null 2>&1; then
  cfg_proxy="$(node -e '
    try {
      const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      process.stdout.write(String(c.youtubeProxy ?? ""));
    } catch { process.stdout.write(""); }
  ' "$CONFIG_JSON" 2>/dev/null || true)"
  cfg_cookies="$(node -e '
    try {
      const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      process.stdout.write(String(c.youtubeCookies ?? ""));
    } catch { process.stdout.write(""); }
  ' "$CONFIG_JSON" 2>/dev/null || true)"
else
  cfg_proxy=""
  cfg_cookies=""
fi

PROXY="${YT_PROXY:-$cfg_proxy}"
COOKIES="${YT_COOKIES:-$cfg_cookies}"

# --- yt-dlp 定位：项目 bin/ → ~/.local/bin → PATH（与 findYtDlp 同约定） ----
YT_DLP="${YT_DLP:-}"
if [ -z "$YT_DLP" ]; then
  for cand in "$ROOT_DIR/bin/yt-dlp" "$HOME/.local/bin/yt-dlp"; do
    [ -x "$cand" ] && YT_DLP="$cand" && break
  done
fi
YT_DLP="${YT_DLP:-yt-dlp}"

# --- 代理注入：只影响本脚本的子进程，绝不写全局环境 -------------------------
if [ -n "$PROXY" ]; then
  export HTTP_PROXY="$PROXY" HTTPS_PROXY="$PROXY" http_proxy="$PROXY" https_proxy="$PROXY"
  echo "代理出口: $PROXY"
else
  echo "代理出口: （未配置，直连——境内通常不可达）"
fi

# --- cookie：存在才传，绝不打印内容 ------------------------------------------
COOKIE_ARGS=()
if [ -n "$COOKIES" ]; then
  if [ -f "$COOKIES" ]; then
    COOKIE_ARGS=(--cookies "$COOKIES")
    echo "cookie 文件: $COOKIES（已启用，内容不打印）"
  else
    echo "cookie 文件: $COOKIES（不存在，跳过 --cookies）"
  fi
else
  echo "cookie 文件: （未配置）"
fi

# --- 探测目标 -----------------------------------------------------------------
TARGET="${1:-dQw4w9WgXcQ}"
case "$TARGET" in
  http*) VIDEO_URL="$TARGET" ;;
  *)     VIDEO_URL="https://www.youtube.com/watch?v=$TARGET" ;;
esac

# === 步骤 1：yt-dlp 可用 =====================================================
step 1 "yt-dlp 可用性"
if ! command -v "$YT_DLP" >/dev/null 2>&1 && [ ! -x "$YT_DLP" ]; then
  fail "yt-dlp 未找到（试过 bin/、~/.local/bin、PATH）。安装：pipx install yt-dlp 或 cp 到项目 bin/" 1
fi
echo "✅ yt-dlp: $("$YT_DLP" --version 2>&1 | head -1)"

# === 步骤 2：搜索（ytsearch） ===============================================
step 2 "搜索（ytsearch2:lofi hip hop）"
SEARCH_OUT="$("$YT_DLP" "ytsearch2:lofi hip hop" --dump-json --flat-playlist \
  --no-warnings --quiet ${COOKIE_ARGS[@]+"${COOKIE_ARGS[@]}"} 2>/tmp/yt-probe-search.err)"
SEARCH_RC=$?
if [ $SEARCH_RC -ne 0 ]; then
  echo "--- stderr 末尾 ---"
  tail -5 /tmp/yt-probe-search.err
  fail "搜索失败（yt-dlp 退出码 $SEARCH_RC）。代理未生效或 yt-dlp 过旧 → 先升级/查代理" $SEARCH_RC
fi
FIRST_ID="$(printf '%s\n' "$SEARCH_OUT" | head -1 | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    try { process.stdout.write(String(JSON.parse(s).id ?? "")); } catch { process.stdout.write(""); }
  });' 2>/dev/null || true)"
FIRST_TITLE="$(printf '%s\n' "$SEARCH_OUT" | head -1 | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    try { process.stdout.write(String(JSON.parse(s).title ?? "")); } catch { process.stdout.write(""); }
  });' 2>/dev/null || true)"
echo "✅ 搜索通过：${FIRST_TITLE:-?} (id=${FIRST_ID:-?})"
# 未指定探测目标时，用搜索命中的第一条当 watch 目标（更贴近真实播放路径）。
if [ -z "${1:-}" ] && [ -n "$FIRST_ID" ]; then
  VIDEO_URL="https://www.youtube.com/watch?v=$FIRST_ID"
fi

# === 步骤 3：取流地址（watch 页 --get-url）==================================
step 3 "取流地址（$VIDEO_URL）"
STREAM_URL="$("$YT_DLP" "$VIDEO_URL" --get-url \
  -f "bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio" \
  --no-warnings --quiet ${COOKIE_ARGS[@]+"${COOKIE_ARGS[@]}"} 2>/tmp/yt-probe-url.err)"
URL_RC=$?
if [ $URL_RC -ne 0 ] || [ -z "$STREAM_URL" ]; then
  echo "--- stderr 末尾 ---"
  tail -8 /tmp/yt-probe-url.err
  if grep -qi "sign in to confirm" /tmp/yt-probe-url.err; then
    fail "被 YouTube 风控拦截（Sign in to confirm you are not a bot）。
    → 下一步二选一：① 准备 Netscape cookie 文件（浏览器扩展 Get cookies.txt
      LOCALLY 导出），写入 data/config.json 的 youtubeCookies 后重跑本脚本；
      ② 换代理出口节点（mihomo 换一个口碑好的落地）后重跑。" 2
  fi
  fail "取流地址失败（yt-dlp 退出码 $URL_RC），详见上方 stderr" 2
fi
# googlevideo 的签名 URL 可能很长，只打印主机名，避免误贴完整凭据串。
STREAM_HOST="$(printf '%s' "$STREAM_URL" | sed -E 's#^https?://([^/]+)/.*#\1#')"
echo "✅ 取流通过：$STREAM_HOST（完整 URL 含签名，不打印）"

# === 步骤 4：流前 100KB 拉取 ================================================
step 4 "流前 100KB 拉取（$STREAM_HOST）"
CURL_ARGS=(-sS -o /dev/null --max-time 30 -r 0-102399 -w "%{http_code} %{size_download}")
if [ -n "$PROXY" ]; then
  CURL_ARGS+=(-x "$PROXY")
fi
# googlevideo 对缺 UA 的请求可能 403，带上 yt-dlp 同款 UA。
CURL_ARGS+=(-A "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
# 先接住 curl 输出再解析：`read <<< $(...)` 会把 $? 变成 read 的退出码。
CURL_OUT="$(curl "${CURL_ARGS[@]}" "$STREAM_URL" 2>/tmp/yt-probe-stream.err)"
CURL_RC=$?
read -r HTTP_CODE BYTES <<<"$CURL_OUT"
if [ $CURL_RC -ne 0 ]; then
  echo "--- curl stderr ---"
  cat /tmp/yt-probe-stream.err
  fail "流拉取失败（curl 退出码 $CURL_RC）：代理出口到 googlevideo 不通" 3
fi
if [ "$HTTP_CODE" != "200" ] && [ "$HTTP_CODE" != "206" ]; then
  fail "流拉取被拒（HTTP $HTTP_CODE，字节 $BYTES）——签名过期或出口 IP 被拒" 3
fi
if [ "${BYTES:-0}" -lt 1024 ]; then
  fail "流拉取只拿到 ${BYTES} 字节（<1KB）——出口不稳定" 3
fi
echo "✅ 拉流通过：HTTP $HTTP_CODE，${BYTES} 字节"

echo
echo "🎉 三步全部通过：搜索 / 取流 / 拉流均可用。"
echo "   若 bot 仍放不出 YouTube，检查 data/config.json 的 youtubeProxy 是否与"
echo "   本脚本一致，并确认服务已重启加载新配置。"
exit 0