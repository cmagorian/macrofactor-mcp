// HTTP and MCP checks shared by both suites. Test names and messages never include secrets.

import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { COUNTS, foodLog, workbook, workoutLog } from "./fixtures.mjs";

const TOOL_COUNT = 38;

const READ_TOOLS = [
  "data_status", "get_daily_nutrition", "get_micronutrients", "get_food_log", "get_weight_history",
  "get_expenditure", "get_steps", "get_today", "get_day", "get_targets", "get_goal_history",
  "get_adherence", "weekly_summary", "weekly_review", "get_training_volume", "get_exercise_progress",
  "get_workouts", "get_prs", "get_body_metrics", "get_program", "forecast_weight",
  "reconcile_energy_balance", "day_of_week_patterns", "get_nutrient_timing", "detect_stall",
  "micro_gap_analysis", "get_training_day_nutrition", "get_pr_alerts", "get_pending_logs",
];

// `target` is read on every call, so a suite can change target.url after a port-forward restarts.
export function api(target) {
  const request = (path, init = {}) => fetch(target.url + path, { signal: AbortSignal.timeout(120_000), ...init });
  const withToken = (path) => `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(target.ingestSecret)}`;

  async function withClient(fn) {
    const client = new Client({ name: "e2e", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${target.url}/mcp/${target.mcpToken}`)));
    try {
      return await fn(client);
    } finally {
      await client.close();
    }
  }

  // Returns the tool's text, parsed when it is JSON.
  async function call(name, args = {}) {
    const result = await withClient((c) => c.callTool({ name, arguments: args }));
    const text = result.content.map((c) => c.text).join("\n");
    assert.ok(!result.isError, `${name} failed: ${text.slice(0, 200)}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  const upload = async (body, secret = target.ingestSecret) => {
    const res = await request("/upload-export", { method: "POST", headers: { "x-ingest-secret": secret }, body });
    return { status: res.status, body: await res.text() };
  };

  return { request, withToken, withClient, call, upload };
}

// Writes nothing, so it is safe against real data.
export async function readOnlyChecks(t, target) {
  const { request, withClient, call, upload } = api(target);

  await t.test("health reports ok", async () => {
    const res = await request("/health");
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  });

  await t.test("wrong or missing MCP token is rejected", async () => {
    for (const path of ["/mcp", "/mcp/wrong-token"]) {
      assert.equal((await request(path, { method: "POST", body: "{}" })).status, 401, path);
    }
  });

  await t.test("wrong ingest secret is rejected", async () => {
    assert.equal((await upload("x", "wrong")).status, 401);
    assert.equal((await request("/pending?token=wrong")).status, 401);
    assert.equal((await request("/cron/pr-check", { method: "POST" })).status, 401);
    const ingest = await request("/ingest", { method: "POST", body: JSON.stringify({ secret: "wrong", op: "clear" }) });
    assert.equal(ingest.status, 401);
  });

  await t.test(`MCP lists ${TOOL_COUNT} tools`, async () => {
    const { tools } = await withClient((c) => c.listTools());
    assert.equal(tools.length, TOOL_COUNT);
  });

  await t.test("every read tool answers", async (group) => {
    for (const name of READ_TOOLS) await group.test(name, () => call(name));
    await group.test("search_my_foods", () => call("search_my_foods", { query: "oats" }));
  });
}

// Replaces data and empties queues. Run only against a throwaway server.
export async function writeChecks(t, target) {
  const { request, withToken, call, upload } = api(target);
  const empty = async (path) => assert.equal((await request(withToken(path))).status, 204, path);

  // Refuse to continue if the server already holds anything.
  const health = await (await request("/health")).json();
  const pending = await call("get_pending_logs");
  assert.deepEqual([health.days, pending.total_pending], [0, 0], "target is not empty, refusing to write to it");

  await t.test("uploads import, and a repeat is skipped", async () => {
    const files = { workbook: workbook(), food_log: foodLog(), workout_log: workoutLog() };
    const expected = { workbook: ["days", COUNTS.days], food_log: ["food_log", COUNTS.food_log], workout_log: ["workout_sets", COUNTS.workout_sets] };

    for (const [type, bytes] of Object.entries(files)) {
      const first = await upload(bytes);
      assert.equal(first.status, 200, first.body);
      const [key, count] = expected[type];
      assert.equal(JSON.parse(first.body)[key], count);
      assert.equal(JSON.parse((await upload(bytes)).body).skipped, true, `${type} repeat`);
    }
  });

  await t.test("bad files are rejected and data survives", async () => {
    assert.equal((await upload("a,b\n1,2\n")).status, 400);
    assert.equal((await upload("PK-not-a-zip")).status, 400);
    assert.equal((await (await request("/health")).json()).days, COUNTS.days);
  });

  await t.test("a 55 MB body is accepted and a 70 MB body is refused", async () => {
    // Many short lines, like a real CSV. One huge line exhausts memory in the header parser.
    assert.equal((await upload(Buffer.alloc(55e6, "a,b,c,d,e,f,g,h\n"))).status, 400);
    assert.equal((await upload(Buffer.alloc(70e6, "a"))).status, 413);
  });

  await t.test("reads reflect the upload", async () => {
    const status = await call("data_status");
    assert.equal(status.days.n, COUNTS.days);
    assert.equal(status.food_log.n, COUNTS.food_log);
    assert.ok((await call("get_daily_nutrition")).length > 0);
  });

  await t.test("today feed round trip", async () => {
    const res = await request(withToken("/today?date=2000-01-01&energy=1850&protein=140"), { method: "POST" });
    assert.equal(res.status, 200);
    assert.equal((await call("get_today", { date: "2000-01-01" })).consumed.calories, 1850);
  });

  await t.test("food queue: log, pull, confirm", async () => {
    await call("log_food", { name: "E2E toast", calories: 200 });
    const food = await (await request(withToken("/pending"))).json();
    assert.equal(food.name, "E2E toast");
    const ack = await request(withToken(`/today?date=2000-01-01&energy=200&ack_id=${food._pending_id}`), { method: "POST" });
    assert.equal((await ack.json()).ack, "ok");
    await empty("/pending");
  });

  await t.test("water and weight queues", async () => {
    await call("log_water", { ml: 500 });
    await call("log_weight", { kg: 80 });
    assert.equal(await (await request(withToken("/pending-water"))).text(), "500");
    assert.equal(await (await request(withToken("/pending-weight"))).text(), "80");
    await empty("/pending-water");
    await empty("/pending-weight");
  });

  await t.test("batch queue: claim and ack", async () => {
    await call("log_foods_batch", { items: [{ name: "A", calories: 100 }, { name: "B", calories: 200 }] });
    const batch = await (await request(withToken("/pending-batch"))).json();
    assert.equal(batch.count, 2);
    const ack = () => request(withToken(`/ack-batch?id=${batch.batch_id}`), { method: "POST" });
    assert.equal((await ack()).status, 200);
    assert.equal((await ack()).status, 404);
  });

  await t.test("cancel-pending clears a queue", async () => {
    await call("log_water", { ml: 100 });
    const res = await request(withToken("/cancel-pending?queue=water"), { method: "DELETE" });
    assert.equal((await res.json()).water, 1);
    await empty("/pending-water");
  });
}
