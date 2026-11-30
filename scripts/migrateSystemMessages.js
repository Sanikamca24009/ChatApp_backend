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
    console.error("Please re-run with '--confirm' flag:\n  node server/scripts/migrateSystemMessages.js --confirm\n");
    return false;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`\n⚠️  You are about to run migrateSystemMessages on database: [${dbName}]\nType 'yes' to proceed: `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "yes");
    });
  });
}

async function runMigration() {
  try {
    console.log("Connecting to database for System Messages migration...");
    await connectDB();
    const dbName = mongoose.connection.name || "strawchat_dev";
    console.log(`Connected to Database: [${dbName}]`);

    const confirmed = await confirmExecution(dbName);
    if (!confirmed) {
      console.log("Operation cancelled.");
      process.exit(0);
    }

    console.log("Running idempotent System Messages migration...");

    // Identify crew inaugural/system messages:
    // 1. senderRole === "System"
    // 2. crew message with text matching inaugural pattern ("assembled!" and "Let's set sail!")
    const query = {
      $or: [
        { senderRole: "System" },
        {
          $and: [
            { crewId: { $ne: null } },
            { text: { $regex: /assembled!/i } },
            { text: { $regex: /Let's set sail!/i } }
          ]
        }
      ],
      isSystem: { $ne: true }
    };

    const countToUpdate = await Message.countDocuments(query);
    console.log(`Found ${countToUpdate} existing system messages needing migration.`);

    const result = await Message.updateMany(query, {
      $set: { isSystem: true }
    });

    console.log(`Successfully updated ${result.modifiedCount} system messages (isSystem: true).`);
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
