import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import plugin from "../dist/index.js";
import { DEFAULT_ROTATION_PATTERNS } from "../dist/config.js";
import { createKeyStore } from "../dist/key-store.js";
import { handleEvent } from "../dist/server.js";
import { DatabaseSync } from "../dist/sqlite.js";
import { rpcFixture } from "./rpc-fixture.mjs";

const config = { rotation: { enabled: true, patterns: DEFAULT_ROTATION_PATTERNS.map((pattern) => new RegExp(pattern, "i")) } };
const context = () => ({ session: { get: async () => ({ model: { providerID: "openai" } }) }, rpc: rpcFixture().rpc });
const event = (attempt = 1) => ({
  type: "session.retry.scheduled",
  data: { sessionID: "session-concurrency", assistantMessageID: "message-concurrency", attempt, error: { message: "usage limit" } },
});

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rotator-concurrency-"));
  const dataDir = path.join(base, "opencode");
  fs.mkdirSync(dataDir);
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.exec(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
  );
  for (const label of ["A", "B", "C", "D"]) {
    db.prepare("INSERT INTO credential VALUES (?, 'openai', ?, ?, NULL, NULL, ?, 1, 1)").run(
      label,
      label,
      JSON.stringify({ type: "key", key: `fixture-${label}` }),
      label === "A" ? 1 : 0,
    );
  }
  db.close();
  const saved = Object.fromEntries(
    ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_DIR", "OPENCODE_DB"].map((key) => [key, process.env[key]]),
  );
  process.env.XDG_DATA_HOME = base;
  process.env.XDG_CONFIG_HOME = base;
  process.env.OPENCODE_CONFIG_DIR = base;
  delete process.env.OPENCODE_DB;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  return createKeyStore(dataDir);
}

test("five contexts reserve one incident before provider lookup", async (t) => {
  const store = fixture(t);
  await Promise.all(Array.from({ length: 5 }, () => handleEvent(context(), config, structuredClone(event()))));
  assert.equal(store.readActiveAliases().openai, "B");
  const entries = fs.readFileSync(store.paths.rotationLogFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(entries.filter((entry) => entry.decision === "rotated_on_retry").length, 1);
});

test("three distinct attempts and their copies rotate A through D", async (t) => {
  const store = fixture(t);
  const ctx = context();
  for (const attempt of [1, 2, 3]) {
    await handleEvent(ctx, config, event(attempt));
    await handleEvent(context(), config, structuredClone(event(attempt)));
    assert.equal(store.readActiveAliases().openai, ["B", "C", "D"][attempt - 1]);
  }
});

test("CAS never rotates from a credential other than the failed one", (t) => {
  const store = fixture(t);
  const other = createKeyStore(store.paths.dataDir);
  const available = ["A", "B", "C", "D"];
  const expected = store.readActiveState().providers.openai.credentialID;
  assert.equal(other.switchProviderKeyToNext("openai", available, expected).activeAlias, "B");
  assert.deepEqual(store.switchProviderKeyToNext("openai", available, expected), { skipped: "active_changed" });
  assert.equal(store.readActiveAliases().openai, "B");
});

test("simultaneous setups share a subscription and transfer ownership on partial cleanup", async (t) => {
  const store = fixture(t);
  let subscriptions = 0;
  let maximum = 0;
  const signals = [];
  const bus = rpcFixture();
  const makeContext = () => ({
    ...context(),
    rpc: bus.rpc,
    event: {
      subscribe: ({ signal }) => {
        signals.push(signal);
        return (async function* () {
          subscriptions += 1;
          maximum = Math.max(maximum, subscriptions);
          try {
            yield structuredClone(event());
            if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          } finally {
            subscriptions -= 1;
          }
        })();
      },
    },
  });
  const cleanups = await Promise.all([plugin.setup(makeContext()), plugin.setup(makeContext())]);
  try {
    assert.equal(subscriptions, 1);
    for (let i = 0; i < 10; i += 1) await new Promise(setImmediate);
    assert.equal(store.readActiveAliases().openai, "B");
    assert.equal(bus.notices.length, 1);
    await cleanups[0]();
    assert.equal(signals[0].aborted, true);
    assert.equal(subscriptions, 1);
    assert.equal(maximum, 1);
    for (let i = 0; i < 10; i += 1) await new Promise(setImmediate);
    assert.equal(store.readActiveAliases().openai, "B");
    assert.equal(bus.notices.length, 1);
  } finally {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  }
  assert.equal(subscriptions, 0);
  assert.equal(bus.registrations(), 0);
});

test("CAS preserves a manual change made while provider inference is pending", async (t) => {
  const store = fixture(t);
  let resolveProvider;
  const provider = new Promise((resolve) => {
    resolveProvider = resolve;
  });
  const notices = [];
  const pending = handleEvent(
    { session: { get: () => provider }, notifyRotation: async (notice) => notices.push(notice) },
    config,
    event(),
  );
  store.switchProviderKey("openai", "B");
  resolveProvider({ model: { providerID: "openai" } });
  await pending;
  assert.equal(store.readActiveAliases().openai, "B");
  const entries = fs.readFileSync(store.paths.rotationLogFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(entries.at(-1).decision, "active_changed");
  assert.deepEqual(notices, []);
  assert.equal(entries.at(-1).reason, "active_credential_changed_before_rotation");
  assert.doesNotMatch(JSON.stringify(entries), /fixture-[ABCD]|message-concurrency/);
});

test("two processes with the same failed credential commit only one rotation", { timeout: 10_000 }, async (t) => {
  const store = fixture(t);
  const script = `
    import { createKeyStore } from ${JSON.stringify(new URL("../dist/key-store.js", import.meta.url).href)};
    const store = createKeyStore(process.argv[1]);
    const expected = store.readActiveState().providers.openai.credentialID;
    process.on('message', (message) => {
      if (message === 'prepare') return process.send('ready');
      process.send(store.switchProviderKeyToNext('openai', ['A', 'B', 'C', 'D'], expected));
      process.disconnect();
    });
  `;
  const children = Array.from({ length: 2 }, () =>
    spawn(process.execPath, ["--input-type=module", "-e", script, store.paths.dataDir], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    }),
  );
  t.after(() => children.forEach((child) => child.kill()));
  // Install listeners before requesting readiness; Bun can deliver an unsolicited startup message during the next spawn.
  const ready = children.map((child) => once(child, "message"));
  children.forEach((child) => child.send("prepare"));
  for (const [message] of await Promise.all(ready)) assert.equal(message, "ready");
  const results = children.map((child) => once(child, "message"));
  const exits = children.map((child) => once(child, "exit"));
  children.forEach((child) => child.send("rotate"));
  const messages = (await Promise.all(results)).map(([result]) => result);
  assert.equal(messages.filter((result) => result.activeAlias === "B").length, 1);
  assert.equal(messages.filter((result) => result.skipped === "active_changed").length, 1);
  assert.equal(store.readActiveAliases().openai, "B");
  for (const [code] of await Promise.all(exits)) assert.equal(code, 0);
});

test("module reloads reuse consumer leases, incident reservations, and cooldowns", async (t) => {
  const store = fixture(t);
  let subscriptions = 0;
  const signals = [];
  const ctx = {
    ...context(),
    event: {
      subscribe: ({ signal }) => {
        signals.push(signal);
        return (async function* () {
          subscriptions += 1;
          try {
            if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          } finally {
            subscriptions -= 1;
          }
        })();
      },
    },
  };
  const first = await plugin.setup(ctx);
  const reloaded = await import("../dist/index.js?reload-test");
  const second = await reloaded.default.setup(ctx);
  try {
    assert.equal(subscriptions, 1);
    await second();
    assert.equal(signals[0].aborted, false);
    assert.equal(subscriptions, 1);
    await handleEvent(ctx, config, event());
    const server = await import("../dist/server.js?reload-test");
    await server.handleEvent(context(), config, event());
    assert.equal(store.readActiveAliases().openai, "B");
    await server.handleEvent(ctx, config, event(2));
    await server.handleEvent(ctx, config, event(3));
    const rotation = await import("../dist/rotation.js?reload-test");
    rotation.rotateProvider(
      store,
      "openai",
      { timestamp: new Date().toISOString(), providerID: "openai" },
      "rotated",
      store.readActiveState().providers.openai,
    );
    assert.equal(store.readActiveAliases().openai, "D");
    assert.match(fs.readFileSync(store.paths.rotationLogFile, "utf8"), /all_keys_cooling_down/);
  } finally {
    await first();
    await second();
  }
  assert.equal(subscriptions, 0);
});

test("all failure phases of one attempt coalesce, while the next attempt rotates", async (t) => {
  const store = fixture(t);
  for (const type of ["session.retry.scheduled", "session.step.failed", "session.execution.failed", "session.error"]) {
    await handleEvent(context(), config, { ...event(), type });
  }
  assert.equal(store.readActiveAliases().openai, "B");
  await handleEvent(context(), config, event(2));
  assert.equal(store.readActiveAliases().openai, "C");
});

test("an unknown provider does not consume the attempt before a later phase supplies it", async (t) => {
  const store = fixture(t);
  await handleEvent(
    {
      session: {
        get: async () => {
          throw new Error("Fixture lookup failed");
        },
      },
    },
    config,
    event(),
  );
  assert.equal(store.readActiveAliases().openai, "A");
  const failure = { ...event(), type: "session.step.failed", data: { ...event().data, providerID: "openai" } };
  await handleEvent(context(), config, failure);
  await handleEvent(context(), config, failure);
  assert.equal(store.readActiveAliases().openai, "B");
  const entries = fs.readFileSync(store.paths.rotationLogFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(entries.filter((entry) => entry.decision === "provider_unknown").length, 1);
  assert.equal(entries.filter((entry) => entry.decision === "rotated_on_retry").length, 1);
  assert.equal(entries.at(-1).decision, "duplicate_incident");
});

test("valid concurrent phases wait for unknown-provider inference and rotate exactly once", async (t) => {
  const store = fixture(t);
  let resolveUnknown;
  const lookup = new Promise((resolve) => {
    resolveUnknown = resolve;
  });
  const first = handleEvent({ session: { get: () => lookup } }, config, event());
  const failure = { ...event(), type: "session.step.failed", data: { ...event().data, providerID: "openai" } };
  const followers = Array.from({ length: 5 }, () => handleEvent(context(), config, structuredClone(failure)));
  assert.equal(store.readActiveAliases().openai, "A");
  resolveUnknown({});
  await Promise.all([first, ...followers]);
  assert.equal(store.readActiveAliases().openai, "B");
  const entries = fs.readFileSync(store.paths.rotationLogFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(entries.filter((entry) => entry.decision === "rotated_on_retry").length, 1);
  assert.equal(entries.filter((entry) => entry.decision === "duplicate_incident").length, 4);
});
