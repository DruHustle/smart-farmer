import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
}

for (const acknowledgementAllowed of [false, true]) {
  test(
    acknowledgementAllowed
      ? "maintained hardware gateway writes once after an accepted cloud acknowledgement"
      : "maintained hardware gateway never writes when the cloud refuses a revoked command acknowledgement",
    { timeout: 15000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "farmer-gateway-ack-"));
      const configurationHash = "a".repeat(64);
      const command = { id: randomUUID(), command: "start", expiresAt: new Date(Date.now() + 60000).toISOString(), configurationHash, source: "http" };
      const writes = [], results = [];
      let reads = 0, dispatches = 0, running = false, handlerError, child, exited;
      const device = createServer(async (req, res) => {
        res.setHeader("content-type", "application/json");
        try {
          if (req.method === "GET" && req.url === "/telemetry") {
            reads++;
            res.end(JSON.stringify({ running, interlock_ok: true }));
            return;
          }
          assert.equal(req.method, "POST");
          assert.equal(req.url, "/start");
          let body = "";
          for await (const chunk of req) body += chunk;
          const value = JSON.parse(body);
          writes.push({ value, key: req.headers["idempotency-key"] });
          running = value.value;
          res.end("{}");
        } catch (error) {
          handlerError = error;
          res.writeHead(500).end("{}");
        }
      });
      const cloud = createServer(async (req, res) => {
        res.setHeader("content-type", "application/json");
        try {
          assert.equal(req.method, "POST");
          assert.equal(req.headers.authorization, "Bearer " + "x".repeat(43));
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const body = JSON.parse(raw);
          if (["/v1/edge/telemetry", "/v1/edge/observations"].includes(req.url)) {
            assert.equal(body.configurationHash, configurationHash);
            res.end("{}");
          } else if (req.url === "/v1/edge/commands/next") {
            dispatches++;
            res.end(JSON.stringify({ command: dispatches === 1 ? command : null }));
          } else {
            assert.equal(req.url, "/v1/edge/commands/" + command.id + "/result");
            results.push(body);
            if (body.status === "acknowledged") {
              res.writeHead(acknowledgementAllowed ? 200 : 409).end(JSON.stringify(
                acknowledgementAllowed ? { status: "acknowledged" } : { error: "command_terminal" },
              ));
            } else {
              assert.equal(body.status, "confirmed");
              res.end(JSON.stringify(body));
              setImmediate(() => child.kill("SIGTERM"));
            }
          }
        } catch (error) {
          handlerError = error;
          res.writeHead(500).end("{}");
        }
      });
      try {
        const deviceUrl = await listen(device), cloudUrl = await listen(cloud);
        const configPath = join(directory, "config.json");
        await writeFile(configPath, JSON.stringify({
          version: 1, configurationHash, protocol: "http", pollMs: 1000,
          connection: { url: deviceUrl, telemetryPath: "/telemetry", allowInsecure: true },
          telemetry: [{ name: "running", unit: "boolean", address: "running" }, { name: "interlock_ok", unit: "boolean", address: "interlock_ok" }],
          commands: [{ name: "start", address: "/start", value: true }],
        }), { mode: 0o600 });
        child = spawn(process.execPath, [fileURLToPath(new URL("../src/hardware-gateway.mjs", import.meta.url))], {
          env: { ...process.env, NODE_ENV: "test", API_URL: cloudUrl, ASSET_GATEWAY_TOKEN: "x".repeat(43), GATEWAY_CONFIG: configPath, GATEWAY_STATE_DIR: join(directory, "state") },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let logs = "";
        for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { logs = (logs + chunk).slice(-8000); });
        exited = once(child, "exit");
        const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
        let outcome;
        try { outcome = await exited; } finally { clearTimeout(timer); }
        if (handlerError) throw handlerError;
        assert.deepEqual(outcome, [acknowledgementAllowed ? 0 : 1, null], logs);
        assert.equal(dispatches, 1);
        assert.equal(results[0]?.status, "acknowledged", "Fixture must reach the real pre-write acknowledgement gate");
        assert.ok(reads >= 2, "Initial telemetry and the local pre-ack interlock must both be read");
        const state = JSON.parse(await readFile(join(directory, "state", "state.json"), "utf8"));
        if (acknowledgementAllowed) {
          assert.deepEqual(writes, [{ value: { id: command.id, value: true, expiresAt: command.expiresAt }, key: command.id }]);
          assert.deepEqual(state.executions, [command.id]);
          assert.deepEqual(results[1], { status: "confirmed", feedback: { running: true, interlock_ok: true } });
        } else {
          assert.deepEqual(writes, [], "Cloud rejection must prevent every physical-protocol write");
          assert.deepEqual(state.executions, []);
          assert.equal(running, false);
          assert.equal(results.length, 1);
        }
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await exited;
        }
        for (const server of [cloud, device]) await new Promise((resolve) => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}
