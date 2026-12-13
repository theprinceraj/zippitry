import { drizzle } from "drizzle-orm/d1";

import * as schema from "./schema";

// Tenant tables are read and written only through app/server/repo/** (SPEC §4).
export const getDb = (d1: D1Database) => drizzle(d1, { schema });
export type Db = ReturnType<typeof getDb>;
