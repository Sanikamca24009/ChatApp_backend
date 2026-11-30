import "dotenv/config";
import dns from "node:dns";
try {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
} catch (_) {}

import mongoose from "mongoose";
import readline from "readline";
import config from "../config.js";
import Message from "../models/Message.js";

/**
 * Confirmation guard for migration scripts.
 * Automatically proceeds for dev/test databases or when explicitly passed --confirm / -y / --force.
 * Requires explicit confirmation when targeting production databases.
 */
async function confirmExecution(dbName) {
  const hasConfirmArg =
    process.argv.includes("--confirm") ||
    process.argv.includes("-y") ||
    process.argv.includes("--force");
  if (hasConfirmArg) return true;

  const isDevOrTest =
    dbName.toLowerCase().includes("dev") ||
    dbName.toLowerCase().includes("test");
  if (isDevOrTest) return true;

  if (!process.stdin.isTTY) {
    console.error(`\n[ABORTED] Deliberate confirmation required to run against database '${dbName}'.`);
    console.error("Please re-run with '--confirm' flag:\n  node scripts/migrateStatusReply.js --confirm\n");
    return false;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(
      `\n⚠️  You are about to run migrateStatusReply on database: [${dbName}]\nType 'yes' to proceed: `,
      (answer) => {
        rl.close();
        resolve(answer.trim().toLowerCase() === "yes");
      }
    );
  });
}

/**
 * Idempotent migration script to unset legacy empty statusReply subdocuments ({ statusId: null }).
 */
async function runStatusReplyMigration() {
  try {
    // Support custom database target via --db flag (e.g. node migrateStatusReply.js --db chat-app)
    const dbArgIndex = process.argv.indexOf("--db");
    const targetDbName =
      (dbArgIndex !== -1 && process.argv[dbArgIndex + 1]) ||
      process.env.DB_NAME ||
      config.DB_NAME ||
      "strawchat_dev";

    console.log("⚓ Connecting to MongoDB for statusReply migration...");
    await mongoose.connect(config.MONGODB_URI, {
      dbName: targetDbName,
      serverSelectionTimeoutMS: 5000,
    });

    const activeDbName = mongoose.connection.name || targetDbName;
    console.log(`✅ Connected to Database: [${activeDbName}]`);

    const confirmed = await confirmExecution(activeDbName);
    if (!confirmed) {
      console.log("Operation cancelled.");
      await mongoose.disconnect();
      process.exit(0);
    }

    console.log("📜 Starting idempotent cleanup of empty statusReply objects...");

    // Query matches documents where statusReply is a non-null object but statusId is null or missing
    const filter = {
      statusReply: { $exists: true, $ne: null },
      $or: [
        { "statusReply.statusId": null },
        { "statusReply.statusId": { $exists: false } }
      ]
    };

    const countBefore = await Message.countDocuments(filter);
    console.log(`Found ${countBefore} message(s) requiring cleanup in [${activeDbName}].`);

    if (countBefore === 0) {
      console.log("✨ All messages are already clean. No changes needed.");
    } else {
      const result = await Message.updateMany(filter, { $set: { statusReply: null } });
      console.log(`✅ Successfully cleaned ${result.modifiedCount} message(s) in [${activeDbName}].`);
    }

    await mongoose.disconnect();
    console.log("⚓ Disconnected cleanly from MongoDB. Migration completed successfully.");
    process.exit(0);
  } catch (err) {
    console.error("❌ Migration failed:", err.message);
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    process.exit(1);
  }
}

runStatusReplyMigration();
