import { Plugin } from "@opencode/plugin";
import { loadConfig, type KeyRotatorConfig } from "./config.js";
import { sanitizeMessage } from "./rotation-log.js";
import { handleEvent } from "./server.js";
import { RotationRpc } from "./rpc.js";

export default Plugin.define({
  id: "opencode-key-rotator",
  setup: async (ctx) => {
    const config = loadConfig();
    if (!config.rotation.enabled) return;

    const registration = await ctx.rpc.register(RotationRpc, {});
    const release = acquireConsumer(ctx, config, (notice) => registration.events.emit("rotated", notice));
    return async () => {
      await release();
      await registration.dispose();
    };
  },
});

type EventContext = Parameters<typeof handleEvent>[0];
type EventHandler = typeof handleEvent;

type Lease = { ctx: Plugin.Context; config: KeyRotatorConfig; notifyRotation: EventContext["notifyRotation"] };
type Consumer = { leaseID: symbol; controller: AbortController; task: Promise<void>; ended: boolean };
type ConsumerState = { leases: Map<symbol, Lease>; consumer?: Consumer };
const CONSUMER_STATE = Symbol.for("opencode-key-rotator.consumer.v1");
const processState = globalThis as typeof globalThis & { [CONSUMER_STATE]?: ConsumerState };
const reused = processState[CONSUMER_STATE] !== undefined;
const state: ConsumerState = (processState[CONSUMER_STATE] ??= { leases: new Map() });
console.info(`[opencode-key-rotator] consumer_registry_${reused ? "reused" : "created"} pid=${process.pid}`);

function acquireConsumer(
  ctx: Plugin.Context,
  config: KeyRotatorConfig,
  notifyRotation: EventContext["notifyRotation"],
): () => Promise<void> {
  const leaseID = Symbol();
  state.leases.set(leaseID, { ctx, config, notifyRotation });
  if (state.consumer?.ended) state.consumer = undefined;
  startConsumer();
  console.info(`[opencode-key-rotator] consumer_lease_acquired leases=${state.leases.size}`);
  let cleanup: Promise<void> | undefined;
  return () => (cleanup ??= releaseConsumer(leaseID));
}

async function releaseConsumer(leaseID: symbol): Promise<void> {
  state.leases.delete(leaseID);
  const consumer = state.consumer;
  if (consumer?.leaseID === leaseID) {
    consumer.controller.abort();
    // The owner's context remains valid until cleanup resolves. Never overlap old/new consumers.
    await consumer.task;
    if (state.consumer === consumer) state.consumer = undefined;
    startConsumer();
  }
  console.info(`[opencode-key-rotator] consumer_lease_released leases=${state.leases.size}`);
}

function startConsumer(): void {
  if (state.consumer) return;
  const next = state.leases.entries().next().value;
  if (!next) return;
  const [leaseID, lease] = next;
  const consumer: Consumer = { leaseID, controller: new AbortController(), task: Promise.resolve(), ended: false };
  state.consumer = consumer;
  console.info(`[opencode-key-rotator] consumer_started leases=${state.leases.size}`);
  consumer.task = (async () => {
    const signal = consumer.controller.signal;
    try {
      await consumeEventStream(
        { session: lease.ctx.session, notifyRotation: lease.notifyRotation },
        lease.config,
        lease.ctx.event.subscribe({ signal }),
        signal,
      );
    } catch (error) {
      if (!signal.aborted) warnSanitized("event subscription failed", error);
    } finally {
      consumer.ended = true;
      // No reconnect loop: a new setup or owner handoff can restart an ended stream.
      if (!signal.aborted) console.warn("[opencode-key-rotator] consumer_stream_ended recovery=next_setup_or_handoff");
    }
  })();
}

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
        await eventHandler(ctx, config, event, undefined, signal);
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
