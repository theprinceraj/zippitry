// Fixture for tenant-access.node.test.ts: a file in app/server/repo/** or app/server/db/** that
// re-exports tenant tables would hand every other file a module path around the scan, so each
// export below must be reported. It is read as text, never run.
import * as schema from "~/server/db/schema";
import { tenants } from "~/server/db/schema";

export * from "~/server/db/schema";
export { resources as r } from "~/server/db/schema";
export { schema, tenants };
export default tenants;
