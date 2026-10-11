// tower-core: the scanner Durable Object, the scheduled jobs and the job queue.
// It has no public route: the API Worker reaches it through a service binding for admin calls.

import {
  buildReport, ChainClient, ingest, loadConfig, recompute, recomputeHistory, REPORT_KINDS, type ReportKind, type ReportPeriod,
} from "@tower/core";
import { WorkerEntrypoint } from "cloudflare:workers";
import { log, type Env, type Job } from "./env";

/** Queues accept at most 100 messages per sendBatch. */
async function sendAll(queue: Queue<Job>, parts: { body: Job }[]) {
  for (let i = 0; i < parts.length; i += 100) await queue.sendBatch(parts.slice(i, i + 100));
}
import { Scanner, type JobName } from "./scanner";
import { archiveReport } from "./jobs";

export { Scanner };

const scanner = (env: Env) => env.SCANNER.get(env.SCANNER.idFromName("main")) as unknown as DurableObjectStub<Scanner>;

export default class TowerCore extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    return new Response("tower-core has no public routes; use the API worker", { status: 404 });
  }

  // The crons are a safety net: they restart the scanner loop if it stopped, and run any job that is due.
  // The loop itself runs the jobs on time, so a missing or late cron changes nothing.
  override async scheduled(): Promise<void> {
    const stub = scanner(this.env);
    await stub.kick();
    await stub.runDue();
  }

  override async queue(batch: MessageBatch<Job>): Promise<void> {
    const cfg = loadConfig(this.env);
    for (const msg of batch.messages) {
      const job = msg.body;
      try {
        if (job.type === "recompute" && job.metric === "account_history") {
          const r = await recomputeHistory(this.env.DB, job.from, job.to);
          log("recompute_done", { ...job, ...r });
        } else if (job.type === "recompute") {
          // Large ranges are split so each message stays within one invocation's limits.
          const span = 3 * 86400;
          if (job.to - job.from > span && this.env.JOBS) {
            const parts: { body: Job }[] = [];
            for (let f = job.from; f < job.to; f += span) parts.push({ body: { type: "recompute", from: f, to: Math.min(job.to, f + span), metric: job.metric } });
            await sendAll(this.env.JOBS, parts);
          } else {
            const r = await recompute(this.env.DB, cfg, job.from, job.to, job.metric);
            log("recompute_done", { ...job, ...r });
          }
        } else if (job.type === "replay") {
          const span = 2000;
          if (job.to - job.from >= span && this.env.JOBS) {
            const parts: { body: Job }[] = [];
            for (let f = job.from; f <= job.to; f += span) parts.push({ body: { type: "replay", from: f, to: Math.min(job.to, f + span - 1) } });
            await sendAll(this.env.JOBS, parts);
          } else {
            const client = new ChainClient(cfg.nodes, { log });
            let from = job.from;
            while (from <= job.to) {
              const r = await ingest(this.env.DB, client, cfg, { replay: { from, to: job.to }, log, deadlineMs: 25_000 });
              if (!r.to || r.to < from) break;
              from = r.to + 1;
            }
            log("replay_done", job);
          }
        }
        msg.ack();
      } catch (e) {
        log("job_error", { job, error: String((e as Error).message ?? e) });
        msg.retry({ delaySeconds: 60 });
      }
    }
  }

  // ---- RPC for the API worker (service binding) ----
  async scannerStatus() {
    return scanner(this.env).status();
  }
  async scannerPause() {
    return scanner(this.env).pause();
  }
  async scannerResume() {
    return scanner(this.env).resume();
  }
  async scannerRewind(block: number) {
    return scanner(this.env).rewind(block);
  }
  /** A report built now (the API serves stored reports itself, and asks here for open periods). */
  async liveReport(kind: ReportKind, period: ReportPeriod, start: number) {
    return buildReport(this.env.DB, loadConfig(this.env), kind, period, start);
  }
  /** Replace stored reports of one period (all kinds, or one), e.g. after a replay fixed the data. */
  async rebuildReport(kind: ReportKind | null, period: ReportPeriod, start: number) {
    const cfg = loadConfig(this.env);
    const kinds = kind ? [kind] : REPORT_KINDS;
    const out: string[] = [];
    for (const k of kinds) {
      const r = await buildReport(this.env.DB, cfg, k, period, start);
      if (!r.json.complete) continue; // an open period is never stored, and a stored one is kept
      const json = JSON.stringify(r.json);
      await this.env.DB.prepare(
        `INSERT INTO reports (kind, period, bucket, json, md, created_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(kind, period, bucket) DO UPDATE SET json = excluded.json, md = excluded.md, created_at = excluded.created_at`,
      ).bind(k, period, start, json, r.md, Math.floor(Date.now() / 1000)).run();
      await archiveReport(this.env, k, period, start, json, r.md);
      out.push(k);
    }
    return { rebuilt: out, period, start };
  }
  /** Run a job now, through the scanner so it never overlaps a scheduled one. */
  async runNow(job: JobName) {
    const stub = scanner(this.env);
    await stub.kick();
    return stub.runJob(job);
  }
}
