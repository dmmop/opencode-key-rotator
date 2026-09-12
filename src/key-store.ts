import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { KeyStoreError } from "./errors.js";
import type { DatabaseSync } from "./sqlite.js";
import {
  getCredential,
  openCredentialDb,
  parseCredentialValue,
  withWriteTransaction,
  type CredentialRow,
  type CredentialValue,
} from "./opencode-credential-db.js";

export type JsonObject = Record<string, unknown>;
export type Fingerprint = { hash: string; type: "oauth" | "api" | "unknown"; stability: "stable" | "unstable" };
export type ActiveProvider = { alias: string; credentialID: string; fingerprint: Fingerprint; updatedAt: string };
export type ActiveState = { providers: Record<string, ActiveProvider> };
export type KeyAlias = {
  providerID: string;
  credentialID: string;
  alias: string;
  displayAlias: string;
  fingerprint: Fingerprint;
};
export type KeyStatus = {
  providerID: string;
  activeAlias?: string;
  aliases: string[];
  synced?: boolean;
  connected?: boolean;
};
export type SwitchResult = { providerID: string; previousAlias?: string; activeAlias: string };
export type KeyStore = ReturnType<typeof createKeyStore>;

export function createKeyStore(dataDir: string) {
  const resolvedDataDir = path.resolve(dataDir);
  const paths = {
    dataDir: resolvedDataDir,
    keysDir: path.join(resolvedDataDir, "keys"),
    rotationLogFile: path.join(resolvedDataDir, "keys", "rotation.log.jsonl"),
    dbFile: path.join(resolvedDataDir, "opencode.db"),
  };
  function ensureKeysDir(): void {
    fs.mkdirSync(paths.keysDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(paths.keysDir, 0o700);
    } catch {}
  }
  function db<T>(operation: (database: DatabaseSync) => T): T {
    const database = openCredentialDb(resolvedDataDir);
    try {
      return operation(database);
    } finally {
      database.close();
    }
  }
  function write<T>(operation: (database: DatabaseSync) => T): T {
    return db((database) => withWriteTransaction(database, () => operation(database)));
  }

  function listKeys(providerID?: string): KeyAlias[] {
    return db((database) => {
      const rows = (
        providerID
          ? database.prepare("SELECT * FROM credential WHERE integration_id = ? ORDER BY label, id").all(providerID)
          : database.prepare("SELECT * FROM credential WHERE integration_id IS NOT NULL ORDER BY integration_id, label, id").all()
      ) as CredentialRow[];
      return aliasesFromRows(rows);
    });
  }
  function listProviderIDs(): string[] {
    return db(listProviderIDsInDb);
  }
  function getStatuses(): KeyStatus[] {
    return db((database) => {
      const providers = listProviderIDsInDb(database);
      return providers.map((providerID) => {
        const credential = getCredential(database, providerID);
        const aliases = aliasesFromRows(
          database.prepare("SELECT * FROM credential WHERE integration_id = ? ORDER BY label, id").all(providerID) as CredentialRow[],
        );
        return {
          providerID,
          activeAlias: aliases.find((alias) => alias.credentialID === credential?.id)?.displayAlias,
          aliases: aliases.map((alias) => alias.displayAlias),
          synced: credential ? true : undefined,
          connected: aliases.length > 0,
        };
      });
    });
  }
  function switchProviderKey(providerID: string, alias: string, _reason = "key-switch"): SwitchResult {
    validateProviderID(providerID);
    validateAlias(alias);
    return write((database) => {
      const previous = activeFor(database, providerID, getCredential(database, providerID));
      return switchToLabel(database, providerID, previous, alias);
    });
  }
  function switchProviderKeyByID(providerID: string, credentialID: string, _reason = "key-switch"): SwitchResult {
    validateProviderID(providerID);
    validateAlias(credentialID);
    return write((database) => {
      const previous = activeFor(database, providerID, getCredential(database, providerID));
      return switchToCredentialID(database, providerID, previous, credentialID);
    });
  }
  function switchProviderKeyToNext(
    providerID: string,
    availableCredentialIDs: string[],
    expectedCredentialID: string,
    _reason = "auto-rotate",
  ): SwitchResult | { skipped: "active_changed" } | undefined {
    validateProviderID(providerID);
    validateAlias(expectedCredentialID);
    for (const credentialID of availableCredentialIDs) validateAlias(credentialID);
    return write((database) => {
      const previous = activeFor(database, providerID, getCredential(database, providerID));
      if (previous?.credentialID !== expectedCredentialID) return { skipped: "active_changed" };
      const aliases = aliasesFromRows(
        database.prepare("SELECT * FROM credential WHERE integration_id = ? ORDER BY label, id").all(providerID) as CredentialRow[],
      );
      const allowed = new Set(availableCredentialIDs);
      const currentIndex = aliases.findIndex((alias) => alias.credentialID === previous.credentialID);
      let targetID: string | undefined;
      for (let offset = 1; offset <= aliases.length; offset += 1) {
        const alias = aliases[(currentIndex + offset + aliases.length) % aliases.length];
        if (alias && alias.credentialID !== previous?.credentialID && allowed.has(alias.credentialID)) {
          targetID = alias.credentialID;
          break;
        }
      }
      if (!targetID) return undefined;
      return switchToCredentialID(database, providerID, previous, targetID);
    });
  }
  function readActiveState(): ActiveState {
    return db((database) => {
      const state: ActiveState = { providers: {} };
      for (const providerID of listProviderIDsInDb(database)) {
        const credential = getCredential(database, providerID);
        const active = activeFor(database, providerID, credential);
        if (active) state.providers[providerID] = active;
      }
      return state;
    });
  }
  function readActiveAliases(): Record<string, string> {
    return Object.fromEntries(Object.entries(readActiveState().providers).map(([provider, active]) => [provider, active.alias]));
  }

  return {
    paths,
    ensureKeysDir,
    listKeys,
    listProviderIDs,
    getStatuses,
    switchProviderKey,
    switchProviderKeyByID,
    switchProviderKeyToNext,
    readActiveState,
    readActiveAliases,
    calculateFingerprint,
  };

  function aliasFromRow(row: CredentialRow, displayAlias: string): KeyAlias {
    const value = parseValue(row.value);
    return {
      providerID: row.integration_id!,
      credentialID: row.id,
      alias: row.label,
      displayAlias,
      fingerprint: calculateFingerprint(value),
    };
  }

  function aliasesFromRows(rows: CredentialRow[]): KeyAlias[] {
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.label, (counts.get(row.label) ?? 0) + 1);
    const positions = new Map<string, number>();
    return rows.map((row) => {
      const position = (positions.get(row.label) ?? 0) + 1;
      positions.set(row.label, position);
      return aliasFromRow(row, counts.get(row.label)! > 1 ? `${row.label} (${position})` : row.label);
    });
  }
}

function listProviderIDsInDb(db: DatabaseSync): string[] {
  return [
    ...new Set([
      ...(
        db.prepare("SELECT integration_id FROM credential WHERE integration_id IS NOT NULL").all() as Array<{ integration_id: string }>
      ).map((row) => row.integration_id),
    ]),
  ].sort();
}
function parseValue(value: string): CredentialValue {
  return parseCredentialValue(value);
}
function activeFor(db: DatabaseSync, providerID: string, credential: CredentialRow | undefined): ActiveProvider | undefined {
  return inspectActive(db, providerID, credential).value;
}
function inspectActive(_db: DatabaseSync, _providerID: string, credential: CredentialRow | undefined): { value?: ActiveProvider } {
  if (!credential) return {};
  const credentialFingerprint = calculateFingerprint(parseValue(credential.value));
  return {
    value: {
      alias: credential.label,
      credentialID: credential.id,
      fingerprint: credentialFingerprint,
      updatedAt: new Date(credential.time_updated).toISOString(),
    },
  };
}
function switchToLabel(db: DatabaseSync, providerID: string, previous: ActiveProvider | undefined, label: string): SwitchResult {
  const matches = db
    .prepare("SELECT * FROM credential WHERE integration_id = ? AND label = ? ORDER BY id LIMIT 2")
    .all(providerID, label) as CredentialRow[];
  if (matches.length !== 1) throw new KeyStoreError("NOT_CONNECTED", `Label '${providerID}/${label}' was not found or is ambiguous`);
  return switchToCredential(db, providerID, previous, matches[0]!);
}
function switchToCredentialID(
  db: DatabaseSync,
  providerID: string,
  previous: ActiveProvider | undefined,
  credentialID: string,
): SwitchResult {
  const target = db.prepare("SELECT * FROM credential WHERE integration_id = ? AND id = ?").get(providerID, credentialID) as
    | CredentialRow
    | undefined;
  if (!target) throw new KeyStoreError("NOT_CONNECTED", `Connection '${providerID}/${credentialID}' was not found`);
  return switchToCredential(db, providerID, previous, target);
}
function switchToCredential(
  db: DatabaseSync,
  providerID: string,
  previous: ActiveProvider | undefined,
  target: CredentialRow,
): SwitchResult {
  parseValue(target.value);
  activateCredential(db, providerID, target.id);
  return { providerID, previousAlias: previous?.alias, activeAlias: target.label };
}
function activateCredential(db: DatabaseSync, providerID: string, credentialID: string): void {
  db.prepare("UPDATE credential SET active = 0 WHERE integration_id = ? AND active = 1").run(providerID);
  db.prepare("UPDATE credential SET active = 1, time_updated = ? WHERE id = ? AND integration_id = ?").run(
    Date.now(),
    credentialID,
    providerID,
  );
}
function calculateFingerprint(credential: JsonObject): Fingerprint {
  const type = credential.type;
  if (type === "oauth") {
    const methodID = typeof credential.methodID === "string" ? credential.methodID : "";
    const metadata = credential.metadata as JsonObject | undefined;
    const account = typeof metadata?.accountID === "string" ? metadata.accountID : jwtAccount(credential.access);
    if (account) return fingerprint("oauth", "stable", [type, methodID, account]);
    return fingerprint("oauth", "unstable", [type, methodID, String(credential.refresh ?? ""), String(credential.access ?? "")]);
  }
  if (type === "key") return fingerprint("api", "stable", [type, String(credential.key ?? "")]);
  return fingerprint("unknown", "unstable", [
    JSON.stringify(
      Object.fromEntries(
        Object.keys(credential)
          .sort()
          .map((key) => [key, typeof credential[key]]),
      ),
    ),
  ]);
}
function jwtAccount(token: unknown): string | undefined {
  if (typeof token !== "string") return undefined;
  try {
    const part = token.split(".")[1];
    const payload = JSON.parse(Buffer.from(part, "base64url").toString()) as JsonObject;
    return typeof payload.account_id === "string" ? payload.account_id : undefined;
  } catch {
    return undefined;
  }
}
function fingerprint(type: Fingerprint["type"], stability: Fingerprint["stability"], parts: string[]): Fingerprint {
  return { hash: `sha256:${crypto.createHash("sha256").update(parts.join("\0")).digest("hex")}`, type, stability };
}
function validateProviderID(providerID: string): void {
  if (!providerID || providerID.length > 200 || /[\u0000-\u001f\u007f]/.test(providerID))
    throw new KeyStoreError("INVALID_INPUT", "Invalid provider ID");
}
function validateAlias(alias: string): void {
  if (typeof alias !== "string" || !alias.trim() || alias.length > 200 || /[\u0000-\u001f\u007f]/.test(alias))
    throw new KeyStoreError("INVALID_INPUT", "Alias must be a non-empty label without control characters");
}
