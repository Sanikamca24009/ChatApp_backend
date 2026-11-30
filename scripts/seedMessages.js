/**
 * ══════════════════════════════════════════════════════════════════
 * DEV-ONLY SEED SCRIPT: seedMessages.js
 * ══════════════════════════════════════════════════════════════════
 * This script seeds ~200 messages between two users and ~150 messages
 * in a crew channel for testing cursor-based pagination and date separators.
 *
 * SAFETY GUARD:
 * Refuses to run if process.env.NODE_ENV === 'production'.
 *
 * COMMANDS:
 * 1. Seed auto (picks first 2 users & first crew in database):
 *    node scripts/seedMessages.js
 *
 * 2. Seed explicit targets:
 *    node scripts/seedMessages.js <user1_id_or_email> <user2_id_or_email> <crew_id_or_name>
 *
 * 3. Clean up / remove all seeded messages:
 *    node scripts/seedMessages.js --clean
 * ══════════════════════════════════════════════════════════════════
 */

import "dotenv/config";
import mongoose from "mongoose";
import { connectDB } from "../lib/db.js";
import Message from "../models/Message.js";
import User from "../models/User.js";
import Crew from "../models/Crew.js";

// Dev-only safety check: Refuse to run in production!
if (process.env.NODE_ENV === "production") {
  console.error("🛑 FATAL: seedMessages.js is a DEV-ONLY script and will NEVER run in production!");
  process.exit(1);
}

const PIRATE_PHRASES = [
  "Ahoy, matey! The Grand Line winds are favorable today.",
  "Set sails for the New World! Keep a weather eye on the horizon.",
  "Did you inspect the Log Pose? It's pointing towards the next island.",
  "Luffy is raiding the galley for meat again! 🍖",
  "Zoro took another wrong turn and ended up at the crows nest. ⚔️",
  "Sanji prepared a royal feast of Sea King steak!",
  "Nami says a storm is brewing from the south-southwest. ⛈️",
  "Usopp is testing a new Pop Green gadget on the deck.",
  "Chopper found some rare medicinal herbs at the harbor. 🌸",
  "Robin deciphered an ancient stone tablet inscription.",
  "Franky upgraded the Thousand Sunny Gaon Cannon — SUPER! ⭐",
  "Brook is practicing a new sea shanty on his violin. 🎻",
  "Jinbe warns that underwater whirlpools are shifting ahead.",
  "Watch out for Marine battleships patrolling sector 4!",
  "Raise the Jolly Roger high into the clouds!",
  "Gold Roger left his treasure somewhere out there in the sea...",
  "All hands on deck! Prepare to drop the anchor!",
  "A pirate's compass points straight to freedom! 🏴‍☠️"
];

const PIRATE_REACTIONS = ["🏴‍☠️", "⚔️", "🍖", "🍊", "🔥", "👍", "😂", "❤️"];

async function runSeed() {
  try {
    await connectDB();
    console.log("Connected to MongoDB.");

    const args = process.argv.slice(2);

    // Mode 1: Clean up seeded messages
    if (args.includes("--clean") || args.includes("-c")) {
      console.log("🧹 Cleaning up all seeded test messages...");
      const result = await Message.deleteMany({ text: { $regex: /^\[DevSeed\]/ } });
      console.log(`✅ Successfully deleted ${result.deletedCount} seeded messages!`);
      return;
    }

    // Mode 2: Seed messages
    let user1 = null;
    let user2 = null;
    let crew = null;

    if (args.length >= 2) {
      const u1Arg = args[0];
      const u2Arg = args[1];
      user1 = mongoose.Types.ObjectId.isValid(u1Arg)
        ? await User.findById(u1Arg)
        : await User.findOne({ email: u1Arg });
      user2 = mongoose.Types.ObjectId.isValid(u2Arg)
        ? await User.findById(u2Arg)
        : await User.findOne({ email: u2Arg });
    }

    if (!user1 || !user2) {
      console.log("No specific users specified or found; fetching first 2 users from database...");
      const users = await User.find().limit(2);
      if (users.length < 2) {
        console.error("❌ Need at least 2 users in the database to seed messages. Please create accounts first.");
        process.exit(1);
      }
      user1 = users[0];
      user2 = users[1];
    }

    if (args.length >= 3) {
      const crewArg = args[2];
      crew = mongoose.Types.ObjectId.isValid(crewArg)
        ? await Crew.findById(crewArg)
        : await Crew.findOne({ name: crewArg });
    }

    if (!crew) {
      console.log("Fetching first available crew from database...");
      crew = await Crew.findOne();
    }

    console.log(`\n🏴‍☠️ Seeding target users:`);
    console.log(`  User 1: ${user1.fullName} (${user1._id})`);
    console.log(`  User 2: ${user2.fullName} (${user2._id})`);
    if (crew) {
      console.log(`  Crew:   ${crew.name} (${crew._id}) with ${crew.members?.length || 0} members`);
    } else {
      console.log("  Crew:   No crew found, skipping crew seeding.");
    }

    const now = Date.now();
    const ONE_HOUR = 3600 * 1000;
    const ONE_DAY = 24 * ONE_HOUR;

    // ── Generate 200 1-to-1 Messages ──
    console.log("\n📦 Generating 200 1-to-1 messages across 4 distinct days (Today, Yesterday, 2 days ago, 3 days ago)...");
    const directMessages = [];
    const directTotal = 200;
    let lastDirectMsgId = null;

    for (let i = 0; i < directTotal; i++) {
      // Evenly distribute across 4 days (50 messages per day)
      const dayOffset = Math.floor((directTotal - 1 - i) / 50); // 3, 2, 1, 0
      const minutesOffset = (i % 50) * 12; // Spread throughout the day
      const timestamp = new Date(now - (dayOffset * ONE_DAY) + (minutesOffset * 60 * 1000) - (10 * ONE_HOUR));

      const isUser1Sender = i % 2 === 0;
      const sender = isUser1Sender ? user1 : user2;
      const receiver = isUser1Sender ? user2 : user1;

      const phrase = PIRATE_PHRASES[i % PIRATE_PHRASES.length];
      const msgId = new mongoose.Types.ObjectId();

      const msgDoc = {
        _id: msgId,
        senderId: sender._id,
        receiverId: receiver._id,
        text: `[DevSeed] #${i + 1}: ${phrase}`,
        status: "seen",
        seen: true,
        isSystem: false,
        replyTo: (i > 0 && i % 6 === 0 && lastDirectMsgId) ? lastDirectMsgId : null,
        reactions: (i % 7 === 0) ? [{
          userId: receiver._id,
          emoji: PIRATE_REACTIONS[i % PIRATE_REACTIONS.length],
          createdAt: new Date(timestamp.getTime() + 60000)
        }] : [],
        createdAt: timestamp,
        updatedAt: timestamp
      };

      directMessages.push(msgDoc);
      lastDirectMsgId = msgId;
    }

    await Message.insertMany(directMessages);
    console.log(`✅ Seeded ${directMessages.length} 1-to-1 messages successfully!`);

    // ── Generate 150 Crew Messages ──
    if (crew) {
      console.log("\n⛵ Generating 150 Crew messages across 3 distinct days...");
      const crewMessages = [];
      const crewTotal = 150;
      let lastCrewMsgId = null;

      // Pool of crew member IDs
      const crewMemberIds = [
        crew.captain,
        ...(crew.members || []).map(m => m.user)
      ].filter(Boolean);

      for (let i = 0; i < crewTotal; i++) {
        const dayOffset = Math.floor((crewTotal - 1 - i) / 50); // 2, 1, 0
        const minutesOffset = (i % 50) * 15;
        const timestamp = new Date(now - (dayOffset * ONE_DAY) + (minutesOffset * 60 * 1000) - (8 * ONE_HOUR));

        const senderId = crewMemberIds[i % crewMemberIds.length];
        const isCaptain = senderId.toString() === crew.captain.toString();
        const phrase = PIRATE_PHRASES[(i + 5) % PIRATE_PHRASES.length];
        const msgId = new mongoose.Types.ObjectId();

        const msgDoc = {
          _id: msgId,
          crewId: crew._id,
          senderId,
          senderRole: isCaptain ? "Captain" : "Crewmate",
          text: `[DevSeed] Crew #${i + 1}: ${phrase}`,
          status: "sent",
          seen: true,
          seenBy: crewMemberIds,
          isSystem: false,
          replyTo: (i > 0 && i % 5 === 0 && lastCrewMsgId) ? lastCrewMsgId : null,
          reactions: (i % 4 === 0) ? [{
            userId: crewMemberIds[(i + 1) % crewMemberIds.length],
            emoji: PIRATE_REACTIONS[i % PIRATE_REACTIONS.length],
            createdAt: new Date(timestamp.getTime() + 45000)
          }] : [],
          createdAt: timestamp,
          updatedAt: timestamp
        };

        crewMessages.push(msgDoc);
        lastCrewMsgId = msgId;
      }

      await Message.insertMany(crewMessages);
      console.log(`✅ Seeded ${crewMessages.length} crew messages successfully!`);
    }

    console.log("\n══════════════════════════════════════════════════════════════════");
    console.log("🎉 SEEDING COMPLETE!");
    console.log("To clean up all seeded messages later, simply run:");
    console.log("  node scripts/seedMessages.js --clean");
    console.log("══════════════════════════════════════════════════════════════════\n");

  } catch (error) {
    console.error("❌ Seeding failed:", error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log("Database disconnected.");
  }
}

runSeed();
