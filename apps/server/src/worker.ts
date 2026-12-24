import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import { readConfig } from "./config";
import type { Database } from "./db";
import { createService } from "./service";
import type { Job } from "./service";

// The parts of Cloudflare's runtime used here. Its full type package clashes with the DOM types.
interface State {
  storage: {
    sql: { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, SQLOutputValue>[] } };
    transactionSync<T>(write: () => T): T;
    getAlarm(): Promise<number | null>;
    setAlarm(time: number): Promise<void>;
  };
  waitUntil(work: Promise<unknown>): void;
}
type Env = Record<string, string | undefined>;
interface Bindings { MUXPAY: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }

const TICK_MS = 3000;

/** Gives Durable Object storage the node:sqlite interface that the store expects. */
function database({ sql, transactionSync }: { sql: State["storage"]["sql"]; transactionSync: State["storage"]["transactionSync"] }): Database {
  // Bindings must be strings or numbers. SQLite turns a digit string back into an exact integer for INTEGER columns.
  const rows = (query: string, values: SQLInputValue[]) =>
    sql.exec(query, ...values.map((value) => typeof value === "bigint" ? value.toString() : value)).toArray();
  return {
    exec: (query) => void sql.exec(query),
    prepare: (query) => ({
      run(...values) {
        rows(query, values);
        return { changes: rows("SELECT changes() AS changes", [])[0].changes as number };
      },
      get: (...values) => rows(query, values)[0],
      all: (...values) => rows(query, values),
    }),
    transactionSync,
  };
}

/** The whole server in one Durable Object, so there is a single database and a single sender for each account. */
export class MuxPayServer {
  private readonly service: ReturnType<typeof createService>;
  private readonly due = new Map<Job, number>();

  constructor(private readonly state: State, env: Env) {
    const { storage } = state;
    this.service = createService(readConfig(env), database({
      sql: storage.sql, transactionSync: (write) => storage.transactionSync(write),
    }));
  }

  async fetch(request: Request) {
    if (await this.state.storage.getAlarm() === null) await this.state.storage.setAlarm(Date.now());
    return this.service.app.fetch(request);
  }

  /** Starts each job that is due. Slow jobs carry on in the background without holding up the others. */
  async alarm() {
    await this.state.storage.setAlarm(Date.now() + TICK_MS);
    for (const job of this.service.jobs) {
      if (Date.now() < (this.due.get(job) ?? 0)) continue;
      this.due.set(job, Infinity);
      this.state.waitUntil(job.work().catch((error) => console.error(job.label, error))
        .finally(() => this.due.set(job, Date.now() + job.delay)));
    }
  }
}

export default {
  fetch: (request: Request, { MUXPAY }: Bindings) => MUXPAY.get(MUXPAY.idFromName("main")).fetch(request),
};
