import "dotenv/config";
import mongoose from "mongoose";
import readline from "readline";
import { connectDB } from "../lib/db.js";
import Message from "../models/Message.js";

async function confirmExecution(dbName) {
  const hasConfirmArg = process.argv.includes("--confirm") || process.argv.includes("-y") || process.argv.includes("--force");
  if (hasConfirmArg) return true;

  const isDevOrTest = dbName.toLowerCase().includes("dev") || dbName.toLowerCase().includes("test");
  if (isDevOrTest) return true;

  if (!process.stdin.isTTY) {
    console.error(`\n[ABORTED] Deliberate confirmation required to run against database '${dbName}'.`);
    console.error("Please re-run with '--confirm' flag:\n  node server/scripts/migrateMessageStatus.js --confirm\n");
    return false;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`\n⚠️  You are about to run migrateMessageStatus on database: [${dbName}]\nType 'yes' to proceed: `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "yes");
    });
  });
}

async function runMigration() {
  try {
    console.log("Connecting to database for Message Status migration...");
    await connectDB();
    const dbName = mongoose.connection.name || "strawchat_dev";
    console.log(`Connected to Database: [${dbName}]`);

    const confirmed = await confirmExecution(dbName);
    if (!confirmed) {
      console.log("Operation cancelled.");
      process.exit(0);
    }

    console.log("Running idempotent Message Status migration...");

    // 1. Where seen === true and status is missing or not a valid status
    const seenResult = await Message.updateMany(
      {
        seen: true,
        $or: [
          { status: { $exists: false } },
          { status: null },
          { status: { $nin: ["sent", "delivered", "seen"] } }
        ]
      },
      {
        $set: { status: "seen" }
      }
    );
    console.log(`Updated ${seenResult.modifiedCount} messages (seen: true) -> status: 'seen'.`);

    // 2. Where status is still missing or not a valid status
    const sentResult = await Message.updateMany(
      {
        $or: [
          { status: { $exists: false } },
          { status: null },
          { status: { $nin: ["sent", "delivered", "seen"] } }
        ]
      },
      {
        $set: { status: "sent" }
      }
    );
    console.log(`Updated ${sentResult.modifiedCount} messages -> status: 'sent'.`);

    console.log("Migration completed successfully!");
  } catch (error) {
    console.error("Migration failed:", error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log("Database disconnected.");
  }
}

runMigration();
