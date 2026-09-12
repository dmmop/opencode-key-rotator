import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createKeyStore } from "../dist/key-store.js";
import { DatabaseSync } from "../dist/sqlite.js";

function fixture(includeSecondary = true) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-v2-"));
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.exec(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT NULL, label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT NULL, method_id TEXT NULL, active INTEGER NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
  );
  db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)").run(
    "cred_one",
    "openai",
    "primary",
    JSON.stringify({ type: "key", key: "one" }),
    1,
    1,
    1,
  );
  if (includeSecondary)
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "cred_two",
      "openai",
      "secondary",
      JSON.stringify({ type: "key", key: "two" }),
      "connector",
      "method",
      0,
      2,
      2,
    );
  db.close();
  return dataDir;
}

test("uses native OpenCode connections without creating auxiliary tables", () => {
  const dataDir = fixture();
  const store = createKeyStore(dataDir);
  assert.deepEqual(store.getStatuses()[0], {
    providerID: "openai",
    activeAlias: "primary",
    aliases: ["primary", "secondary"],
    synced: true,
    connected: true,
  });
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  assert.deepEqual(
    tables.map((row) => row.name),
    ["credential"],
  );
  db.close();
});

test("switch activates the selected native connection without changing credential values", () => {
  const dataDir = fixture();
  const store = createKeyStore(dataDir);
  assert.deepEqual(store.switchProviderKey("openai", "secondary"), {
    providerID: "openai",
    previousAlias: "primary",
    activeAlias: "secondary",
  });
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  const rows = db.prepare("SELECT id, value, connector_id, method_id, active FROM credential ORDER BY id").all();
  assert.equal(rows[0].active, 0);
  assert.equal(JSON.parse(rows[0].value).key, "one");
  assert.equal(rows[1].active, 1);
  assert.equal(JSON.parse(rows[1].value).key, "two");
  assert.equal(rows[1].connector_id, "connector");
  assert.equal(rows[1].method_id, "method");
  db.close();
});

test("automatic rotation follows native connection IDs", () => {
  const store = createKeyStore(fixture());
  assert.deepEqual(store.switchProviderKeyToNext("openai", ["cred_two"], "cred_one"), {
    providerID: "openai",
    previousAlias: "primary",
    activeAlias: "secondary",
  });
  assert.equal(store.readActiveAliases().openai, "secondary");
});

test("manual switching does not change labels, values, or connection rows", () => {
  const dataDir = fixture();
  const store = createKeyStore(dataDir);
  store.switchProviderKey("openai", "secondary");
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  const rows = db.prepare("SELECT id, label, value FROM credential ORDER BY id").all();
  db.close();
  assert.deepEqual(
    rows.map((row) => [row.id, row.label, JSON.parse(row.value).key]),
    [
      ["cred_one", "primary", "one"],
      ["cred_two", "secondary", "two"],
    ],
  );
});

test("a sole native connection with active null is effectively active without changing its row", () => {
  const dataDir = fixture(false);
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.prepare("UPDATE credential SET active = NULL WHERE id = ?").run("cred_one");
  db.close();
  const store = createKeyStore(dataDir);
  assert.equal(store.readActiveAliases().openai, "primary");
  assert.equal(store.getStatuses()[0].activeAlias, "primary");
  const check = new DatabaseSync(path.join(dataDir, "opencode.db"));
  assert.equal(check.prepare("SELECT active FROM credential WHERE id = ?").get("cred_one").active, null);
  check.close();
});

test("a sole native connection with active zero is effectively active without changing its row", () => {
  const dataDir = fixture(false);
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.prepare("UPDATE credential SET active = 0 WHERE id = ?").run("cred_one");
  db.close();
  const store = createKeyStore(dataDir);
  assert.equal(store.readActiveAliases().openai, "primary");
  assert.equal(store.getStatuses()[0].activeAlias, "primary");
  const check = new DatabaseSync(path.join(dataDir, "opencode.db"));
  assert.equal(check.prepare("SELECT active FROM credential WHERE id = ?").get("cred_one").active, 0);
  check.close();
});

test("label and credential ID targets remain distinct", () => {
  const dataDir = fixture();
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.prepare("UPDATE credential SET label = ? WHERE id = ?").run("cred_two", "cred_one");
  db.close();

  const store = createKeyStore(dataDir);
  assert.equal(store.switchProviderKey("openai", "cred_two").activeAlias, "cred_two");
  assert.equal(store.switchProviderKeyByID("openai", "cred_two").activeAlias, "secondary");
});

test("duplicate labels use credential IDs for manual and automatic selection", () => {
  const dataDir = fixture();
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.prepare("UPDATE credential SET label = ? WHERE id = ?").run("shared", "cred_one");
  db.prepare("UPDATE credential SET label = ? WHERE id = ?").run("shared", "cred_two");
  db.close();

  const store = createKeyStore(dataDir);
  const keys = store.listKeys("openai");
  assert.deepEqual(
    keys.map((key) => [key.credentialID, key.displayAlias]),
    [
      ["cred_one", "shared (1)"],
      ["cred_two", "shared (2)"],
    ],
  );
  assert.throws(() => store.switchProviderKey("openai", "shared"), /ambiguous/);
  assert.deepEqual(store.switchProviderKeyByID("openai", "cred_two"), {
    providerID: "openai",
    previousAlias: "shared",
    activeAlias: "shared",
  });
  assert.deepEqual(store.switchProviderKeyToNext("openai", ["cred_one"], "cred_two"), {
    providerID: "openai",
    previousAlias: "shared",
    activeAlias: "shared",
  });
});

test("manual switching recovers a provider with multiple inactive connections", () => {
  const dataDir = fixture();
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.prepare("UPDATE credential SET active = NULL WHERE id = ?").run("cred_one");
  db.prepare("UPDATE credential SET active = 0 WHERE id = ?").run("cred_two");
  db.close();

  const store = createKeyStore(dataDir);
  assert.equal(store.readActiveAliases().openai, undefined);
  assert.deepEqual(store.switchProviderKeyByID("openai", "cred_two"), {
    providerID: "openai",
    previousAlias: undefined,
    activeAlias: "secondary",
  });
  const check = new DatabaseSync(path.join(dataDir, "opencode.db"));
  assert.deepEqual(
    check
      .prepare("SELECT id FROM credential WHERE active = 1")
      .all()
      .map((row) => row.id),
    ["cred_two"],
  );
  check.close();
});

test("automatic rotation does not activate a connection when none is active", () => {
  const dataDir = fixture();
  const store = createKeyStore(dataDir);
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.prepare("UPDATE credential SET active = 0 WHERE integration_id = ?").run("openai");
  db.close();

  assert.deepEqual(store.switchProviderKeyToNext("openai", ["cred_one", "cred_two"], "cred_one"), { skipped: "active_changed" });
  assert.equal(store.readActiveAliases().openai, undefined);
});

test("switching resolves multiple active connections to the selected connection", () => {
  const dataDir = fixture();
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.prepare("UPDATE credential SET active = 1 WHERE integration_id = ?").run("openai");
  db.close();

  assert.deepEqual(createKeyStore(dataDir).switchProviderKeyByID("openai", "cred_one"), {
    providerID: "openai",
    previousAlias: "secondary",
    activeAlias: "primary",
  });
  const check = new DatabaseSync(path.join(dataDir, "opencode.db"));
  assert.deepEqual(
    check
      .prepare("SELECT id FROM credential WHERE active = 1")
      .all()
      .map((row) => row.id),
    ["cred_one"],
  );
  check.close();
});
