import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import dns from "dns";
import readline from "readline";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../.env") });
dotenv.config();

try {
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
} catch (_) {}

import User from "../models/User.js";
import Message from "../models/Message.js";
import Status from "../models/Status.js";
import StatusView from "../models/StatusView.js";
import ChatSettings from "../models/ChatSettings.js";
import ConversationSettings from "../models/ConversationSettings.js";
import StarredMessage from "../models/StarredMessage.js";
import PushSubscription from "../models/PushSubscription.js";
import Block from "../models/Block.js";
import Crew from "../models/Crew.js";
import Report from "../models/Report.js";
import RateLimit from "../models/RateLimit.js";

const models = [
    { name: "User", model: User },
    { name: "Message", model: Message },
    { name: "Status", model: Status },
    { name: "StatusView", model: StatusView },
    { name: "ChatSettings", model: ChatSettings },
    { name: "ConversationSettings", model: ConversationSettings },
    { name: "StarredMessage", model: StarredMessage },
    { name: "PushSubscription", model: PushSubscription },
    { name: "Block", model: Block },
    { name: "Crew", model: Crew },
    { name: "Report", model: Report },
    { name: "RateLimit", model: RateLimit }
];

async function confirmExecution(dbName) {
    const hasConfirmArg = process.argv.includes("--confirm") || process.argv.includes("-y") || process.argv.includes("--force");
    if (hasConfirmArg) {
        return true;
    }

    if (!process.stdin.isTTY) {
        console.error(`\n[ABORTED] Deliberate confirmation required to run against database '${dbName}'.`);
        console.error("Please re-run with '--confirm' flag:");
        console.error("  node scripts/syncIndexes.js --confirm\n");
        return false;
    }

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    return new Promise((resolve) => {
        rl.question(`\n⚠️  You are about to sync database indexes on: [${dbName}]\nType 'yes' to proceed: `, (answer) => {
            rl.close();
            resolve(answer.trim().toLowerCase() === "yes");
        });
    });
}

async function run() {
    console.log("=== STRAWCHAT DATABASE INDEX SYNCHRONIZATION ===");

    const uri = process.env.MONGODB_URI;
    if (!uri) {
        console.error("ERROR: MONGODB_URI environment variable is required.");
        process.exit(1);
    }

    const dbName = process.env.DB_NAME || (process.env.NODE_ENV === "production" ? "chat-app" : "strawchat_dev");

    console.log(`Target Database: ${dbName}`);
    console.log(`Environment:     NODE_ENV=${process.env.NODE_ENV || "development"}`);

    const confirmed = await confirmExecution(dbName);
    if (!confirmed) {
        console.log("Operation cancelled by user.");
        process.exit(0);
    }

    console.log("\nConnecting to MongoDB...");
    await mongoose.connect(uri, {
        dbName,
        serverSelectionTimeoutMS: 10000,
        autoIndex: false // We are building indexes deliberately here
    });

    console.log(`Connected successfully. Checking and creating missing indexes (non-destructive)...\n`);

    let totalCreated = 0;

    for (const { name, model } of models) {
        try {
            // Get indexes before
            let beforeIndexes = [];
            try {
                beforeIndexes = await model.collection.indexes();
            } catch {
                beforeIndexes = [];
            }
            const beforeNames = new Set(beforeIndexes.map((idx) => idx.name));

            // createIndexes creates missing schema indexes and NEVER drops existing ones
            await model.createIndexes();

            // Get indexes after
            const afterIndexes = await model.collection.indexes();
            const created = afterIndexes.filter((idx) => !beforeNames.has(idx.name));

            if (created.length > 0) {
                console.log(`[+] ${name}: Created ${created.length} new index(es):`);
                created.forEach((idx) => {
                    const keys = JSON.stringify(idx.key);
                    const flags = idx.unique ? " (UNIQUE)" : (idx.expireAfterSeconds !== undefined ? ` (TTL: ${idx.expireAfterSeconds}s)` : "");
                    console.log(`    - ${idx.name}: ${keys}${flags}`);
                });
                totalCreated += created.length;
            } else {
                console.log(`[✓] ${name}: All ${afterIndexes.length} index(es) already exist and up to date.`);
            }
        } catch (err) {
            console.error(`[!] Error syncing indexes for ${name}:`, err.message);
        }
    }

    console.log(`\n=== INDEX SYNC COMPLETE ===`);
    console.log(`Total new indexes created: ${totalCreated}`);

    await mongoose.disconnect();
    console.log("Disconnected from database.");
}

run().catch((err) => {
    console.error("Fatal error during index sync:", err);
    process.exit(1);
});
