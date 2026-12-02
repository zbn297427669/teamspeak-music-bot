/**
 * 出站 HTTP 代理（只给网络电台用）。
 *
 * 为什么自己写：Node 自带的 `fetch`（undici）没有代理选项，要代理就得再引一个
 * `undici`/`http-proxy-agent` 依赖。本仓库是跟上游同步的 fork，多一个依赖就多一
 * 次合并冲突，而这里要的只是「http 走绝对 URI、https 走 CONNECT 隧道」这一条路，
 * 用 node 自带的 net/tls/http/https 就够，且能离线测（测试里起一个 20 行的 CONNECT
 * 代理）。
 *
 * 安全说明：SSRF 防护（`isBlockedStreamHost`）挡的是「电台地址指向内网」，代理本身
 * 指向 127.0.0.1 是运维自己配的；一旦配了代理，代理那一侧能到达的地址就不再受本机
 * 这层限制，所以代理地址只接受配置里显式填写的 http(s) URL。
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { Readable, type Duplex } from "node:stream";
import { URL } from "node:url";

export interface ProxyTarget {
  host: string;
  port: number;
  /** 代理自身用 TLS（少见，但企业网关有）。 */
  secure: boolean;
  /** 代理带账号密码时拼好的 `Proxy-Authorization` 头值。 */
  authHeader?: string;
}

/** 只接受 http(s)://[user:pass@]host[:port]；其余（含空串、socks）一律当没配。 */
export function parseProxyUrl(raw: unknown): ProxyTarget | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const host = url.hostname;
  if (!host) return null;
  const target: ProxyTarget = { host, port, secure: url.protocol === "https:" };
  if (url.username) {
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password ?? "");
    target.authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  }
  return target;
}

/** 与 parseProxyUrl 同口径，但只回原字符串——配置里存的就是字符串。 */
export function normalizeProxyUrl(raw: unknown): string {
  const parsed = parseProxyUrl(raw);
  if (!parsed) return "";
  return typeof raw === "string" ? raw.trim() : "";
}

/** 隧道建连上限。比请求本身的超时短，代理没反应就早点失败。 */
const CONNECT_TIMEOUT_MS = 10_000;

/** 向 HTTP 代理发 CONNECT，成功后返回那条已打通的 socket。 */
function openTunnel(
  proxy: ProxyTarget,
  host: string,
  port: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const fail = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    const socket = proxy.secure
      ? tls.connect({ host: proxy.host, port: proxy.port, servername: proxy.host })
      : net.connect(proxy.port, proxy.host);
    socket.setTimeout(CONNECT_TIMEOUT_MS);

    const onAbort = () => fail(new Error("代理请求已取消"));
    if (signal) {
      if (signal.aborted) return fail(new Error("代理请求已取消"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
    socket.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    let buffered = Buffer.alloc(0);
    const onTunnel = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buffered.length > 8192) fail(new Error("代理 CONNECT 响应过大"));
        return;
      }
      const head = buffered.subarray(0, end).toString("latin1");
      if (!/^HTTP\/1\.\d 200/.test(head)) {
        fail(new Error(`代理 CONNECT 被拒: ${head.split("\r\n")[0] ?? "?"}`));
        return;
      }
      socket.removeListener("data", onTunnel);
      socket.setTimeout(0);
      signal?.removeEventListener("abort", onAbort);
      resolve(socket);
    };

    const sendConnect = () => {
      const auth = proxy.authHeader ? `Proxy-Authorization: ${proxy.authHeader}\r\n` : "";
      socket.write(
        `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`,
      );
      socket.on("data", onTunnel);
    };
    if (proxy.secure) socket.once("secureConnect", sendConnect);
    else socket.once("connect", sendConnect);
  });
}

/**
 * https 请求用的隧道 agent：每条新连接先向代理发 CONNECT，再在打通的 socket
 * 上套 TLS。`createConnection` 是 `http.Agent` 的官方扩展点（tunnel 类库也是这么做的），
 * 但 `AgentOptions` 里没有它，所以只能走子类而不是构造参数。
 */
class TunnelAgent extends https.Agent {
  constructor(private readonly proxyUrl: string) {
    super({ keepAlive: true });
  }

  override createConnection(
    options: net.NetConnectOpts & { hostname?: string; host?: string; port?: number; signal?: AbortSignal },
    callback: (err: Error | null, socket: Duplex) => void,
  ): Duplex {
    const host = String(options.hostname ?? options.host ?? "");
    const port = Number(options.port ?? 443);
    const proxy = parseProxyUrl(this.proxyUrl);
    if (!proxy) {
      callback(new Error(`不是可用的 http(s) 代理地址: ${this.proxyUrl}`), null as unknown as Duplex);
      return null as unknown as Duplex;
    }
    openTunnel(proxy, host, port, options.signal)
      .then((tunnel) => callback(null, tls.connect({ socket: tunnel, servername: host })))
      .catch((err: Error) => callback(err, null as unknown as Duplex));
    // 有 callback 时 Node 只看回调，返回值被忽略。
    return null as unknown as Duplex;
  }
}

/** 每个代理一个 agent：隧道建连要 CONNECT 一次，复用比每次重连省一个 RTT。 */
const httpsAgents = new Map<string, https.Agent>();

function agentFor(proxyUrl: string): https.Agent {
  const cached = httpsAgents.get(proxyUrl);
  if (cached) return cached;
  const agent = new TunnelAgent(proxyUrl);
  httpsAgents.set(proxyUrl, agent);
  return agent;
}

export interface ProxiedRequestOptions {
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  proxyUrl: string;
  signal?: AbortSignal;
}

/**
 * 走代理发一个请求，返回 `ClientRequest`（调用方自己 `.end()`），形态与
 * `http.request` 一致，方便原来的调用点直接换过来。
 *
 * - 目标是 http：向代理发绝对 URI 形式的请求（RFC 7230 §5.3.2）
 * - 目标是 https：CONNECT 隧道里再套 TLS
 */
export function requestThroughProxy(
  target: string,
  options: ProxiedRequestOptions,
  callback: (res: http.IncomingMessage) => void,
): http.ClientRequest {
  const proxy = parseProxyUrl(options.proxyUrl);
  if (!proxy) throw new Error(`不是可用的 http(s) 代理地址: ${options.proxyUrl}`);
  const url = new URL(target);
  const headers: http.OutgoingHttpHeaders = {
    ...(options.headers ?? {}),
    ...(proxy.authHeader ? { "Proxy-Authorization": proxy.authHeader } : {}),
  };
  const base = {
    method: options.method ?? "GET",
    headers,
    signal: options.signal,
  };

  if (url.protocol === "http:") {
    // 明文目标：直接让代理转发绝对 URI。
    const transport = proxy.secure ? https : http;
    return transport.request(
      {
        ...base,
        host: proxy.host,
        port: proxy.port,
        path: url.href,
        headers: { ...headers, Host: url.host },
      },
      callback,
    );
  }

  const req = https.request(
    {
      ...base,
      host: url.hostname,
      port: Number(url.port) || 443,
      path: url.pathname + url.search,
      servername: url.hostname,
      agent: agentFor(options.proxyUrl),
    },
    callback,
  );
  return req;
}

/** 给 `fetch` 调用点用的替身：签名够 radio 这几处用（json/text/body/redirect）。 */
export function createProxiedFetch(proxyUrl: string): typeof fetch {
  const send = (
    url: string,
    init: RequestInit,
  ) =>
    new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = requestThroughProxy(
        url,
        {
          method: init.method,
          headers: (init.headers as http.OutgoingHttpHeaders | undefined) ?? {},
          proxyUrl,
          signal: init.signal ?? undefined,
        },
        resolve,
      );
      req.on("error", reject);
      req.end();
    });

  const toResponse = (res: http.IncomingMessage) => {
    const status = res.statusCode ?? 0;
    const headers = new Headers();
    for (const [key, value] of Object.entries(res.headers)) {
      if (Array.isArray(value)) for (const v of value) headers.append(key, v);
      else if (value !== undefined) headers.append(key, String(value));
    }
    const body = Readable.toWeb(res) as unknown as ReadableStream;
    const text = async () => {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
    };
    return {
      ok: status >= 200 && status < 300,
      status,
      headers,
      body,
      text,
      json: async () => JSON.parse(await text()) as unknown,
    };
  };

  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    let url = String(input);
    // radio-browser 的镜像与电台地址都靠 3xx 挪站，跟浏览器一样跟几跳。
    for (let hop = 0; ; hop++) {
      const res = await send(url, init);
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      const follows = init.redirect !== "manual" && init.redirect !== "error";
      if (follows && status >= 300 && status < 400 && location && hop < 5) {
        res.resume();
        url = new URL(location, url).href;
        continue;
      }
      return toResponse(res);
    }
  }) as unknown as typeof fetch;
}

/** 测试与退出时清掉常驻 agent，别让 keepAlive 的隧道拖住进程。 */
export function closeProxyAgents(): void {
  for (const agent of httpsAgents.values()) agent.destroy();
  httpsAgents.clear();
}
