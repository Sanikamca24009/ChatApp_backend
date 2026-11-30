import webpush from "web-push";
import PushSubscription from "../models/PushSubscription.js";
import User from "../models/User.js";
import ChatSettings from "../models/ChatSettings.js";
import ConversationSettings from "../models/ConversationSettings.js";
import Crew from "../models/Crew.js";
import { isBlockedEitherWay } from "./blockHelper.js";
import { isUserOnline, isUserTabVisible } from "../server.js";
import { isChatLockedForUser } from "./visibilityHelper.js";
import { sanitizeUserForViewer } from "./privacyHelper.js";

// Global push mock handler for automated testing
let mockPushHandler = null;

export const setMockPushHandler = (fn) => {
    mockPushHandler = fn;
};

export const clearMockPushHandler = () => {
    mockPushHandler = null;
};

// Initialize VAPID details if configured
export const initVapid = () => {
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    const subject = process.env.VAPID_SUBJECT || "mailto:admin@strawchat.app";

    if (publicKey && privateKey) {
        try {
            webpush.setVapidDetails(subject, publicKey, privateKey);
            return true;
        } catch (err) {
            console.warn("[Push] Failed to set VAPID details:", err.message);
        }
    }
    return false;
};

import { isMuted } from "./muteHelper.js";

// SSRF Allowlist & Validation
const EXACT_ALLOWED_HOSTS = new Set([
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "web.push.apple.com",
    "push.apple.com",
    "notify.windows.com"
]);

const SUFFIX_ALLOWED_HOSTS = [
    ".push.apple.com",
    ".notify.windows.com"
];

const IPV4_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/;

/**
 * Validates endpoint URL against strict SSRF policy:
 * - Must be parsed with new URL()
 * - Must require protocol https:
 * - Must have no userinfo (username or password)
 * - Must have port 443 or none
 * - Must reject trailing dots, IP-address hosts, and localhost
 * - Must be an exact hostname match or a suffix match that includes the leading dot
 */
export const validatePushEndpoint = (endpoint) => {
    if (!endpoint || typeof endpoint !== "string") return false;

    let parsedUrl;
    try {
        parsedUrl = new URL(endpoint);
    } catch {
        return false;
    }

    // 1. Must be HTTPS only
    if (parsedUrl.protocol !== "https:") {
        return false;
    }

    // 2. No userinfo allowed (username / password tricks like https://fcm.googleapis.com@evil.com/)
    if (parsedUrl.username || parsedUrl.password) {
        return false;
    }

    // 3. Port 443 or none
    if (parsedUrl.port && parsedUrl.port !== "443") {
        return false;
    }

    const hostname = parsedUrl.hostname.toLowerCase();

    // 4. Reject trailing dot hostnames (e.g. fcm.googleapis.com.)
    if (hostname.endsWith(".")) {
        return false;
    }

    // 5. Reject localhost
    if (hostname === "localhost") {
        return false;
    }

    // 6. Reject IP addresses (IPv4 & IPv6)
    if (IPV4_REGEX.test(hostname) || hostname.includes(":") || hostname.startsWith("[")) {
        return false;
    }

    // 7. Exact hostname match
    if (EXACT_ALLOWED_HOSTS.has(hostname)) {
        return true;
    }

    // 8. Suffix match that strictly includes the leading dot (e.g. ".push.apple.com")
    for (const suffix of SUFFIX_ALLOWED_HOSTS) {
        if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
            return true;
        }
    }

    return false;
};

/**
 * Validates base64url keys (p256dh and auth)
 */
export const validatePushKeys = (keys) => {
    if (!keys || typeof keys !== "object") return false;
    const { p256dh, auth } = keys;

    if (!p256dh || typeof p256dh !== "string" || !auth || typeof auth !== "string") {
        return false;
    }

    const base64UrlRegex = /^[A-Za-z0-9_-]+$/;

    // p256dh is ~65 bytes uncompressed P-256 public key -> ~87-88 base64url chars
    if (!base64UrlRegex.test(p256dh) || p256dh.length < 80 || p256dh.length > 110) {
        return false;
    }

    // auth is ~16 bytes authentication secret -> ~22-24 base64url chars
    if (!base64UrlRegex.test(auth) || auth.length < 20 || auth.length > 32) {
        return false;
    }

    return true;
};

/**
 * Concurrency worker queue for sending web push without blocking message flows
 */
class PushQueue {
    constructor(concurrency = 10) {
        this.concurrency = concurrency;
        this.running = 0;
        this.queue = [];
    }

    push(task) {
        this.queue.push(task);
        this.next();
    }

    next() {
        while (this.running < this.concurrency && this.queue.length > 0) {
            const task = this.queue.shift();
            this.running++;
            task()
                .catch((err) => {
                    console.error("[Push Worker Error]", err.message);
                })
                .finally(() => {
                    this.running--;
                    this.next();
                });
        }
    }
}

const pushQueue = new PushQueue(10);

/**
 * Sends a push notification to a specific subscription document
 */
export const sendNotificationToSubscription = async (subscription, payload, options = {}) => {
    if (mockPushHandler) {
        return mockPushHandler(subscription, payload, options);
    }

    const pushConfig = {
        endpoint: subscription.endpoint,
        keys: {
            p256dh: subscription.keys.p256dh,
            auth: subscription.keys.auth
        }
    };

    const payloadString = typeof payload === "string" ? payload : JSON.stringify(payload);

    try {
        await webpush.sendNotification(pushConfig, payloadString, {
            TTL: options.TTL || 86400,
            urgency: options.urgency || "high",
            timeout: 5000 // 5s timeout
        });
        await PushSubscription.updateOne(
            { _id: subscription._id },
            { lastUsedAt: new Date() }
        ).catch(() => {});
        return { success: true };
    } catch (err) {
        const statusCode = err.statusCode;
        // On 404 or 410, push service has removed or invalidated the subscription
        if (statusCode === 404 || statusCode === 410) {
            console.log(`[Push] Subscription expired or gone (${statusCode}). Deleting endpoint:`, subscription.endpoint);
            await PushSubscription.deleteOne({ _id: subscription._id }).catch(() => {});
        } else {
            console.warn(`[Push] Failed to send push to ${subscription.endpoint}:`, err.message);
        }
        return { success: false, error: err };
    }
};

/**
 * High-level helper: Send push notifications for a new message
 */
export const sendPushForMessage = async ({
    message,
    sender,
    chatType = "direct",
    chatId = null,
    crew = null,
    recipientIds = []
}) => {
    // Fire and forget via queue
    pushQueue.push(async () => {
        try {
            initVapid();

            const senderIdStr = (sender._id || sender).toString();
            const senderUser = await User.findById(senderIdStr);
            if (!senderUser) return;

            // Determine actual recipients
            let targetRecipientIds = [];
            if (chatType === "direct") {
                const recId = message.receiverId ? message.receiverId.toString() : null;
                if (recId && recId !== senderIdStr) {
                    targetRecipientIds = [recId];
                }
            } else if (chatType === "crew" && crew) {
                const allMemberIds = [
                    crew.captain?.toString(),
                    ...(crew.members || []).map((m) => m.user?.toString())
                ].filter(Boolean);

                targetRecipientIds = allMemberIds.filter((id) => id !== senderIdStr);
            } else if (Array.isArray(recipientIds) && recipientIds.length > 0) {
                targetRecipientIds = recipientIds.filter((id) => id.toString() !== senderIdStr);
            }

            if (targetRecipientIds.length === 0) return;

            // Process each candidate recipient
            for (const recipientId of targetRecipientIds) {
                // 1. Check if recipient is active in an open, visible tab
                // ONLY send if user is offline OR all their tabs are hidden
                const isOnline = isUserOnline(recipientId);
                const isTabVisible = isUserTabVisible(recipientId);

                if (isOnline && isTabVisible) {
                    // Recipient is actively viewing the tab -> Skip push notification
                    continue;
                }

                // 2. Block check: blocked in either direction receives nothing
                if (await isBlockedEitherWay(senderIdStr, recipientId)) {
                    continue;
                }

                // 3. Silent blocked delivery check
                if (message.isBlockedDelivery) {
                    continue;
                }

                // 4. Mute check: check if recipient muted this chat (ChatSettings mutedUntil / isMuted)
                const targetChatObjId = chatId ? chatId.toString() : (chatType === "direct" ? senderIdStr : crew?._id?.toString());
                const chatSetting = await ChatSettings.findOne({
                    userId: recipientId,
                    chatId: targetChatObjId
                });
                if (isMuted(chatSetting)) {
                    // Chat is currently muted by recipient (8h, 1w, forever, etc.)
                    continue;
                }

                // 5. Fetch recipient user doc for privacy and settings
                const recipientUser = await User.findById(recipientId);
                if (!recipientUser) continue;

                // 6. Check if chat is locked for recipient
                const isLocked = await isChatLockedForUser(recipientId, chatId || (chatType === "direct" ? senderIdStr : crew?._id));

                // 7. Format notification title and body
                let title = senderUser.fullName || "Pirate";
                if (chatType === "crew" && crew) {
                    title = `${senderUser.fullName} in ${crew.name}`;
                }

                const showPreview = recipientUser.privacy?.pushEnabledPreview !== false;
                let body = "New message";

                if (isLocked) {
                    // Locked chats send a generic "New message" with no sender name, text, or avatar
                    title = "StrawChat";
                    body = "New message";
                } else if (!showPreview) {
                    body = "New message";
                } else {
                    // Format message snippet based on messageType
                    const msgType = message.messageType || (message.image ? "image" : "text");
                    if (msgType === "image") {
                        body = message.text ? `📷 ${message.text.slice(0, 80)}` : "📷 Photo";
                    } else if (msgType === "video") {
                        body = message.text ? `🎥 ${message.text.slice(0, 80)}` : "🎥 Video";
                    } else if (msgType === "audio") {
                        body = "🎤 Voice message";
                    } else if (msgType === "raw") {
                        body = `📄 ${message.fileName || "File"}`;
                    } else if (message.statusReply && message.statusReply.statusId) {
                        body = `Replied to status: ${message.text || ""}`.slice(0, 100);
                    } else {
                        body = (message.text || "New message").slice(0, 100);
                    }
                }

                // 8. Format Avatar Icon (respecting sender's profilePic privacy)
                let icon = "/icon-192.png";
                if (!isLocked) {
                    const sanitizedSender = sanitizeUserForViewer(senderUser, recipientUser);
                    if (sanitizedSender.profilePic) {
                        icon = sanitizedSender.profilePic;
                    }
                }

                // 9. Calculate TTL (respecting disappearing messages)
                let pushTTL = 86400; // 1 day default
                if (message.expiresAt) {
                    const remainingSecs = Math.floor((new Date(message.expiresAt).getTime() - Date.now()) / 1000);
                    if (remainingSecs > 0) {
                        pushTTL = Math.min(remainingSecs, 86400);
                    }
                }

                // 10. Minimal payload under 3KB
                // For locked chats: payload contains NO chatId and NO messageId, url opens app root "/"
                const notificationPayload = {
                    title,
                    body,
                    icon,
                    badge: "/icon-192.png",
                    tag: isLocked ? "locked-chat" : (chatId || (chatType === "direct" ? senderIdStr : crew?._id?.toString())).toString(),
                    data: isLocked
                        ? {
                            isLocked: true,
                            url: "/"
                        }
                        : {
                            chatType,
                            chatId: (chatId || (chatType === "direct" ? senderIdStr : crew?._id?.toString())).toString(),
                            messageId: message._id ? message._id.toString() : null,
                            url: `/?chat=${chatId || (chatType === "direct" ? senderIdStr : crew?._id)}&msg=${message._id || ""}`
                        }
                };

                // 11. Send to all registered devices of this recipient
                const subscriptions = await PushSubscription.find({ userId: recipientId });
                for (const sub of subscriptions) {
                    await sendNotificationToSubscription(sub, notificationPayload, {
                        TTL: pushTTL,
                        urgency: "high"
                    });
                }
            }
        } catch (err) {
            console.error("[sendPushForMessage error]", err.message);
        }
    });
};
