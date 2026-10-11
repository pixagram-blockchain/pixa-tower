// The scanner Durable Object: the single writer of chain events.
// One instance ("main") holds the alarm loop; the cursor itself lives in D1, committed with the events.

import { DurableObject } from "cloudflare:workers";
import {
  applyReplayReset, ChainClient, ingest, loadConfig, replayGap, replayStep, setCursor, type IngestResult, type RawBlock, type RawVop,
} from "@tower/core";
import { log, type Env } from "./env";
import { daily, fiveMinutes, hourly } from "./jobs";

export type JobName = "snapshot" | "hourly" | "daily";

const errorText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 500);

/** Unix seconds of the last start of each periodic job. */
interface JobClock {
  five: number;
  hour: number;
  day: number;
}

interface ScannerState {
  paused: boolean;
  nextBatch: number;
  lastResult: IngestResult | null;
  lastError: string | null;
  lastErrorAt: number | null;
  consecutiveErrors: number;
  lastTickAt: number | null;
  blocksTotal: number;
}

const DEFAULT_STATE: ScannerState = {
  paused: false, nextBatch: 0, lastResult: null, lastError: null, lastErrorAt: null, consecutiveErrors: 0, lastTickAt: null, blocksTotal: 0,
};

export class Scanner extends DurableObject<Env> {
  private async state(): Promise<ScannerState> {
    return { ...DEFAULT_STATE, ...((await this.ctx.storage.get<ScannerState>("state")) ?? {}) };
  }
  private async save(s: ScannerState) {
    await this.ctx.storage.put("state", s);
  }

  private async archiver() {
    const cfg = loadConfig(this.env);
    const bucket = this.env.ARCHIVE;
    if (!cfg.archiveRaw || !bucket) return undefined;
    return async (from: number, to: number, blocks: RawBlock[], vops: RawVop[]) => {
      const body = new Blob([JSON.stringify({ from, to, blocks, vops })]).stream().pipeThrough(new CompressionStream("gzip"));
      const key = `blocks/${String(Math.floor(from / 100_000) * 100_000).padStart(9, "0")}/${String(from).padStart(9, "0")}-${String(to).padStart(9, "0")}.json.gz`;
      await bucket.put(key, body, { httpMetadata: { contentType: "application/json", contentEncoding: "gzip" } });
    };
  }

  /** In memory: when the replay rows were last found absent (they are looked for again after 10 minutes). */
  private replayIdleAt = 0;
  /** In memory: blocks committed by another parser version were looked for since this instance started. */
  private gapChecked = false;
  private gapCheck: Promise<boolean> | null = null;

  /**
   * Once per instance, before anything ingests or runs a job: an older deploy (a rollback) may have ingested
   * blocks with fewer fields, which are then read again (replayGap). Ingesting first would hide the gap (the
   * next commit moves parsed_to to the cursor), and a job could build reports from those blocks, so both wait
   * until this has succeeded.
   */
  private ensureGapChecked(): Promise<boolean> {
    if (this.gapChecked) return Promise.resolve(true);
    this.gapCheck ??= (async () => {
      try {
        const gap = await replayGap(this.env.DB, loadConfig(this.env));
        this.gapChecked = true;
        if (gap) {
          this.replayIdleAt = 0;
          log("replay_gap", gap);
        }
        return true;
      } catch (e) {
        log("replay_gap_error", { error: errorText(e) });
        return false;
      } finally {
        this.gapCheck = null;
      }
    })();
    return this.gapCheck;
  }

  override async alarm() {
    const s = await this.state();
    if (s.paused) return;
    const cfg = loadConfig(this.env);
    if (!(await this.ensureGapChecked())) {
      await this.ctx.storage.setAlarm(Date.now() + 10_000);
      return;
    }
    const client = new ChainClient(cfg.nodes, { log });
    let delayMs = 3_000;
    let caughtUp = false;
    try {
      const r = await ingest(this.env.DB, client, cfg, {
        batch: s.nextBatch || undefined,
        maxStatements: Number(this.env.MAX_STATEMENTS_PER_TICK ?? 5000),
        archive: await this.archiver(),
        log,
        deadlineMs: 20_000,
      });
      s.lastResult = r;
      s.nextBatch = r.nextBatch;
      s.blocksTotal += r.blocks;
      s.consecutiveErrors = 0;
      s.lastTickAt = Date.now();
      // Behind by more than one batch: come back at once. Caught up: next block in about 3 s.
      caughtUp = r.lag <= Math.max(cfg.liveBatch, 1);
      delayMs = caughtUp ? 3_000 : 500;
      if (r.blocks > 0) log("tick", { mode: r.mode, from: r.from, to: r.to, lag: r.lag, ms: r.ms, statements: r.statements, node: r.node });
    } catch (e) {
      s.consecutiveErrors++;
      s.lastError = errorText(e);
      s.lastErrorAt = Date.now();
      // Halve the batch on failure: a range too large or too slow for one D1 batch shrinks to fit.
      s.nextBatch = Math.max(1, Math.floor((s.nextBatch || cfg.backfillBatch) / 2));
      delayMs = Math.min(60_000, 2_000 * 2 ** Math.min(s.consecutiveErrors, 5));
      log("tick_error", { error: s.lastError, consecutive: s.consecutiveErrors, nextBatch: s.nextBatch });
    }
    // Caught up with the chain: spend the rest of the tick re-reading older blocks if a migration asked for it.
    // replayStep handles its own failures (backoff, smaller batches, an alert after 5 in a row), apart from
    // live ingestion's error count and batch size.
    if (caughtUp && Date.now() - this.replayIdleAt > 600_000) {
      try {
        // Its own client: shorter timeouts, so a slow node holds the tick for seconds rather than minutes, and
        // node demotions that do not affect live ingestion.
        const replayClient = new ChainClient(cfg.nodes, { log, timeoutMs: 8_000, rangeTimeoutMs: 15_000 });
        const rep = await replayStep(this.env.DB, replayClient, cfg, { log });
        this.replayIdleAt = rep.pending || rep.done ? 0 : Date.now();
        if (rep.pending && !rep.waiting && !rep.error) delayMs = 500;
        if (rep.error) log("replay_error", { ...rep });
        else if (rep.blocks || rep.done) log(rep.done ? "replay_done" : "replay_tick", { ...rep });
      } catch (e) {
        log("replay_error", { error: errorText(e) });
      }
    }
    await this.save(s);
    await this.ctx.storage.setAlarm(Date.now() + delayMs);
    await this.runDue();
  }

  /** One job at a time, whether due, asked by an admin or by the crons. */
  private jobsRunning = false;

  /** After a replay, reset the rollup and history states while no job runs, so none can write them back. */
  private async resetAfterReplay(ran: string[]) {
    try {
      if (await applyReplayReset(this.env.DB)) {
        log("replay_reset", {});
        ran.push("replay_reset");
      }
    } catch (e) {
      log("job_error", { job: "replay_reset", error: errorText(e) });
    }
  }

  /**
   * Run whichever periodic jobs are due: snapshot every 5 minutes, hourly at :07, daily after 00:15 UTC.
   * Each job's clock is moved before it runs, so a failing job waits for its next slot instead of looping.
   */
  async runDue(): Promise<string[]> {
    if (this.jobsRunning) return [];
    this.jobsRunning = true;
    const ran: string[] = [];
    try {
      if (!(await this.ensureGapChecked())) return ran;
      const now = Math.floor(Date.now() / 1000);
      const c: JobClock = { five: 0, hour: 0, day: 0, ...((await this.ctx.storage.get<JobClock>("jobs")) ?? {}) };
      const slot5 = now - (now % 300);
      const slotH = now - (now % 3600) + 7 * 60;
      const slotD = now - (now % 86400) + 15 * 60;
      const due = { five: c.five < slot5, hour: now >= slotH && c.hour < slotH, day: now >= slotD && c.day < slotD };
      if (!due.five && !due.hour && !due.day) return ran;
      if (due.five) c.five = now;
      if (due.hour) c.hour = now;
      if (due.day) c.day = now;
      await this.ctx.storage.put("jobs", c);
      await this.resetAfterReplay(ran);
      const run = async (name: string, fn: () => Promise<unknown>) => {
        try {
          await fn();
          ran.push(name);
        } catch (e) {
          log("job_error", { job: name, error: errorText(e) });
        }
      };
      if (due.five) await run("snapshot", () => fiveMinutes(this.env, slot5));
      if (due.hour) await run("hourly", () => hourly(this.env));
      if (due.day) await run("daily", () => daily(this.env, now));
    } finally {
      this.jobsRunning = false;
    }
    return ran;
  }

  /**
   * Run one job now (admin), under the same lock as the scheduled ones: a job already running is waited for,
   * up to a minute. Its schedule is left as it is.
   */
  async runJob(job: JobName): Promise<{ ok: boolean; job: JobName; ran?: string[]; busy?: boolean; error?: string; errors?: string[] }> {
    for (let i = 0; this.jobsRunning && i < 120; i++) await new Promise((r) => setTimeout(r, 500));
    if (this.jobsRunning) return { ok: false, job, busy: true };
    this.jobsRunning = true;
    const ran: string[] = [];
    try {
      if (!(await this.ensureGapChecked())) return { ok: false, job, ran, error: "could not check for blocks an older version ingested; see replay_gap_error in the logs" };
      await this.resetAfterReplay(ran);
      const now = Math.floor(Date.now() / 1000);
      // Steps that failed inside the job (it carries on past them) are listed, not thrown.
      let errors: string[] = [];
      if (job === "snapshot") errors = (await fiveMinutes(this.env, now)).errors;
      else if (job === "hourly") await hourly(this.env);
      else await daily(this.env, now);
      ran.push(job);
      return { ok: true, job, ran, ...(errors.length ? { errors } : {}) };
    } catch (e) {
      log("job_error", { job, error: errorText(e) });
      return { ok: false, job, ran, error: errorText(e) };
    } finally {
      this.jobsRunning = false;
    }
  }

  /** Make sure the loop runs (called by the 5-minute cron). */
  async kick(): Promise<boolean> {
    const s = await this.state();
    if (s.paused) return false;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm < Date.now() - 60_000) {
      await this.ctx.storage.setAlarm(Date.now() + 100);
      return true;
    }
    return false;
  }

  /** Status also restarts a stopped loop, so any API call to /v1/status revives the scanner. */
  async status() {
    await this.kick();
    const s = await this.state();
    return { ...s, alarm: await this.ctx.storage.getAlarm() };
  }

  async pause() {
    const s = await this.state();
    s.paused = true;
    await this.save(s);
    await this.ctx.storage.deleteAlarm();
    return this.status();
  }

  async resume() {
    const s = await this.state();
    s.paused = false;
    s.consecutiveErrors = 0;
    await this.save(s);
    await this.ctx.storage.setAlarm(Date.now() + 100);
    return this.status();
  }

  /**
   * Move the cursor back to `block`: the scanner re-ingests everything after it, in order.
   * Event tables are idempotent and state tables converge, because every operation is re-applied up to head.
   */
  async rewind(block: number) {
    const r = await this.env.DB.prepare(`SELECT ts FROM blocks WHERE num = ?`).bind(block).first<{ ts: number }>();
    await setCursor(this.env.DB, block, r?.ts ?? null);
    const s = await this.state();
    s.nextBatch = 0;
    await this.save(s);
    if (!s.paused) await this.ctx.storage.setAlarm(Date.now() + 100);
    log("rewind", { block });
    return this.status();
  }
}
