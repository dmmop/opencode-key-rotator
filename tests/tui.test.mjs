import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "../dist/sqlite.js";
import plugin, { TUI_NOTICE_CAPACITY } from "@dmmop/opencode-key-rotator/tui";
import { rpcFixture } from "./rpc-fixture.mjs";
import { RotationRpc } from "../dist/rpc.js";

test("each connected TUI toasts once per automatic RPC event and unsubscribes on unload", async () => {
  const bus = rpcFixture();
  const registration = await bus.rpc.register(RotationRpc, {});
  const toasts = [[], []];
  const cleanups = toasts.map((messages) =>
    plugin.setup({
      client: bus.client,
      ui: { slot: () => () => {}, toast: { show: (message) => messages.push(message) } },
    }),
  );
  const notice = {
    eventID: "rotation-1",
    timestamp: new Date().toISOString(),
    providerID: "openai",
    previousAlias: "primary",
    activeAlias: "backup",
  };
  await registration.events.emit("rotated", notice);
  await registration.events.emit("rotated", notice);
  for (const messages of toasts) {
    assert.equal(messages.length, 1);
    assert.equal(messages[0].variant, "success");
    assert.equal(messages[0].message, "openai: primary -> backup");
  }
  cleanups[0]();
  await registration.events.emit("rotated", { ...notice, eventID: "rotation-2", previousAlias: "backup", activeAlias: "third" });
  assert.equal(toasts[0].length, 1);
  assert.equal(toasts[1].length, 2);
  cleanups[1]();
  assert.equal(bus.listeners.size, 0);
  await registration.dispose();
});

test("TUI notification dedupe bounds retained IDs and refreshes recent duplicates", async () => {
  const bus = rpcFixture();
  const registration = await bus.rpc.register(RotationRpc, {});
  const toasts = [];
  const cleanup = plugin.setup({ client: bus.client, ui: { slot: () => () => {}, toast: { show: (value) => toasts.push(value) } } });
  const emit = (id) =>
    registration.events.emit("rotated", {
      eventID: `rotation-${id}`,
      timestamp: new Date().toISOString(),
      providerID: "openai",
      previousAlias: "primary",
      activeAlias: "backup",
    });
  try {
    for (let id = 0; id < TUI_NOTICE_CAPACITY; id += 1) await emit(id);
    assert.equal(toasts.length, TUI_NOTICE_CAPACITY);
    await emit(0); // Refresh the oldest ID without showing another toast.
    await emit(TUI_NOTICE_CAPACITY); // Evict ID 1, not the refreshed ID 0.
    await emit(0);
    assert.equal(toasts.length, TUI_NOTICE_CAPACITY + 1);
    await emit(1); // The evicted ID must no longer occupy the bounded cache.
    assert.equal(toasts.length, TUI_NOTICE_CAPACITY + 2);
    await emit(TUI_NOTICE_CAPACITY);
    await emit(1);
    assert.equal(toasts.length, TUI_NOTICE_CAPACITY + 2);
  } finally {
    cleanup();
    await registration.dispose();
  }
});

test("TUI ignores malformed rotation data", async () => {
  const bus = rpcFixture();
  const toasts = [];
  const cleanup = plugin.setup({ client: bus.client, ui: { slot: () => () => {}, toast: { show: (value) => toasts.push(value) } } });
  for (const data of [undefined, null, {}, { eventID: "incomplete" }]) {
    for (const listener of bus.listeners) listener({ data });
  }
  assert.deepEqual(toasts, []);
  cleanup();
});

test("root TUI entrypoint delegates to the source plugin", () => {
  assert.equal(fs.readFileSync(new URL("../tui.ts", import.meta.url), "utf8"), 'export { default } from "./src/tui.js";\n');
});

test("V2 TUI plugin registers local key commands for the slot lifecycle", async () => {
  assert.equal(plugin.id, "opencode-key-rotator");

  let createLayer;
  let slotClaim;
  let activeSlots = 0;
  const bus = rpcFixture();
  const context = {
    client: bus.client,
    keymap: {
      layer(value) {
        createLayer = value;
      },
    },
    ui: {
      slot(claim) {
        assert.equal(claim.append, "app");
        slotClaim = claim;
        activeSlots += 1;
        return () => {
          activeSlots -= 1;
        };
      },
    },
  };

  const cleanup = await plugin.setup(context);

  assert.equal(createLayer, undefined);
  assert.equal(slotClaim.render(), null);
  const layer = createLayer();
  assert.equal(layer.mode, "global");
  const commands = layer.commands;
  assert.deepEqual(
    commands.map((command) => command.slash.name),
    ["key-switch", "key-status"],
  );
  assert.deepEqual(
    commands.map((command) => command.id),
    ["key_rotator.switch", "key_rotator.status"],
  );
  assert.ok(commands.every((command) => command.palette === true));
  assert.ok(commands.every((command) => typeof command.run === "function"));
  assert.equal(activeSlots, 1);
  assert.equal(typeof cleanup, "function");

  cleanup();
  assert.equal(bus.listeners.size, 0);
  assert.equal(activeSlots, 0);

  const reloadCleanup = await plugin.setup(context);
  assert.equal(activeSlots, 1);
  reloadCleanup();
  assert.equal(activeSlots, 0);
});

test("TUI commands perform SQLite operations in the host runtime", async () => {
  const xdgDataHome = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-key-rotator-tui-"));
  const dataDir = path.join(xdgDataHome, "opencode");
  fs.mkdirSync(dataDir);
  const dbFile = path.join(dataDir, "opencode.db");
  const db = new DatabaseSync(dbFile);
  db.exec(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT NULL, label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT NULL, method_id TEXT NULL, active INTEGER NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
  );
  db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)").run(
    "cred_primary",
    "openai",
    "primary",
    JSON.stringify({ type: "key", key: "credential-secret-one" }),
    1,
    1,
    1,
  );
  db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)").run(
    "cred_backup",
    "openai",
    "backup",
    JSON.stringify({ type: "key", key: "credential-secret-two" }),
    0,
    2,
    2,
  );
  db.close();

  const originalXdgDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = xdgDataHome;
  const selections = [
    {
      providerID: "openai",
      activeAlias: "primary",
      aliases: ["backup", "primary"],
      synced: true,
      connected: true,
    },
    "cred_backup",
  ];
  const alerts = [];
  const toasts = [];
  const dialogOptions = [];
  let createLayer;
  const context = {
    client: rpcFixture().client,
    keymap: {
      layer(value) {
        createLayer = value;
      },
    },
    ui: {
      slot(claim) {
        assert.equal(claim.append, "app");
        assert.equal(claim.render(), null);
      },
      dialog: {
        async select() {
          return selections.shift();
        },
        async alert(value) {
          alerts.push(value);
        },
        set(value) {
          dialogOptions.push(value);
        },
      },
      toast: { show: (message) => toasts.push(message) },
    },
  };

  try {
    await plugin.setup(context);
    const commands = createLayer().commands;
    await commands[0].run();
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].title, "Key switched");

    const check = new DatabaseSync(dbFile);
    assert.equal(check.prepare("SELECT label FROM credential WHERE active = 1").get().label, "backup");
    assert.equal(
      JSON.parse(check.prepare("SELECT value FROM credential WHERE id = ?").get("cred_primary").value).key,
      "credential-secret-one",
    );
    check.close();

    await commands[1].run();
    assert.equal(alerts.at(-1).message.includes("backup"), true);
    assert.equal(alerts.at(-1).message.includes("credential-secret"), false);
    assert.match(alerts.at(-1).message, /Keys  Status/);
    assert.match(alerts.at(-1).message, /ready/);
    assert.deepEqual(dialogOptions, [{ size: "large" }]);
  } finally {
    if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalXdgDataHome;
  }
});
