import express from 'express';
import config, { isProduction } from './config.js';
import cors from 'cors';
import http from 'http';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from './lib/db.js';
import userRouter from './routes/userRoutes.js';
import messageRouter from './routes/messageRoutes.js';
import crewRouter from './routes/crewRoutes.js';
import reportRouter from './routes/reportRoutes.js';
import statusRouter from './routes/statusRoutes.js';
import pushRouter from './routes/pushRoutes.js';
import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import Crew from './models/Crew.js';
import User from './models/User.js';
import Message from './models/Message.js';
import { isBlockedEitherWay } from './lib/blockHelper.js';
import mongoSanitizeMiddleware from './middleware/mongoSanitize.js';
import { generalApiLimiter, checkSocketRateLimit } from './middleware/rateLimiter.js';

/**
 * ============================================================================
 * ARCHITECTURE & SCALING CONSTRAINT NOTICE:
 * ============================================================================
 * All in-memory state in this server (userSocketMap, socketVisibilityMap, active
 * typing indicators, and call signaling relays) assumes exactly ONE server instance.
 *
 * Render Deployment Constraint:
 *   Render MUST run exactly ONE web service instance (no multi-instance
 *   auto-scaling without Redis).
 *
 * Multi-Instance Redis Scaling:
 *   If REDIS_URL is configured in the future, the Socket.IO Redis adapter is attached
 *   to relay events across instances. In-memory presence maps require a centralized
 *   Redis store if horizontal multi-instance scaling is enabled.
 * ============================================================================
 */

// Create express app and HTTP server
const app = express();

// Configure trust proxy for reverse proxies (Render, Vercel)
// Why 1? Render sits behind 1 reverse proxy hop that terminates TLS and forwards the client's IP.
// Setting trust proxy to 1 tells Express to trust the 1st upstream proxy hop and extract the true client IP
// from the rightmost X-Forwarded-For entry, while preventing client-spoofed internal proxy headers.
app.set('trust proxy', 1);

const server = http.createServer(app);

// Exact-origin CORS validation helper
export const isOriginAllowed = (origin) => {
    // Allow requests with no origin (mobile apps, server-to-server health checks, curl)
    if (!origin) return true;
    const normalized = origin.trim().replace(/\/+$/, '');
    return config.CLIENT_URL.includes(normalized);
};

const corsOptions = {
    origin: (origin, callback) => {
        if (isOriginAllowed(origin)) {
            callback(null, true);
        } else {
            callback(new Error(`CORS origin not allowed: ${origin}`));
        }
    },
    credentials: true
};

// Initialize the socket.io server with exact-origin CORS
export const io = new Server(server, {
    pingInterval: 20000,
    pingTimeout: 15000,
    cors: {
        origin: (origin, callback) => {
            if (isOriginAllowed(origin)) {
                callback(null, true);
            } else {
                callback(new Error(`CORS origin not allowed: ${origin}`), false);
            }
        },
        credentials: true
    }
});

// Socket.IO JWT Authentication Middleware with tokenVersion check
io.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth?.token || socket.handshake.headers?.token;
        if (!token) {
            return next(new Error("Authentication error: No token provided"));
        }
        const decoded = jwt.verify(token, config.JWT_SECRET);
        if (!decoded || !decoded.userId) {
            return next(new Error("Authentication error: Invalid token"));
        }

        const user = await User.findById(decoded.userId, "tokenVersion");
        if (!user) {
            return next(new Error("Authentication error: User not found"));
        }

        const userVersion = user.tokenVersion || 0;
        if (decoded.tokenVersion !== undefined) {
            if (Number(decoded.tokenVersion) !== userVersion) {
                return next(new Error("Authentication error: Session invalidated"));
            }
        } else {
            if (userVersion !== 0) {
                return next(new Error("Authentication error: Session invalidated"));
            }
        }

        socket.userId = decoded.userId.toString();
        next();
    } catch (err) {
        return next(new Error("Authentication error: " + err.message));
    }
});

// Store online users: { [userId]: Set<socketId> } for multi-tab support
export const userSocketMap = {};

// Store socket visibility: socketId -> boolean (default true)
export const socketVisibilityMap = new Map();

// Helper to check if a user has any visible tab open
export const isUserTabVisible = (userId) => {
    if (!userId) return false;
    const socketSet = userSocketMap[userId.toString()];
    if (!socketSet || socketSet.size === 0) return false;
    for (const sockId of socketSet) {
        if (socketVisibilityMap.get(sockId) !== false) {
            return true;
        }
    }
    return false;
};

// Helper to emit an event to all active sockets of a user
export const emitToUser = (userId, event, data) => {
    if (!userId) return;
    const socketSet = userSocketMap[userId.toString()];
    if (socketSet && socketSet.size > 0) {
        socketSet.forEach((sockId) => {
            io.to(sockId).emit(event, data);
        });
    }
};

/**
 * Prunes dead sockets for a user and updates presence if all sockets have closed.
 * Handles multiple sockets per user: if the user has multiple active tabs/connections,
 * pruning a dead socket leaves remaining alive sockets intact, and the user remains ONLINE.
 * Only when the LAST alive socket is pruned or disconnected does the user transition to OFFLINE.
 */
export const pruneDeadSocketsForUser = async (userId) => {
    if (!userId) return false;
    const uKey = userId.toString();
    const socketSet = userSocketMap[uKey];
    if (!socketSet || socketSet.size === 0) {
        if (userSocketMap[uKey]) delete userSocketMap[uKey];
        return false;
    }

    let prunedCount = 0;
    for (const sockId of Array.from(socketSet)) {
        const liveSocket = io.sockets?.sockets?.get(sockId);
        if (!liveSocket || !liveSocket.connected) {
            socketSet.delete(sockId);
            socketVisibilityMap.delete(sockId);
            prunedCount++;
        }
    }

    // User still has 1 or more live sockets (multi-tab support) -> remains online
    if (socketSet.size > 0) {
        return true;
    }

    // All sockets dead -> user went offline via pruning
    delete userSocketMap[uKey];
    const lastSeen = new Date();
    try {
        await User.findByIdAndUpdate(uKey, { lastSeen });
    } catch (e) {
        console.error("Error saving lastSeen during socket pruning:", e.message);
    }
    await broadcastUserLastSeen(uKey, lastSeen);
    await broadcastOnlineUsersToAll();
    return false;
};

// Helper to check if a user is currently online and prune dead sockets
export const isUserOnline = (userId) => {
    if (!userId) return false;
    const uKey = userId.toString();
    const socketSet = userSocketMap[uKey];
    if (!socketSet || socketSet.size === 0) {
        if (userSocketMap[uKey]) delete userSocketMap[uKey];
        return false;
    }

    let hadDeadSockets = false;
    for (const sockId of Array.from(socketSet)) {
        const liveSocket = io.sockets?.sockets?.get(sockId);
        if (!liveSocket || !liveSocket.connected) {
            socketSet.delete(sockId);
            socketVisibilityMap.delete(sockId);
            hadDeadSockets = true;
        }
    }

    // Multi-socket check: if at least 1 socket is still live, user is online
    if (socketSet.size > 0) {
        return true;
    }

    // If all sockets were pruned away, user is offline; trigger lastSeen & broadcast
    delete userSocketMap[uKey];
    if (hadDeadSockets) {
        const lastSeen = new Date();
        User.findByIdAndUpdate(uKey, { lastSeen })
            .catch(e => console.error("Error saving lastSeen during socket pruning:", e.message));
        broadcastUserLastSeen(uKey, lastSeen).catch(() => {});
        broadcastOnlineUsersToAll().catch(() => {});
    }
    return false;
};

// Periodic background cleanup of zombie/dead sockets across all connected users
setInterval(async () => {
    try {
        const onlineIds = Object.keys(userSocketMap);
        for (const uId of onlineIds) {
            await pruneDeadSocketsForUser(uId);
        }
    } catch (e) {
        console.error("Error in periodic socket pruning:", e.message);
    }
}, 30000);

// Helper to emit privacy-filtered online users to a specific viewer
export const emitOnlineUsersForViewer = async (viewerId) => {
    try {
        if (!viewerId) return;
        const allOnlineIds = Object.keys(userSocketMap).filter(id => isUserOnline(id));
        const viewer = await User.findById(viewerId, "privacy");
        if (!viewer) return;

        const viewerHidesOnline = viewer.privacy?.lastSeen === "Nobody";
        if (viewerHidesOnline) {
            emitToUser(viewerId, "getOnlineUsers", [viewerId.toString()]);
            return;
        }

        const candidateUsers = await User.find(
            { _id: { $in: allOnlineIds } },
            "_id privacy"
        );

        const visibleOnlineIds = [];
        for (const u of candidateUsers) {
            const uId = u._id.toString();
            if (uId === viewerId.toString()) {
                visibleOnlineIds.push(uId);
                continue;
            }
            if (u.privacy?.lastSeen === "Nobody") {
                continue;
            }
            if (await isBlockedEitherWay(viewerId, uId)) {
                continue;
            }
            visibleOnlineIds.push(uId);
        }

        emitToUser(viewerId, "getOnlineUsers", visibleOnlineIds);
    } catch (err) {
        console.error("Error emitting online users for viewer:", err.message);
    }
};

export const broadcastOnlineUsersToAll = async () => {
    const allOnlineIds = Object.keys(userSocketMap).filter(id => isUserOnline(id));
    for (const onlineId of allOnlineIds) {
        await emitOnlineUsersForViewer(onlineId);
    }
};

export const broadcastUserLastSeen = async (disconnectedUserId, lastSeenDate) => {
    try {
        const disconnectedUser = await User.findById(disconnectedUserId, "privacy");
        const hidesLastSeen = disconnectedUser?.privacy?.lastSeen === "Nobody";

        const allOnlineIds = Object.keys(userSocketMap);
        for (const viewerId of allOnlineIds) {
            if (viewerId === disconnectedUserId.toString()) continue;

            const isBlocked = await isBlockedEitherWay(viewerId, disconnectedUserId);
            const viewer = await User.findById(viewerId, "privacy");
            const viewerHides = viewer?.privacy?.lastSeen === "Nobody";

            if (isBlocked || hidesLastSeen || viewerHides) {
                emitToUser(viewerId, "userLastSeen", { userId: disconnectedUserId.toString(), lastSeen: null });
            } else {
                emitToUser(viewerId, "userLastSeen", { userId: disconnectedUserId.toString(), lastSeen: lastSeenDate });
            }
        }
    } catch (err) {
        console.error("Error broadcasting userLastSeen:", err.message);
    }
};

// Socket.io connection handler 
io.on("connection", async (socket) => {
    const userId = socket.userId;
    console.log("[Socket] Connected:", userId, "id:", socket.id);

    if (!userSocketMap[userId]) {
        userSocketMap[userId] = new Set();
    }
    userSocketMap[userId].add(socket.id);
    socketVisibilityMap.set(socket.id, true);

    // Track tab visibility per socket (default true upon connect)
    socket.on("tabVisibility", (data) => {
        let isVis = null;
        if (typeof data === "boolean") {
            isVis = data;
        } else if (data && typeof data === "object") {
            const raw = data.isVisible !== undefined ? data.isVisible : data.visible;
            if (typeof raw === "boolean") {
                isVis = raw;
            } else if (raw === "true" || raw === "false") {
                isVis = raw === "true";
            }
        } else if (data === "true" || data === "false") {
            isVis = data === "true";
        }

        // Strictly ignore any payload that cannot be coerced to a valid boolean
        if (typeof isVis === "boolean") {
            socketVisibilityMap.set(socket.id, isVis);
        }
    });

    socket.on("disconnecting", () => {
        socketVisibilityMap.delete(socket.id);
    });

    // Emit privacy-filtered online users to all connected clients
    await broadcastOnlineUsersToAll();

    // Automatically join the user to all crew rooms they belong to on connection/reconnect
    try {
        const userCrews = await Crew.find({
            $or: [
                { captain: userId },
                { "members.user": userId }
            ]
        }).select("_id");

        userCrews.forEach((crew) => {
            socket.join(`crew_${crew._id}`);
        });
    } catch (err) {
        console.error("Error auto-joining crew rooms for user", userId, err.message);
    }

    // Auto-deliver all pending messages sent to this user while offline
    try {
        const pendingMessages = await Message.find({
            receiverId: userId,
            status: "sent",
            isBlockedDelivery: { $ne: true }
        }).select("_id senderId");

        if (pendingMessages.length > 0) {
            const now = new Date();
            await Message.updateMany(
                { receiverId: userId, status: "sent", isBlockedDelivery: { $ne: true } },
                { status: "delivered", deliveredAt: now }
            );

            // Group message IDs by sender to batch notifications
            const batchBySender = {};
            pendingMessages.forEach((msg) => {
                const sId = msg.senderId.toString();
                if (!batchBySender[sId]) batchBySender[sId] = [];
                batchBySender[sId].push(msg._id.toString());
            });

            // Emit to each affected sender
            Object.entries(batchBySender).forEach(([senderId, messageIds]) => {
                emitToUser(senderId, "messagesDelivered", { messageIds, status: "delivered", deliveredAt: now });
                messageIds.forEach((id) => {
                    emitToUser(senderId, "messageDelivered", { messageId: id, status: "delivered", deliveredAt: now });
                });
            });
        }
    } catch (err) {
        console.error("Error auto-delivering pending messages for user", userId, err.message);
    }

    // Handle joining and leaving crew rooms (membership verified, rate limited)
    socket.on("joinCrew", async (crewId) => {
        if (!checkSocketRateLimit(socket, "crew", 20, 10000)) return;
        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) return;
        try {
            const isMember = await Crew.exists({
                _id: crewId,
                $or: [{ captain: userId }, { "members.user": userId }]
            });
            if (isMember) {
                socket.join(`crew_${crewId}`);
            }
        } catch (e) {
            console.error("Error in joinCrew socket:", e.message);
        }
    });

    socket.on("leaveCrew", (crewId) => {
        if (!checkSocketRateLimit(socket, "crew", 20, 10000)) return;
        if (crewId) socket.leave(`crew_${crewId}`);
    });

    // ── Real Message Status Acknowledgment: Delivered ──
    socket.on("ackDelivered", async ({ messageId, senderId }) => {
        if (!checkSocketRateLimit(socket, "ack", 60, 10000)) return;
        if (!messageId) return;
        try {
            const msg = await Message.findById(messageId);
            if (!msg) return;

            const isAuthorizedReceiver = msg.crewId
                ? (await Crew.exists({ _id: msg.crewId, $or: [{ captain: userId }, { "members.user": userId }] }))
                : (msg.receiverId && msg.receiverId.toString() === userId.toString());

            if (!isAuthorizedReceiver) {
                console.warn(`[Security] Unauthorized ackDelivered attempt by user ${userId} for message ${messageId}`);
                return;
            }

            const now = new Date();
            if (msg.crewId) {
                if (!msg.deliveryReceipts?.some(r => r.user?.toString() === userId.toString())) {
                    msg.deliveryReceipts = msg.deliveryReceipts || [];
                    msg.deliveryReceipts.push({ user: userId, deliveredAt: now });
                    await msg.save();
                }
            } else if (msg.status === "sent") {
                if (msg.isBlockedDelivery) return;
                msg.status = "delivered";
                msg.deliveredAt = msg.deliveredAt || now;
                await msg.save();
                emitToUser(senderId || msg.senderId, "messageDelivered", {
                    messageId: msg._id.toString(),
                    status: "delivered",
                    deliveredAt: msg.deliveredAt
                });
            }
        } catch (err) {
            console.error("Error handling ackDelivered:", err.message);
        }
    });

    // ── Real Message Status Acknowledgment: Seen ──
    socket.on("ackSeen", async ({ messageId, senderId }) => {
        if (!checkSocketRateLimit(socket, "ack", 60, 10000)) return;
        if (!messageId) return;
        try {
            const msg = await Message.findById(messageId);
            if (!msg) return;

            const isAuthorizedReceiver = msg.crewId
                ? (await Crew.exists({ _id: msg.crewId, $or: [{ captain: userId }, { "members.user": userId }] }))
                : (msg.receiverId && msg.receiverId.toString() === userId.toString());

            if (!isAuthorizedReceiver) {
                console.warn(`[Security] Unauthorized ackSeen attempt by user ${userId} for message ${messageId}`);
                return;
            }

            const now = new Date();
            if (msg.crewId) {
                const userDoc = await User.findById(userId, "privacy");
                const allowsReceipts = userDoc?.privacy?.readReceipts !== false;

                let modified = false;
                if (allowsReceipts) {
                    if (!msg.seenBy?.some(id => id.toString() === userId.toString())) {
                        msg.seenBy.push(userId);
                        modified = true;
                    }
                    if (!msg.readReceipts?.some(r => r.user?.toString() === userId.toString())) {
                        msg.readReceipts = msg.readReceipts || [];
                        msg.readReceipts.push({ user: userId, readAt: now });
                        modified = true;
                    }
                }
                if (!msg.deliveryReceipts?.some(r => r.user?.toString() === userId.toString())) {
                    msg.deliveryReceipts = msg.deliveryReceipts || [];
                    msg.deliveryReceipts.push({ user: userId, deliveredAt: now });
                    modified = true;
                }
                if (modified) await msg.save();
            } else {
                if (msg.isBlockedDelivery) return;

                const [viewerDoc, senderDoc] = await Promise.all([
                    User.findById(userId, "privacy"),
                    User.findById(senderId || msg.senderId, "privacy")
                ]);

                const viewerReceipts = viewerDoc?.privacy?.readReceipts !== false;
                const senderReceipts = senderDoc?.privacy?.readReceipts !== false;

                if (!viewerReceipts || !senderReceipts) {
                    return;
                }

                if (msg.status !== "seen") {
                    msg.status = "seen";
                    msg.seen = true;
                    msg.seenAt = msg.seenAt || now;
                    if (!msg.deliveredAt) msg.deliveredAt = msg.seenAt;
                    await msg.save();
                    emitToUser(senderId || msg.senderId, "messageSeen", {
                        messageId: msg._id.toString(),
                        status: "seen",
                        seenAt: msg.seenAt
                    });
                }
            }
        } catch (err) {
            console.error("Error handling ackSeen:", err.message);
        }
    });

    // ── Call Signaling Events (Audio & Video, Rate Limited) ──
    socket.on("callUser", async ({ recipientId, caller, callType }) => {
        if (!checkSocketRateLimit(socket, "call", 15, 10000)) {
            socket.emit("callUnavailable", { message: "Call signaling rate limit reached. Please wait." });
            return;
        }
        if (!recipientId) return;

        if (await isBlockedEitherWay(userId, recipientId)) {
            socket.emit("callUnavailable", { message: "User is currently unavailable across the Grand Line" });
            return;
        }

        if (isUserOnline(recipientId)) {
            emitToUser(recipientId, "incomingCall", {
                caller,
                callType: callType || 'audio',
                timestamp: Date.now()
            });
        } else {
            socket.emit("callUnavailable", { message: "User is currently offline across the Grand Line" });
        }
    });

    socket.on("acceptCall", async ({ callerId, recipient, callType }) => {
        if (!checkSocketRateLimit(socket, "call", 30, 10000)) return;
        if (!callerId) return;
        if (await isBlockedEitherWay(userId, callerId)) return;
        emitToUser(callerId, "callAccepted", { recipient, callType });
    });

    socket.on("rejectCall", async ({ callerId }) => {
        if (!checkSocketRateLimit(socket, "call", 30, 10000)) return;
        if (!callerId) return;
        if (await isBlockedEitherWay(userId, callerId)) return;
        emitToUser(callerId, "callRejected");
    });

    socket.on("endCall", async ({ targetUserId }) => {
        if (!checkSocketRateLimit(socket, "call", 30, 10000)) return;
        if (!targetUserId) return;
        if (await isBlockedEitherWay(userId, targetUserId)) return;
        emitToUser(targetUserId, "callEnded");
    });

    socket.on("webrtcSignal", async ({ targetUserId, signal }) => {
        if (!checkSocketRateLimit(socket, "call", 40, 10000)) return;
        if (!targetUserId) return;
        if (await isBlockedEitherWay(userId, targetUserId)) return;
        emitToUser(targetUserId, "webrtcSignal", { signal, senderId: userId });
    });

    // ── Typing / Recording Indicator Events (Rate Limited) ──
    socket.on("typing:start", async ({ recipientId, crewId, action }) => {
        if (!checkSocketRateLimit(socket, "typing", 30, 10000)) return;
        try {
            const currentAction = action === 'recording' ? 'recording' : 'typing';
            if (recipientId) {
                if (await isBlockedEitherWay(userId, recipientId)) return;

                const isMutual = await User.exists({
                    _id: userId,
                    following: recipientId,
                    followers: recipientId
                });
                if (!isMutual) return;

                const sender = await User.findById(userId, "fullName");
                if (!sender) return;

                socket.typingTarget = { recipientId };
                emitToUser(recipientId, "userTyping:start", {
                    senderId: userId.toString(),
                    senderName: sender.fullName,
                    action: currentAction
                });
            } else if (crewId) {
                const isMember = await Crew.exists({
                    _id: crewId,
                    $or: [{ captain: userId }, { "members.user": userId }]
                });
                if (!isMember) return;

                const sender = await User.findById(userId, "fullName");
                if (!sender) return;

                socket.typingTarget = { crewId };
                socket.to(`crew_${crewId}`).emit("userTyping:start", {
                    crewId: crewId.toString(),
                    senderId: userId.toString(),
                    senderName: sender.fullName,
                    action: currentAction
                });
            }
        } catch (err) {
            console.error("Error in typing:start:", err.message);
        }
    });

    socket.on("typing:stop", async ({ recipientId, crewId }) => {
        if (!checkSocketRateLimit(socket, "typing", 30, 10000)) return;
        try {
            socket.typingTarget = null;
            if (recipientId) {
                if (await isBlockedEitherWay(userId, recipientId)) return;
                emitToUser(recipientId, "userTyping:stop", {
                    senderId: userId.toString()
                });
            } else if (crewId) {
                socket.to(`crew_${crewId}`).emit("userTyping:stop", {
                    crewId: crewId.toString(),
                    senderId: userId.toString()
                });
            }
        } catch (err) {
            console.error("Error in typing:stop:", err.message);
        }
    });

    socket.on("disconnect", async () => {
        console.log("[Socket] Disconnected:", userId, socket.id);

        if (socket.typingTarget) {
            const { recipientId, crewId } = socket.typingTarget;
            if (recipientId) {
                emitToUser(recipientId, "userTyping:stop", {
                    senderId: userId.toString()
                });
            } else if (crewId) {
                socket.to(`crew_${crewId}`).emit("userTyping:stop", {
                    crewId: crewId.toString(),
                    senderId: userId.toString()
                });
            }
            socket.typingTarget = null;
        }

        socketVisibilityMap.delete(socket.id);

        if (userSocketMap[userId]) {
            userSocketMap[userId].delete(socket.id);
            if (!isUserOnline(userId)) {
                delete userSocketMap[userId];
                const lastSeen = new Date();
                try {
                    await User.findByIdAndUpdate(userId, { lastSeen });
                } catch (e) {
                    console.error("Error saving lastSeen:", e.message);
                }
                await broadcastUserLastSeen(userId, lastSeen);
                await broadcastOnlineUsersToAll();
            }
        }
    });
});

// ── Security & Standard Express Middlewares ──
app.use(helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }
}));

// Safe Production Request Logging: logs method, path, status, and duration ONLY
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        const cleanPath = req.baseUrl ? `${req.baseUrl}${req.path}` : req.path;
        // Never log request bodies, passwords, tokens, message text, or push endpoints
        console.log(`[HTTP] ${req.method} ${cleanPath} ${res.statusCode} - ${duration}ms`);
    });
    next();
});

// CORS for Express
app.use(cors(corsOptions));

// Body parsing with 1MB limit
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ limit: "1mb", extended: true }));

// Input hardening against NoSQL operator injection ($ and . keys in body, query, params)
app.use(mongoSanitizeMiddleware);

// ── Health and Readiness Probes ──
// GET /health: cheap, no DB query, returns ok and uptime only
const handleHealth = (req, res) => {
    res.status(200).json({ status: "ok", uptime: Math.floor(process.uptime()) });
};
app.get('/health', handleHealth);
app.get('/api/health', handleHealth);

// GET /ready: verifies active MongoDB connectivity
const handleReady = async (req, res) => {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ status: "not ready", database: "disconnected" });
        }
        await mongoose.connection.db.admin().ping();
        return res.status(200).json({ status: "ready", database: "connected" });
    } catch {
        return res.status(503).json({ status: "not ready", database: "error" });
    }
};
app.get('/ready', handleReady);
app.get('/api/ready', handleReady);

// General API rate limiter applied to all /api routes
app.use('/api', generalApiLimiter);

// ── API Routes Mount ──
app.use('/api/push', pushRouter);
app.use('/api/status', statusRouter);
app.use('/api/auth', userRouter);
app.use('/api/users', userRouter);
app.use('/api/messages', messageRouter);
app.use('/api/crews', crewRouter);
app.use('/api/reports', reportRouter);

// ── 404 Handler ──
app.use((req, res) => {
    res.status(404).json({ success: false, message: "Route not found" });
});

// ── Centralized Production Error Handler ──
app.use((err, req, res, next) => {
    // Malformed JSON payload from express.json()
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({ success: false, message: "Invalid JSON payload" });
    }
    // Payload too large (413)
    if (err.status === 413 || err.type === 'entity.too.large') {
        return res.status(413).json({ success: false, message: "Payload too large. Maximum size is 1MB." });
    }
    // CORS validation rejection
    if (err.message && err.message.includes("CORS origin not allowed")) {
        return res.status(403).json({ success: false, message: err.message });
    }

    const statusCode = err.statusCode || err.status || 500;
    const isProd = isProduction();

    // Log error message safely without leaking sensitive request body
    console.error(`[Error] ${req.method} ${req.originalUrl || req.url}:`, err.message);

    const response = {
        success: false,
        message: isProd && statusCode === 500 ? "Internal Server Error" : (err.message || "An unexpected error occurred")
    };

    if (!isProd && err.stack) {
        response.stack = err.stack;
    }

    res.status(statusCode).json(response);
});

// ── Graceful Shutdown ──
let isShuttingDown = false;
export const gracefulShutdown = async (signal = "SIGTERM") => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[Shutdown] Received ${signal}. Starting graceful shutdown...`);

    // Safety timeout: force exit after 10 seconds if shutdown hangs
    const forceExitTimer = setTimeout(() => {
        console.error("[Shutdown] Force terminating after 10s shutdown timeout");
        process.exit(1);
    }, 10000);
    forceExitTimer.unref();

    try {
        // 1. Notify sockets the server is restarting and end active call sessions
        io.emit("serverShutdown", { message: "Server is restarting. Please reconnect shortly." });
        io.emit("callEnded", { reason: "Server restarting" });

        // 2. Stop accepting new HTTP requests
        if (server.listening) {
            await new Promise((resolve) => server.close(resolve));
            console.log("[Shutdown] HTTP server stopped accepting connections.");
        }

        // 3. Disconnect all sockets and close Socket.IO
        await new Promise((resolve) => io.close(resolve));
        console.log("[Shutdown] Socket.IO closed.");

        // 4. Disconnect from MongoDB cleanly
        await disconnectDB();

        clearTimeout(forceExitTimer);
        console.log("[Shutdown] Graceful shutdown completed cleanly.");
        process.exit(0);
    } catch (err) {
        console.error("[Shutdown] Error during shutdown:", err.message);
        process.exit(1);
    }
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

process.on("unhandledRejection", (reason) => {
    console.error("[Process] Unhandled Rejection:", reason instanceof Error ? reason.message : reason);
});
process.on("uncaughtException", (error) => {
    console.error("[Process] Uncaught Exception:", error.message);
});

// Entry point execution check
const isMainScript = process.argv[1] && (process.argv[1].endsWith('server.js') || process.argv[1].endsWith('server'));

if (isMainScript) {
    // Start HTTP server immediately so /health probes succeed during cold start while MongoDB connects
    if (config.NODE_ENV !== "production" || !process.env.VERCEL) {
        server.listen(config.PORT, () => console.log(`Server is running on PORT: ${config.PORT}`));
    }

    await connectDB();
}

export default server;
