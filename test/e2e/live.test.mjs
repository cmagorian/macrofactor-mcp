// Read-only checks against the deployed server, through its Ingress.
//
//   MF_URL=https://<host> npm run e2e
//
// Secrets come from MF_INGEST_SECRET and MF_MCP_TOKEN, or from the cluster secret.

import assert from "node:assert/strict";
import { test } from "node:test";

import { readOnlyChecks } from "./checks.mjs";
import { kubectl } from "./kubectl.mjs";

const url = (process.env.MF_URL || "").replace(/\/$/, "");
assert.ok(url, "set MF_URL to the server's address, e.g. MF_URL=https://<host>");

function clusterSecret() {
  const { data } = JSON.parse(kubectl(["-n", "macrofactor", "get", "secret", "macrofactor-secrets", "-o", "json"]));
  const decode = (key) => Buffer.from(data[key], "base64").toString("utf8");
  return { ingestSecret: decode("INGEST_SECRET"), mcpToken: decode("MCP_TOKEN") };
}

const fromEnv = { ingestSecret: process.env.MF_INGEST_SECRET, mcpToken: process.env.MF_MCP_TOKEN };
const target = { url, ...(fromEnv.ingestSecret && fromEnv.mcpToken ? fromEnv : clusterSecret()) };

await test("live deployment", async (t) => {
  await t.test("served over HTTPS with a trusted certificate", async () => {
    assert.ok(url.startsWith("https://"), "MF_URL is not https");
    await fetch(`${url}/health`);
  });

  await t.test("plain HTTP does not reach the server", async () => {
    const res = await fetch(`${url.replace(/^https:/, "http:")}/health`, { redirect: "manual", signal: AbortSignal.timeout(10_000) })
      .catch(() => null);
    assert.notEqual(res?.status, 200);
  });

  await readOnlyChecks(t, target);
});
