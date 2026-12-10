// Full end-to-end run in a throwaway namespace on the current kubectl context.
// Deploys the manifests in k8s/ (all but the Ingress), exercises every path, then deletes the
// namespace. The real `macrofactor` namespace is never touched.
//
//   npm run e2e:cluster
//
// MF_E2E_KEEP=1 leaves the namespace in place for debugging.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { api, readOnlyChecks, writeChecks } from "./checks.mjs";
import { COUNTS } from "./fixtures.mjs";
import { kubectl, portForward } from "./kubectl.mjs";

const NAMESPACE = `macrofactor-e2e-${randomBytes(3).toString("hex")}`;
const DEPLOYMENT = "deployment/macrofactor-mcp";

const target = { ingestSecret: randomBytes(24).toString("hex"), mcpToken: randomBytes(24).toString("hex") };
const k = (...args) => kubectl(["-n", NAMESPACE, ...args]);

let forward;
let created = false;
let work;

function cleanup() {
  forward?.close();
  if (work) rmSync(work, { recursive: true, force: true });
  if (!created) return;
  created = false;
  if (process.env.MF_E2E_KEEP) return console.log(`kept namespace ${NAMESPACE}`);
  kubectl(["delete", "namespace", NAMESPACE, "--wait=false"]);
  console.log(`deleted namespace ${NAMESPACE}`);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => (cleanup(), process.exit(130)));

// Waits in short steps, so each stays inside kubectl's request timeout.
function waitForRollout() {
  for (let attempt = 0; attempt < 9; attempt++) {
    try {
      return k("rollout", "status", DEPLOYMENT, "--timeout=25s");
    } catch {}
  }
  console.log(k("get", "pods,pvc"));
  console.log(k("get", "events", "--sort-by=.lastTimestamp"));
  assert.fail("deployment did not become ready");
}

// There is no current context when kubectl runs inside a pod.
function contextName() {
  try {
    return kubectl(["config", "current-context"]).trim();
  } catch {
    return "in-cluster";
  }
}

console.log(`context ${contextName()}, namespace ${NAMESPACE}`);

// One parent test, so cleanup runs only after every step has finished.
await test("cluster end to end", async (t) => {
  try {
    await t.test("deploys from the manifests", async () => {
      kubectl(["create", "namespace", NAMESPACE]);
      created = true;

      kubectl(["apply", "-f", "-"], JSON.stringify({
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "macrofactor-secrets", namespace: NAMESPACE },
        stringData: { INGEST_SECRET: target.ingestSecret, MCP_TOKEN: target.mcpToken },
      }));

      // A copy of k8s/ without the Namespace and Ingress, pointed at the throwaway namespace.
      work = mkdtempSync(join(tmpdir(), "mf-e2e-"));
      cpSync(fileURLToPath(new URL("../../k8s", import.meta.url)), work, { recursive: true });
      const file = join(work, "kustomization.yaml");
      const kustomization = readFileSync(file, "utf8")
        .replace(/^namespace: .*$/m, `namespace: ${NAMESPACE}`)
        .replace(/^ {2}- (namespace|ingress)\.yaml\n/gm, "");
      writeFileSync(file, kustomization);
      kubectl(["apply", "-k", work]);

      waitForRollout();
      forward = await portForward(NAMESPACE, "macrofactor-mcp");
      target.url = forward.url;
    });

    // Nothing below can run without a deployment.
    if (!target.url) return;

    await t.test("runs as a non-root user", () => {
      assert.equal(k("exec", DEPLOYMENT, "--", "id", "-u").trim(), "1000");
    });

    await writeChecks(t, target);
    await readOnlyChecks(t, target);

    await t.test("the CronJob reaches the server", () => {
      k("create", "job", "pr-check-e2e", "--from=cronjob/macrofactor-pr-check");
      try {
        kubectl(["-n", NAMESPACE, "wait", "job/pr-check-e2e", "--for=condition=complete", "--timeout=25s"]);
      } catch (e) {
        console.log(k("logs", "job/pr-check-e2e"));
        throw e;
      }
      assert.match(k("logs", "job/pr-check-e2e"), /^200 /);
    });

    await t.test("data survives a restart", async () => {
      forward.close();
      k("rollout", "restart", DEPLOYMENT);
      waitForRollout();
      forward = await portForward(NAMESPACE, "macrofactor-mcp");
      target.url = forward.url;
      assert.equal((await (await api(target).request("/health")).json()).days, COUNTS.days);
    });
  } finally {
    cleanup();
  }
});
