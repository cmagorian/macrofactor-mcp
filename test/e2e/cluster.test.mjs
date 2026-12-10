// Full end-to-end run in a throwaway namespace on the current kubectl context.
// Deploys the manifests in k8s/ (all but the Ingress), exercises every path, then deletes the
// namespace. The real `macrofactor` namespace is never touched.
//
//   npm run e2e:cluster
//
// MF_E2E_KEEP=1 leaves the namespace in place for debugging.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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

// nfs-client retains volumes. Mark the test's own volumes for removal with their claims.
function releaseVolumes() {
  for (const claim of ["macrofactor-data-nfs", "macrofactor-backups"]) {
    try {
      const volume = k("get", "pvc", claim, "-o", "jsonpath={.spec.volumeName}").trim();
      if (volume) kubectl(["patch", "pv", volume, "-p", '{"spec":{"persistentVolumeReclaimPolicy":"Delete"}}']);
    } catch (e) {
      console.log(`could not mark the ${claim} volume for removal: ${e.message}`);
    }
  }
}

function cleanup() {
  forward?.close();
  if (work) rmSync(work, { recursive: true, force: true });
  if (!created) return;
  created = false;
  if (process.env.MF_E2E_KEEP) return console.log(`kept namespace ${NAMESPACE}`);
  releaseVolumes();
  kubectl(["delete", "namespace", NAMESPACE, "--wait=false"]);
  console.log(`deleted namespace ${NAMESPACE}`);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => (cleanup(), process.exit(130)));

// Retries a short kubectl wait, so each attempt stays inside the request timeout. The long
// total covers a node pulling the image for the first time.
function waitFor(...args) {
  for (let attempt = 0; attempt < 9; attempt++) {
    try {
      return k(...args, "--timeout=25s");
    } catch {}
  }
  console.log(k("get", "pods,pvc"));
  console.log(k("get", "events", "--sort-by=.lastTimestamp"));
  assert.fail(`timed out: kubectl ${args.join(" ")}`);
}

const waitForRollout = () => waitFor("rollout", "status", DEPLOYMENT);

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

    await t.test("keeps the database on NFS without WAL", () => {
      assert.match(k("exec", DEPLOYMENT, "--", "sh", "-c", "grep ' /data ' /proc/mounts"), / nfs4? /);
      assert.match(k("logs", DEPLOYMENT), /journal DELETE/);
    });

    await t.test("runs as a non-root user", () => {
      assert.equal(k("exec", DEPLOYMENT, "--", "id", "-u").trim(), "1000");
    });

    await writeChecks(t, target);

    // Sent from inside the cluster, because kubectl port-forward can stall on bodies this large.
    await t.test("a 55 MB body is accepted and a 70 MB body is refused", () => {
      const script = `
        const send = (size) => fetch("http://macrofactor-mcp/upload-export", {
          method: "POST",
          headers: { "x-ingest-secret": process.env.INGEST_SECRET },
          body: Buffer.alloc(size, "a,b,c,d,e,f,g,h\\n"),
          signal: AbortSignal.timeout(20000),
        }).then((r) => r.status);
        (async () => console.log(await send(55e6), await send(70e6)))();
      `;
      assert.equal(k("exec", DEPLOYMENT, "--", "node", "-e", script).trim(), "400 413");
    });
    await readOnlyChecks(t, target);

    await t.test("the CronJob reaches the server", () => {
      k("create", "job", "pr-check-e2e", "--from=cronjob/macrofactor-pr-check");
      waitFor("wait", "job/pr-check-e2e", "--for=condition=complete");
      assert.match(k("logs", "job/pr-check-e2e"), /^200 /);
    });

    // Asynchronous, so open connections are still serviced while the script runs.
    const restoreScript = async (...args) => (await promisify(execFile)(
      fileURLToPath(new URL("../../scripts/restore.sh", import.meta.url)),
      args,
      { env: { ...process.env, NAMESPACE } },
    )).stdout;

    await t.test("a backup restores deleted data", async () => {
      k("create", "job", "backup-e2e", "--from=cronjob/macrofactor-backup");
      waitFor("wait", "job/backup-e2e", "--for=condition=complete");
      const file = k("logs", "job/backup-e2e").match(/macrofactor-\d{8}T\d{6}Z\.db/)?.[0];
      assert.ok(file, "the backup job reported no file");
      assert.ok((await restoreScript()).includes(file), "the backup is not listed");

      const { request } = api(target);
      const days = async () => (await (await request("/health")).json()).days;
      await request("/ingest", { method: "POST", body: JSON.stringify({ secret: target.ingestSecret, op: "clear", tables: ["days"] }) });
      assert.equal(await days(), 0);

      forward.close();
      await restoreScript(file);
      waitForRollout();
      forward = await portForward(NAMESPACE, "macrofactor-mcp");
      target.url = forward.url;
      assert.equal(await days(), COUNTS.days);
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
