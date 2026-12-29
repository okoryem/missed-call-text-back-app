// Lets the app's own code, written for D1, run on a visitor's private SQLite database.
type Row = Record<string, SqlStorageValue>;

class Statement {
  readonly sql: SqlStorage;
  readonly query: string;
  readonly params: unknown[];
  constructor(sql: SqlStorage, query: string, params: unknown[] = []) { this.sql = sql; this.query = query; this.params = params; }

  bind(...params: unknown[]) { return new Statement(this.sql, this.query, params); }
  execute() {
    const results = this.sql.exec<Row>(this.query, ...(this.params as SqlStorageValue[])).toArray();
    const changes = this.sql.exec<{ n: number }>("SELECT changes() AS n").one().n;
    return { results, success: true, meta: { changes } };
  }
  async run() { return this.execute(); }
  async all() { return this.execute(); }
  async first(column?: string) {
    const row = this.execute().results[0];
    return row ? (column ? row[column] : row) : null;
  }
}

/** Only the parts of D1 this app uses. */
export function sqliteAsD1(storage: DurableObjectStorage): D1Database {
  return {
    prepare: (query: string) => new Statement(storage.sql, query),
    batch: async (statements: Statement[]) => storage.transactionSync(() => statements.map((s) => s.execute())),
  } as unknown as D1Database;
}
