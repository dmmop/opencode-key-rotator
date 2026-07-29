import { Plugin } from "@opencode-ai/plugin";
import { loadConfig, type KeyRotatorConfig } from "./config.js";
import { sanitizeMessage } from "./rotation-log.js";
import { handleEvent } from "./server.js";

export default Plugin.define({
  id: "opencode-key-rotator",
  setup: async (ctx) => {
    const config = loadConfig();
    if (!config.rotation.enabled) return;

    const controller = new AbortController();
    const task = consumeEventStream(ctx, config, ctx.event.subscribe({ signal: controller.signal }), controller.signal);

    return async () => {
      controller.abort();
      await task;
    };
  },
});

type EventContext = Parameters<typeof handleEvent>[0];
type EventHandler = typeof handleEvent;

export async function consumeEventStream(
  ctx: EventContext,
  config: KeyRotatorConfig,
  events: AsyncIterable<unknown>,
  signal: AbortSignal,
  eventHandler: EventHandler = handleEvent,
): Promise<void> {
  try {
    for await (const event of events) {
      if (signal.aborted) break;
      if (!isRotationEvent(event)) continue;
      try {
        await eventHandler(ctx, config, event);
      } catch (error) {
        warnSanitized("event handler failed", error);
      }
    }
  } catch (error) {
    if (!signal.aborted) warnSanitized("event stream stopped", error);
  }
}

const ROTATION_EVENTS = new Set(["session.retry.scheduled", "session.error", "session.step.failed", "session.execution.failed"]);

function isRotationEvent(event: unknown): event is { type: string } {
  return (
    typeof event === "object" && event !== null && "type" in event && typeof event.type === "string" && ROTATION_EVENTS.has(event.type)
  );
}

function warnSanitized(reason: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[opencode-key-rotator] ${reason}: ${sanitizeMessage(message) ?? "unknown error"}`);
}
