import type { Context, Definition } from "@opencode-ai/plugin/tui/plugin";
import { createKeyStore, type KeyStatus } from "./key-store.js";
import { resolveOpencodeDataDir } from "./opencode-runtime-paths.js";
import { readLastRotationDecision, sanitizeMessage } from "./rotation-log.js";

const id = "opencode-key-rotator";
const TOAST_DURATION_MS = 11_000;
type RotationDecision = { providerID?: string; reason: string };

const plugin = {
  id,
  setup(context) {
    return context.ui.slot({
      append: "app",
      render: () => {
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "key_rotator.save",
              title: "Save current provider key",
              group: "Key Rotator",
              palette: true,
              slash: { name: "key-save" },
              run: () => openSaveKey(context),
            },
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
  },
} satisfies Definition;

async function openSaveKey(context: Context): Promise<void> {
  const providers = await safeCall(() => getStore().listProviderIDs(), context);
  if (!providers || providers.length === 0) {
    await showAlert(context, "No providers", "No active provider credentials or saved keys were found.");
    return;
  }

  const providerID = await context.ui.dialog.select({
    title: "Save provider key",
    placeholder: "Choose provider",
    options: providers.map((value) => ({ title: value, value })),
  });
  if (providerID !== undefined) await askAlias(context, providerID);
}

async function askAlias(context: Context, providerID: string): Promise<void> {
  const alias = await context.ui.dialog.prompt({
    title: `Alias for ${providerID}`,
    placeholder: "personal, work, backup...",
  });
  if (alias === undefined) return;

  const cleanAlias = alias.trim();
  if (!cleanAlias) {
    await showAlert(context, "Missing alias", "Alias cannot be empty.");
    return;
  }

  const exists = await safeCall(
    () =>
      getStore()
        .listKeys(providerID)
        .some((key) => key.alias === cleanAlias),
    context,
  );
  if (exists === undefined) return;
  if (exists) {
    await confirmOverwrite(context, providerID, cleanAlias);
    return;
  }
  await saveKey(context, providerID, cleanAlias);
}

async function confirmOverwrite(context: Context, providerID: string, alias: string): Promise<void> {
  const confirmed = await context.ui.dialog.confirm({
    title: "Overwrite saved key?",
    message: `${providerID}/${alias} already exists. Overwrite it with the currently active credentials?`,
  });
  if (confirmed) await saveKey(context, providerID, alias);
}

async function saveKey(context: Context, providerID: string, alias: string): Promise<void> {
  const saved = await safeCall(() => getStore().saveCurrentProviderKey(providerID, alias, true), context);
  if (!saved) return;
  context.ui.toast.show({
    variant: "success",
    title: "Key saved",
    message: `${providerID}/${alias} saved as active.`,
    duration: TOAST_DURATION_MS,
  });
}

async function openKeySwitch(context: Context): Promise<void> {
  const providers = await safeCall(
    () =>
      getStore()
        .getStatuses()
        .filter((status) => status.aliases.some((alias) => alias !== status.activeAlias)),
    context,
  );
  if (!providers || providers.length === 0) {
    await showAlert(context, "No saved keys", "No provider has multiple saved keys to switch between.");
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
  const switchableAliases = status.aliases.filter((alias) => alias !== status.activeAlias);
  if (switchableAliases.length === 0) {
    await showAlert(context, "No alternative keys", `${status.providerID} has no alternative saved keys.`);
    return;
  }

  const alias = await context.ui.dialog.select({
    title: `Switch ${status.providerID}`,
    placeholder: "Choose alias",
    options: switchableAliases.map((value) => ({ title: value, value })),
  });
  if (alias === undefined) return;

  const result = await safeCall(() => getStore().switchProviderKey(status.providerID, alias), context);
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
      ? ["No provider keys saved yet.", "", "Use /key-save after /connect to save the current provider credentials."]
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
  if (statuses.some((status) => status.synced === false)) {
    lines.push("", "external change: current credentials no longer match the active saved alias");
  }
  return lines;
}

function formatProviderHealth(status: KeyStatus): string {
  if (status.aliases.length === 0) return "-";
  if (!status.activeAlias) return "no active alias";
  if (status.synced === false) return "external change";
  if (status.synced === undefined) return "saved keys available";
  return "synced";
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
