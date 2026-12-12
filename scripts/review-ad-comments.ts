import { readFileSync } from "node:fs";
import { getPrisma } from "@/lib/db/client";
import { reviewAdComments } from "@/lib/polling/ad-review";

async function main() {
  const [workspaceId, connectionId, file, ...extra] = process.argv.slice(2);
  if (!workspaceId || !connectionId || !file || extra.length)
    throw new Error("Expected workspace ID, Instagram connection ID and JSON file");
  const payloads: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(payloads) || payloads.length > 5000)
    throw new Error("Use an array of up to 5000 original Zernio webhook payloads");
  const db = getPrisma();
  try {
    const rows = await db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return reviewAdComments(tx, workspaceId, connectionId, payloads);
    }, { isolationLevel: "RepeatableRead" });
    console.log(JSON.stringify({ received: payloads.length, uniqueAdComments: rows.length, rows }, null, 2));
  } finally {
    await db.$disconnect();
  }
}

main().catch(() => {
  console.error("Review failed. Check input, workspace, connection and database access.");
  process.exitCode = 1;
});
