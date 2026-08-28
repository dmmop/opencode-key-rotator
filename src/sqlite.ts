import { createRequire } from "node:module";

export type SqliteValue = string | number | bigint | Uint8Array | null;
export type RunResult = { changes: number | bigint; lastInsertRowid: number | bigint };

type NativeStatement = {
  all(...params: SqliteValue[]): unknown[];
  get(...params: SqliteValue[]): unknown;
  run(...params: SqliteValue[]): RunResult;
};

type NativeDatabase = {
  close(): void;
  exec(sql: string): unknown;
  prepare(sql: string): NativeStatement;
};

type NativeDatabaseConstructor = new (filename: string) => NativeDatabase;

const runtimeRequire = createRequire(import.meta.url);
const NativeDatabaseSync: NativeDatabaseConstructor =
  "Bun" in globalThis ? (runtimeRequire("bun:sqlite") as { Database: NativeDatabaseConstructor }).Database : loadNodeDatabase();

function loadNodeDatabase(): NativeDatabaseConstructor {
  try {
    return (runtimeRequire("node:sqlite") as { DatabaseSync: NativeDatabaseConstructor }).DatabaseSync;
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
    throw new Error(
      "node:sqlite is unavailable. Node 22.5 through 22.12 must run with NODE_OPTIONS=--experimental-sqlite (the installed opencode-key-rotator CLI enables it automatically).",
      { cause: error },
    );
  }
}

export class StatementSync {
  constructor(private readonly statement: NativeStatement) {}

  all(...params: SqliteValue[]): unknown[] {
    return this.statement.all(...params);
  }

  get(...params: SqliteValue[]): unknown | undefined {
    // Node 22.5 may return a null-filled row from get() when no row matches.
    return this.statement.all(...params)[0] ?? undefined;
  }

  run(...params: SqliteValue[]): RunResult {
    return this.statement.run(...params);
  }
}

export class DatabaseSync {
  private readonly database: NativeDatabase;

  constructor(filename: string) {
    this.database = new NativeDatabaseSync(filename);
  }

  close(): void {
    this.database.close();
  }

  exec(sql: string): void {
    this.database.exec(sql);
  }

  prepare(sql: string): StatementSync {
    return new StatementSync(this.database.prepare(sql));
  }
}
