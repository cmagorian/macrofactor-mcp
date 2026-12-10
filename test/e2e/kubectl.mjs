import { execFileSync, spawn } from "node:child_process";

export function kubectl(args, input) {
  return execFileSync("kubectl", ["--request-timeout=30s", ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
}

// Forwards a free local port to the service and resolves once it is listening.
export function portForward(namespace, service) {
  const child = spawn("kubectl", ["-n", namespace, "port-forward", `svc/${service}`, ":80"]);
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`port-forward timed out: ${stderr}`)), 30_000);
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      const port = String(d).match(/127\.0\.0\.1:(\d+)/)?.[1];
      if (!port) return;
      clearTimeout(timer);
      resolve({ url: `http://127.0.0.1:${port}`, close: () => child.kill() });
    });
    child.on("exit", (code) => reject(new Error(`port-forward exited ${code}: ${stderr}`)));
  });
}
