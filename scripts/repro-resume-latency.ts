/**
 * Diagnostic repro: measure "auto-pause (channel empty) → listener returns →
 * first audible audio frame" latency for an online-music (VOD) stream.
 *
 * Serves a local MP3 through a configurable HTTP "CDN":
 *   - severAfterMs: if ffmpeg stops reading (stdout backpressure during pause),
 *     destroy the connection after this long — mimics a CDN killing a stalled
 *     idle connection.
 *   - rangeSupport: false → answer Range requests with 200/full body, the way
 *     some CDNs reject Range (NetEase music.126.net per player.ts comments).
 *
 * "Audible frame" = a player frame emitted from pcmBuffer: AudioPlayer's
 * framesPlayed counter only advances for real audio frames (silence frames
 * emitted on underrun/ramp do not advance the timeline), so polling it gives
 * exact first-audio and gap timings without decoding opus.
 *
 * Usage: npx tsx scripts/repro-resume-latency.ts <scenario>
 *   scenarios: baseline | severed | severedShort | norange | severedDeep |
 *              norangeDeep | keepWarmWarm | keepWarmCold
 *
 * Keep-warm scenarios (task: 保温宽限期):
 *   keepWarmWarm — the happy path INSIDE the grace window. The channel empties,
 *     the track auto-pauses, the CDN connection stays healthy, and a listener
 *     returns before the window expires. resume() takes the existing fast path
 *     (drain the backpressured pcmBuffer) — this is the "~72ms" the feature
 *     promises. Measured here over a longer empty-channel stretch to show the
 *     latency is pause-length independent while the connection lives.
 *   keepWarmCold — the grace window EXPIRED with the channel still empty, so
 *     coldPause() ran: the decoder + upstream connection were released and the
 *     buffer dropped, keeping only the position. A listener now returns:
 *     resume() → the frame loop hits "no ffmpeg + empty buffer" → trackEnd on
 *     the first tick → stream recovery re-acquires the track (fresh request +
 *     re-position). simulateRecovery replays at the kept position to measure
 *     the full after-expiry cost (handoff + re-acquire + first audible).
 */
import { createServer, type Server } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { AddressInfo } from "node:net";
import pino from "pino";
import { AudioPlayer } from "../src/audio/player.js";

// Long file on purpose: on loopback the server can push a small file entirely
// into socket buffers before ffmpeg stalls, so a "severed" connection would
// have nothing pending and the stall would never be observable. 28MB guarantees
// the server is still mid-write (writableNeedDrain) when ffmpeg blocks.
const SONG = process.env.SONG ?? "/tmp/resume-repro/song-long.mp3";
const SONG_SECONDS = 1800;

interface Scenario {
  pauseSeconds: number         // how long the channel stays empty
  severAfterMs: number | null  // CDN kills stalled connection after this idle
  rangeSupport: boolean
  observeMs: number            // post-resume observation window
  coldPause?: boolean          // at the resume point, coldPause() first (grace expired)
  simulateRecovery?: boolean   // on trackEnd, re-play at the kept position (recovery path)
}

const SCENARIOS: Record<string, Scenario> = {
  // Listener gone 5s, CDN connection healthy.
  baseline: { pauseSeconds: 5, severAfterMs: null, rangeSupport: true, observeMs: 12_000 },
  // Listener gone 2 minutes; CDN kills the stalled connection after 15s idle.
  severed: { pauseSeconds: 120, severAfterMs: 15_000, rangeSupport: true, observeMs: 75_000 },
  // Listener gone 40s, CDN killed it at 15s idle.
  severedShort: { pauseSeconds: 40, severAfterMs: 15_000, rangeSupport: true, observeMs: 75_000 },
  // Severed AND the CDN rejects Range (resume can only restart at byte 0).
  norange: { pauseSeconds: 60, severAfterMs: 15_000, rangeSupport: false, observeMs: 75_000 },
  // Deep observations: ffmpeg absorbs ~2.8MB (~176s of audio) into kernel/avio
  // buffers before the sever, so the dead connection is only hit after the
  // absorbed data runs out. Watch long enough to see the failure sequence.
  severedDeep: { pauseSeconds: 60, severAfterMs: 15_000, rangeSupport: true, observeMs: 220_000 },
  norangeDeep: { pauseSeconds: 60, severAfterMs: 15_000, rangeSupport: false, observeMs: 220_000 },
  // --- Keep-warm grace period (保温宽限期) ---------------------------------
  // INSIDE the window: empty channel, healthy CDN, listener returns in time.
  // resume() = fast path. 30s is far past the ~3.3s needed to fill the 640KB
  // pcmBuffer high-water, so this also proves latency is pause-length bound.
  keepWarmWarm: { pauseSeconds: 30, severAfterMs: null, rangeSupport: true, observeMs: 12_000 },
  // AFTER the window expired: coldPause() released the stream, listener returns,
  // resume() → trackEnd handoff → recovery re-acquire. Local loopback under-
  // estimates real-CDN re-acquire cost; the handoff timing is the invariant.
  keepWarmCold: { pauseSeconds: 30, severAfterMs: null, rangeSupport: true, observeMs: 30_000, coldPause: true, simulateRecovery: true },
};

interface ReqLog {
  t: number;
  range: string | null;
  servedBytes: number;
  status: number;
  destroyed: boolean;
}

function startServer(opts: { severAfterMs: number | null; rangeSupport: boolean; logs: ReqLog[] }): Promise<{ server: Server; port: number }> {
  const stat = statSync(SONG);
  const server = createServer((req, res) => {
    const range = req.headers.range ?? null;
    const entry: ReqLog = { t: Date.now(), range: range ?? null, servedBytes: 0, status: 200, destroyed: false };
    opts.logs.push(entry);

    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m && opts.rangeSupport) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
        status = 206;
      }
      // Range requested but unsupported → fall through with 200 + full body.
    }
    const length = end - start + 1;
    res.writeHead(status, {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(length),
      ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${stat.size}` } : {}),
      "Accept-Ranges": opts.rangeSupport ? "bytes" : "none",
      "Cache-Control": "no-store",
    });
    const stream = createReadStream(SONG, { start, end });
    stream.on("data", (chunk: Buffer) => { entry.servedBytes += chunk.length; });
    stream.pipe(res);

    if (opts.severAfterMs !== null) {
      let stalledAt: number | null = null;
      const check = setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(check); return; }
        if (res.writableNeedDrain) {
          if (stalledAt === null) stalledAt = Date.now();
          else if (Date.now() - stalledAt >= opts.severAfterMs) {
            entry.destroyed = true;
            clearInterval(check);
            res.destroy();
          }
        } else {
          stalledAt = null;
        }
      }, 500);
      res.on("close", () => clearInterval(check));
    }
    res.on("close", () => { stream.destroy(); });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const played = (player: AudioPlayer) => (player as unknown as { framesPlayed: number }).framesPlayed;

async function main(): Promise<void> {
  const scenarioName = process.argv[2] ?? "baseline";
  const scenario = SCENARIOS[scenarioName];
  if (!scenario) {
    console.error(`unknown scenario ${scenarioName}; try: ${Object.keys(SCENARIOS).join(", ")}`);
    process.exit(1);
  }

  const reqLogs: ReqLog[] = [];
  const { server, port } = await startServer({
    severAfterMs: scenario.severAfterMs,
    rangeSupport: scenario.rangeSupport,
    logs: reqLogs,
  });
  const url = `http://127.0.0.1:${port}/song.mp3`;

  const events: { t: number; what: string }[] = [];
  const mark = (what: string) => events.push({ t: Date.now(), what });

  const logger = pino({ level: process.env.LOG_LEVEL ?? "warn" });
  const player = new AudioPlayer(logger);
  let sawTrackEnd = false;
  let recovered = false;
  let recoveryReplayAt = -1; // when the simulated recovery re-play started
  player.on("trackEnd", () => {
    sawTrackEnd = true;
    mark("trackEnd");
    if (scenario.simulateRecovery && !recovered) {
      // Mirror BotInstance.resumeInterruptedStream: fresh request + re-position
      // at the elapsed kept by coldPause(). Deferred one tick so the frame
      // loop finishes its current callback before play() tears everything down.
      recovered = true;
      const elapsedSec = player.getElapsed();
      setTimeout(() => {
        recoveryReplayAt = Date.now();
        player.play(url, elapsedSec, SONG_SECONDS);
        mark(`recovery: fresh request + seek to ${elapsedSec.toFixed(1)}s`);
      }, 0);
    }
  });
  player.on("error", (e) => mark(`player-error: ${e.message}`));

  const snap = (label: string) => {
    const p = player as unknown as Record<string, unknown>;
    const buf = p.pcmBuffer as Buffer | undefined;
    console.log(
      `  [${label}] state=${player.getState()} buf=${buf ? buf.length : -1}B ` +
      `played=${played(player)} elapsed=${player.getElapsed().toFixed(1)}s ` +
      `ffmpegPaused=${p.ffmpegPaused} emptyAttempts=${p.emptyFrameAttempts} session=${p.sessionId}`,
    );
  };

  // Watch framesPlayed for gaps > 400ms while the player claims "playing".
  // Armed only after the first real frame so warm-up is not reported as a gap.
  let lastAdvanceAt = Date.now();
  let lastPlayed = played(player);
  let gapArmed = false;
  const gapWatcher = setInterval(() => {
    const now = Date.now();
    const cur = played(player);
    if (!gapArmed) {
      if (cur > 0) { gapArmed = true; lastAdvanceAt = now; }
      return;
    }
    if (cur !== lastPlayed) {
      lastPlayed = cur;
      lastAdvanceAt = now;
    } else if (player.getState() === "playing" && now - lastAdvanceAt > 400) {
      mark(`AUDIO-GAP (no real frame for ${now - lastAdvanceAt}ms)`);
      lastAdvanceAt = now; // re-arm
    }
  }, 50);

  const t0 = Date.now();
  console.log(`\n=== scenario '${scenarioName}' (pause ${scenario.pauseSeconds}s, severAfter=${scenario.severAfterMs ?? "never"}, range=${scenario.rangeSupport}) ===`);
  player.play(url, 0, SONG_SECONDS);
  mark("play()");

  // Warm-up: first real audio frame + 4s of steady state.
  while (played(player) === 0 && Date.now() - t0 < 20_000) await sleep(20);
  const playStartMs = played(player) > 0 ? Date.now() - t0 : -1;
  mark(`first-audible (+${playStartMs}ms)`);
  await sleep(4000);
  snap("pre-pause");

  const tPause = Date.now();
  player.pause();
  mark("pause()");
  await sleep(2000);
  snap("paused+2s");

  console.log(`  ... channel empty for ${scenario.pauseSeconds}s ...`);
  await sleep(scenario.pauseSeconds * 1000);
  snap("at-resume");

  const playedAtResume = played(player);
  lastPlayed = playedAtResume;
  lastAdvanceAt = Date.now();
  const resumeStart = Date.now();
  let resumeToAudioMs = -1;
  let coldHandoffMs = -1;
  let recoveryToAudioMs = -1;

  if (scenario.coldPause) {
    // --- Grace period expired with the channel still empty: cold pause. ---
    const elapsedAtCold = player.getElapsed();
    const tCold = Date.now();
    const released = player.coldPause();
    mark(`coldPause() released=${released} kept-position=${elapsedAtCold.toFixed(1)}s`);
    snap("cold-paused");

    // --- A listener returns after the window closed: resume → recovery. ---
    sawTrackEnd = false;
    const tResume = Date.now();
    player.resume();
    mark("resume() after cold pause");
    // Handoff: with no ffmpeg and an empty buffer the frame loop must end the
    // track on its FIRST tick (~20ms), so recovery takes over immediately.
    const tHandoff = Date.now();
    while (Date.now() - tHandoff < 5_000) {
      await sleep(5);
      if (sawTrackEnd) {
        coldHandoffMs = Date.now() - tResume;
        mark(`trackEnd handoff (+${coldHandoffMs}ms)`);
        break;
      }
    }
    // Recovery cost: from the simulated re-play to the first REAL audio frame
    // of the re-acquired stream (framesPlayed reset to 0 by play()).
    const tRecovery = Date.now();
    while (Date.now() - tRecovery < scenario.observeMs) {
      await sleep(10);
      if (recoveryReplayAt > 0 && played(player) > 0) {
        recoveryToAudioMs = Date.now() - recoveryReplayAt;
        mark(`recovery first-audible (+${recoveryToAudioMs}ms after re-play)`);
        break;
      }
    }
    if (recoveryToAudioMs < 0) mark("NO-RECOVERY-AUDIO-within-observe-window");
  } else {
    // --- Warm path (and all severed/range scenarios): direct fast resume. ---
    const tResume = Date.now();
    player.resume();
    mark("resume()");
    while (Date.now() - resumeStart < scenario.observeMs) {
      await sleep(10);
      if (played(player) > playedAtResume) {
        resumeToAudioMs = Date.now() - tResume;
        mark(`first-audible-after-resume (+${resumeToAudioMs}ms)`);
        break;
      }
    }
    if (resumeToAudioMs < 0) mark("NO-AUDIO-within-observe-window");
    // Keep watching the rest of the window for stalls / trackEnd / recovery.
    while (Date.now() - resumeStart < scenario.observeMs) await sleep(100);
  }

  snap("end-of-observe");
  clearInterval(gapWatcher);

  console.log("\n  timeline:");
  const base = events[0].t;
  for (const e of events) console.log(`    +${String(e.t - base).padStart(6)}ms  ${e.what}`);
  console.log("\n  HTTP requests seen by the fake CDN:");
  for (const r of reqLogs) {
    const pos = r.range ? `range=${r.range}` : "range=-";
    console.log(`    +${String(r.t - base).padStart(6)}ms  status=${r.status} ${pos} served=${r.servedBytes}B (~${(r.servedBytes / 16000).toFixed(0)}s of audio)${r.destroyed ? "  [SEVERED]" : ""}`);
  }
  if (scenario.coldPause) {
    console.log(
      `\n  RESULT: play-start=${playStartMs}ms  ` +
      `cold-resume→trackEnd-handoff=${coldHandoffMs}ms  ` +
      `recovery-replay→first-audible=${recoveryToAudioMs}ms`,
    );
  } else {
    console.log(`\n  RESULT: play-start=${playStartMs}ms  resume→first-audible=${resumeToAudioMs}ms`);
  }

  player.stop();
  server.close();
  await sleep(300);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});