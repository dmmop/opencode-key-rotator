import type { Plugin } from "@opencode/plugin";
import { resolveOpencodeDataDir } from "./opencode-runtime-paths.js";
import { createKeyStore, type KeyStore } from "./key-store.js";
import { createHash, randomUUID } from "node:crypto";
import { resolveCredentialDbPath } from "./opencode-credential-db.js";
import { rotateProvider } from "./rotation.js";
import { sanitizeMessage, sanitizeRateLimitHeaders, writeRotationLog, type RotationLogEntry } from "./rotation-log.js";
import type { KeyRotatorConfig } from "./config.js";
import type { RotationNotice } from "./rpc.js";

type ErrorInfo = {
  sessionID?: string;
  attempt?: number;
  operationalID?: string;
  eventType?: string;
  name?: string;
  providerID?: string;
  providerSource?: ProviderSource;
  statusCode?: number;
  message?: string;
  headers?: Record<string, string>;
};

type ProviderSource = "error" | "session_model";

type InferredProvider = {
  providerID: string;
  source: ProviderSource;
};

type RotationRequest = {
  store?: KeyStore;
  info: ErrorInfo;
  timestamp: string;
  decision: Extract<RotationLogEntry["decision"], "rotated" | "rotated_on_retry">;
  unknownProviderReason: string;
};

type RuntimeContext = {
  session: Plugin.Context["session"];
  notifyRotation?: (notice: RotationNotice) => Promise<void>;
};

type IncidentReservation = { commit(): void; release(): void };
export type IncidentDeduper = {
  claim(info: ErrorInfo, scope?: string, signal?: AbortSignal): Promise<IncidentReservation | undefined>;
};

export const INCIDENT_CAPACITY = 16_384;
export const FALLBACK_CAPACITY = 1_024;
export const FALLBACK_TTL_MS = 10_000;
const INCIDENT_STATE = Symbol.for("opencode-key-rotator.incidents.v2");
const processState = globalThis as typeof globalThis & { [INCIDENT_STATE]?: IncidentDeduper };
const processDeduper = (processState[INCIDENT_STATE] ??= createIncidentDeduper());

export async function handleEvent(
  ctx: RuntimeContext,
  config: KeyRotatorConfig,
  event: unknown,
  deduper = processDeduper,
  signal?: AbortSignal,
): Promise<void> {
  if (!config.rotation.enabled) return;
  const genericEvent = event as { type: string; id?: string; data?: Record<string, unknown> };
  const properties = genericEvent.id ? { ...genericEvent.data, eventID: genericEvent.id } : genericEvent.data;
  if (genericEvent.type === "session.error") {
    await handleSessionError(ctx, config, properties, deduper, signal);
    return;
  }
  if (isRetryEvent(genericEvent.type)) {
    await handleRetryEvent(ctx, config, genericEvent.type, properties, deduper, signal);
  }
}

function isRetryEvent(type: string): boolean {
  return type === "session.retry.scheduled" || type === "session.step.failed" || type === "session.execution.failed";
}

async function handleRetryEvent(
  ctx: RuntimeContext,
  config: KeyRotatorConfig,
  eventType: string,
  properties: Record<string, unknown> | undefined,
  deduper: IncidentDeduper,
  signal?: AbortSignal,
): Promise<void> {
  const isScheduledRetry = eventType === "session.retry.scheduled";
  const info = normalizeError(properties?.error);
  info.sessionID = typeof properties?.sessionID === "string" ? properties.sessionID : undefined;
  info.attempt = extractAttempt(properties);
  info.operationalID = extractOperationalID(properties);
  if (typeof properties?.providerID === "string") {
    info.providerID = properties.providerID;
    info.providerSource = "error";
  }
  info.eventType = eventType;

  await retryHandler(
    ctx,
    config,
    info,
    isScheduledRetry ? "retry_error_did_not_match_rotation_patterns" : "failure_error_did_not_match_rotation_patterns",
    isScheduledRetry ? "rotatable_retry_without_provider_id" : "rotatable_failure_without_provider_id",
    deduper,
    signal,
  );
}

async function retryHandler(
  ctx: RuntimeContext,
  config: KeyRotatorConfig,
  info: ErrorInfo,
  diagReason: string,
  unknownReason: string,
  deduper: IncidentDeduper,
  signal?: AbortSignal,
): Promise<void> {
  if (!info.sessionID) return;
  if (!isRotatableError(info, config)) {
    await writeDiagnosticLog(info, new Date().toISOString(), diagReason);
    return;
  }

  await rotateKeyForEvent(
    ctx,
    {
      info,
      timestamp: new Date().toISOString(),
      decision: "rotated_on_retry",
      unknownProviderReason: unknownReason,
    },
    deduper,
    signal,
  );
}

async function handleSessionError(
  ctx: RuntimeContext,
  config: KeyRotatorConfig,
  properties: Record<string, unknown> | undefined,
  deduper: IncidentDeduper,
  signal?: AbortSignal,
): Promise<void> {
  const error = properties?.error;
  const sessionID = typeof properties?.sessionID === "string" ? properties.sessionID : undefined;
  const info = normalizeError(error);
  info.sessionID = sessionID;
  info.attempt = extractAttempt(properties);
  info.operationalID = extractOperationalID(properties);
  if (typeof properties?.providerID === "string") {
    info.providerID = properties.providerID;
    info.providerSource = "error";
  }
  info.eventType = "session.error";
  const timestamp = new Date().toISOString();

  const store = createStore();

  if (info.name === "MessageAbortedError") {
    writeRotationLog(store, { ...baseLogEntry(info, timestamp), decision: "ignored", reason: "manual_abort" });
    return;
  }

  if (!isRotatableError(info, config)) {
    writeRotationLog(store, {
      ...baseLogEntry(info, timestamp),
      decision: "not_rotatable",
      reason: "error_did_not_match_rotation_patterns",
    });
    return;
  }

  await rotateKeyForEvent(
    ctx,
    {
      store,
      info,
      timestamp,
      decision: "rotated",
      unknownProviderReason: "rotatable_error_without_provider_id",
    },
    deduper,
    signal,
  );
}

async function rotateKeyForEvent(
  ctx: RuntimeContext,
  request: RotationRequest,
  deduper: IncidentDeduper,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const store = request.store ?? createStore();
  // Capture before waiting for a pending incident or provider inference; CAS must use this original state.
  const failedState = store.readActiveState();
  const reservation = await deduper.claim(request.info, resolveCredentialDbPath(store.paths.dataDir), signal);
  if (!reservation) {
    if (signal?.aborted) return;
    writeRotationLog(store, {
      ...baseLogEntry(request.info, request.timestamp),
      decision: "duplicate_incident",
      reason: "duplicate_rotatable_incident",
    });
    return;
  }
  try {
    if (signal?.aborted) return;
    if (!request.info.providerID) {
      const inferred = await inferProvider(ctx, request.info);
      if (inferred) {
        request.info.providerID = inferred.providerID;
        request.info.providerSource = inferred.source;
      }
    }

    if (signal?.aborted) return;
    if (!request.info.providerID) {
      writeRotationLog(store, {
        ...baseLogEntry(request.info, request.timestamp),
        decision: "provider_unknown",
        reason: request.unknownProviderReason,
      });
      // Wake waiting phases without consuming the incident: one may carry an explicit provider.
      reservation.release();
      return;
    }

    const result = rotateProvider(
      store,
      request.info.providerID,
      baseLogEntry(request.info, request.timestamp),
      request.decision,
      failedState.providers[request.info.providerID],
    );
    // Commit the incident before notification; transport failure must never make rotation retryable.
    reservation.commit();
    if (result && ctx.notifyRotation) {
      try {
        await ctx.notifyRotation({
          eventID: randomUUID(),
          timestamp: new Date().toISOString(),
          providerID: sanitizeMessage(result.providerID) ?? "unknown",
          previousAlias: sanitizeMessage(result.previousAlias) ?? "unknown",
          activeAlias: sanitizeMessage(result.activeAlias) ?? "unknown",
        });
      } catch {
        console.warn("[opencode-key-rotator] rotation_notification_failed");
      }
    }
  } finally {
    // Terminal outcomes (including cancellation after acquisition) remain deduped. Release is idempotent.
    reservation.commit();
  }
}

function baseLogEntry(info: ErrorInfo, timestamp: string): Omit<RotationLogEntry, "decision" | "reason"> {
  return {
    timestamp,
    sessionID: info.sessionID,
    attempt: info.attempt,
    eventType: info.eventType,
    providerID: info.providerID,
    providerSource: info.providerSource,
    errorName: info.name,
    statusCode: info.statusCode,
    message: info.message,
    rateLimitHeaders: sanitizeRateLimitHeaders(info.headers),
  };
}

async function writeDiagnosticLog(info: ErrorInfo, timestamp: string, reason: string): Promise<void> {
  const store = createStore();
  writeRotationLog(store, {
    ...baseLogEntry(info, timestamp),
    decision: "diagnostic",
    reason,
  });
}

function normalizeError(error: unknown): ErrorInfo {
  if (!error || typeof error !== "object") return { message: String(error) };
  const record = error as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : typeof record.type === "string" ? record.type : undefined;
  const data = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : undefined;

  return {
    name,
    providerID: typeof data?.providerID === "string" ? data.providerID : undefined,
    providerSource: typeof data?.providerID === "string" ? "error" : undefined,
    statusCode: readStatusCode(record, data),
    message: extractErrorMessage(record, data),
    headers:
      data?.responseHeaders && typeof data.responseHeaders === "object" ? (data.responseHeaders as Record<string, string>) : undefined,
  };
}

function extractOperationalID(properties: Record<string, unknown> | undefined): string | undefined {
  const error = isRecord(properties?.error) ? properties.error : undefined;
  const errorData = isRecord(error?.data) ? error.data : undefined;
  // A message plus physical attempt is shared by the different failure phases.
  const keys =
    extractAttempt(properties) !== undefined
      ? ["assistantMessageID", "messageID", "attemptID", "retryID", "stepID", "errorID", "eventID"]
      : ["attemptID", "retryID", "stepID", "errorID", "eventID", "assistantMessageID", "messageID"];
  for (const key of keys) {
    for (const record of [properties, error, errorData]) {
      if (typeof record?.[key] === "string" && record[key]) {
        return `${key === "assistantMessageID" || key === "messageID" ? "message" : key}:${record[key]}`;
      }
    }
  }
  return undefined;
}

function extractAttempt(properties: Record<string, unknown> | undefined): number | undefined {
  const error = isRecord(properties?.error) ? properties.error : undefined;
  const data = isRecord(error?.data) ? error.data : undefined;
  for (const record of [properties, error, data]) {
    if (typeof record?.attempt === "number" && Number.isSafeInteger(record.attempt) && record.attempt >= 0) return record.attempt;
  }
  return undefined;
}

export function createIncidentDeduper(now: () => number = Date.now): IncidentDeduper {
  const incidents = new Map<string, true>();
  const fallback = new Map<string, { expiresAt: number; unattributed: boolean }>();
  const pending = new Map<string, Promise<void>>();
  return {
    async claim(info, scope = "", signal) {
      if (signal?.aborted) return;
      // Session/operation IDs already scope the provider. Including an inferred provider would split claims.
      const base = info.operationalID
        ? [scope, info.sessionID, info.operationalID]
        : [scope, info.sessionID, info.providerID, info.attempt, info.name, info.statusCode, info.message];
      const weakKey = digest(base);
      const stable = info.operationalID && (!info.operationalID.startsWith("message:") || info.attempt !== undefined);
      const key = stable ? digest([...base, info.attempt]) : undefined;
      const previous = pending.get(weakKey);
      let resolve!: () => void;
      const done = new Promise<void>((complete) => {
        resolve = complete;
      });
      // Register synchronously before awaiting: message phases serialize even when they omit the attempt.
      pending.set(weakKey, done);
      if (previous) await previous;
      let finished = false;
      if (signal?.aborted) {
        release();
        return;
      }
      const timestamp = now();
      for (const [id, entry] of fallback) if (entry.expiresAt <= timestamp) fallback.delete(id);
      const duplicate = key ? incidents.has(key) || fallback.get(weakKey)?.unattributed === true : fallback.has(weakKey);
      if (duplicate) {
        if (key) remember();
        release();
        return;
      }
      return {
        commit() {
          if (finished) return;
          remember();
          release();
        },
        release,
      };

      function remember(): void {
        if (key) {
          incidents.delete(key);
          incidents.set(key, true);
          if (incidents.size > INCIDENT_CAPACITY) {
            incidents.delete(incidents.keys().next().value!);
            console.info("[opencode-key-rotator] incident_cache_evicted capacity=16384");
          }
        }
        rememberFallback(weakKey, now(), !key);
      }

      function release(): void {
        if (finished) return;
        finished = true;
        if (pending.get(weakKey) === done) pending.delete(weakKey);
        resolve();
      }
    },
  };

  function rememberFallback(key: string, timestamp: number, unattributed = false): void {
    fallback.delete(key);
    fallback.set(key, { expiresAt: timestamp + FALLBACK_TTL_MS, unattributed });
    if (fallback.size > FALLBACK_CAPACITY) fallback.delete(fallback.keys().next().value!);
  }
}

function digest(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function extractErrorMessage(record: Record<string, unknown>, data: Record<string, unknown> | undefined): string | undefined {
  if (typeof data?.message === "string") return data.message;
  if (typeof record.message === "string") return record.message;
  if (typeof record.type === "string") return record.type;
  if (typeof record.error === "string") return record.error;
  return undefined;
}

function readStatusCode(record: Record<string, unknown>, data: Record<string, unknown> | undefined): number | undefined {
  if (typeof data?.statusCode === "number") return data.statusCode;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (typeof record.status === "number") return record.status;
  return undefined;
}

async function inferProvider(ctx: RuntimeContext, info: ErrorInfo): Promise<InferredProvider | undefined> {
  if (info.providerID) return { providerID: info.providerID, source: info.providerSource ?? "error" };
  if (!info.sessionID) return undefined;
  if (!ctx.session?.get) return undefined;
  try {
    const session = await ctx.session.get({ sessionID: info.sessionID });
    const providerID = session.model?.providerID;
    return providerID ? { providerID, source: "session_model" } : undefined;
  } catch {
    return undefined;
  }
}

function createStore(): KeyStore {
  return createKeyStore(resolveOpencodeDataDir());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRotatableError(info: ErrorInfo, config: KeyRotatorConfig): boolean {
  if (info.name === "MessageOutputLengthError") return false;
  if (info.statusCode === 429) return true;
  return isRotatableMessage(info.message, config);
}

function isRotatableMessage(message: string | undefined, config: KeyRotatorConfig): boolean {
  if (!message) return false;
  return config.rotation.patterns.some((pattern) => pattern.test(message));
}
