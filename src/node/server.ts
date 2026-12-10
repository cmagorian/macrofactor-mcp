// Node entrypoint. Serves the Fetch-style handler from ../index over node:http.

import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname } from "node:path";

import worker, { type Env } from "../index";
import { backupDatabase } from "./backup";
import { D1Database } from "./d1";

const DB_PATH = process.env.DB_PATH || "/data/macrofactor.db";
const JOURNAL_MODE = process.env.SQLITE_JOURNAL_MODE || "WAL";
if (JOURNAL_MODE !== "WAL" && JOURNAL_MODE !== "DELETE") throw new Error("SQLITE_JOURNAL_MODE must be WAL or DELETE");
const PORT = Number(process.env.PORT || 8080);
const BACKUP_DIR = process.env.BACKUP_DIR;
const BACKUP_KEEP = Math.max(1, Math.floor(Number(process.env.BACKUP_KEEP)) || 14);
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_DISCARD_BYTES = 2 * MAX_BODY_BYTES;
const SHUTDOWN_TIMEOUT_MS = 25_000;

mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new D1Database(DB_PATH, JOURNAL_MODE);

// Resolves from both src/node and dist/node.
db.applySchema(readFileSync(new URL("../../schema.sql", import.meta.url), "utf8"));

const env: Env = {
  DB: db,
  INGEST_SECRET: process.env.INGEST_SECRET || "",
  MCP_TOKEN: process.env.MCP_TOKEN || undefined,
  PUSHCUT_WEBHOOK_URL: process.env.PUSHCUT_WEBHOOK_URL || undefined,
  PUSHCUT_WATER_WEBHOOK_URL: process.env.PUSHCUT_WATER_WEBHOOK_URL || undefined,
  PUSHCUT_WEIGHT_WEBHOOK_URL: process.env.PUSHCUT_WEIGHT_WEBHOOK_URL || undefined,
  PUSHCUT_BATCH_WEBHOOK_URL: process.env.PUSHCUT_BATCH_WEBHOOK_URL || undefined,
  PUSHCUT_PR_WEBHOOK_URL: process.env.PUSHCUT_PR_WEBHOOK_URL || undefined,
};

// Background work started with waitUntil. Shutdown waits for it.
const background = new Set<Promise<unknown>>();
const ctx: ExecutionContext = {
  waitUntil(promise) {
    const tracked = promise
      .catch((e) => console.error("background task failed:", e))
      .finally(() => background.delete(tracked));
    background.add(tracked);
  },
};

class BodyTooLarge extends Error {}

// The body is read only when a handler asks for it, so auth failures never buffer an upload.
function toRequest(req: IncomingMessage, onTooLarge: () => void): Request {
  const method = req.method || "GET";
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);

  let body: ReadableStream<Uint8Array> | undefined;
  if (method !== "GET" && method !== "HEAD") {
    let chunks: AsyncIterator<Buffer> | undefined;
    let size = 0;
    body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          chunks ??= req.iterator({ destroyOnReturn: false })[Symbol.asyncIterator]();
          const { done, value } = await chunks.next();
          if (done) return controller.close();
          size += value.length;
          if (size > MAX_BODY_BYTES) {
            onTooLarge();
            throw new BodyTooLarge("request body too large");
          }
          controller.enqueue(value);
        },
      },
      { highWaterMark: 0 },
    );
  }

  return new Request(`http://localhost${req.url}`, { method, headers, body, duplex: "half" } as RequestInit);
}

// Reads off whatever a handler left unread. A client still sending when the socket closes
// gets a broken pipe in place of the response.
async function discardBody(req: IncomingMessage): Promise<void> {
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if ((size += chunk.length) > MAX_DISCARD_BYTES) return;
    }
  } catch {
    // The client went away.
  }
}

// Jobs that Kubernetes CronJobs trigger. pr-check stands in for the Worker's scheduled().
const CRON_JOBS: Record<string, () => Promise<Response>> = {
  "/cron/pr-check": async () => {
    await worker.scheduled(undefined, env, ctx);
    return Response.json({ ok: true });
  },
  "/cron/backup": async () => {
    if (!BACKUP_DIR) return Response.json({ error: "BACKUP_DIR is not set" }, { status: 503 });
    try {
      return Response.json({ ok: true, file: await backupDatabase(db, BACKUP_DIR, BACKUP_KEEP) });
    } catch (e) {
      console.error("backup failed:", e);
      return Response.json({ error: "backup failed" }, { status: 500 });
    }
  },
};

async function runCronJob(request: Request, job: () => Promise<Response>): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "POST only" }, { status: 405 });
  if (!env.INGEST_SECRET || request.headers.get("x-ingest-secret") !== env.INGEST_SECRET) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  return job();
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let tooLarge = Number(req.headers["content-length"] || 0) > MAX_BODY_BYTES;
  let response: Response | undefined;

  if (!tooLarge) {
    const request = toRequest(req, () => (tooLarge = true));
    const job = CRON_JOBS[new URL(request.url).pathname];
    response = job ? await runCronJob(request, job) : await worker.fetch(request, env, ctx);
  }
  if (tooLarge || !response) response = Response.json({ error: "request body too large" }, { status: 413 });

  const payload = Buffer.from(await response.arrayBuffer());
  const headers = Object.fromEntries(response.headers);
  if (response.status !== 204) headers["content-length"] = String(payload.length);

  if (!req.complete) await discardBody(req);

  // A body too big to read off ends the connection.
  if (!req.complete) headers["connection"] = "close";

  res.writeHead(response.status, headers);
  res.end(payload);
}

const server = createServer((req, res) => {
  handle(req, res).catch((e) => {
    // The URL is not logged because it can carry a secret.
    console.error("request failed:", e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "internal" }));
  });
});

server.listen(PORT, () => {
  console.log(`listening on :${PORT}, database ${DB_PATH}, journal ${JOURNAL_MODE}`);
  if (!env.INGEST_SECRET) console.warn("INGEST_SECRET is unset, so every ingest and queue endpoint returns 401");
  if (!env.MCP_TOKEN) console.warn("MCP_TOKEN is unset, so /mcp is open to anyone who can reach this server");
});

let stopping = false;
function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, draining`);
  setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();

  server.close(async () => {
    while (background.size) await Promise.all(background);
    db.close();
    process.exit(0);
  });
  server.closeIdleConnections();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
