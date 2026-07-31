import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { loadConfig, writeDefaultConfig, DEFAULT_ROTATION_PATTERNS } from "../dist/config.js";

function tempConfigDir() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-key-rotator-config-"));
  process.env.HOME = base;
  const configHome = path.join(base, "config");
  process.env.XDG_CONFIG_HOME = configHome;
  return path.join(configHome, "opencode");
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

test("loadConfig returns defaults when config file does not exist", () => {
  const configDir = tempConfigDir();
  const config = loadConfig({ configDir });

  assert.equal(config.rotation.enabled, true);
  assert.equal(config.rotation.patterns.length, DEFAULT_ROTATION_PATTERNS.length);
});

test("loadConfig merges partial config with defaults", () => {
  const configDir = tempConfigDir();
  writeJson(path.join(configDir, "opencode-key-rotator.json"), {
    rotation: { enabled: false },
  });

  const config = loadConfig({ configDir });
  assert.equal(config.rotation.enabled, false);
});

test("loadConfig parses custom rotation patterns", () => {
  const configDir = tempConfigDir();
  writeJson(path.join(configDir, "opencode-key-rotator.json"), {
    rotation: { patterns: ["custom pattern"] },
  });

  const config = loadConfig({ configDir });
  assert.equal(config.rotation.patterns.length, 1);
  assert.equal(config.rotation.patterns[0].test("CUSTOM PATTERN"), true);
});

test("loadConfig supports JSONC comments and trailing commas", () => {
  const configDir = tempConfigDir();
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "opencode-key-rotator.json"),
    `{
      // Disable automatic rotation
      "rotation": {
        "enabled": false,
      },
    }`,
  );

  const config = loadConfig({ configDir });
  assert.equal(config.rotation.enabled, false);
});

test("loads and migrates the legacy sidecar config", () => {
  const configDir = tempConfigDir();
  const legacy = path.join(configDir, "opencode-key-rotator", "config.json");
  writeJson(legacy, { rotation: { enabled: false } });

  assert.equal(loadConfig({ configDir }).rotation.enabled, false);
  assert.equal(writeDefaultConfig(configDir), path.join(configDir, "opencode-key-rotator.json"));
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(loadConfig({ configDir }).rotation.enabled, false);
});

test("loadConfig throws on invalid regex pattern", () => {
  const configDir = tempConfigDir();
  writeJson(path.join(configDir, "opencode-key-rotator.json"), {
    rotation: { patterns: ["[invalid"] },
  });

  assert.throws(() => loadConfig({ configDir }), /not a valid regex/);
});
