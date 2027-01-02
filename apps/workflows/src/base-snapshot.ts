import { schemaWaitMs } from "@factory/core";
import { awaitSchema, baseSnapshotStore, createDatabase } from "@factory/db";
import { buildBaseSnapshot, renderKeyRequired, sandboxWiring } from "@factory/sandbox";

type Env = Record<string, string | undefined>;

export async function runBuildBaseSnapshot(owner: string, env: Env = process.env) {
  const { RENDER_API_KEY: apiKey, DATABASE_URL: databaseUrl } = env;
  if (!databaseUrl || (renderKeyRequired(env) && !apiKey)) {
    const missing = [renderKeyRequired(env) && !apiKey ? "RENDER_API_KEY" : null, databaseUrl ? null : "DATABASE_URL"].filter((name) => name !== null);
    throw new Error(`buildBaseSnapshot needs ${missing.join(" and ")} in the environment`);
  }
  const wiring = await sandboxWiring(env);
  const sandboxes = wiring.client;
  const groupId = await wiring.groupId();
  const database = createDatabase(databaseUrl, 2);
  try {
    await awaitSchema(database.pool, { waitMs: schemaWaitMs("buildBaseSnapshot") });
    const result = await buildBaseSnapshot({ sandboxes, store: baseSnapshotStore(database), groupId, owner });
    const { id, provisionHash, snapshotId, sandboxGroupId } = result.snapshot;
    return { outcome: result.outcome, buildId: id, provisionHash, snapshotId, sandboxGroupId, ...(result.outcome === "built" ? { versions: result.versions } : {}) };
  } finally {
    await database.end();
  }
}
