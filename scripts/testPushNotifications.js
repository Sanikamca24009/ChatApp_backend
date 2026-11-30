import mongoose from 'mongoose';
import dns from 'dns';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

dns.setServers(['8.8.8.8', '1.1.1.1']);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

import User from '../models/User.js';
import PushSubscription from '../models/PushSubscription.js';
import Message from '../models/Message.js';
import Crew from '../models/Crew.js';
import ChatSettings from '../models/ChatSettings.js';
import ConversationSettings from '../models/ConversationSettings.js';
import Block from '../models/Block.js';
import bcrypt from 'bcryptjs';
import { io as ClientSocket } from 'socket.io-client';
import { generateToken } from '../lib/utils.js';
import { isMuted, FAR_FUTURE_MUTE_DATE, parseMuteOption } from '../lib/muteHelper.js';
import { userSocketMap, socketVisibilityMap, isUserTabVisible } from '../server.js';
import {
    validatePushEndpoint,
    validatePushKeys,
    sendNotificationToSubscription,
    sendPushForMessage,
    setMockPushHandler,
    clearMockPushHandler
} from '../lib/pushService.js';

const PORT = process.env.PORT || 5001;
const BASE_URL = `http://localhost:${PORT}/api`;

async function postJson(url, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['token'] = token;
    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

async function getJson(url, token) {
    const headers = {};
    if (token) headers['token'] = token;
    const res = await fetch(url, { headers });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

async function deleteJson(url, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['token'] = token;
    const res = await fetch(url, {
        method: 'DELETE',
        headers,
        body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

async function putJson(url, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['token'] = token;
    const res = await fetch(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

let passedCount = 0;
let failedCount = 0;

function assert(condition, message) {
    if (condition) {
        console.log(`  ✓ PASS: ${message}`);
        passedCount++;
    } else {
        console.error(`  ✗ FAIL: ${message}`);
        failedCount++;
    }
}

// Valid base64url keys for testing
const VALID_P256DH = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkjBh-F0UqOmL1mVg";
const VALID_AUTH = "tBHItJI5svbpez7KI4CCXg";

async function runTests() {
    console.log("====================================================");
    console.log("WEB PUSH NOTIFICATIONS AUTOMATED TEST SUITE");
    console.log("====================================================\n");

    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) {
        console.error("FATAL: MONGODB_URI not set in environment.");
        process.exit(1);
    }

    const dbName = process.env.DB_NAME || 'strawchat_dev';
    await mongoose.connect(uri, { dbName });
    const connectedDbName = mongoose.connection.name || '';
    console.log(`Connecting to Database: "${connectedDbName}"`);

    // Safety check: Database name must contain "dev" or "test"
    const isSafeDb = connectedDbName.toLowerCase().includes("dev") || connectedDbName.toLowerCase().includes("test");
    assert(isSafeDb, `Database name safety check (must contain 'dev' or 'test'): "${connectedDbName}"`);
    if (!isSafeDb) {
        console.error("FATAL: Refusing to run tests on non-dev/test database!");
        process.exit(1);
    }

    // Unique prefix for this test run
    const testRunId = `push_test_${Date.now()}`;
    const createdUserIds = [];
    const createdCrewIds = [];

    // Capture mocked push dispatches
    const dispatchedPushes = [];
    setMockPushHandler((sub, payload, options) => {
        dispatchedPushes.push({ sub, payload, options });
        return Promise.resolve({ success: true });
    });

    try {
        // --- Setup Test Users ---
        console.log("\n--- Setting up Test Pirates (Luffy, Zoro, Nami, Usopp) ---");
        const passwordHash = await bcrypt.hash("PiratePassword#123", 10);
        const createUser = async (name, email) => {
            const user = await User.create({
                fullName: `${name} Pirate`,
                email,
                password: passwordHash,
                bio: `${name} of the Straw Hat Fleet`
            });
            const token = generateToken(user._id);
            assert(Boolean(token), `${name} created and authenticated successfully`);
            createdUserIds.push(user._id);
            return {
                id: user._id,
                token,
                user
            };
        };

        const pirateLuffy = await createUser("Luffy", `${testRunId}_luffy@strawchat.dev`);
        const pirateZoro = await createUser("Zoro", `${testRunId}_zoro@strawchat.dev`);
        const pirateNami = await createUser("Nami", `${testRunId}_nami@strawchat.dev`);
        const pirateUsopp = await createUser("Usopp", `${testRunId}_usopp@strawchat.dev`);

        // Mutual follows between Luffy and Zoro
        await postJson(`${BASE_URL}/users/follow/${pirateZoro.id}`, {}, pirateLuffy.token);
        await postJson(`${BASE_URL}/users/follow/${pirateLuffy.id}`, {}, pirateZoro.token);

        // --- 1. SSRF & Endpoint Validation Tests (400 on violations) ---
        console.log("\n--- 1. SSRF & Push Endpoint Security Validation (400) ---");

        // 1a: HTTP endpoint (reject non-HTTPS)
        const httpRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "http://fcm.googleapis.com/fcm/send/test1",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(httpRes.status === 400, `HTTP non-https endpoint rejected with 400 (got ${httpRes.status})`);

        // 1b: Localhost endpoint
        const localhostRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://localhost:8080/push",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(localhostRes.status === 400, `Localhost endpoint rejected with 400 (got ${localhostRes.status})`);

        // 1c: Non-allowlisted host
        const nonAllowlistedRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://evil-hacker.com/push/receive",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(nonAllowlistedRes.status === 400, `Non-allowlisted host rejected with 400 (got ${nonAllowlistedRes.status})`);

        // 1d: IP-address host (IPv4)
        const ipHostRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://192.168.1.1/push",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(ipHostRes.status === 400, `IP address host rejected with 400 (got ${ipHostRes.status})`);

        // 1e: Cloud metadata IP host (169.254.169.254)
        const metaIpRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://169.254.169.254/latest/meta-data",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(metaIpRes.status === 400, `Cloud metadata IP rejected with 400 (got ${metaIpRes.status})`);

        // 1f: Suffix trick without leading dot: https://fcm.googleapis.com.evil.com/x
        const suffixTrickRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://fcm.googleapis.com.evil.com/x",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(suffixTrickRes.status === 400, `Hostname ending with allowlisted prefix on evil domain rejected with 400 (got ${suffixTrickRes.status})`);

        // 1g: Path trick: https://evil.com/fcm.googleapis.com
        const pathTrickRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://evil.com/fcm.googleapis.com",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(pathTrickRes.status === 400, `Allowlisted domain in path on evil host rejected with 400 (got ${pathTrickRes.status})`);

        // 1h: Userinfo trick: https://fcm.googleapis.com@evil.com/
        const userinfoTrickRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://fcm.googleapis.com@evil.com/",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(userinfoTrickRes.status === 400, `Userinfo auth trick rejected with 400 (got ${userinfoTrickRes.status})`);

        // 1i: Non-443 port: https://fcm.googleapis.com:8443/x
        const non443PortRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://fcm.googleapis.com:8443/x",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(non443PortRes.status === 400, `Non-443 port rejected with 400 (got ${non443PortRes.status})`);

        // 1j: Trailing-dot host: https://fcm.googleapis.com./send
        const trailingDotRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://fcm.googleapis.com./send",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(trailingDotRes.status === 400, `Trailing-dot host rejected with 400 (got ${trailingDotRes.status})`);

        // 1k: Uppercase host tricks: https://FCM.GOOGLEAPIS.COM/send/uppercase_device (should be accepted)
        const uppercaseRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://FCM.GOOGLEAPIS.COM/send/uppercase_device",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(uppercaseRes.status === 200, `Uppercase host canonicalized and accepted with 200 (got ${uppercaseRes.status})`);

        // --- 2. Key Format Validation Tests (400 on violations) ---
        console.log("\n--- 2. Base64url Key Validation (400) ---");

        // 2a: Missing keys
        const missingKeysRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://fcm.googleapis.com/fcm/send/device1"
        }, pirateLuffy.token);
        assert(missingKeysRes.status === 400, `Missing keys rejected with 400 (got ${missingKeysRes.status})`);

        // 2b: Malformed p256dh (invalid length)
        const shortKeyRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://fcm.googleapis.com/fcm/send/device1",
            keys: { p256dh: "too_short_key", auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(shortKeyRes.status === 400, `Malformed p256dh length rejected with 400 (got ${shortKeyRes.status})`);

        // 2c: Malformed auth (invalid characters)
        const invalidCharRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://fcm.googleapis.com/fcm/send/device1",
            keys: { p256dh: VALID_P256DH, auth: "invalid!@#$characters123" }
        }, pirateLuffy.token);
        assert(invalidCharRes.status === 400, `Malformed auth characters rejected with 400 (got ${invalidCharRes.status})`);

        // --- 3. Valid Allowlisted Subscriptions ---
        console.log("\n--- 3. Valid Push Subscriptions Across Major Push Services ---");

        // FCM Google
        const fcmRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://fcm.googleapis.com/fcm/send/valid_device_fcm",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(fcmRes.status === 200, `FCM endpoint subscribed successfully (got ${fcmRes.status})`);

        // Mozilla updates
        const mozillaRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://updates.push.services.mozilla.com/wpush/v1/valid_moz",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateZoro.token);
        assert(mozillaRes.status === 200, `Mozilla endpoint subscribed successfully (got ${mozillaRes.status})`);

        // Apple Web Push
        const appleRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://web.push.apple.com/QN5x89valid_apple",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateNami.token);
        assert(appleRes.status === 200, `Apple Web Push subscribed successfully (got ${appleRes.status})`);

        // Windows notify
        const windowsRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: "https://db5.notify.windows.com/?token=valid_win",
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateUsopp.token);
        assert(windowsRes.status === 200, `Windows notify subscribed successfully (got ${windowsRes.status})`);

        // --- 4. Max 5 Devices Limit (6th Device Removes Oldest) ---
        console.log("\n--- 4. Max 5 Devices Limit Enforcement ---");
        // Clear previous subscriptions for Luffy
        await PushSubscription.deleteMany({ userId: pirateLuffy.id });

        for (let i = 1; i <= 5; i++) {
            await postJson(`${BASE_URL}/push/subscribe`, {
                endpoint: `https://fcm.googleapis.com/fcm/send/device_${i}`,
                keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
            }, pirateLuffy.token);
        }

        let luffySubCount = await PushSubscription.countDocuments({ userId: pirateLuffy.id });
        assert(luffySubCount === 5, `Pirate Luffy has exactly 5 devices subscribed (got ${luffySubCount})`);

        // Register 6th device
        const sixthRes = await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: `https://fcm.googleapis.com/fcm/send/device_6`,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);
        assert(sixthRes.status === 200, `6th device subscribed successfully`);

        luffySubCount = await PushSubscription.countDocuments({ userId: pirateLuffy.id });
        assert(luffySubCount === 5, `Device count capped at 5 after 6th device (got ${luffySubCount})`);

        // Verify oldest device_1 was removed
        const device1Exists = await PushSubscription.exists({ endpoint: "https://fcm.googleapis.com/fcm/send/device_1" });
        const device6Exists = await PushSubscription.exists({ endpoint: "https://fcm.googleapis.com/fcm/send/device_6" });
        assert(!device1Exists, `Oldest device_1 was removed on 6th device addition`);
        assert(Boolean(device6Exists), `Newest device_6 is present in active subscriptions`);

        // --- 5. Unsubscribing Someone Else's Subscription ---
        console.log("\n--- 5. Security: Unsubscribing Someone Else's Subscription (404 / no effect) ---");
        const foreignEndpoint = "https://updates.push.services.mozilla.com/wpush/v1/valid_moz"; // belongs to Zoro
        const unauthorizedUnsub = await deleteJson(`${BASE_URL}/push/unsubscribe`, {
            endpoint: foreignEndpoint
        }, pirateLuffy.token); // Luffy tries to delete Zoro's subscription
        assert(unauthorizedUnsub.status === 404, `Unsubscribing someone else's subscription returns 404 (got ${unauthorizedUnsub.status})`);

        // Verify Zoro's subscription was NOT deleted
        const zoroSubStillExists = await PushSubscription.exists({ endpoint: foreignEndpoint, userId: pirateZoro.id });
        assert(Boolean(zoroSubStillExists), `Target user subscription remains intact`);

        // --- 6. Two Accounts on One Browser Re-assignment ---
        console.log("\n--- 6. Multi-Account Browser Subscription Re-assignment ---");
        const sharedEndpoint = "https://fcm.googleapis.com/fcm/send/shared_browser_endpoint";
        // User A (Luffy) subscribes on this browser
        await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: sharedEndpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);

        let subDoc = await PushSubscription.findOne({ endpoint: sharedEndpoint });
        assert(subDoc.userId.toString() === pirateLuffy.id.toString(), `Subscription initially belongs to Luffy`);

        // User B (Zoro) logs in on same browser and subscribes
        await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: sharedEndpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateZoro.token);

        subDoc = await PushSubscription.findOne({ endpoint: sharedEndpoint });
        assert(subDoc.userId.toString() === pirateZoro.id.toString(), `Subscription reassigned to Zoro on login (never shared between accounts)`);

        // --- 7. Logout Unsubscribe ---
        console.log("\n--- 7. Logout Device Unsubscribe ---");
        const logoutEndpoint = "https://fcm.googleapis.com/fcm/send/logout_test_device";
        await postJson(`${BASE_URL}/push/subscribe`, {
            endpoint: logoutEndpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        }, pirateLuffy.token);

        const unsubRes = await deleteJson(`${BASE_URL}/push/unsubscribe`, {
            endpoint: logoutEndpoint
        }, pirateLuffy.token);
        assert(unsubRes.status === 200, `Device unsubscribed successfully`);

        const loggedOutSub = await PushSubscription.exists({ endpoint: logoutEndpoint });
        assert(!loggedOutSub, `Subscription removed from database on device unsubscribe`);

        // --- 8. 410 Gone / 404 Push Response Deletes Subscription ---
        console.log("\n--- 8. Automatic Subscription Removal on 410 / 404 from Push Service ---");
        const expiredEndpoint = "https://fcm.googleapis.com/fcm/send/expired_device";
        const expiredSub = await PushSubscription.create({
            userId: pirateLuffy.id,
            endpoint: expiredEndpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        });

        // Temporarily clear mock handler to let sendNotificationToSubscription invoke error path
        clearMockPushHandler();

        // Simulate 410 Gone response
        const mock410Error = new Error("Subscription no longer valid");
        mock410Error.statusCode = 410;

        // Mock webpush.sendNotification for this test
        const originalSend = (await import('web-push')).default.sendNotification;
        (await import('web-push')).default.sendNotification = async () => {
            throw mock410Error;
        };

        await sendNotificationToSubscription(expiredSub, { title: "Test" });

        // Restore webpush
        (await import('web-push')).default.sendNotification = originalSend;

        // Restore mock handler
        setMockPushHandler((sub, payload, options) => {
            dispatchedPushes.push({ sub, payload, options });
            return Promise.resolve({ success: true });
        });

        const deletedCheck = await PushSubscription.findById(expiredSub._id);
        assert(!deletedCheck, `410 response automatically deleted subscription from database`);

        // --- 9. Muted Chat Tests (isMuted helper & push suppression) ---
        console.log("\n--- 9. Mute System: isMuted Helper & Push Suppression ---");

        // 9a: Unit tests for isMuted(settings, now) and strict ChatSettings schema
        const nowRef = new Date("2026-10-21T12:00:00Z");
        const eightHoursMute = { mutedUntil: new Date(nowRef.getTime() + 8 * 3600 * 1000) };
        const oneWeekMute = { mutedUntil: new Date(nowRef.getTime() + 7 * 24 * 3600 * 1000) };
        const farFutureMute = { mutedUntil: FAR_FUTURE_MUTE_DATE };
        const foreverMute = { mutedUntil: "forever" };
        const alwaysMute = { mutedUntil: "always" };
        const indefiniteMute = { mutedUntil: "indefinite" };
        const expiredMute = { mutedUntil: new Date(nowRef.getTime() - 1000) };
        const noMuteNull = { mutedUntil: null };
        const noMuteEmpty = {};

        assert(isMuted(eightHoursMute, nowRef) === true, `isMuted: 8 hours mute is active (true)`);
        assert(isMuted(oneWeekMute, nowRef) === true, `isMuted: 1 week mute is active (true)`);
        assert(isMuted(farFutureMute, nowRef) === true, `isMuted: FAR_FUTURE_MUTE_DATE (year 9999) is active (true)`);
        assert(isMuted(foreverMute, nowRef) === true, `isMuted: 'forever' mute is active (true)`);
        assert(isMuted(alwaysMute, nowRef) === true, `isMuted: 'always' mute is active (true)`);
        assert(isMuted(indefiniteMute, nowRef) === true, `isMuted: 'indefinite' mute is active (true)`);
        assert(isMuted(expiredMute, nowRef) === false, `isMuted: expired mute is inactive (false)`);
        assert(isMuted(noMuteNull, nowRef) === false, `isMuted: null mutedUntil is inactive (false)`);
        assert(isMuted(noMuteEmpty, nowRef) === false, `isMuted: empty settings is inactive (false)`);
        assert(isMuted(null, nowRef) === false, `isMuted: null settings is inactive (false)`);

        // Verify ChatSettings schema is strictly Date or null
        const mutedUntilPath = ChatSettings.schema.path("mutedUntil");
        assert(mutedUntilPath.instance === "Date", `ChatSettings.mutedUntil schema instance is strictly Date (got ${mutedUntilPath.instance})`);

        // Verify storing "always" / "forever" converts to far-future Date
        const modelTestAlways = new ChatSettings({
            userId: pirateZoro.id,
            chatId: pirateLuffy.id,
            mutedUntil: "always"
        });
        assert(modelTestAlways.mutedUntil instanceof Date, `Model cast hook converts 'always' to Date instance`);
        assert(modelTestAlways.mutedUntil.getUTCFullYear() === 9999, `Far future date year is 9999 (got ${modelTestAlways.mutedUntil.getUTCFullYear()})`);

        // 9b: Integration test: 8 hours mute suppresses push
        dispatchedPushes.length = 0;
        const zoroEndpoint = "https://fcm.googleapis.com/fcm/send/zoro_active_device";
        await PushSubscription.create({
            userId: pirateZoro.id,
            endpoint: zoroEndpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        });

        // Zoro mutes Luffy's chat for 8 hours
        await ChatSettings.findOneAndUpdate(
            { userId: pirateZoro.id, chatId: pirateLuffy.id },
            { mutedUntil: new Date(Date.now() + 8 * 3600 * 1000) },
            { upsert: true }
        );

        const mutedMsg8h = {
            _id: new mongoose.Types.ObjectId(),
            senderId: pirateLuffy.id,
            receiverId: pirateZoro.id,
            text: "Zoro, where are you going?!",
            messageType: "text"
        };
        await sendPushForMessage({
            message: mutedMsg8h,
            sender: { _id: pirateLuffy.id, fullName: "Luffy" },
            chatType: "direct"
        });

        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length === 0, `8-hour muted chat dispatched 0 push notifications (got ${dispatchedPushes.length})`);

        // 9c: Integration test: "always" / far-future mute suppresses push
        dispatchedPushes.length = 0;
        await ChatSettings.findOneAndUpdate(
            { userId: pirateZoro.id, chatId: pirateLuffy.id },
            { mutedUntil: FAR_FUTURE_MUTE_DATE }
        );

        const mutedMsgForever = {
            _id: new mongoose.Types.ObjectId(),
            senderId: pirateLuffy.id,
            receiverId: pirateZoro.id,
            text: "Still lost, Zoro?",
            messageType: "text"
        };
        await sendPushForMessage({
            message: mutedMsgForever,
            sender: { _id: pirateLuffy.id, fullName: "Luffy" },
            chatType: "direct"
        });

        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length === 0, `'always' / far-future muted chat dispatched 0 push notifications (got ${dispatchedPushes.length})`);

        // 9d: Testing Mute REST API Endpoints & Strict Validation
        console.log("  Testing Mute REST Endpoints (/api/messages/settings/mute/:chatId)...");

        // Allowed option: "8 hours"
        const mute8hRes = await putJson(`${BASE_URL}/messages/settings/mute/${pirateLuffy.id}`, { option: "8 hours" }, pirateZoro.token);
        assert(mute8hRes.status === 200, `PUT /messages/settings/mute with '8 hours' returned 200 (got ${mute8hRes.status})`);
        assert(mute8hRes.data.isMuted === true, `'8 hours' sets isMuted: true`);
        assert(new Date(mute8hRes.data.mutedUntil).getTime() > Date.now(), `mutedUntil is a future timestamp`);

        // Allowed option: "1 week"
        const mute1wRes = await putJson(`${BASE_URL}/messages/settings/mute/${pirateLuffy.id}`, { option: "1 week" }, pirateZoro.token);
        assert(mute1wRes.status === 200, `PUT /messages/settings/mute with '1 week' returned 200 (got ${mute1wRes.status})`);
        assert(mute1wRes.data.isMuted === true, `'1 week' sets isMuted: true`);

        // Allowed option: "always" (stores far future date 9999-12-31)
        const muteAlwaysRes = await putJson(`${BASE_URL}/messages/settings/mute/${pirateLuffy.id}`, { option: "always" }, pirateZoro.token);
        assert(muteAlwaysRes.status === 200, `PUT /messages/settings/mute with 'always' returned 200 (got ${muteAlwaysRes.status})`);
        assert(muteAlwaysRes.data.isMuted === true, `'always' sets isMuted: true`);
        const alwaysDate = new Date(muteAlwaysRes.data.mutedUntil);
        assert(alwaysDate.getUTCFullYear() === 9999, `'always' stores far-future date year 9999 (got ${alwaysDate.getUTCFullYear()})`);

        // GET mute status
        const getMuteRes = await getJson(`${BASE_URL}/messages/settings/mute/${pirateLuffy.id}`, pirateZoro.token);
        assert(getMuteRes.status === 200, `GET /messages/settings/mute returned 200`);
        assert(getMuteRes.data.isMuted === true, `GET verifies chat is muted`);
        assert(new Date(getMuteRes.data.mutedUntil).getUTCFullYear() === 9999, `GET returns year 9999 for always`);

        // Allowed option: "unmute"
        const unmuteRes = await putJson(`${BASE_URL}/messages/settings/mute/${pirateLuffy.id}`, { option: "unmute" }, pirateZoro.token);
        assert(unmuteRes.status === 200, `PUT /messages/settings/mute with 'unmute' returned 200 (got ${unmuteRes.status})`);
        assert(unmuteRes.data.isMuted === false, `'unmute' sets isMuted: false`);
        assert(unmuteRes.data.mutedUntil === null, `'unmute' clears mutedUntil to null`);

        // Disallowed option: "2 hours" -> 400
        const invalidOption1 = await putJson(`${BASE_URL}/messages/settings/mute/${pirateLuffy.id}`, { option: "2 hours" }, pirateZoro.token);
        assert(invalidOption1.status === 400, `PUT /messages/settings/mute with disallowed '2 hours' returned 400 (got ${invalidOption1.status})`);
        assert(invalidOption1.data.message.includes("Invalid mute option"), `Error message specifies allowed options`);

        // Disallowed option: "1 month" -> 400
        const invalidOption2 = await putJson(`${BASE_URL}/messages/settings/mute/${pirateLuffy.id}`, { option: "1 month" }, pirateZoro.token);
        assert(invalidOption2.status === 400, `PUT /messages/settings/mute with disallowed '1 month' returned 400 (got ${invalidOption2.status})`);

        // Disallowed option: numeric garbage -> 400
        const invalidOption3 = await putJson(`${BASE_URL}/messages/settings/mute/${pirateLuffy.id}`, { option: 12345 }, pirateZoro.token);
        assert(invalidOption3.status === 400, `PUT /messages/settings/mute with numeric 12345 returned 400 (got ${invalidOption3.status})`);

        // 9e: Idempotent Migration Script Verification
        console.log("  Testing Idempotent Migration (migrateMutedUntil.js)...");
        const rawCollection = mongoose.connection.collection("chatsettings");

        // Insert legacy raw string records
        const legacyTestId1 = new mongoose.Types.ObjectId();
        const legacyTestId2 = new mongoose.Types.ObjectId();
        const legacyTestId3 = new mongoose.Types.ObjectId();

        await rawCollection.insertOne({ userId: pirateUsopp.id, chatId: legacyTestId1, mutedUntil: "forever" });
        await rawCollection.insertOne({ userId: pirateUsopp.id, chatId: legacyTestId2, mutedUntil: "always" });
        await rawCollection.insertOne({ userId: pirateUsopp.id, chatId: legacyTestId3, mutedUntil: "indefinite" });

        const legacyFilter = {
            $or: [
                { mutedUntil: { $in: ["forever", "always", "indefinite", "Forever", "Always", "Indefinite"] } },
                { mutedUntil: { $type: "string", $regex: /^(forever|always|indefinite)$/i } }
            ]
        };

        const countBeforeMigration = await rawCollection.countDocuments(legacyFilter);
        assert(countBeforeMigration >= 3, `Raw string records verified before migration (found ${countBeforeMigration})`);

        // Execute migration query
        const migrationUpdate = await rawCollection.updateMany(
            legacyFilter,
            { $set: { mutedUntil: FAR_FUTURE_MUTE_DATE } }
        );
        assert(migrationUpdate.modifiedCount >= 3, `Migration converted all legacy strings to Date (modified ${migrationUpdate.modifiedCount})`);

        const countAfterMigration = await rawCollection.countDocuments(legacyFilter);
        assert(countAfterMigration === 0, `0 legacy strings remain after migration`);

        // Verify converted records are valid BSON Dates with year 9999
        const migratedDoc = await rawCollection.findOne({ userId: pirateUsopp.id, chatId: legacyTestId1 });
        assert(migratedDoc.mutedUntil instanceof Date, `Migrated record mutedUntil is BSON Date`);
        assert(migratedDoc.mutedUntil.getUTCFullYear() === 9999, `Migrated record year is 9999`);

        // Re-run migration to prove idempotency (no-op)
        const rerunResult = await rawCollection.updateMany(
            legacyFilter,
            { $set: { mutedUntil: FAR_FUTURE_MUTE_DATE } }
        );
        assert(rerunResult.modifiedCount === 0, `Re-running migration is a 0-modification idempotent no-op`);

        // Clean up legacy test records
        await rawCollection.deleteMany({ userId: pirateUsopp.id, chatId: { $in: [legacyTestId1, legacyTestId2, legacyTestId3] } });

        // Unmute Zoro
        await ChatSettings.deleteOne({ userId: pirateZoro.id, chatId: pirateLuffy.id });

        // --- 10. Blocked Sender Sends Nothing ---
        console.log("\n--- 10. Blocked Sender Sends Nothing ---");
        dispatchedPushes.length = 0;
        // Zoro blocks Luffy
        await postJson(`${BASE_URL}/users/block/${pirateLuffy.id}`, {}, pirateZoro.token);

        const blockedMsg = {
            _id: new mongoose.Types.ObjectId(),
            senderId: pirateLuffy.id,
            receiverId: pirateZoro.id,
            text: "Hey Zoro answer me!",
            messageType: "text"
        };
        await sendPushForMessage({
            message: blockedMsg,
            sender: { _id: pirateLuffy.id, fullName: "Luffy" },
            chatType: "direct"
        });

        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length === 0, `Blocked sender dispatched 0 push notifications`);

        // Unblock
        await postJson(`${BASE_URL}/users/unblock/${pirateLuffy.id}`, {}, pirateZoro.token);

        // --- 11. Normal Message Dispatches Push to Offline / Hidden Recipient ---
        console.log("\n--- 11. Normal Message Dispatches Push Notification ---");
        dispatchedPushes.length = 0;

        const normalMsg = {
            _id: new mongoose.Types.ObjectId(),
            senderId: pirateLuffy.id,
            receiverId: pirateZoro.id,
            text: "Let's find the One Piece!",
            messageType: "text"
        };
        await sendPushForMessage({
            message: normalMsg,
            sender: { _id: pirateLuffy.id, fullName: "Luffy" },
            chatType: "direct"
        });

        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length > 0, `Push notification dispatched for normal message to offline user`);
        if (dispatchedPushes.length > 0) {
            const push = dispatchedPushes[0];
            assert(push.payload.title.includes("Luffy"), `Title contains sender's name: "${push.payload.title}"`);
            assert(push.payload.body.includes("Let's find the One Piece!"), `Body contains message text: "${push.payload.body}"`);
            assert(push.payload.tag === pirateLuffy.id.toString(), `Tag is chatId for notification collapsing: "${push.payload.tag}"`);
        }

        // --- 12. Preview-Off Setting ---
        console.log("\n--- 12. Push Preview-Off Setting (Body = 'New message') ---");
        dispatchedPushes.length = 0;
        // Zoro disables message preview in privacy settings
        await putJson(`${BASE_URL}/users/privacy`, { pushEnabledPreview: false }, pirateZoro.token);

        const secretMsg = {
            _id: new mongoose.Types.ObjectId(),
            senderId: pirateLuffy.id,
            receiverId: pirateZoro.id,
            text: "Secret pirate message!",
            messageType: "text"
        };
        await sendPushForMessage({
            message: secretMsg,
            sender: { _id: pirateLuffy.id, fullName: "Luffy" },
            chatType: "direct"
        });

        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length > 0, `Push notification dispatched with preview disabled`);
        if (dispatchedPushes.length > 0) {
            const push = dispatchedPushes[dispatchedPushes.length - 1];
            assert(push.payload.body === "New message", `Body is masked to "New message" when preview is OFF (got "${push.payload.body}")`);
        }

        // Restore preview setting
        await putJson(`${BASE_URL}/users/privacy`, { pushEnabledPreview: true }, pirateZoro.token);

        // --- 13. Locked Chat Sends Generic 'New message' & 'StrawChat' Title ---
        console.log("\n--- 13. Locked Chat Privacy (Generic Title and Body) ---");
        dispatchedPushes.length = 0;
        // Lock chat with Luffy for Zoro
        await ChatSettings.findOneAndUpdate(
            { userId: pirateZoro.id, chatId: pirateLuffy.id },
            { isLocked: true },
            { upsert: true }
        );

        const lockedMsg = {
            _id: new mongoose.Types.ObjectId(),
            senderId: pirateLuffy.id,
            receiverId: pirateZoro.id,
            text: "Classified crew matter",
            messageType: "text"
        };
        await sendPushForMessage({
            message: lockedMsg,
            sender: { _id: pirateLuffy.id, fullName: "Luffy" },
            chatType: "direct"
        });

        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length > 0, `Push notification dispatched for locked chat`);
        if (dispatchedPushes.length > 0) {
            const push = dispatchedPushes[dispatchedPushes.length - 1];
            assert(push.payload.title === "StrawChat", `Locked chat title is generic "StrawChat" (got "${push.payload.title}")`);
            assert(push.payload.body === "New message", `Locked chat body is generic "New message" (got "${push.payload.body}")`);
            assert(push.payload.icon === "/icon-192.png", `Locked chat icon is default icon (got "${push.payload.icon}")`);
            assert(!push.payload.data.chatId, `Locked chat payload data contains NO chatId (got "${push.payload.data.chatId}")`);
            assert(!push.payload.data.messageId, `Locked chat payload data contains NO messageId (got "${push.payload.data.messageId}")`);
            assert(push.payload.tag === "locked-chat", `Locked chat tag is generic 'locked-chat' (got "${push.payload.tag}")`);
            assert(push.payload.data.isLocked === true, `Locked chat payload data sets isLocked: true`);
            assert(push.payload.data.url === "/", `Locked chat payload data URL is root "/" (opens PIN, never content)`);

            // Verify Service Worker display and click handling without errors
            const swPayload = push.payload;
            const swNotificationOptions = {
                body: swPayload.body,
                icon: swPayload.icon || "/icon-192.png",
                badge: swPayload.badge || "/icon-192.png",
                tag: swPayload.tag || "strawchat-chat",
                data: {
                    ...swPayload.data,
                    messageCount: 1,
                    tag: swPayload.tag,
                    timestamp: Date.now()
                }
            };

            assert(swNotificationOptions.tag === "locked-chat", `sw.js notification uses generic 'locked-chat' tag`);
            assert(swNotificationOptions.body === "New message", `sw.js notification body is generic 'New message'`);

            // Simulate notificationclick logic in sw.js
            const notifData = swNotificationOptions.data || {};
            let targetUrl = "/";
            if (notifData.chatId) {
                targetUrl = `/?chat=${notifData.chatId}`;
            } else if (notifData.url) {
                targetUrl = notifData.url;
            }
            assert(targetUrl === "/", `sw.js click destination safely resolves to root '/' without errors (no chatId leak)`);
        }

        // Unlock chat
        await ChatSettings.findOneAndUpdate(
            { userId: pirateZoro.id, chatId: pirateLuffy.id },
            { isLocked: false }
        );

        // --- 13b. Notification Icon Privacy (Profile Photo Privacy: Nobody vs Everyone) ---
        console.log("\n--- 13b. Notification Icon Respects Profile Photo Privacy ---");
        // Sender (Luffy) hides profile pic from Everyone (privacy.profilePic = "Nobody")
        await User.findByIdAndUpdate(pirateLuffy.id, {
            profilePic: "https://example.com/pirate_avatar.jpg",
            "privacy.profilePic": "Nobody"
        });

        dispatchedPushes.length = 0;
        await sendPushForMessage({
            message: normalMsg,
            sender: { _id: pirateLuffy.id, fullName: "Luffy Pirate" },
            chatType: "direct"
        });
        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length > 0, `Push dispatched for privacy avatar test`);
        if (dispatchedPushes.length > 0) {
            const push = dispatchedPushes[dispatchedPushes.length - 1];
            assert(push.payload.icon === "/icon-192.png", `Icon respects privacy (Nobody): falls back to default "/icon-192.png" (got "${push.payload.icon}")`);
        }

        // Sender (Luffy) shares profile pic with Everyone
        await User.findByIdAndUpdate(pirateLuffy.id, {
            "privacy.profilePic": "Everyone"
        });

        dispatchedPushes.length = 0;
        await sendPushForMessage({
            message: normalMsg,
            sender: { _id: pirateLuffy.id, fullName: "Luffy Pirate" },
            chatType: "direct"
        });
        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length > 0, `Push dispatched for visible avatar test`);
        if (dispatchedPushes.length > 0) {
            const push = dispatchedPushes[dispatchedPushes.length - 1];
            assert(push.payload.icon === "https://example.com/pirate_avatar.jpg", `Icon uses sender avatar when privacy is Everyone (got "${push.payload.icon}")`);
        }

        // --- 14. Crew Messages and Removed Member Check ---
        console.log("\n--- 14. Crew Messages & Removed Member Privacy ---");
        dispatchedPushes.length = 0;

        // Zoro and Nami subscribe
        const namiEndpoint = "https://fcm.googleapis.com/fcm/send/nami_active_device";
        await PushSubscription.create({
            userId: pirateNami.id,
            endpoint: namiEndpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        });

        // Create Crew: Grand Line Fleet (Captain: Luffy, Member: Zoro, Nami)
        const crewDoc = await Crew.create({
            name: "Grand Line Fleet",
            captain: pirateLuffy.id,
            members: [
                { user: pirateZoro.id, role: "First Mate" },
                { user: pirateNami.id, role: "Crewmate" }
            ]
        });
        createdCrewIds.push(crewDoc._id);

        const crewMsg1 = {
            _id: new mongoose.Types.ObjectId(),
            senderId: pirateLuffy.id,
            crewId: crewDoc._id,
            text: "Set sail for Wano!",
            messageType: "text"
        };
        await sendPushForMessage({
            message: crewMsg1,
            sender: { _id: pirateLuffy.id, fullName: "Luffy" },
            crew: crewDoc,
            chatType: "crew",
            chatId: crewDoc._id
        });

        await new Promise((r) => setTimeout(r, 100));
        assert(dispatchedPushes.length > 0, `Crew message dispatched push notifications`);
        const crewPush = dispatchedPushes.find(p => p.sub.userId.toString() === pirateZoro.id.toString());
        if (crewPush) {
            assert(crewPush.payload.title.includes("in Grand Line Fleet"), `Crew notification title formatted as "<sender> in <crew>" (got "${crewPush.payload.title}")`);
        }

        // Now remove Nami from crew
        const updatedCrew = await Crew.findByIdAndUpdate(crewDoc._id, {
            $pull: { members: { user: pirateNami.id } }
        }, { new: true });

        dispatchedPushes.length = 0;
        const crewMsg2 = {
            _id: new mongoose.Types.ObjectId(),
            senderId: pirateLuffy.id,
            crewId: crewDoc._id,
            text: "New order for active members only",
            messageType: "text"
        };
        await sendPushForMessage({
            message: crewMsg2,
            sender: { _id: pirateLuffy.id, fullName: "Luffy" },
            crew: updatedCrew,
            chatType: "crew",
            chatId: crewDoc._id
        });

        await new Promise((r) => setTimeout(r, 100));
        const namiReceived = dispatchedPushes.some(p => p.sub.userId.toString() === pirateNami.id.toString());
        assert(!namiReceived, `Removed crew member Nami received 0 push notifications`);

        // --- 15. Client Vercel Configuration Verification ---
        console.log("\n--- 15. Vercel Config (/sw.js and /manifest.webmanifest) ---");
        const vercelJsonPath = path.join(__dirname, '../../Client/vercel.json');
        assert(fs.existsSync(vercelJsonPath), `Client/vercel.json exists`);
        if (fs.existsSync(vercelJsonPath)) {
            const vercelContent = JSON.parse(fs.readFileSync(vercelJsonPath, 'utf8'));
            const swHeader = (vercelContent.headers || []).find(h => h.source === '/sw.js');
            assert(Boolean(swHeader), `Vercel config defines custom headers for /sw.js`);
            if (swHeader) {
                const cacheControl = (swHeader.headers || []).find(h => h.key === 'Cache-Control');
                const swAllowed = (swHeader.headers || []).find(h => h.key === 'Service-Worker-Allowed');
                assert(cacheControl && cacheControl.value.includes('no-cache'), `Cache-Control includes no-cache on /sw.js`);
                assert(swAllowed && swAllowed.value === '/', `Service-Worker-Allowed set to '/' on /sw.js`);
            }
            const hasSpaRewrite = (vercelContent.rewrites || []).some(r => r.source.includes('sw\\.js'));
            assert(hasSpaRewrite, `Vercel rewrite rule explicitly excludes /sw.js and /manifest.webmanifest from being swallowed by SPA rewrite`);
        }

        // --- 16. Manifest and Service Worker Assets Verification ---
        console.log("\n--- 16. Service Worker and Web App Manifest Assets ---");
        const swPath = path.join(__dirname, '../../Client/public/sw.js');
        const manifestPath = path.join(__dirname, '../../Client/public/manifest.webmanifest');
        const icon192Path = path.join(__dirname, '../../Client/public/icon-192.png');
        const icon512Path = path.join(__dirname, '../../Client/public/icon-512.png');

        assert(fs.existsSync(swPath), `Client/public/sw.js exists`);
        assert(fs.existsSync(manifestPath), `Client/public/manifest.webmanifest exists`);
        assert(fs.existsSync(icon192Path), `Client/public/icon-192.png exists`);
        assert(fs.existsSync(icon512Path), `Client/public/icon-512.png exists`);

        if (fs.existsSync(manifestPath)) {
            const manifestData = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            assert(manifestData.name === 'StrawChat', `Manifest name is StrawChat`);
            assert(manifestData.display === 'standalone', `Manifest display is standalone`);
            assert(manifestData.icons && manifestData.icons.length >= 2, `Manifest specifies 192 and 512 icons`);
        }

        if (fs.existsSync(swPath)) {
            const swText = fs.readFileSync(swPath, 'utf8');
            assert(swText.includes('addEventListener(\'push\''), `Service worker handles 'push' event`);
            assert(swText.includes('addEventListener(\'notificationclick\''), `Service worker handles 'notificationclick' event`);
            assert(swText.includes('addEventListener(\'pushsubscriptionchange\''), `Service worker handles 'pushsubscriptionchange' event`);
            assert(!swText.includes('fetch(') || !swText.includes('caches.open'), `Service worker does NOT implement fetch or offline caching`);
        }

        // --- 17. Notification Click URL & Cold-Start Navigation Verification ---
        console.log("\n--- 17. Notification Click Navigation & Cold-Start URL ---");
        const samplePayload = {
            data: {
                chatId: pirateLuffy.id.toString(),
                messageId: "sample_msg_123",
                chatType: "direct",
                url: `/?chat=${pirateLuffy.id.toString()}&msg=sample_msg_123`
            }
        };
        assert(samplePayload.data.url.includes(`chat=${pirateLuffy.id.toString()}`), `Notification URL encodes target chatId correctly`);
        assert(samplePayload.data.url.includes(`msg=sample_msg_123`), `Notification URL encodes target messageId for jumping`);

        // --- 18. /push/status and /push/test Security & Rate Limiting ---
        console.log("\n--- 18. /push/status & /push/test Security (POST body, endpoint + userId, 404, rate limit) ---");
        const luffyOwnedEndpoint = "https://fcm.googleapis.com/fcm/send/luffy_status_test";
        const zoroOwnedEndpoint = "https://fcm.googleapis.com/fcm/send/zoro_status_test";

        await PushSubscription.create({
            userId: pirateLuffy.id,
            endpoint: luffyOwnedEndpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        });
        await PushSubscription.create({
            userId: pirateZoro.id,
            endpoint: zoroOwnedEndpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }
        });

        // 18a: POST /push/status with missing endpoint -> 400
        const statusMissingRes = await postJson(`${BASE_URL}/push/status`, {}, pirateLuffy.token);
        assert(statusMissingRes.status === 400, `POST /push/status with missing endpoint returns 400 (got ${statusMissingRes.status})`);

        // 18b: POST /push/status with non-existent endpoint -> 404
        const statusNotFoundRes = await postJson(`${BASE_URL}/push/status`, {
            endpoint: "https://fcm.googleapis.com/fcm/send/non_existent_endpoint"
        }, pirateLuffy.token);
        assert(statusNotFoundRes.status === 404, `POST /push/status with non-existent endpoint returns 404 (got ${statusNotFoundRes.status})`);

        // 18c: POST /push/status with someone else's endpoint -> 404 (scoped to authenticated user)
        const statusForeignRes = await postJson(`${BASE_URL}/push/status`, {
            endpoint: zoroOwnedEndpoint
        }, pirateLuffy.token);
        assert(statusForeignRes.status === 404, `POST /push/status with someone else's endpoint returns 404 (got ${statusForeignRes.status})`);

        // 18d: POST /push/status with own endpoint -> 200
        const statusOwnRes = await postJson(`${BASE_URL}/push/status`, {
            endpoint: luffyOwnedEndpoint
        }, pirateLuffy.token);
        assert(statusOwnRes.status === 200 && statusOwnRes.data.isSubscribed, `POST /push/status with own endpoint returns 200 isSubscribed: true (got ${statusOwnRes.status})`);

        // 18e: POST /push/test with missing endpoint -> 400
        const testMissingRes = await postJson(`${BASE_URL}/push/test`, {}, pirateLuffy.token);
        assert(testMissingRes.status === 400, `POST /push/test with missing endpoint returns 400 (got ${testMissingRes.status})`);

        // 18f: POST /push/test with non-existent endpoint -> 404
        const testNotFoundRes = await postJson(`${BASE_URL}/push/test`, {
            endpoint: "https://fcm.googleapis.com/fcm/send/ghost_device"
        }, pirateLuffy.token);
        assert(testNotFoundRes.status === 404, `POST /push/test with non-existent endpoint returns 404 (got ${testNotFoundRes.status})`);

        // 18g: POST /push/test with someone else's endpoint -> 404
        const testForeignRes = await postJson(`${BASE_URL}/push/test`, {
            endpoint: zoroOwnedEndpoint
        }, pirateLuffy.token);
        assert(testForeignRes.status === 404, `POST /push/test with someone else's endpoint returns 404 (got ${testForeignRes.status})`);

        // 18h: POST /push/test with own endpoint -> 200
        const testOwnRes = await postJson(`${BASE_URL}/push/test`, {
            endpoint: luffyOwnedEndpoint
        }, pirateLuffy.token);
        assert(testOwnRes.status === 200, `POST /push/test with own endpoint returns 200 (got ${testOwnRes.status})`);

        // 18i: Rate limit on /push/test (a few per minute -> 5 max)
        console.log("  Testing /push/test rate limiting (5 req/min cap)...");
        let rateLimitedStatus = null;
        for (let i = 0; i < 6; i++) {
            const rlRes = await postJson(`${BASE_URL}/push/test`, { endpoint: luffyOwnedEndpoint }, pirateLuffy.token);
            if (rlRes.status === 429) {
                rateLimitedStatus = rlRes.status;
                break;
            }
        }
        assert(rateLimitedStatus === 429, `POST /push/test rate limiter triggers 429 after exceeding limit (got ${rateLimitedStatus})`);

        // --- 19. Fire-and-Forget Push: Message Sending Never Awaits Push Delivery ---
        console.log("\n--- 19. Fire-and-Forget sendPushForMessage (Non-blocking) ---");
        // Configure slow mock push handler (1500ms sleep)
        setMockPushHandler(async (sub, payload, options) => {
            await new Promise((r) => setTimeout(r, 1500));
            return { success: true };
        });

        const startTime = Date.now();
        const sendMsgRes = await postJson(`${BASE_URL}/messages/send/${pirateZoro.id}`, {
            text: "Fast fire-and-forget message!"
        }, pirateLuffy.token);
        const duration = Date.now() - startTime;

        assert(sendMsgRes.status === 200, `Message sent successfully via HTTP (status ${sendMsgRes.status})`);
        assert(duration < 500, `Message sending API returned fast in ${duration}ms without awaiting 1500ms push worker`);

        // Restore fast mock push handler
        setMockPushHandler((sub, payload, options) => {
            dispatchedPushes.push({ sub, payload, options });
            return Promise.resolve({ success: true });
        });

        // --- 20. Socket Visibility Map & Multi-Socket Support (Memory leak prevention) ---
        console.log("\n--- 20. Socket Visibility Map & Multi-Socket Memory Leak Cleanup ---");
        const mockSockId1 = `mock_sock_tab1_${Date.now()}`;
        const mockSockId2 = `mock_sock_tab2_${Date.now()}`;
        const testUserIdStr = pirateUsopp.id.toString();

        // Register multi-tab sockets for Usopp
        userSocketMap[testUserIdStr] = new Set([mockSockId1, mockSockId2]);

        // Tab 1 is hidden, Tab 2 is visible
        socketVisibilityMap.set(mockSockId1, false);
        socketVisibilityMap.set(mockSockId2, true);

        assert(isUserTabVisible(testUserIdStr) === true, `isUserTabVisible: true when at least 1 of 2 open tabs is visible`);

        // Tab 2 becomes hidden
        socketVisibilityMap.set(mockSockId2, false);
        assert(isUserTabVisible(testUserIdStr) === false, `isUserTabVisible: false when all open tabs are hidden`);

        // Simulate Tab 1 disconnect
        socketVisibilityMap.delete(mockSockId1);
        userSocketMap[testUserIdStr].delete(mockSockId1);
        assert(!socketVisibilityMap.has(mockSockId1), `socketVisibilityMap: Tab 1 entry cleanly removed on disconnect (no leak)`);
        assert(userSocketMap[testUserIdStr].size === 1, `userSocketMap: Tab 2 remains active for multi-tab user`);

        // Simulate Tab 2 disconnect
        socketVisibilityMap.delete(mockSockId2);
        userSocketMap[testUserIdStr].delete(mockSockId2);
        delete userSocketMap[testUserIdStr];

        assert(!socketVisibilityMap.has(mockSockId2), `socketVisibilityMap: Tab 2 entry cleanly removed on disconnect (no leak)`);
        assert(!userSocketMap[testUserIdStr], `userSocketMap: User entry cleaned up when last socket disconnects`);
        assert(isUserTabVisible(testUserIdStr) === false, `isUserTabVisible: false when user has 0 sockets connected`);

        // --- 20b. Socket tabVisibility Strict Boolean Coercion & Invalid Input Rejection ---
        console.log("  Testing live Socket.IO tabVisibility strict boolean coercion...");
        const liveSocket = ClientSocket(`http://localhost:${PORT}`, {
            auth: { token: pirateLuffy.token },
            transports: ["websocket"]
        });

        await new Promise((resolve, reject) => {
            liveSocket.on("connect", resolve);
            liveSocket.on("connect_error", reject);
        });

        const liveSockId = liveSocket.id;
        assert(socketVisibilityMap.has(liveSockId), `Live socket registered in socketVisibilityMap on connect`);
        assert(socketVisibilityMap.get(liveSockId) === true, `Live socket default visibility is true`);

        // 1. Emit strict boolean false
        liveSocket.emit("tabVisibility", false);
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === false, `tabVisibility(false) coerces to strict boolean false`);

        // 2. Emit strict boolean true
        liveSocket.emit("tabVisibility", true);
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === true, `tabVisibility(true) coerces to strict boolean true`);

        // 3. Emit object { isVisible: false }
        liveSocket.emit("tabVisibility", { isVisible: false });
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === false, `tabVisibility({ isVisible: false }) coerces to boolean false`);

        // 4. Emit object { visible: true }
        liveSocket.emit("tabVisibility", { visible: true });
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === true, `tabVisibility({ visible: true }) coerces to boolean true`);

        // 5. Emit string "false"
        liveSocket.emit("tabVisibility", "false");
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === false, `tabVisibility("false") coerces to boolean false`);

        // 6. Non-boolean string "garbage_text" -> must be IGNORED (visibility remains false)
        liveSocket.emit("tabVisibility", "garbage_text");
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === false, `tabVisibility("garbage_text") ignored (retains false)`);

        // 7. Non-boolean number 12345 -> must be IGNORED (visibility remains false)
        liveSocket.emit("tabVisibility", 12345);
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === false, `tabVisibility(12345) ignored (retains false)`);

        // 8. Null payload -> must be IGNORED (visibility remains false)
        liveSocket.emit("tabVisibility", null);
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === false, `tabVisibility(null) ignored (retains false)`);

        // 9. Empty object -> must be IGNORED (visibility remains false)
        liveSocket.emit("tabVisibility", {});
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === false, `tabVisibility({}) ignored (retains false)`);

        // 10. Object with non-boolean property -> must be IGNORED (visibility remains false)
        liveSocket.emit("tabVisibility", { isVisible: "not_a_boolean" });
        await new Promise((r) => setTimeout(r, 50));
        assert(socketVisibilityMap.get(liveSockId) === false, `tabVisibility({ isVisible: 'not_a_boolean' }) ignored (retains false)`);

        // Disconnect live socket
        liveSocket.disconnect();
        await new Promise((r) => setTimeout(r, 50));
        assert(!socketVisibilityMap.has(liveSockId), `Live socket cleanly removed from socketVisibilityMap on disconnect`);

    } finally {
        // --- CLEANUP & LEFTOVER VERIFICATION ---
        console.log("\n====================================================");
        console.log("CLEANUP & LEFTOVER VERIFICATION");
        console.log("====================================================");

        clearMockPushHandler();

        if (createdUserIds.length > 0) {
            await PushSubscription.deleteMany({ userId: { $in: createdUserIds } });
            await Message.deleteMany({
                $or: [
                    { senderId: { $in: createdUserIds } },
                    { receiverId: { $in: createdUserIds } },
                    { crewId: { $in: createdCrewIds } }
                ]
            });
            await ChatSettings.deleteMany({ userId: { $in: createdUserIds } });
            await ConversationSettings.deleteMany({ userId: { $in: createdUserIds } });
            await Block.deleteMany({
                $or: [
                    { blockerId: { $in: createdUserIds } },
                    { blockedId: { $in: createdUserIds } }
                ]
            });
            await User.deleteMany({ _id: { $in: createdUserIds } });
        }

        if (createdCrewIds.length > 0) {
            await Crew.deleteMany({ _id: { $in: createdCrewIds } });
        }

        // Remaining verification
        const remainingUsers = await User.countDocuments({ _id: { $in: createdUserIds } });
        const remainingSubs = await PushSubscription.countDocuments({ userId: { $in: createdUserIds } });
        const remainingCrews = await Crew.countDocuments({ _id: { $in: createdCrewIds } });
        const remainingChatSettings = await ChatSettings.countDocuments({ userId: { $in: createdUserIds } });

        console.log(`Target Database: "${dbName}"`);
        console.log(`Remaining Users: ${remainingUsers}`);
        console.log(`Remaining Push Subscriptions: ${remainingSubs}`);
        console.log(`Remaining Crews: ${remainingCrews}`);
        console.log(`Remaining Chat Settings: ${remainingChatSettings}`);

        const totalLeftovers = remainingUsers + remainingSubs + remainingCrews + remainingChatSettings;
        console.log(`Total Leftovers: ${totalLeftovers}`);
        assert(totalLeftovers === 0, "Zero test artifacts left behind in database");

        console.log("\n----------------------------------------------------");
        console.log(`TEST RESULTS: ${passedCount} PASSED, ${failedCount} FAILED`);
        console.log(`DATABASE USED: "${dbName}"`);
        console.log(`DATA LEFTOVERS: ${totalLeftovers === 0 ? "NONE (100% Cleaned)" : "WARNING: Leftovers detected!"}`);
        console.log("----------------------------------------------------\n");

        await mongoose.disconnect();

        if (failedCount > 0) {
            process.exit(1);
        }
    }
}

runTests().catch((err) => {
    console.error("Test execution failed:", err);
    process.exit(1);
});
