import { createDatabase } from "@factory/db";
import { renderKeyRequired, taskStarter } from "@factory/sandbox";
import { tick } from "./tick";

if (renderKeyRequired(process.env) && !process.env.RENDER_API_KEY) throw new Error("the reconcile cron needs RENDER_API_KEY in its environment");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("the reconcile cron needs DATABASE_URL in its environment");
const database = createDatabase(databaseUrl, 1);
try {
  const result = await tick(await taskStarter(process.env), database.db, new Date());
  console.info(JSON.stringify({ level: "info", component: "reconcile-cron", msg: result.started ? "reconcile started" : "nothing due", ...result }));
} finally {
  await database.end();
}
