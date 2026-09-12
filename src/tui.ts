import type { Plugin } from "@opencode/plugin/tui";
import { createKeyStore, type KeyStatus } from "./key-store.js";
import { resolveOpencodeDataDir } from "./opencode-runtime-paths.js";
import { readLastRotationDecision, sanitizeMessage } from "./rotation-log.js";
import { isRotationNotice, RotationRpc } from "./rpc.js";

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

const id = "opencode-key-rotator";
const TOAST_DURATION_MS = 11_000;
// Retain only the 256 most recently received notification IDs per TUI, without timers.
export const TUI_NOTICE_CAPACITY = 256;
type RotationDecision = { providerID?: string; reason: string };

// This adapter renders no JSX; keep the SDK import type-only to avoid optional Solid peers in the standalone CLI/tests.
const plugin = {
  id,
  setup(context) {
    const seen = new Set<string>();
    const unsubscribe = context.client.rpc(RotationRpc).events.on("rotated", (event) => {
      const notice = event.data;
      if (!isRotationNotice(notice)) return;
      const duplicate = seen.delete(notice.eventID);
      seen.add(notice.eventID);
      if (seen.size > TUI_NOTICE_CAPACITY) seen.delete(seen.values().next().value!);
      if (duplicate) return;
      context.ui.toast.show({
        variant: "success",
        title: "Key rotated automatically",
        message: `${notice.providerID}: ${notice.previousAlias} -> ${notice.activeAlias}`,
        duration: TOAST_DURATION_MS,
      });
    });
    const removeSlot = context.ui.slot({
      append: "app",
      render: () => {
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "key_rotator.switch",
              title: "Switch active provider key",
              group: "Key Rotator",
              palette: true,
              slash: { name: "key-switch" },
              run: () => openKeySwitch(context),
            },
            {
              id: "key_rotator.status",
              title: "Show key rotation status",
              group: "Key Rotator",
              palette: true,
              slash: { name: "key-status" },
              run: () => openKeyStatus(context),
            },
          ],
        }));
        return null;
      },
    });
    return () => {
      unsubscribe();
      removeSlot();
      seen.clear();
    };
  },
} satisfies Parameters<typeof Plugin.define>[0];

async function openKeySwitch(context: Context): Promise<void> {
  const providers = await safeCall(
    () =>
      getStore()
        .getStatuses()
        .filter((status) => status.aliases.some((alias) => alias !== status.activeAlias)),
    context,
  );
  if (!providers || providers.length === 0) {
    await showAlert(context, "No alternative connections", "No provider has multiple OpenCode connections to switch between.");
    return;
  }

  const status = await context.ui.dialog.select({
    title: "Switch provider key",
    placeholder: "Choose provider",
    options: providers.map((value) => ({
      title: value.providerID,
      value,
      description: value.activeAlias ? `active: ${value.activeAlias}` : "no active alias",
    })),
  });
  if (status !== undefined) await chooseAlias(context, status);
}

async function chooseAlias(context: Context, status: KeyStatus): Promise<void> {
  const activeID = getStore().readActiveState().providers[status.providerID]?.credentialID;
  const switchableKeys = getStore()
    .listKeys(status.providerID)
    .filter((key) => key.credentialID !== activeID);
  if (switchableKeys.length === 0) {
    await showAlert(context, "No alternative connections", `${status.providerID} has no alternative OpenCode connections.`);
    return;
  }

  const credentialID = await context.ui.dialog.select({
    title: `Switch ${status.providerID}`,
    placeholder: "Choose alias",
    options: switchableKeys.map((key) => ({ title: key.displayAlias, value: key.credentialID })),
  });
  if (credentialID === undefined) return;

  const result = await safeCall(() => getStore().switchProviderKeyByID(status.providerID, credentialID), context);
  if (!result) return;
  context.ui.toast.show({
    variant: "success",
    title: "Key switched",
    message: `${status.providerID}: ${result.previousAlias ?? "unknown"} -> ${result.activeAlias}`,
    duration: TOAST_DURATION_MS,
  });
}

async function openKeyStatus(context: Context): Promise<void> {
  const result = await safeCall(() => {
    const store = getStore();
    const lastDecision = readLastRotationDecision(store);
    return {
      statuses: store.getStatuses(),
      lastDecision: lastDecision ? { providerID: lastDecision.providerID, reason: lastDecision.reason } : undefined,
    } satisfies { statuses: KeyStatus[]; lastDecision?: RotationDecision };
  }, context);
  if (!result) return;

  const lines =
    result.statuses.length === 0
      ? ["No OpenCode connections found.", "", "Add a provider connection with OpenCode, then try again."]
      : formatStatusTable(result.statuses);

  if (result.lastDecision) {
    lines.push("", "Last rotation", "-------------");
    lines.push(`provider : ${result.lastDecision.providerID ?? "-"}`);
    lines.push(`trigger  : ${formatRotationReason(result.lastDecision.reason)}`);
  }

  await showAlert(context, "Key rotation status", lines.join("\n"), true);
}

function formatStatusTable(statuses: KeyStatus[]): string[] {
  const rows = statuses.map((status) => ({
    provider: status.providerID,
    active: status.activeAlias ?? "-",
    keys: String(status.aliases.length),
    status: formatProviderHealth(status),
    aliases: status.aliases.length > 0 ? status.aliases.join(", ") : "-",
  }));
  const widths = {
    provider: Math.max("Provider".length, ...rows.map((row) => row.provider.length)),
    active: Math.max("Active".length, ...rows.map((row) => row.active.length)),
    keys: Math.max("Keys".length, ...rows.map((row) => row.keys.length)),
    status: Math.max("Status".length, ...rows.map((row) => row.status.length)),
  };
  const header = `${pad("Provider", widths.provider)}  ${pad("Active", widths.active)}  ${pad("Keys", widths.keys)}  ${pad("Status", widths.status)}  Aliases`;
  const divider = `${"-".repeat(widths.provider)}  ${"-".repeat(widths.active)}  ${"-".repeat(widths.keys)}  ${"-".repeat(widths.status)}  -------`;
  const lines = [
    header,
    divider,
    ...rows.map(
      (row) =>
        `${pad(row.provider, widths.provider)}  ${pad(row.active, widths.active)}  ${pad(row.keys, widths.keys)}  ${pad(row.status, widths.status)}  ${row.aliases}`,
    ),
  ];
  return lines;
}

function formatProviderHealth(status: KeyStatus): string {
  if (status.aliases.length === 0) return "-";
  if (!status.activeAlias) return "no active alias";
  return "ready";
}

function formatRotationReason(reason: string): string {
  if (reason === "matched_rotation_patterns") return "Rate limit";
  if (reason === "provider_has_less_than_two_saved_keys") return "No fallback key";
  if (reason === "rotatable_error_without_provider_id" || reason === "rotatable_retry_without_provider_id") return "Provider unknown";
  if (reason === "active_credentials_changed_outside_plugin") return "Credential mismatch";
  if (reason === "all_saved_keys_are_cooling_down") return "All keys cooling down";
  if (reason === "key_store_error") return "Key store error";
  if (reason === "unexpected_rotation_error") return "Rotation error";
  return reason.replace(/_/g, " ");
}

function getStore() {
  return createKeyStore(resolveOpencodeDataDir());
}

function pad(value: string, width: number): string {
  return value.padEnd(width, " ");
}

async function showAlert(context: Context, title: string, message: string, wide = false): Promise<void> {
  const alert = context.ui.dialog.alert({ title, message });
  if (wide) context.ui.dialog.set({ size: "large" });
  await alert;
}

async function safeCall<T>(operation: () => T | Promise<T>, context: Context): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    const message = sanitizeMessage(error instanceof Error ? error.message : String(error)) ?? "Unexpected error";
    context.ui.toast.show({ variant: "error", title: "Key rotator", message, duration: TOAST_DURATION_MS });
    return undefined;
  }
}

export default plugin;
