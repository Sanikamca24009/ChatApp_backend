# StrawChat Production Deployment Guide (Render + Vercel + MongoDB Atlas)

## 1. Single Server Instance Constraint on Render
StrawChat's real-time features maintain active in-memory state:
- `userSocketMap`: active socket connections and multi-tab user routing
- `socketVisibilityMap`: active browser tab visibility state for push notifications
- `typing relays`: real-time typing indicators
- `call signaling`: WebRTC Den Den Mushi call sessions

> **CRITICAL REQUIREMENT**:
> **Render Web Service MUST be configured to run exactly ONE instance (`Instances: 1`).**
> Do not enable auto-scaling or multi-instance deployment unless a centralized Redis cluster (`REDIS_URL`) is provisioned and state maps are refactored to Redis.

---

## 2. Reverse Proxy & IP Resolution (`app.set("trust proxy", 1)`)
Render runs applications behind a single reverse proxy load-balancer hop that terminates HTTPS/TLS.
- `app.set("trust proxy", 1)` instructs Express to trust exactly 1 proxy hop.
- This ensures `req.ip` resolves to the genuine client IP address (from the incoming `X-Forwarded-For` header) instead of Render's internal reverse-proxy IP.
- Rate limiting by IP (`ipAuthLimiter`, `generalApiLimiter`) and security logging accurately target the real client without trusting spoofed proxy headers.

---

## 3. Post-Deployment Database Index Sync
Indexes are NOT automatically created at runtime in production (`autoIndex: false` for optimal performance).
Run the index synchronization script **once after deploy** against the production database:
```bash
node scripts/syncIndexes.js --confirm
```
This script:
1. Displays the connected database name.
2. Checks all collections: `User`, `Message`, `Status`, `StatusView`, `ChatSettings`, `ConversationSettings`, `StarredMessage`, `PushSubscription`, `Block`, `Crew`, `Report`, and `RateLimit`.
3. Creates missing compound, unique, and TTL indexes non-destructively (never drops existing indexes).
4. Prints a summary of created indexes.

---

## 4. Health and Readiness Endpoints
Render and uptime monitoring services can use the following probes:
- `GET /health` (or `/api/health`): Lightweight ping returning `{ status: "ok", uptime: <seconds> }` without querying MongoDB.
- `GET /ready` (or `/api/ready`): Readiness probe that actively pings MongoDB (`admin().ping()`), returning HTTP 200 `{ status: "ready", database: "connected" }` or HTTP 503 if disconnected.

---

## 5. Graceful Shutdown (SIGTERM / SIGINT)
Render sends `SIGTERM` when redeploying or shutting down containers:
1. Server emits `serverShutdown` and `callEnded` socket events to all connected clients.
2. HTTP server stops accepting new connections (`server.close()`).
3. Socket.IO connections are closed cleanly (`io.close()`).
4. MongoDB connection is cleanly disconnected.
5. A 10-second safety timer forces process termination if background tasks hang.
