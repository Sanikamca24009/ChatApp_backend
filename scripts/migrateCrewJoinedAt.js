import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../.env") });

import mongoose from "mongoose";
import readline from "readline";
import Crew from "../models/Crew.js";
import { connectDB } from "../lib/db.js";

async function confirmExecution(dbName) {
  const hasConfirmArg = process.argv.includes("--confirm") || process.argv.includes("-y") || process.argv.includes("--force");
  if (hasConfirmArg) return true;

  const isDevOrTest = dbName.toLowerCase().includes("dev") || dbName.toLowerCase().includes("test");
  if (isDevOrTest) return true;

  if (!process.stdin.isTTY) {
    console.error(`\n[ABORTED] Deliberate confirmation required to run against database '${dbName}'.`);
    console.error("Please re-run with '--confirm' flag:\n  node server/scripts/migrateCrewJoinedAt.js --confirm\n");
    return false;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`\n⚠️  You are about to run migrateCrewJoinedAt on database: [${dbName}]\nType 'yes' to proceed: `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "yes");
    });
  });
}

/**
 * Idempotent migration script to ensure all existing crews and crew members
 * have joinedAt timestamps, roles, and new fields (description, image).
 *
 * Command: node server/scripts/migrateCrewJoinedAt.js --confirm
 */
async function runMigration() {
  try {
    console.log("⚓ Connecting to MongoDB...");
    await connectDB();
    const dbName = mongoose.connection.name || "strawchat_dev";
    console.log(`✅ Connected to Database: [${dbName}]`);

    const confirmed = await confirmExecution(dbName);
    if (!confirmed) {
      console.log("Operation cancelled.");
      process.exit(0);
    }

    const crews = await Crew.find({});
    console.log(`🔍 Inspecting ${crews.length} crews for migration...`);

    let updatedCount = 0;
    let skippedCount = 0;

    for (const crew of crews) {
      let isModified = false;
      const captainIdStr = crew.captain ? crew.captain.toString() : null;
      const defaultJoinedAt = crew.createdAt || new Date(0);

      // Ensure description is defined
      if (typeof crew.description !== "string") {
        crew.description = "";
        isModified = true;
      }

      // Ensure image is defined
      if (crew.image === undefined) {
        crew.image = null;
        isModified = true;
      }

      // Check captain in members
      const hasCaptainInMembers = crew.members.some(
        m => m.user && m.user.toString() === captainIdStr
      );

      if (!hasCaptainInMembers && crew.captain) {
        crew.members.push({
          user: crew.captain,
          role: "Captain",
          joinedAt: defaultJoinedAt,
        });
        isModified = true;
      }

      // Check all member entries
      for (const m of crew.members) {
        const isCap = captainIdStr && m.user && m.user.toString() === captainIdStr;

        if (isCap && m.role !== "Captain") {
          m.role = "Captain";
          isModified = true;
        }

        if (!m.role) {
          m.role = "Crewmate";
          isModified = true;
        }

        if (!m.joinedAt) {
          m.joinedAt = defaultJoinedAt;
          isModified = true;
        }
      }

      if (isModified) {
        await crew.save();
        updatedCount++;
        console.log(`  ✓ Updated crew: "${crew.name}" (${crew._id}) with ${crew.members.length} members`);
      } else {
        skippedCount++;
      }
    }

    console.log(`\n🎉 Migration complete!`);
    console.log(`   Updated crews: ${updatedCount}`);
    console.log(`   Already up-to-date: ${skippedCount}`);
    console.log(`   Total inspected: ${crews.length}`);

    await mongoose.disconnect();
    console.log("⚓ Disconnected from MongoDB");
    process.exit(0);
  } catch (err) {
    console.error("❌ Migration failed with error:", err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  }
}

runMigration();
