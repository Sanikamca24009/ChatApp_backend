/**
 * Strawchat Production Smoke Test Script
 *
 * Performs strictly READ-ONLY checks without credentials against a running server.
 * Safe to run against production (Render) or local development.
 *
 * Usage:
 *   node scripts/smokeTest.js [baseUrl] [allowedOrigin]
 * Example:
 *   node scripts/smokeTest.js http://localhost:5001 http://localhost:5173
 *   node scripts/smokeTest.js https://strawchat.onrender.com https://strawchat.vercel.app
 */

import { io as ClientSocket } from "socket.io-client";

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || "http://localhost:5001";
const rawAllowedOrigin = process.argv[3] || process.env.ALLOWED_ORIGIN || "http://localhost:5173";

const baseUrl = rawBaseUrl.replace(/\/+$/, "");
const allowedOrigin = rawAllowedOrigin.replace(/\/+$/, "");

console.log("====================================================");
console.log("   STRAWCHAT PRODUCTION READ-ONLY SMOKE TEST        ");
console.log("====================================================");
console.log(`Target Base URL   : ${baseUrl}`);
console.log(`Allowed Origin    : ${allowedOrigin}`);
console.log(`Disallowed Origin : https://evil.example`);
console.log("Mode              : Strictly Read-Only (0 DB writes)\n");

const results = [];

function recordResult(testName, passed, details = "") {
    results.push({ testName, passed, details });
    const mark = passed ? "✓ PASS" : "✗ FAIL";
    console.log(`  [${mark}] ${testName}${details ? ` -> ${details}` : ""}`);
}

async function run() {
    // ── 1. GET /health ──
    try {
        const res = await fetch(`${baseUrl}/health`);
        const data = await res.json().catch(() => ({}));
        const ok = res.status === 200 && data.status === "ok" && typeof data.uptime === "number";
        recordResult("GET /health returns 200 OK with uptime", ok, `status: ${res.status}, data: ${JSON.stringify(data)}`);
    } catch (err) {
        recordResult("GET /health returns 200 OK with uptime", false, err.message);
    }

    // ── 2. GET /ready ──
    try {
        const res = await fetch(`${baseUrl}/ready`);
        const data = await res.json().catch(() => ({}));
        const ok = res.status === 200 && data.status === "ready" && data.database === "connected";
        recordResult("GET /ready returns 200 OK with database: connected", ok, `status: ${res.status}, data: ${JSON.stringify(data)}`);
    } catch (err) {
        recordResult("GET /ready returns 200 OK with database: connected", false, err.message);
    }

    // ── 3. CORS Preflight for Allowed Origin ──
    try {
        const res = await fetch(`${baseUrl}/api/users/check`, {
            method: "OPTIONS",
            headers: {
                "Origin": allowedOrigin,
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "content-type,authorization"
            }
        });
        const acao = res.headers.get("access-control-allow-origin");
        const ok = (res.status === 200 || res.status === 204) && acao === allowedOrigin;
        recordResult("CORS preflight for allowed origin is accepted", ok, `status: ${res.status}, ACAO: ${acao}`);
    } catch (err) {
        recordResult("CORS preflight for allowed origin is accepted", false, err.message);
    }

    // ── 4. CORS Preflight for Disallowed Origin ──
    try {
        const res = await fetch(`${baseUrl}/api/users/check`, {
            method: "OPTIONS",
            headers: {
                "Origin": "https://evil.example",
                "Access-Control-Request-Method": "GET"
            }
        });
        const acao = res.headers.get("access-control-allow-origin");
        // Must either return 403 or NOT return evil.example in ACAO
        const ok = res.status === 403 || acao !== "https://evil.example";
        recordResult("CORS preflight for disallowed origin is rejected", ok, `status: ${res.status}, ACAO: ${acao}`);
    } catch (err) {
        recordResult("CORS preflight for disallowed origin is rejected", false, err.message);
    }

    // ── 5. Protected Endpoint Without Token Returns 401 (Not 500) ──
    try {
        const res = await fetch(`${baseUrl}/api/users/check`);
        const data = await res.json().catch(() => ({}));
        const ok = res.status === 401 && data.success === false;
        recordResult("Protected endpoint without token returns 401 (not 500)", ok, `status: ${res.status}, msg: "${data.message || ""}"`);
    } catch (err) {
        recordResult("Protected endpoint without token returns 401 (not 500)", false, err.message);
    }

    // ── 6. Malformed JSON Payload Returns 400 ──
    try {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: "{ broken: invalid-json"
        });
        const data = await res.json().catch(() => ({}));
        const ok = res.status === 400 && data.success === false && data.message === "Invalid JSON payload";
        recordResult("Malformed JSON payload returns 400 Invalid JSON payload", ok, `status: ${res.status}, msg: "${data.message || ""}"`);
    } catch (err) {
        recordResult("Malformed JSON payload returns 400 Invalid JSON payload", false, err.message);
    }

    // ── 7. 404 Route Returns 404 Without Stack Trace ──
    try {
        const res = await fetch(`${baseUrl}/api/nonexistent-smoke-test-route-${Date.now()}`);
        const data = await res.json().catch(() => ({}));
        const hasNoStack = !data.stack;
        const ok = res.status === 404 && data.success === false && hasNoStack;
        recordResult("404 route returns 404 with no stack trace", ok, `status: ${res.status}, hasStack: ${!hasNoStack}`);
    } catch (err) {
        recordResult("404 route returns 404 with no stack trace", false, err.message);
    }

    // ── 8. Security Headers Present ──
    try {
        const res = await fetch(`${baseUrl}/health`);
        const nosniff = res.headers.get("x-content-type-options");
        const frameOpts = res.headers.get("x-frame-options");
        const ok = nosniff === "nosniff" && Boolean(frameOpts);
        recordResult("Security headers present (nosniff, frame-options)", ok, `nosniff: ${nosniff}, x-frame-options: ${frameOpts}`);
    } catch (err) {
        recordResult("Security headers present (nosniff, frame-options)", false, err.message);
    }

    // ── 9. Socket.IO Connection Rejected for Disallowed Origin ──
    try {
        const socketRejected = await new Promise((resolve) => {
            const socket = ClientSocket(baseUrl, {
                extraHeaders: { Origin: "https://evil.example" },
                transports: ["websocket", "polling"],
                timeout: 3500,
                reconnection: false
            });

            socket.on("connect", () => {
                socket.disconnect();
                resolve({ rejected: false, reason: "Connected successfully (expected rejection)" });
            });

            socket.on("connect_error", (err) => {
                socket.disconnect();
                resolve({ rejected: true, reason: err.message });
            });

            setTimeout(() => {
                socket.disconnect();
                resolve({ rejected: true, reason: "Timed out waiting for socket (handshake blocked)" });
            }, 4000);
        });

        recordResult("Socket.IO connection rejected for unknown origin", socketRejected.rejected, socketRejected.reason);
    } catch (err) {
        recordResult("Socket.IO connection rejected for unknown origin", false, err.message);
    }

    // ── Print Summary Table ──
    console.log("\n====================================================");
    console.log("SMOKE TEST SUMMARY TABLE");
    console.log("====================================================");
    console.table(
        results.map((r, i) => ({
            "#": i + 1,
            "Check": r.testName,
            "Status": r.passed ? "PASSED" : "FAILED",
            "Details": r.details.length > 50 ? r.details.slice(0, 47) + "..." : r.details
        }))
    );

    const totalPassed = results.filter((r) => r.passed).length;
    const totalFailed = results.filter((r) => !r.passed).length;
    console.log(`TOTAL: ${results.length} checks | ${totalPassed} PASSED | ${totalFailed} FAILED`);

    if (totalFailed > 0) {
        console.error("\n🛑 Production smoke tests failed. Do not route production traffic until resolved.");
        process.exit(1);
    } else {
        console.log("\n⚓ All production smoke tests passed cleanly!");
        process.exit(0);
    }
}

run().catch((err) => {
    console.error("Fatal runner error:", err);
    process.exit(1);
});
