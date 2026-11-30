import assert from "assert";
import mongoose from "mongoose";
import crypto from "crypto";
import dns from "dns";
import "dotenv/config";

try {
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
} catch (_) {}

import User from "../models/User.js";
import Crew from "../models/Crew.js";
import Message from "../models/Message.js";
import { generateToken } from "../lib/utils.js";

const PORT = process.env.PORT || 5001;
const BASE_URL = `http://localhost:${PORT}`;

let passedCount = 0;
let failedCount = 0;

function it(name, fn) {
    try {
        fn();
        console.log(`  [PASS] ${name}`);
        passedCount++;
    } catch (err) {
        console.error(`  [FAIL] ${name}`);
        console.error(`         ${err.message}`);
        failedCount++;
    }
}

async function itAsync(name, fn) {
    try {
        await fn();
        console.log(`  [PASS] ${name}`);
        passedCount++;
    } catch (err) {
        console.error(`  [FAIL] ${name}`);
        console.error(`         ${err.message}`);
        failedCount++;
    }
}

async function postJson(url, body, token) {
    const res = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

async function run() {
    console.log("====================================================");
    console.log("   STRAWCHAT CLIENT MESSAGE ID DEDUPLICATION TEST   ");
    console.log("====================================================\n");

    // ── DATABASE SAFETY GUARD ──
    const uri = process.env.MONGODB_URI;
    assert(uri, "MONGODB_URI must be present in environment");

    const dbName = process.env.DB_NAME || "strawchat_dev";
    console.log(`Connecting to MongoDB... (target DB: ${dbName})`);
    await mongoose.connect(uri, { dbName });

    const connectedDb = mongoose.connection.name || "";
    console.log(`Connected to Database: "${connectedDb}"`);

    const isSafe = connectedDb.toLowerCase().includes("dev") || connectedDb.toLowerCase().includes("test");
    if (!isSafe) {
        console.error(`🛑 FATAL: Database "${connectedDb}" does not contain 'dev' or 'test'. Tests aborted for safety!`);
        process.exit(1);
    }
    console.log(`✓ Safety check passed: "${connectedDb}" is a safe dev/test database.\n`);

    const createdUserIds = [];
    const createdCrewIds = [];
    const createdMessageIds = [];

    try {
        // ── SETUP TEST USERS & CREW ──
        const runId = Date.now();
        console.log("Setting up temporary test users and crew...");

        const sender = await User.create({
            fullName: `Dedupe Tester 1 ${runId}`,
            email: `dedupe_sender_${runId}@test.com`,
            password: "HashedPassword123!",
            tokenVersion: 0
        });
        createdUserIds.push(sender._id);

        const receiver = await User.create({
            fullName: `Dedupe Tester 2 ${runId}`,
            email: `dedupe_receiver_${runId}@test.com`,
            password: "HashedPassword123!",
            tokenVersion: 0
        });
        createdUserIds.push(receiver._id);

        // Make mutual follows so direct chat is allowed
        sender.following = [receiver._id];
        sender.followers = [receiver._id];
        await sender.save();

        receiver.following = [sender._id];
        receiver.followers = [sender._id];
        await receiver.save();

        const crew = await Crew.create({
            name: `Test Dedupe Crew ${runId}`,
            description: "Testing idempotent crew message sends",
            captain: sender._id,
            members: [
                { user: sender._id, role: "Captain", joinedAt: new Date() },
                { user: receiver._id, role: "Crewmate", joinedAt: new Date() }
            ]
        });
        createdCrewIds.push(crew._id);

        const senderToken = generateToken(sender._id, sender.tokenVersion);

        // ── TEST 1: Direct Message Deduplication ──
        console.log("\n--- TEST 1: Direct Message Deduplication ---");
        await itAsync("Sends direct message with clientMessageId and succeeds", async () => {
            const clientMsgId = `cmsg-direct-${crypto.randomUUID()}`;
            const res1 = await postJson(
                `${BASE_URL}/api/messages/send/${receiver._id}`,
                { text: "First direct message attempt", clientMessageId: clientMsgId },
                senderToken
            );

            assert.strictEqual(res1.status, 200, `Expected status 200, got ${res1.status}: ${JSON.stringify(res1.data)}`);
            assert(res1.data.success, "Response should have success: true");
            assert(res1.data.newMessage, "Response should return newMessage");
            assert.strictEqual(res1.data.newMessage.text, "First direct message attempt");
            const firstId = res1.data.newMessage._id;
            createdMessageIds.push(firstId);

            // Re-send with identical clientMessageId (simulating network retry)
            const res2 = await postJson(
                `${BASE_URL}/api/messages/send/${receiver._id}`,
                { text: "First direct message attempt", clientMessageId: clientMsgId },
                senderToken
            );

            assert.strictEqual(res2.status, 200, `Expected status 200 on retry, got ${res2.status}`);
            assert(res2.data.success, "Retry response should have success: true");
            assert.strictEqual(res2.data.deduplicated, true, "Retry should flag deduplicated: true");
            assert.strictEqual(
                res2.data.newMessage._id.toString(),
                firstId.toString(),
                "Retry should return the exact same message record"
            );

            // Verify in MongoDB directly: exactly 1 message document exists
            const dbCount = await Message.countDocuments({ senderId: sender._id, clientMessageId: clientMsgId });
            assert.strictEqual(dbCount, 1, `Expected exactly 1 DB document, found ${dbCount}`);
        });

        // ── TEST 2: Direct Media Batch Deduplication ──
        console.log("\n--- TEST 2: Direct Media Batch Deduplication ---");
        await itAsync("Deduplicates direct media batch with clientMessageId", async () => {
            const clientMsgId = `cmsg-media-${crypto.randomUUID()}`;
            // Seed first media message in batch with clientMessageId
            const firstMediaMsg = await Message.create({
                senderId: sender._id,
                receiverId: receiver._id,
                clientMessageId: clientMsgId,
                messageType: "image",
                mediaUrl: "https://res.cloudinary.com/test/image/upload/v1/sample1.jpg",
                fileName: "sample1.jpg",
                fileSize: 1024,
                mimeType: "image/jpeg",
                status: "sent"
            });
            createdMessageIds.push(firstMediaMsg._id);

            const mediaPayload = {
                media: [
                    {
                        messageType: "image",
                        mediaUrl: "https://res.cloudinary.com/test/image/upload/v1/sample1.jpg",
                        fileName: "sample1.jpg"
                    }
                ],
                clientMessageId: clientMsgId
            };

            // Simulating a client network retry after disconnection:
            const res = await postJson(
                `${BASE_URL}/api/messages/send/${receiver._id}`,
                mediaPayload,
                senderToken
            );

            assert.strictEqual(res.status, 200, `Expected status 200 on retry, got ${res.status}`);
            assert(res.data.success, "Response should have success: true");
            assert.strictEqual(res.data.deduplicated, true, "Media retry should flag deduplicated: true");
            assert.strictEqual(
                res.data.newMessage._id.toString(),
                firstMediaMsg._id.toString(),
                "Media retry should return identical message record"
            );

            const dbCount = await Message.countDocuments({ senderId: sender._id, clientMessageId: clientMsgId });
            assert.strictEqual(dbCount, 1, `Expected exactly 1 DB document for media batch, found ${dbCount}`);
        });

        // ── TEST 3: Crew Message Deduplication ──
        console.log("\n--- TEST 3: Crew Message Deduplication ---");
        await itAsync("Deduplicates crew message with clientMessageId", async () => {
            const clientMsgId = `cmsg-crew-${crypto.randomUUID()}`;
            const crewPayload = {
                text: "All hands on deck! Idempotency test.",
                clientMessageId: clientMsgId
            };

            const res1 = await postJson(
                `${BASE_URL}/api/crews/${crew._id}/messages`,
                crewPayload,
                senderToken
            );

            assert.strictEqual(res1.status, 200, `Expected status 200, got ${res1.status}`);
            assert(res1.data.success, "Crew message send should succeed");
            assert(res1.data.newMessage, "Crew message should return newMessage");
            const firstId = res1.data.newMessage._id;
            createdMessageIds.push(firstId);

            // Re-send crew message with identical clientMessageId
            const res2 = await postJson(
                `${BASE_URL}/api/crews/${crew._id}/messages`,
                crewPayload,
                senderToken
            );

            assert.strictEqual(res2.status, 200, `Expected status 200 on retry, got ${res2.status}`);
            assert.strictEqual(res2.data.deduplicated, true, "Crew retry should flag deduplicated: true");
            assert.strictEqual(
                res2.data.newMessage._id.toString(),
                firstId.toString(),
                "Crew retry should return identical message record"
            );

            const dbCount = await Message.countDocuments({ senderId: sender._id, clientMessageId: clientMsgId });
            assert.strictEqual(dbCount, 1, `Expected exactly 1 DB document for crew message, found ${dbCount}`);
        });

        // ── TEST 4: Concurrent Race Condition (Promise.all) ──
        console.log("\n--- TEST 4: Concurrent Race Condition Deduplication ---");
        await itAsync("Handles simultaneous concurrent sends of the same clientMessageId cleanly", async () => {
            const clientMsgId = `cmsg-race-${crypto.randomUUID()}`;
            const racePayload = {
                text: "Concurrent race message test",
                clientMessageId: clientMsgId
            };

            // Fire two identical requests at the exact same millisecond
            const [resA, resB] = await Promise.all([
                postJson(`${BASE_URL}/api/messages/send/${receiver._id}`, racePayload, senderToken),
                postJson(`${BASE_URL}/api/messages/send/${receiver._id}`, racePayload, senderToken)
            ]);

            assert.strictEqual(resA.status, 200, `Request A failed with status ${resA.status}`);
            assert.strictEqual(resB.status, 200, `Request B failed with status ${resB.status}`);

            assert(resA.data.success, "Request A should have success: true");
            assert(resB.data.success, "Request B should have success: true");

            const idA = resA.data.newMessage._id.toString();
            const idB = resB.data.newMessage._id.toString();
            assert.strictEqual(idA, idB, "Both concurrent requests must resolve to the identical message ID");

            createdMessageIds.push(idA);

            // Query DB directly: exactly 1 document created in MongoDB despite concurrent race
            const dbCount = await Message.countDocuments({ senderId: sender._id, clientMessageId: clientMsgId });
            assert.strictEqual(dbCount, 1, `Expected exactly 1 message document in DB, found ${dbCount}`);
        });

    } finally {
        // ── TEARDOWN & CLEANUP ──
        console.log("\nCleaning up test artifacts...");
        await Message.deleteMany({ senderId: { $in: createdUserIds } });
        await Message.deleteMany({ _id: { $in: createdMessageIds } });
        await Crew.deleteMany({ _id: { $in: createdCrewIds } });
        await User.deleteMany({ _id: { $in: createdUserIds } });

        // Verify 0 leftovers in DB
        const leftoverMsgs = await Message.countDocuments({ _id: { $in: createdMessageIds } });
        const leftoverCrews = await Crew.countDocuments({ _id: { $in: createdCrewIds } });
        const leftoverUsers = await User.countDocuments({ _id: { $in: createdUserIds } });

        console.log(`Cleanup verification: ${leftoverMsgs} messages, ${leftoverCrews} crews, ${leftoverUsers} users remaining.`);
        assert.strictEqual(leftoverMsgs + leftoverCrews + leftoverUsers, 0, "All test artifacts must be cleaned up (0 leftovers)");

        await mongoose.disconnect();
    }

    console.log("\n====================================================");
    console.log(`TEST SUMMARY: ${passedCount} PASSED, ${failedCount} FAILED`);
    console.log("====================================================");

    if (failedCount > 0) {
        process.exit(1);
    }
}

run().catch((err) => {
    console.error("Test runner encountered uncaught error:", err);
    process.exit(1);
});
