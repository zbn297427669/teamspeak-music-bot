import { describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import {
  closeProxyAgents,
  createProxiedFetch,
  normalizeProxyUrl,
  parseProxyUrl,
  requestThroughProxy,
} from "./proxy.js";

/** 只够测试用的 HTTP 代理：明文目标收绝对 URI，TLS 目标回 CONNECT 结果。 */
function startFakeProxy(options: {
  /** CONNECT 直接回这个状态码（200 之外的都算拒绝），用于测失败分支。 */
  connectStatus?: number;
  onConnect?: (target: string) => void;
} = {}): Promise<{ url: string; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    // 明文目标：请求行里是绝对 URI，这正是代理转发该有的样子。
    seen.push(req.url ?? "");
    if (req.headers["proxy-authorization"]) seen.push(`auth:${req.headers["proxy-authorization"]}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ path: req.url, host: req.headers.host }));
  });
  server.on("connect", (req, clientSocket, head) => {
    const target = req.url ?? "";
    options.onConnect?.(target);
    seen.push(`connect:${target}`);
    if ((options.connectStatus ?? 200) !== 200) {
      clientSocket.write(`HTTP/1.1 ${options.connectStatus} Denied\r\n\r\n`);
      clientSocket.destroy();
      return;
    }
    clientSocket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    // 测试不真起 TLS 服务，所以这里直接把客户端断开：调用方会看到隧道建好后的
    // 连接错误，足以证明 CONNECT 这一步走通了（seen 里有记录）。
    clientSocket.destroy();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        seen,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            closeProxyAgents();
          }),
      });
    });
  });
}

function startTarget(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ direct: true }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/json`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe("parseProxyUrl / normalizeProxyUrl", () => {
  it("接受 http(s) 代理并补默认端口", () => {
    expect(parseProxyUrl("http://127.0.0.1:7897")).toEqual({ host: "127.0.0.1", port: 7897, secure: false });
    expect(parseProxyUrl("http://proxy.internal")).toEqual({ host: "proxy.internal", port: 80, secure: false });
    expect(parseProxyUrl("https://proxy.internal")?.port).toBe(443);
  });

  it("带账号密码时拼出 Proxy-Authorization", () => {
    const parsed = parseProxyUrl("http://user:pass@gw.internal:3128");
    expect(parsed?.authHeader).toBe(`Basic ${Buffer.from("user:pass").toString("base64")}`);
  });

  it("socks / 空值 / 乱码一律当没配", () => {
    expect(normalizeProxyUrl("socks5://127.0.0.1:1080")).toBe("");
    expect(normalizeProxyUrl("")).toBe("");
    expect(normalizeProxyUrl(undefined)).toBe("");
    expect(normalizeProxyUrl(7897)).toBe("");
    expect(normalizeProxyUrl("不是地址")).toBe("");
    // 端口越界
    expect(normalizeProxyUrl("http://127.0.0.1:99999")).toBe("");
  });

  it("合法值原样保留（配置里存的就是字符串）", () => {
    expect(normalizeProxyUrl("  http://127.0.0.1:7897  ")).toBe("http://127.0.0.1:7897");
  });
});

describe("createProxiedFetch", () => {
  it("明文目标以绝对 URI 交给代理转发，并回一个能用的响应", async () => {
    const proxy = await startFakeProxy();
    try {
      const fetchViaProxy = createProxiedFetch(proxy.url);
      const res = await fetchViaProxy("http://example.test/json", { headers: { Accept: "application/json" } });
      expect(res.ok).toBe(true);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { path: string; host: string };
      expect(body.path).toBe("http://example.test/json");
      // Host 头指向真正的目标，而不是代理自己。
      expect(body.host).toBe("example.test");
      expect(proxy.seen).toContain("http://example.test/json");
    } finally {
      await proxy.close();
    }
  });

  it("代理带账号时把 Proxy-Authorization 交给代理", async () => {
    const proxy = await startFakeProxy();
    try {
      const withAuth = proxy.url.replace("://", "://me:s3cret@");
      const res = await createProxiedFetch(withAuth)("http://example.test/json");
      expect(res.ok).toBe(true);
      expect(proxy.seen).toContain(`auth:Basic ${Buffer.from("me:s3cret").toString("base64")}`);
    } finally {
      await proxy.close();
    }
  });

  it("跟 3xx（电台地址常靠跳转挪站）", async () => {
    const target = http.createServer((req, res) => {
      if ((req.url ?? "").startsWith("/jump")) {
        res.writeHead(302, { Location: "/landed" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ landed: true }));
    });
    const proxy = http.createServer((req, res) => {
      // 代理把绝对 URI 原样转给本地这台目标服务。
      const path = (req.url ?? "").replace(/^http:\/\/[^/]+/, "");
      const upstream = http.request(
        { host: "127.0.0.1", port: (target.address() as AddressInfo).port, path, method: "GET" },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      upstream.end();
    });
    try {
      await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
      const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const res = await createProxiedFetch(proxyUrl)(`http://example.test/jump`);
      expect(res.ok).toBe(true);
      expect(await res.json()).toEqual({ landed: true });
    } finally {
      await Promise.all([
        new Promise<void>((r) => target.close(() => r())),
        new Promise<void>((r) => proxy.close(() => r())),
      ]);
      closeProxyAgents();
    }
  });

  it("代理拒绝 CONNECT 时报错清楚（不静默直连）", async () => {
    const proxy = await startFakeProxy({ connectStatus: 407 });
    try {
      await expect(
        createProxiedFetch(proxy.url)("https://stream.example/live.mp3"),
      ).rejects.toThrow(/CONNECT/);
      expect(proxy.seen.some((line) => line.startsWith("connect:stream.example:443"))).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  it("没配代理时 requestThroughProxy 直接抛，不会退回直连", () => {
    expect(() =>
      requestThroughProxy("http://example.test", { proxyUrl: "", }, () => {}),
    ).toThrow(/代理/);
  });
});

describe("直连路径不受代理代码影响", () => {
  it("不经过代理也能取到目标（说明代理是可选支路）", async () => {
    const target = await startTarget();
    try {
      const res = await fetch(target.url);
      expect(await res.json()).toEqual({ direct: true });
    } finally {
      await target.close();
    }
  });
});
