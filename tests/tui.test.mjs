import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "../dist/sqlite.js";
import plugin from "@dmmop/opencode-key-rotator/tui";

test("V2 TUI plugin registers local key commands for the slot lifecycle", async () => {
  assert.equal(plugin.id, "opencode-key-rotator");

  let createLayer;
  let slotClaim;
  let activeSlots = 0;
  const context = {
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
    ["key-save", "key-switch", "key-status"],
  );
  assert.deepEqual(
    commands.map((command) => command.id),
    ["key_rotator.save", "key_rotator.switch", "key_rotator.status"],
  );
  assert.ok(commands.every((command) => command.palette === true));
  assert.ok(commands.every((command) => typeof command.run === "function"));
  assert.equal(activeSlots, 1);
  assert.equal(typeof cleanup, "function");

  cleanup();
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
  db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?)").run(
    "cred_openai",
    "openai",
    "Connection",
    JSON.stringify({ type: "key", key: "credential-secret-one" }),
    1,
    1,
  );
  db.close();

  const originalXdgDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = xdgDataHome;
  const selections = ["openai"];
  const prompts = ["personal"];
  const alerts = [];
  const dialogOptions = [];
  let createLayer;
  const context = {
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
        async prompt() {
          return prompts.shift();
        },
        async confirm() {
          return true;
        },
        async alert(value) {
          alerts.push(value);
        },
        set(value) {
          dialogOptions.push(value);
        },
      },
      toast: { show() {} },
    },
  };

  try {
    await plugin.setup(context);
    const commands = createLayer().commands;
    await commands[0].run();

    const updated = new DatabaseSync(dbFile);
    updated
      .prepare("UPDATE credential SET value = ?, time_updated = ? WHERE id = ?")
      .run(JSON.stringify({ type: "key", key: "credential-secret-two" }), 2, "cred_openai");
    updated.close();
    selections.push("openai");
    prompts.push("backup");
    await commands[0].run();

    selections.push(
      {
        providerID: "openai",
        activeAlias: "backup",
        aliases: ["backup", "personal"],
        synced: true,
        connected: true,
      },
      "personal",
    );
    await commands[1].run();

    const check = new DatabaseSync(dbFile);
    assert.equal(
      JSON.parse(check.prepare("SELECT value FROM credential WHERE id = ?").get("cred_openai").value).key,
      "credential-secret-one",
    );
    check
      .prepare("UPDATE credential SET value = ?, time_updated = ? WHERE id = ?")
      .run(JSON.stringify({ type: "key", key: "credential-secret-external" }), 3, "cred_openai");
    check.close();

    await commands[2].run();
    assert.equal(alerts.at(-1).message.includes("personal"), true);
    assert.equal(alerts.at(-1).message.includes("credential-secret"), false);
    assert.match(alerts.at(-1).message, /Keys  Status/);
    assert.match(alerts.at(-1).message, /external change/);
    assert.match(alerts.at(-1).message, /current credentials no longer match the active saved alias/);
    assert.equal(alerts.at(-1).message.includes("active credentials changed outside key rotator"), false);
    assert.deepEqual(dialogOptions, [{ size: "large" }]);
  } finally {
    if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalXdgDataHome;
  }
});
