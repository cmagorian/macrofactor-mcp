// Stand-ins for the Workers globals that the shared source refers to.

import type { D1Database as SqliteD1 } from "./d1";

declare global {
  type D1Database = SqliteD1;
  type ScheduledEvent = unknown;
  interface ExecutionContext {
    waitUntil(promise: Promise<unknown>): void;
  }
}
