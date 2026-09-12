import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("local source TUI loads and displays RPC notifications without installed SDK packages", (t) => {
  fs.mkdirSync("/tmp/opencode", { recursive: true });
  const directory = fs.mkdtempSync("/tmp/opencode/rotator-source-");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.cpSync(new URL("../src", import.meta.url), path.join(directory, "src"), { recursive: true });
  fs.copyFileSync(new URL("../tui.ts", import.meta.url), path.join(directory, "tui.ts"));
  fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
  const entrypoint = pathToFileURL(path.join(directory, "tui.ts")).href;
  const script = `
    import assert from "node:assert/strict";
    const { default: plugin } = await import(${JSON.stringify(entrypoint)});
    let listener;
    let unsubscribed = false;
    const toasts = [];
    const cleanup = plugin.setup({
      client: { rpc(definition) {
        assert.equal(definition.id, "opencode-key-rotator");
        assert.deepEqual(definition.methods, {});
        assert.equal(definition.events.rotated.schema.type, "object");
        return { events: { on(name, callback) {
          assert.equal(name, "rotated");
          listener = callback;
          return () => { unsubscribed = true; };
        } } };
      } },
      ui: { slot: () => () => {}, toast: { show: (toast) => toasts.push(toast) } },
    });
    const event = { data: {
      eventID: "source-smoke", timestamp: "2026-09-12T00:00:00Z", providerID: "openai",
      previousAlias: "primary", activeAlias: "backup",
    } };
    listener(event);
    listener(event);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].message, "openai: primary -> backup");
    cleanup();
    assert.equal(unsubscribed, true);
    console.log("Local source TUI: RPC subscription, toast, dedupe and cleanup OK");
  `;
  const args = process.versions.bun
    ? ["--no-install", "--eval", script]
    : ["--loader", new URL("./source-loader.mjs", import.meta.url).href, "--input-type=module", "--eval", script];
  const result = spawnSync(process.execPath, args, { cwd: directory, encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /Local source TUI: RPC subscription, toast, dedupe and cleanup OK/);
});
