import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import pino from "pino";
import { createDatabase, type BotDatabase } from "../../data/database.js";
import { createFavoritesRouter } from "./favorites.js";
import type { FavoriteHealer } from "./favorite-heal.js";

function mount(userId = "u1", healer?: FavoriteHealer) {
  const db: BotDatabase = createDatabase(":memory:");
  // favorite_playlists.userId 有外键 → 先造用户。
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, passwordHash, createdAt, updatedAt, role) VALUES (?, ?, '!', ?, ?, 'admin')",
    )
    .run(userId, userId, now, now);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: unknown }).user = { id: userId, username: "alice", role: "member" };
    next();
  });
  app.use("/api/favorites", createFavoritesRouter(db, pino({ level: "silent" }), healer));
  return { app, db };
}

const favBody = (over: Record<string, unknown> = {}) => ({
  platform: "ytmusic",
  playlistId: "PLx1",
  name: "电音精选",
  coverUrl: "https://img.example/c.jpg",
  songCount: 42,
  ...over,
});

describe("favorites router — GET /api/favorites", () => {
  it("returns favorites with imported mapped to boolean and healedAt", async () => {
    const { app, db } = mount();
    db.addFavorite("u1", { ...favBody(), imported: true });
    db.addFavorite("u1", { ...favBody(), playlistId: "PLx2", name: "原生歌单" });

    const res = await request(app).get("/api/favorites");
    expect(res.status).toBe(200);
    expect(res.body.favorites).toHaveLength(2);
    const imported = res.body.favorites.find((f: { playlistId: string }) => f.playlistId === "PLx1");
    const native = res.body.favorites.find((f: { playlistId: string }) => f.playlistId === "PLx2");
    expect(imported.imported).toBe(true);
    expect(native.imported).toBe(false);
    expect(typeof imported.healedAt).toBe("string");
    expect(imported.healedAt).toBe("");
  });

  it("schedules the healer with the returned favorites (fire-and-forget, response never blocked)", async () => {
    const schedule = vi.fn();
    const { app, db } = mount("u1", { schedule });
    db.addFavorite("u1", { ...favBody(), name: "导入歌单", coverUrl: "" });

    const res = await request(app).get("/api/favorites");
    expect(res.status).toBe(200);
    expect(schedule).toHaveBeenCalledTimes(1);
    const scheduled = schedule.mock.calls[0][0] as Array<{ name: string }>;
    expect(scheduled.map((f) => f.name)).toContain("导入歌单");
  });

  it("works without a healer (router stays mountable in tests / degrade paths)", async () => {
    const { app, db } = mount();
    db.addFavorite("u1", favBody());
    const res = await request(app).get("/api/favorites");
    expect(res.status).toBe(200);
    expect(res.body.favorites).toHaveLength(1);
  });
});

describe("favorites router — POST /api/favorites", () => {
  it("stores the imported flag when the import modal sends it", async () => {
    const { app, db } = mount();
    const res = await request(app).post("/api/favorites").send(favBody({ imported: true }));
    expect(res.status).toBe(200);
    const rows = db.getFavorites("u1");
    expect(rows[0].imported).toBe(true);
  });

  it("defaults imported to false (heart favorites from detail / search pages)", async () => {
    const { app, db } = mount();
    await request(app).post("/api/favorites").send(favBody());
    expect(db.getFavorites("u1")[0].imported).toBe(false);
  });

  it("ignores a non-boolean imported (only literal true marks imported)", async () => {
    const { app, db } = mount();
    await request(app).post("/api/favorites").send(favBody({ imported: "yes" }));
    expect(db.getFavorites("u1")[0].imported).toBe(false);
  });

  it("400s without platform/playlistId/name", async () => {
    const { app } = mount();
    const res = await request(app).post("/api/favorites").send({ platform: "ytmusic" });
    expect(res.status).toBe(400);
  });

  it("409s on duplicate (userId, platform, playlistId)", async () => {
    const { app } = mount();
    await request(app).post("/api/favorites").send(favBody());
    const again = await request(app).post("/api/favorites").send(favBody());
    expect(again.status).toBe(409);
  });
});

describe("favorites router — DELETE / check", () => {
  it("deletes only the caller's favorite and 404s on someone else's id", async () => {
    // 同一个库、两个用户：u2 拿着 u1 的行 id 来删 → 404（只查自己的收藏）。
    const db = createDatabase(":memory:");
    for (const u of ["u1", "u2"]) {
      const now = Date.now();
      db.db
        .prepare(
          "INSERT INTO users (id, username, passwordHash, createdAt, updatedAt, role) VALUES (?, ?, '!', ?, ?, 'admin')",
        )
        .run(u, u, now, now);
    }
    db.addFavorite("u1", favBody());
    const favId = db.getFavorites("u1")[0].id;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const id = (req.headers["x-test-user"] as string) ?? "u1";
      (req as unknown as { user: unknown }).user = { id, username: id, role: "member" };
      next();
    });
    app.use("/api/favorites", createFavoritesRouter(db, pino({ level: "silent" })));

    const steal = await request(app).delete(`/api/favorites/${favId}`).set("x-test-user", "u2");
    expect(steal.status).toBe(404);
    expect(db.getFavorites("u1")).toHaveLength(1); // 没被偷走

    const del = await request(app).delete(`/api/favorites/${favId}`).set("x-test-user", "u1");
    expect(del.status).toBe(200);
    expect(db.getFavorites("u1")).toHaveLength(0);
  });

  it("400s on a non-numeric id", async () => {
    const { app } = mount();
    const res = await request(app).delete("/api/favorites/abc");
    expect(res.status).toBe(400);
  });

  it("check reports favorited state per platform", async () => {
    const { app, db } = mount();
    db.addFavorite("u1", favBody());
    const yes = await request(app).get("/api/favorites/check?platform=ytmusic&playlistId=PLx1");
    expect(yes.body.favorited).toBe(true);
    const no = await request(app).get("/api/favorites/check?platform=youtube&playlistId=PLx1");
    expect(no.body.favorited).toBe(false);
  });
});