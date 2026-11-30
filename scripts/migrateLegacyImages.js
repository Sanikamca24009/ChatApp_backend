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
    console.error("Please re-run with '--confirm' flag:\n  node server/scripts/migrateLegacyImages.js --confirm\n");
    return false;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`\n⚠️  You are about to run migrateLegacyImages on database: [${dbName}]\nType 'yes' to proceed: `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "yes");
    });
  });
}

async function runLegacyImagesMigration() {
  try {
    console.log("⚓ Connecting to MongoDB for legacy image & messageType migration...");
    await connectDB();
    const dbName = mongoose.connection.name || "strawchat_dev";
    console.log(`✅ Connected to Database: [${dbName}]`);

    const confirmed = await confirmExecution(dbName);
    if (!confirmed) {
      console.log("Operation cancelled.");
      process.exit(0);
    }

    console.log("📜 Starting idempotent migration of legacy images and missing messageTypes...");

    // 1. Migrate legacy messages that have an image field but missing/empty messageType
    // Sets messageType: "image" and mediaUrl: "$image" (if mediaUrl is missing)
    const legacyImageResult = await Message.updateMany(
      {
        image: { $exists: true, $ne: null, $ne: "" },
        $or: [
          { messageType: { $exists: false } },
          { messageType: null },
          { messageType: "" }
        ]
      },
      [
        {
          $set: {
            messageType: "image",
            mediaUrl: { $ifNull: ["$mediaUrl", "$image"] }
          }
        }
      ]
    );
    console.log(`✅ [1/3] Migrated ${legacyImageResult.modifiedCount} legacy image messages -> messageType: 'image' and mediaUrl set.`);

    // 2. Ensure any messages that have an image and messageType: "image" have mediaUrl populated
    const mediaUrlFillResult = await Message.updateMany(
      {
        image: { $exists: true, $ne: null, $ne: "" },
        messageType: "image",
        $or: [
          { mediaUrl: { $exists: false } },
          { mediaUrl: null },
          { mediaUrl: "" }
        ]
      },
      [
        {
          $set: {
            mediaUrl: "$image"
          }
        }
      ]
    );
    console.log(`✅ [2/3] Filled mediaUrl for ${mediaUrlFillResult.modifiedCount} messages from image field.`);

    // 3. Set messageType: "text" for all remaining messages where messageType is missing or null
    const textResult = await Message.updateMany(
      {
        $or: [
          { messageType: { $exists: false } },
          { messageType: null },
          { messageType: "" }
        ]
      },
      {
        $set: { messageType: "text" }
      }
    );
    console.log(`✅ [3/3] Updated ${textResult.modifiedCount} text messages with missing messageType -> messageType: 'text'.`);

    // Verify final stats
    const totalCount = await Message.countDocuments();
    const imageCount = await Message.countDocuments({ messageType: "image" });
    const videoCount = await Message.countDocuments({ messageType: "video" });
    const docCount = await Message.countDocuments({ messageType: "document" });
    const textCount = await Message.countDocuments({ messageType: "text" });
    const unmigratedCount = await Message.countDocuments({
      $or: [
        { messageType: { $exists: false } },
        { messageType: null },
        { messageType: "" }
      ]
    });

    console.log("\n📊 Migration Summary & Database Verification:");
    console.log(`   - Total Messages:   ${totalCount}`);
    console.log(`   - Image Messages:   ${imageCount}`);
    console.log(`   - Video Messages:   ${videoCount}`);
    console.log(`   - Document Messages: ${docCount}`);
    console.log(`   - Text Messages:    ${textCount}`);
    console.log(`   - Unmigrated:       ${unmigratedCount}`);

    console.log("\n🎉 Migration completed successfully! Shared Cargo (Media tab) will now seamlessly display both legacy and new media.");
  } catch (error) {
    console.error("❌ Migration failed with error:", error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log("🔌 Database disconnected.");
  }
}

runLegacyImagesMigration();
