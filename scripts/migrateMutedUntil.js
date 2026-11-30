import mongoose from "mongoose";
import dns from "dns";
import readline from "readline";
import "dotenv/config";

try {
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
} catch (_) {}

import { FAR_FUTURE_MUTE_DATE } from "../lib/muteHelper.js";

async function confirmExecution(dbName) {
    const hasConfirmArg = process.argv.includes("--confirm") || process.argv.includes("-y") || process.argv.includes("--force");
    if (hasConfirmArg) {
        return true;
    }

    const isDevOrTest = dbName.toLowerCase().includes("dev") || dbName.toLowerCase().includes("test");
    if (isDevOrTest) {
        return true; // Auto-confirm on safe development/test databases
    }

    if (!process.stdin.isTTY) {
        console.error(`\n[ABORTED] Deliberate confirmation required to run against database '${dbName}'.`);
        console.error("Please re-run with '--confirm' flag:");
        console.error("  node scripts/migrateMutedUntil.js --confirm\n");
        return false;
    }

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    return new Promise((resolve) => {
        rl.question(`\n⚠️  You are about to run mutedUntil migration on database: [${dbName}]\nType 'yes' to proceed: `, (answer) => {
            rl.close();
            resolve(answer.trim().toLowerCase() === "yes");
        });
    });
}

async function run() {
    console.log("====================================================");
    console.log("   STRAWCHAT CHATSETTINGS MUTEDUNTIL MIGRATION      ");
    console.log("====================================================\n");

    const uri = process.env.MONGODB_URI;
    if (!uri) {
        console.error("FATAL: MONGODB_URI is not set in environment.");
        process.exit(1);
    }

    const dbName = process.env.DB_NAME || "strawchat_dev";
    console.log(`Connecting to MongoDB... (target DB: ${dbName})`);
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 5000 });

    const connectedDb = mongoose.connection.name || dbName;
    console.log(`Connected to Database: "${connectedDb}"\n`);

    const confirmed = await confirmExecution(connectedDb);
    if (!confirmed) {
        console.log("Operation cancelled by user.");
        await mongoose.disconnect();
        process.exit(0);
    }

    const collection = mongoose.connection.collection("chatsettings");

    // Filter matching legacy string values "forever", "always", "indefinite" (case-insensitive)
    const legacyFilter = {
        $or: [
            { mutedUntil: { $in: ["forever", "always", "indefinite", "Forever", "Always", "Indefinite"] } },
            { mutedUntil: { $type: "string", $regex: /^(forever|always|indefinite)$/i } }
        ]
    };

    const matchingCount = await collection.countDocuments(legacyFilter);
    console.log(`Found ${matchingCount} ChatSettings document(s) with legacy string mutedUntil.`);

    if (matchingCount > 0) {
        const updateResult = await collection.updateMany(
            legacyFilter,
            { $set: { mutedUntil: FAR_FUTURE_MUTE_DATE } }
        );
        console.log(`✓ Successfully updated ${updateResult.modifiedCount} document(s) to far-future date: ${FAR_FUTURE_MUTE_DATE.toISOString()}`);
    } else {
        console.log("✓ No legacy string mutedUntil documents found. Database is already fully compliant (idempotent).");
    }

    // Verify no legacy strings remain
    const remainingCount = await collection.countDocuments(legacyFilter);
    console.log(`Remaining legacy string documents: ${remainingCount}`);

    await mongoose.disconnect();
    console.log("\nDisconnected from MongoDB. Migration completed successfully.");
    process.exit(0);
}

run().catch((err) => {
    console.error("Migration script encountered fatal error:", err);
    process.exit(1);
});
