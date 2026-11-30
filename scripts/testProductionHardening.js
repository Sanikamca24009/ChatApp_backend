import assert from "assert";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { io as ClientSocket } from "socket.io-client";
import "dotenv/config";

import User from "../models/User.js";
import Message from "../models/Message.js";
import ChatSettings from "../models/ChatSettings.js";
import RateLimit from "../models/RateLimit.js";
import { validateEnv, isProduction } from "../config.js";
import { generateToken } from "../lib/utils.js";
import { getCallRingTimeout, STANDARD_RING_TIMEOUT_MS } from "../lib/callHelper.js";
import { containsMongoOperators } from "../middleware/mongoSanitize.js";
import { MongoRateLimitStore } from "../lib/rateLimitStore.js";
import { checkSocketRateLimit } from "../middleware/rateLimiter.js";
import { isOriginAllowed } from "../server.js";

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

async function run() {
    console.log("====================================================");
    console.log("   STRAWCHAT PRODUCTION HARDENING TEST SUITE        ");
    console.log("====================================================\n");

    // ── DATABASE SAFETY GUARD ──
    const uri = process.env.MONGODB_URI;
    assert(uri, "MONGODB_URI must be present in environment");

    const dbName = process.env.DB_NAME || "strawchat_dev";
    console.log(`Connecting to MongoDB for test verification... (target DB: ${dbName})`);
    await mongoose.connect(uri, { dbName });

    const connectedDb = mongoose.connection.name || "";
    console.log(`Connected to Database: "${connectedDb}"`);

    const isSafe = connectedDb.toLowerCase().includes("dev") || connectedDb.toLowerCase().includes("test");
    if (!isSafe) {
        console.error(`🛑 FATAL: Database "${connectedDb}" does not contain 'dev' or 'test'. Tests aborted for safety!`);
        process.exit(1);
    }
    console.log(`✓ Safety check passed: "${connectedDb}" is a safe dev/test database.\n`);

    // Reset test IP and auth rate limit records from MongoDB before test suite runs
    await RateLimit.deleteMany({ _id: { $regex: /::1|127\.0\.0\.1|auth_/ } });

    const testRunTag = `prod_test_${Date.now()}`;
    const createdUserIds = [];

    try {
        // =========================================================================
        // 1. CONFIG AND ENV VALIDATION
        // =========================================================================
        console.log("--- 1. Testing Config & Production Env Validation ---");

        it("Fails fast in production when MONGODB_URI is missing", () => {
            let threw = false;
            try {
                validateEnv({
                    NODE_ENV: "production",
                    JWT_SECRET: "a_very_long_secret_key_at_least_32_characters_123456",
                    CLIENT_URL: "https://strawchat.vercel.app",
                    CLOUDINARY_CLOUD_NAME: "demo",
                    CLOUDINARY_API_KEY: "123",
                    CLOUDINARY_API_SECRET: "sec",
                    VAPID_PUBLIC_KEY: "pub",
                    VAPID_PRIVATE_KEY: "priv"
                });
            } catch (err) {
                threw = true;
                assert(err.message.includes("MONGODB_URI"), "Error must name missing MONGODB_URI");
                assert(!err.message.includes("a_very_long_secret"), "Error must never print secret values");
            }
            assert(threw, "Must throw when MONGODB_URI is missing in production");
        });

        it("Fails fast in production when JWT_SECRET is shorter than 32 characters", () => {
            let threw = false;
            try {
                validateEnv({
                    NODE_ENV: "production",
                    MONGODB_URI: "mongodb://localhost:27017/test",
                    JWT_SECRET: "too_short_secret",
                    CLIENT_URL: "https://strawchat.vercel.app",
                    CLOUDINARY_CLOUD_NAME: "demo",
                    CLOUDINARY_API_KEY: "123",
                    CLOUDINARY_API_SECRET: "sec",
                    VAPID_PUBLIC_KEY: "pub",
                    VAPID_PRIVATE_KEY: "priv"
                });
            } catch (err) {
                threw = true;
                assert(err.message.includes("at least 32 characters"), "Error must specify JWT_SECRET length requirement");
                assert(!err.message.includes("too_short_secret"), "Error must never print secret value");
            }
            assert(threw, "Must throw when JWT_SECRET is too short in production");
        });

        it("Fails fast in production when CLIENT_URL is missing", () => {
            let threw = false;
            try {
                validateEnv({
                    NODE_ENV: "production",
                    MONGODB_URI: "mongodb://localhost:27017/test",
                    JWT_SECRET: "a_very_long_secret_key_at_least_32_characters_123456",
                    CLOUDINARY_CLOUD_NAME: "demo",
                    CLOUDINARY_API_KEY: "123",
                    CLOUDINARY_API_SECRET: "sec",
                    VAPID_PUBLIC_KEY: "pub",
                    VAPID_PRIVATE_KEY: "priv"
                });
            } catch (err) {
                threw = true;
                assert(err.message.includes("CLIENT_URL"), "Error must name missing CLIENT_URL");
            }
            assert(threw, "Must throw when CLIENT_URL is missing in production");
        });

        it("Fails fast in production when Cloudinary credentials are missing", () => {
            let threw = false;
            try {
                validateEnv({
                    NODE_ENV: "production",
                    MONGODB_URI: "mongodb://localhost:27017/test",
                    JWT_SECRET: "a_very_long_secret_key_at_least_32_characters_123456",
                    CLIENT_URL: "https://strawchat.vercel.app",
                    VAPID_PUBLIC_KEY: "pub",
                    VAPID_PRIVATE_KEY: "priv"
                });
            } catch (err) {
                threw = true;
                assert(err.message.includes("CLOUDINARY_CLOUD_NAME"), "Error must name missing Cloudinary credentials");
            }
            assert(threw, "Must throw when Cloudinary credentials are missing in production");
        });

        it("Fails fast in production when VAPID keys are missing", () => {
            let threw = false;
            try {
                validateEnv({
                    NODE_ENV: "production",
                    MONGODB_URI: "mongodb://localhost:27017/test",
                    JWT_SECRET: "a_very_long_secret_key_at_least_32_characters_123456",
                    CLIENT_URL: "https://strawchat.vercel.app",
                    CLOUDINARY_CLOUD_NAME: "demo",
                    CLOUDINARY_API_KEY: "123",
                    CLOUDINARY_API_SECRET: "sec"
                });
            } catch (err) {
                threw = true;
                assert(err.message.includes("VAPID_PUBLIC_KEY"), "Error must name missing VAPID keys");
            }
            assert(threw, "Must throw when VAPID keys are missing in production");
        });

        it("Passes clean validation when all production variables are provided", () => {
            const valid = validateEnv({
                NODE_ENV: "production",
                MONGODB_URI: "mongodb://localhost:27017/chat-app",
                JWT_SECRET: "a_very_long_secret_key_at_least_32_characters_123456",
                CLIENT_URL: "https://strawchat.vercel.app, https://custom.domain.com",
                CLOUDINARY_CLOUD_NAME: "demo_cloud",
                CLOUDINARY_API_KEY: "123456789",
                CLOUDINARY_API_SECRET: "demo_secret_long",
                VAPID_PUBLIC_KEY: "mock_public_vapid",
                VAPID_PRIVATE_KEY: "mock_private_vapid",
                VAPID_SUBJECT: "mailto:admin@strawchat.app"
            });
            assert(valid.isProduction === true);
            assert.deepStrictEqual(valid.CLIENT_URL, ["https://strawchat.vercel.app", "https://custom.domain.com"]);
            assert.strictEqual(valid.PORT, 5001);
        });

        // =========================================================================
        // 2. NODE_ENV=production DEV-ONLY BEHAVIOR REJECTIONS
        // =========================================================================
        console.log("\n--- 2. Testing Dev-Only Paths Rejection in Production ---");

        it("Rejects shortened call/ring timeout (< 30s) in production", () => {
            const origEnv = process.env.NODE_ENV;
            try {
                process.env.NODE_ENV = "production";
                assert.throws(() => {
                    getCallRingTimeout(5000);
                }, /Shortened call\/ring timeouts are not permitted in production/);

                const standard = getCallRingTimeout(30000);
                assert.strictEqual(standard, STANDARD_RING_TIMEOUT_MS);
            } finally {
                process.env.NODE_ENV = origEnv;
            }
        });

        it("Permits shortened call/ring timeout in development mode", () => {
            const origEnv = process.env.NODE_ENV;
            try {
                process.env.NODE_ENV = "development";
                const custom = getCallRingTimeout(5000);
                assert.strictEqual(custom, 5000);
            } finally {
                process.env.NODE_ENV = origEnv;
            }
        });

        it("isProduction helper accurately returns boolean based on NODE_ENV", () => {
            const origEnv = process.env.NODE_ENV;
            try {
                process.env.NODE_ENV = "production";
                assert.strictEqual(isProduction(), true);
                process.env.NODE_ENV = "development";
                assert.strictEqual(isProduction(), false);
            } finally {
                process.env.NODE_ENV = origEnv;
            }
        });

        // =========================================================================
        // 3. INPUT HARDENING AGAINST NoSQL OPERATOR INJECTION
        // =========================================================================
        console.log("\n--- 3. Testing NoSQL Operator Injection Hardening ---");

        it("containsMongoOperators detects nested $gt operator injection", () => {
            assert(containsMongoOperators({ email: { $gt: "" } }));
            assert(containsMongoOperators({ username: { $ne: null } }));
            assert(containsMongoOperators({ user: { profile: { $regex: ".*" } } }));
            assert(containsMongoOperators({ "profile.pic": "test" }));
            assert(containsMongoOperators([{ evil: { $where: "1" } }]));
        });

        it("containsMongoOperators permits benign inputs", () => {
            assert(!containsMongoOperators({ email: "user@example.com", password: "Password123!" }));
            assert(!containsMongoOperators({ text: "Hello $100 price tag", count: 5 }));
            assert(!containsMongoOperators(["regular", "array", 123]));
            assert(!containsMongoOperators(null));
        });

        await itAsync("HTTP POST /api/auth/login rejects {'email': {'$gt': ''}} with 400", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    email: { "$gt": "" },
                    password: "randomPassword123!"
                })
            });
            const data = await res.json();
            assert.strictEqual(res.status, 400, "Must return HTTP 400 for operator injection");
            assert(data.message.includes("Prohibited query operator"), "Error must explain operator prohibition");
        });

        await itAsync("HTTP POST /api/auth/signup rejects {'$ne': 1} in body with 400", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/signup`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    fullName: "Hacker",
                    email: { "$ne": null },
                    password: "Password123!"
                })
            });
            const data = await res.json();
            assert.strictEqual(res.status, 400, "Must return HTTP 400 for operator injection");
        });

        // =========================================================================
        // 4. CORS EXACT-ORIGIN ALLOWLIST (HTTP AND SOCKET.IO)
        // =========================================================================
        console.log("\n--- 4. Testing Exact-Origin CORS Allowlist ---");

        it("isOriginAllowed allows configured client origins and denies foreign origins", () => {
            assert(isOriginAllowed(null), "Requests without Origin (mobile, curl) allowed");
            assert(isOriginAllowed(""), "Empty Origin allowed");
            assert(isOriginAllowed("http://localhost:5173"), "Local dev Vite origin allowed");
            assert(!isOriginAllowed("https://evil.attacker.com"), "Foreign evil origin must be rejected");
            assert(!isOriginAllowed("https://evil.attacker.com/http://localhost:5173"), "Tricky evil origin rejected");
        });

        await itAsync("HTTP request with unknown Origin is rejected by CORS middleware (403)", async () => {
            const res = await fetch(`${BASE_URL}/api/health`, {
                method: "GET",
                headers: { "Origin": "https://evil.attacker.com" }
            });
            assert(res.status === 403, `Expected 403 for disallowed origin, got ${res.status}`);
            const data = await res.json();
            assert(data.message.includes("CORS origin not allowed"), "Message must specify CORS rejection");
        });

        await itAsync("HTTP request with allowed Origin succeeds with CORS headers", async () => {
            const res = await fetch(`${BASE_URL}/api/health`, {
                method: "GET",
                headers: { "Origin": "http://localhost:5173" }
            });
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get("access-control-allow-origin"), "http://localhost:5173");
            assert.strictEqual(res.headers.get("access-control-allow-credentials"), "true");
        });

        // =========================================================================
        // 5. JWT EXPIRATION & TOKENVERSION INITIATION / INVALIDATION
        // =========================================================================
        console.log("\n--- 5. Testing JWT Expiry & tokenVersion Invalidation ---");
        // Clear auth rate limits so previous injection tests don't consume signup quota
        await RateLimit.deleteMany({ _id: { $regex: /::1|127\.0\.0\.1|auth_/ } });

        const testEmail = `test_${testRunTag}@grandline.sea`;
        const initialPassword = "InitialPassword#123";
        const newPassword = "NewSecretPassword#456";

        let userDoc = null;
        let tokenVersion0 = null;

        await itAsync("Signup issues a token with tokenVersion: 0 and 7d expiration", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/signup`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    fullName: "Production Hardening Sailor",
                    email: testEmail,
                    password: initialPassword
                })
            });
            const data = await res.json();
            assert.strictEqual(res.status, 201, `Signup failed: ${JSON.stringify(data)}`);
            assert(data.token, "Signup must return token");
            tokenVersion0 = data.token;

            userDoc = await User.findOne({ email: testEmail });
            assert(userDoc, "User document must exist in DB");
            createdUserIds.push(userDoc._id);
            assert.strictEqual(userDoc.tokenVersion, 0, "Initial tokenVersion in DB must be 0");

            const decoded = jwt.decode(tokenVersion0);
            assert.strictEqual(decoded.tokenVersion, 0, "Decoded token must have tokenVersion 0");
            assert(decoded.exp, "Decoded token must have exp expiration claim");

            const expiresInSec = decoded.exp - decoded.iat;
            assert.strictEqual(expiresInSec, 7 * 24 * 60 * 60, "Token expiration must be exactly 7 days");
        });

        await itAsync("Active tokenVersion 0 succeeds on protected route", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/check`, {
                headers: { token: tokenVersion0 }
            });
            assert.strictEqual(res.status, 200);
            const data = await res.json();
            assert.strictEqual(data.user.email, testEmail);
        });

        await itAsync("Active tokenVersion 0 successfully authenticates Socket.IO connection", async () => {
            const socket = ClientSocket(BASE_URL, {
                auth: { token: tokenVersion0 },
                transports: ["websocket"]
            });

            await new Promise((resolve, reject) => {
                socket.on("connect", () => {
                    assert(socket.connected);
                    socket.disconnect();
                    resolve();
                });
                socket.on("connect_error", (err) => {
                    reject(new Error(`Socket failed to connect with valid token: ${err.message}`));
                });
            });
        });

        let tokenVersion1 = null;

        await itAsync("Password change increments tokenVersion and returns new token", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/change-password`, {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                    token: tokenVersion0
                },
                body: JSON.stringify({
                    currentPassword: initialPassword,
                    newPassword: newPassword
                })
            });
            const data = await res.json();
            assert.strictEqual(res.status, 200, `Password change failed: ${JSON.stringify(data)}`);
            assert(data.token, "Password change returns new token");
            tokenVersion1 = data.token;

            const updatedUser = await User.findById(userDoc._id);
            assert.strictEqual(updatedUser.tokenVersion, 1, "User tokenVersion in DB must increment to 1");

            const decoded1 = jwt.decode(tokenVersion1);
            assert.strictEqual(decoded1.tokenVersion, 1, "New token must have tokenVersion 1");
        });

        await itAsync("Previous token (version 0) is immediately rejected with 401 on REST", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/check`, {
                headers: { token: tokenVersion0 }
            });
            assert.strictEqual(res.status, 401, "Old token must be rejected with 401");
            const data = await res.json();
            assert(data.message.includes("Session expired or invalidated"), "Must state session invalidated");
        });

        await itAsync("Previous token (version 0) is rejected on Socket.IO handshake", async () => {
            const socket = ClientSocket(BASE_URL, {
                auth: { token: tokenVersion0 },
                transports: ["websocket"]
            });

            await new Promise((resolve) => {
                socket.on("connect_error", (err) => {
                    assert(err.message.includes("Session invalidated"), `Expected session invalidated, got ${err.message}`);
                    resolve();
                });
                socket.on("connect", () => {
                    socket.disconnect();
                    assert.fail("Old token must NOT connect to socket");
                });
            });
        });

        await itAsync("New token (version 1) succeeds on REST and Socket.IO", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/check`, {
                headers: { token: tokenVersion1 }
            });
            assert.strictEqual(res.status, 200);

            const socket = ClientSocket(BASE_URL, {
                auth: { token: tokenVersion1 },
                transports: ["websocket"]
            });

            await new Promise((resolve, reject) => {
                socket.on("connect", () => {
                    assert(socket.connected);
                    socket.disconnect();
                    resolve();
                });
                socket.on("connect_error", (err) => {
                    reject(err);
                });
            });
        });

        await itAsync("POST /api/auth/logout-all increments tokenVersion and invalidates version 1", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/logout-all`, {
                method: "POST",
                headers: { token: tokenVersion1 }
            });
            assert.strictEqual(res.status, 200);

            const updatedUser = await User.findById(userDoc._id);
            assert.strictEqual(updatedUser.tokenVersion, 2, "tokenVersion must increment to 2");

            const checkOld = await fetch(`${BASE_URL}/api/auth/check`, {
                headers: { token: tokenVersion1 }
            });
            assert.strictEqual(checkOld.status, 401, "Token version 1 must now be rejected");
        });

        await itAsync("Expired token is rejected with 401", async () => {
            const expiredToken = jwt.sign(
                { userId: userDoc._id.toString(), tokenVersion: 2 },
                process.env.JWT_SECRET || "strawchat_dev_jwt_secret_key_at_least_32_chars_long",
                { expiresIn: "-1s" } // Expired 1 second ago
            );

            const res = await fetch(`${BASE_URL}/api/auth/check`, {
                headers: { token: expiredToken }
            });
            assert.strictEqual(res.status, 401);
            const data = await res.json();
            assert(data.message.includes("jwt expired") || data.message.includes("Authentication failed"));
        });

        // =========================================================================
        // 6. RATE LIMITS PERSISTING ACROSS SERVER RESTARTS
        // =========================================================================
        console.log("\n--- 6. Testing Rate Limits Surviving Server Restarts ---");

        const testKey = `test_restart_key_${Date.now()}`;
        const store1 = new MongoRateLimitStore({ windowMs: 60000, prefix: "rl:test:" });

        await itAsync("MongoRateLimitStore atomically creates and increments in MongoDB", async () => {
            const hit1 = await store1.increment(testKey);
            assert.strictEqual(hit1.totalHits, 1);
            assert(hit1.resetTime instanceof Date);

            const hit2 = await store1.increment(testKey);
            assert.strictEqual(hit2.totalHits, 2);

            const doc = await RateLimit.findById(`rl:test:${testKey}`);
            assert(doc, "RateLimit document must exist in MongoDB collection");
            assert.strictEqual(doc.totalHits, 2);
            assert(doc.expiresAt instanceof Date);
        });

        await itAsync("New store instance (simulating restart) resumes from persisted count", async () => {
            // Re-instantiate a completely fresh store instance with empty in-memory state
            const storeAfterRestart = new MongoRateLimitStore({ windowMs: 60000, prefix: "rl:test:" });

            const current = await storeAfterRestart.get(testKey);
            assert(current, "Must read existing window from MongoDB");
            assert.strictEqual(current.totalHits, 2, "Hits must survive restart");

            const hit3 = await storeAfterRestart.increment(testKey);
            assert.strictEqual(hit3.totalHits, 3, "Hits must continue counting from 3, not reset to 1");

            // Clean up test key
            await storeAfterRestart.resetKey(testKey);
            const afterReset = await storeAfterRestart.get(testKey);
            assert.strictEqual(afterReset, undefined);
        });

        it("Socket event rate limiter tracks bursts and rejects excess per socket", () => {
            const mockSocket = { id: "sock_123" };
            // Allow up to 3 events per 1000ms
            assert.strictEqual(checkSocketRateLimit(mockSocket, "test", 3, 1000), true);
            assert.strictEqual(checkSocketRateLimit(mockSocket, "test", 3, 1000), true);
            assert.strictEqual(checkSocketRateLimit(mockSocket, "test", 3, 1000), true);
            // 4th event exceeds limit
            assert.strictEqual(checkSocketRateLimit(mockSocket, "test", 3, 1000), false);
        });

        // =========================================================================
        // 7. HEALTH AND READINESS PROBES
        // =========================================================================
        console.log("\n--- 7. Testing Health and Readiness Endpoints ---");

        await itAsync("GET /health returns 200 ok and uptime without sensitive data", async () => {
            const res = await fetch(`${BASE_URL}/health`);
            assert.strictEqual(res.status, 200);
            const data = await res.json();
            assert.strictEqual(data.status, "ok");
            assert(typeof data.uptime === "number");
            assert.strictEqual(data.password, undefined);
            assert.strictEqual(data.database, undefined);
        });

        await itAsync("GET /api/health returns 200 ok", async () => {
            const res = await fetch(`${BASE_URL}/api/health`);
            assert.strictEqual(res.status, 200);
            const data = await res.json();
            assert.strictEqual(data.status, "ok");
        });

        await itAsync("GET /ready returns 200 ready and verifies MongoDB ping", async () => {
            const res = await fetch(`${BASE_URL}/ready`);
            assert.strictEqual(res.status, 200);
            const data = await res.json();
            assert.strictEqual(data.status, "ready");
            assert.strictEqual(data.database, "connected");
        });

        await itAsync("GET /api/ready returns 200 ready", async () => {
            const res = await fetch(`${BASE_URL}/api/ready`);
            assert.strictEqual(res.status, 200);
            const data = await res.json();
            assert.strictEqual(data.status, "ready");
        });

        // =========================================================================
        // 8. CENTRALIZED ERROR HANDLER & 404
        // =========================================================================
        console.log("\n--- 8. Testing Centralized Error Handler ---");

        await itAsync("Malformed JSON body returns 400 with 'Invalid JSON payload'", async () => {
            const res = await fetch(`${BASE_URL}/api/auth/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{\"broken\": " // malformed JSON
            });
            assert.strictEqual(res.status, 400);
            const data = await res.json();
            assert.strictEqual(data.success, false);
            assert.strictEqual(data.message, "Invalid JSON payload");
        });

        await itAsync("Unknown route returns 404 with 'Route not found'", async () => {
            const res = await fetch(`${BASE_URL}/api/non_existent_route_${Date.now()}`);
            assert.strictEqual(res.status, 404);
            const data = await res.json();
            assert.strictEqual(data.success, false);
            assert.strictEqual(data.message, "Route not found");
        });

        await itAsync("Error responses under production suppress stack traces", async () => {
            const origEnv = process.env.NODE_ENV;
            try {
                process.env.NODE_ENV = "production";
                const res = await fetch(`${BASE_URL}/api/non_existent_route`);
                const data = await res.json();
                assert.strictEqual(data.stack, undefined, "Stack trace must NEVER be present in production error responses");
            } finally {
                process.env.NODE_ENV = origEnv;
            }
        });

    } finally {
        // =========================================================================
        // CLEANUP & LEFTOVER VERIFICATION
        // =========================================================================
        console.log("\n--- Performing Complete Cleanup ---");
        if (createdUserIds.length > 0) {
            await User.deleteMany({ _id: { $in: createdUserIds } });
            await ChatSettings.deleteMany({ userId: { $in: createdUserIds } });
        }
        await RateLimit.deleteMany({ _id: new RegExp(`^rl:test:`) });

        const leftoverUsers = await User.countDocuments({ email: new RegExp(testRunTag) });
        const leftoverRateLimits = await RateLimit.countDocuments({ _id: new RegExp(`^rl:test:`) });

        console.log(`Database Used:       "${connectedDb}"`);
        console.log(`Leftover Users:      ${leftoverUsers}`);
        console.log(`Leftover RateLimits: ${leftoverRateLimits}`);
        console.log(`Leftover Count:      ${leftoverUsers + leftoverRateLimits} (0 expected)`);

        assert.strictEqual(leftoverUsers + leftoverRateLimits, 0, "Test cleanup must leave 0 leftovers");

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
    console.error("Test runner encountered unhandled error:", err);
    process.exit(1);
});
