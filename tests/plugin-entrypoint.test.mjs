import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { Rpc } from "@opencode/plugin/rpc";
import plugin, { consumeEventStream } from "../dist/index.js";
import { RotationRpc } from "../dist/rpc.js";
import { rpcFixture } from "./rpc-fixture.mjs";

test("local directory exposes the server entrypoint independently of the TUI", () => {
  assert.equal(fs.readFileSync(new URL("../index.ts", import.meta.url), "utf8"), 'export { default } from "./src/index.js";\n');
});

test("default entrypoint exports an OpenCode v2 plugin", () => {
  assert.equal(plugin.id, "opencode-key-rotator");
  assert.equal(typeof plugin.setup, "function");
  assert.deepEqual(Object.keys(plugin).sort(), ["id", "setup"]);
});

test("the portable rotation contract is identical to the SDK-defined server contract", () => {
  assert.equal(Rpc.define(RotationRpc), RotationRpc);
});

test("event processing continues after a sanitized handler failure", async () => {
  const controller = new AbortController();
  const handled = [];
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));

  try {
    await consumeEventStream(
      {},
      { rotation: { enabled: true, patterns: [] } },
      (async function* () {
        yield { type: "session.error", data: { sessionID: "failed" } };
        yield { type: "session.retry.scheduled", data: { sessionID: "valid" } };
      })(),
      controller.signal,
      async (_ctx, _config, event) => {
        handled.push(event.data.sessionID);
        if (event.data.sessionID === "failed") throw new Error("Bearer secret-token api_key=also-secret");
      },
    );
  } finally {
    console.warn = originalWarn;
  }

  assert.deepEqual(handled, ["failed", "valid"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Bearer \[redacted\] api_key=\[redacted\]/);
  assert.doesNotMatch(warnings[0], /secret-token|also-secret/);
});

test("cleanup aborts and awaits the event subscription before reload", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-key-rotator-plugin-"));
  const previousConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  let activeSubscriptions = 0;
  const signals = [];
  const bus = rpcFixture();
  const context = {
    rpc: bus.rpc,
    event: {
      subscribe: ({ signal }) => {
        signals.push(signal);
        return (async function* () {
          activeSubscriptions += 1;
          try {
            await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          } finally {
            activeSubscriptions -= 1;
          }
        })();
      },
    },
    session: {},
  };

  try {
    const cleanup = await plugin.setup(context);
    assert.equal(activeSubscriptions, 1);
    await cleanup();
    assert.equal(bus.registrations(), 0);
    assert.equal(signals[0].aborted, true);
    assert.equal(activeSubscriptions, 0);

    const reloadCleanup = await plugin.setup(context);
    assert.equal(activeSubscriptions, 1);
    assert.notEqual(signals[1], signals[0]);
    await reloadCleanup();
    assert.equal(bus.registrations(), 0);
    assert.equal(activeSubscriptions, 0);
  } finally {
    if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousConfigHome;
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});
