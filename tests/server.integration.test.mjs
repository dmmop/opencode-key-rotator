import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "../dist/sqlite.js";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import { createKeyStore } from "../dist/key-store.js";
import { createIncidentDeduper, handleEvent } from "../dist/server.js";

function fixture(aliasValues = { primary: "primary", secondary: "secondary" }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-key-rotator-"));
  const dataDir = path.join(base, "data", "opencode");
  fs.mkdirSync(dataDir, { recursive: true });

  const dbFile = path.join(dataDir, "opencode.db");
  const db = new DatabaseSync(dbFile);
  db.exec(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT NULL, label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT NULL, method_id TEXT NULL, active INTEGER NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
  );
  db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)").run(
    "credential-primary",
    "openai",
    "primary",
    JSON.stringify({ type: "key", key: aliasValues.primary }),
    1,
    1,
    1,
  );
  for (const [alias, key] of Object.entries(aliasValues)) {
    if (alias === "primary") continue;
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, 0, ?, ?)").run(
      `credential-${alias}`,
      "openai",
      alias,
      JSON.stringify({ type: "key", key }),
      2,
      2,
    );
  }
  db.close();

  return { base, dataDir };
}

function withDataHome(base, callback) {
  const previousDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = path.join(base, "data");
  return Promise.resolve()
    .then(callback)
    .finally(() => {
      if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousDataHome;
    });
}

function currentKey(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  const row = db.prepare("SELECT value FROM credential WHERE integration_id = ? AND active = 1").get("openai");
  db.close();
  return JSON.parse(row.value).key;
}

function logEntries(dataDir) {
  const file = path.join(dataDir, "keys", "rotation.log.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
}

const sessionCtx = (providerID = "openai") => ({
  session: {
    get: async () => ({ model: { providerID } }),
  },
});

function retryEvent(message = "Provider request failed with HTTP 429: usage_limit_reached") {
  return {
    type: "session.retry.scheduled",
    data: {
      sessionID: "session-1",
      assistantMessageID: "message-1",
      attempt: 4,
      at: Date.now(),
      error: { type: "provider.rate-limit", message },
    },
  };
}

test("session.retry.scheduled rotates to the next native connection", async () => {
  const { base, dataDir } = fixture();
  await withDataHome(base, async () => {
    await handleEvent(sessionCtx(), loadConfig(), retryEvent());

    assert.equal(currentKey(dataDir), "secondary");
    const entries = logEntries(dataDir);
    assert.equal(entries.at(-2).decision, "diagnostic");
    assert.equal(entries.at(-2).reason, "alias_entered_cooldown");
    assert.equal(entries.at(-1).decision, "rotated_on_retry");
    assert.equal(entries.at(-1).activeAlias, "primary");
    assert.equal(entries.at(-1).nextAlias, "secondary");
  });
});

test("automatic notifications contain only display fields and follow committed rotations", async () => {
  const { base, dataDir } = fixture({
    primary: "credential-secret-one",
    secondary: "credential-secret-two",
    third: "credential-secret-three",
  });
  const notices = [];
  const ctx = {
    ...sessionCtx(),
    notifyRotation: async (notice) => {
      assert.equal(createKeyStore(dataDir).readActiveAliases().openai, notice.activeAlias);
      assert.ok(["rotated", "rotated_on_retry"].includes(logEntries(dataDir).at(-1).decision));
      notices.push(notice);
    },
  };
  await withDataHome(base, async () => {
    await handleEvent(ctx, loadConfig(), retryEvent());
    await handleEvent(ctx, loadConfig(), retryEvent());
    await handleEvent(ctx, loadConfig(), {
      type: "session.error",
      data: { sessionID: "session-2", error: { message: "quota exceeded", data: { providerID: "openai" } } },
    });
  });
  assert.equal(notices.length, 2);
  assert.notEqual(notices[0].eventID, notices[1].eventID);
  for (const notice of notices) {
    assert.deepEqual(Object.keys(notice).sort(), ["activeAlias", "eventID", "previousAlias", "providerID", "timestamp"]);
    assert.match(notice.eventID, /^[a-f\d-]{36}$/);
    assert.ok(Number.isFinite(Date.parse(notice.timestamp)));
    assert.doesNotMatch(JSON.stringify(notice), /credential-|session-|quota|message-1/);
  }
});

test("notification transport failure never releases a committed incident or rotates twice", async () => {
  const { base, dataDir } = fixture();
  let notifications = 0;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(message);
  try {
    await withDataHome(base, async () => {
      const ctx = {
        ...sessionCtx(),
        notifyRotation: async () => {
          notifications += 1;
          throw new Error("credential-secret");
        },
      };
      await handleEvent(ctx, loadConfig(), retryEvent());
      await handleEvent(ctx, loadConfig(), retryEvent());
      assert.equal(currentKey(dataDir), "secondary");
      assert.equal(logEntries(dataDir).at(-1).decision, "duplicate_incident");
    });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(notifications, 1);
  assert.deepEqual(warnings, ["[opencode-key-rotator] rotation_notification_failed"]);
});

test("repeated rotatable incidents rotate once and do not log operational IDs", async () => {
  const { base, dataDir } = fixture();
  const ctx = sessionCtx();
  await withDataHome(base, async () => {
    const event = retryEvent();
    await handleEvent(ctx, loadConfig(), event);
    await handleEvent(ctx, loadConfig(), event);

    assert.equal(currentKey(dataDir), "secondary");
    const entries = logEntries(dataDir);
    assert.equal(entries.at(-1).decision, "duplicate_incident");
    assert.equal(entries.at(-1).reason, "duplicate_rotatable_incident");
    assert.doesNotMatch(JSON.stringify(entries.at(-1)), /message-1/);
  });
});

test("rotatable incidents coalesce across phases and error classes when a terminal phase omits the attempt", async () => {
  const { base, dataDir } = fixture();
  const ctx = sessionCtx();
  await withDataHome(base, async () => {
    const retry = retryEvent();
    retry.data.error.statusCode = 429;
    await handleEvent(ctx, loadConfig(), retry);
    await handleEvent(ctx, loadConfig(), {
      type: "session.error",
      data: {
        sessionID: "session-1",
        assistantMessageID: "message-1",
        error: { type: "provider.quota", statusCode: 503, message: "quota exhausted" },
      },
    });

    assert.equal(currentKey(dataDir), "secondary");
    assert.equal(logEntries(dataDir).at(-1).decision, "duplicate_incident");
  });
});

test("different operational IDs rotate independently", async () => {
  const { base, dataDir } = fixture({ primary: "primary", secondary: "secondary", tertiary: "tertiary" });
  const ctx = sessionCtx();
  await withDataHome(base, async () => {
    await handleEvent(ctx, loadConfig(), retryEvent());
    const next = retryEvent();
    next.data.assistantMessageID = "message-2";
    next.data.attempt = 5;
    await handleEvent(ctx, loadConfig(), next);

    assert.equal(currentKey(dataDir), "tertiary");
    assert.equal(logEntries(dataDir).filter((entry) => entry.decision === "rotated_on_retry").length, 2);
  });
});

test("stable incident claims do not expire after ten seconds", async () => {
  const { base, dataDir } = fixture({ primary: "primary", secondary: "secondary", tertiary: "tertiary" });
  const ctx = sessionCtx();
  let now = 0;
  const deduper = createIncidentDeduper(() => now);
  await withDataHome(base, async () => {
    const event = retryEvent();
    await handleEvent(ctx, loadConfig(), event, deduper);
    now += 10_001;
    await handleEvent(ctx, loadConfig(), event, deduper);

    assert.equal(currentKey(dataDir), "secondary");
    assert.equal(logEntries(dataDir).filter((entry) => entry.decision === "rotated_on_retry").length, 1);
  });
});

test("rotatable incidents without operational IDs deduplicate temporarily, then rotate again", async () => {
  const { base, dataDir } = fixture({ primary: "primary", secondary: "secondary", tertiary: "tertiary" });
  const ctx = sessionCtx();
  let now = 0;
  const deduper = createIncidentDeduper(() => now);
  await withDataHome(base, async () => {
    const event = retryEvent();
    delete event.data.assistantMessageID;
    await handleEvent(ctx, loadConfig(), event, deduper);
    await handleEvent(ctx, loadConfig(), event, deduper);
    assert.equal(currentKey(dataDir), "secondary");
    assert.equal(logEntries(dataDir).at(-1).decision, "duplicate_incident");
    now += 10_001;
    await handleEvent(ctx, loadConfig(), event, deduper);

    assert.equal(currentKey(dataDir), "tertiary");
    assert.equal(logEntries(dataDir).filter((entry) => entry.decision === "rotated_on_retry").length, 2);
  });
});

test("disabled rotation ignores matching events", async () => {
  const { base, dataDir } = fixture();
  await withDataHome(base, async () => {
    const config = loadConfig();
    config.rotation.enabled = false;
    await handleEvent(sessionCtx(), config, retryEvent());

    assert.equal(currentKey(dataDir), "primary");
    assert.deepEqual(logEntries(dataDir), []);
  });
});

test("failure events with HTTP 429 rotate using provider from event data", async () => {
  const { base, dataDir } = fixture();
  await withDataHome(base, async () => {
    await handleEvent({ session: { get: async () => ({}) } }, loadConfig(), {
      type: "session.step.failed",
      data: {
        sessionID: "session-1",
        assistantMessageID: "message-1",
        providerID: "openai",
        error: { type: "provider.rate-limit", message: "Provider request failed with HTTP 429" },
      },
    });

    assert.equal(currentKey(dataDir), "secondary");
    assert.equal(logEntries(dataDir).at(-1).eventType, "session.step.failed");
  });
});

test("unknown provider is logged without changing credentials", async () => {
  const { base, dataDir } = fixture();
  await withDataHome(base, async () => {
    await handleEvent(
      { session: { get: async () => ({}) }, notifyRotation: async () => assert.fail("Unknown provider must not notify") },
      loadConfig(),
      retryEvent(),
    );

    assert.equal(currentKey(dataDir), "primary");
    const entry = logEntries(dataDir).at(-1);
    assert.equal(entry.decision, "provider_unknown");
    assert.equal(entry.reason, "rotatable_retry_without_provider_id");
  });
});

test("non-rate-limit failures are diagnostic only", async () => {
  const { base, dataDir } = fixture();
  await withDataHome(base, async () => {
    await handleEvent(sessionCtx(), loadConfig(), {
      type: "session.execution.failed",
      data: {
        sessionID: "session-1",
        error: { type: "provider.invalid-request", message: "Provider request failed with HTTP 404: model not found" },
      },
    });

    assert.equal(currentKey(dataDir), "primary");
    const entry = logEntries(dataDir).at(-1);
    assert.equal(entry.decision, "diagnostic");
    assert.equal(entry.reason, "failure_error_did_not_match_rotation_patterns");
  });
});

test("non-rotatable incidents are never deduplicated", async () => {
  const { base, dataDir } = fixture();
  const ctx = sessionCtx();
  const event = {
    type: "session.execution.failed",
    data: {
      sessionID: "session-1",
      assistantMessageID: "message-1",
      providerID: "openai",
      error: { type: "provider.invalid-request", message: "Provider request failed with HTTP 404: model not found" },
    },
  };
  await withDataHome(base, async () => {
    await handleEvent(ctx, loadConfig(), event);
    await handleEvent(ctx, loadConfig(), event);

    assert.equal(currentKey(dataDir), "primary");
    assert.equal(logEntries(dataDir).filter((entry) => entry.reason === "failure_error_did_not_match_rotation_patterns").length, 2);
  });
});

test("cooldown skips aliases that just failed", async () => {
  const { base, dataDir } = fixture({ primary: "primary", secondary: "secondary", tertiary: "tertiary" });
  await withDataHome(base, async () => {
    await handleEvent(sessionCtx(), loadConfig(), retryEvent());
    const next = retryEvent();
    next.data.attempt += 1;
    await handleEvent(sessionCtx(), loadConfig(), next);

    assert.equal(currentKey(dataDir), "tertiary");
    const entry = logEntries(dataDir).at(-1);
    assert.equal(entry.decision, "rotated_on_retry");
    assert.equal(entry.activeAlias, "secondary");
    assert.equal(entry.nextAlias, "tertiary");
  });
});

test("all aliases in cooldown logs all_keys_cooling_down", async () => {
  const { base, dataDir } = fixture();
  await withDataHome(base, async () => {
    await handleEvent(sessionCtx(), loadConfig(), retryEvent());
    const next = retryEvent();
    next.data.attempt += 1;
    await handleEvent(sessionCtx(), loadConfig(), next);

    assert.equal(currentKey(dataDir), "secondary");
    const entry = logEntries(dataDir).at(-1);
    assert.equal(entry.decision, "all_keys_cooling_down");
    assert.equal(entry.reason, "all_saved_keys_are_cooling_down");
  });
});
