import mongoose from "mongoose";
import PushSubscription from "../models/PushSubscription.js";
import {
    validatePushEndpoint,
    validatePushKeys,
    sendNotificationToSubscription,
    initVapid
} from "../lib/pushService.js";

const MAX_DEVICES_PER_USER = 5;

/**
 * POST /api/push/subscribe
 * Subscribes a device to Web Push notifications.
 * Enforces SSRF allowlist, base64url keys check, device re-assignment to current user, and 5 devices max.
 */
export const subscribePush = async (req, res) => {
    try {
        const userId = req.user._id;
        const { endpoint, keys, userAgent } = req.body;

        if (!endpoint || typeof endpoint !== "string") {
            return res.status(400).json({ success: false, message: "A valid push endpoint URL is required" });
        }

        // 1. SSRF Protection: HTTPS, allowlist hostname, reject localhost and IP addresses
        if (!validatePushEndpoint(endpoint)) {
            return res.status(400).json({
                success: false,
                message: "Endpoint URL rejected by security policy (must be an allowlisted push service HTTPS URL)"
            });
        }

        // 2. Validate Keys
        if (!validatePushKeys(keys)) {
            return res.status(400).json({
                success: false,
                message: "Invalid subscription keys (p256dh and auth must be valid base64url strings of proper length)"
            });
        }

        const cleanUserAgent = typeof userAgent === "string"
            ? userAgent.slice(0, 255)
            : (req.headers["user-agent"] || "").slice(0, 255);

        // 3. Upsert by endpoint and reassign to CURRENT user
        // This ensures if user A logs out and user B logs in on the same browser, the endpoint belongs to B
        const subscription = await PushSubscription.findOneAndUpdate(
            { endpoint },
            {
                userId,
                endpoint,
                keys: {
                    p256dh: keys.p256dh.trim(),
                    auth: keys.auth.trim()
                },
                userAgent: cleanUserAgent,
                lastUsedAt: new Date()
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        // 4. Enforce Max 5 devices per user (remove oldest)
        const userSubs = await PushSubscription.find({ userId }).sort({ createdAt: 1 });
        if (userSubs.length > MAX_DEVICES_PER_USER) {
            const excessCount = userSubs.length - MAX_DEVICES_PER_USER;
            const oldestSubs = userSubs.slice(0, excessCount);
            const idsToDelete = oldestSubs.map((s) => s._id);
            await PushSubscription.deleteMany({ _id: { $in: idsToDelete } });
        }

        return res.json({
            success: true,
            message: "Push notification subscription saved successfully",
            subscriptionId: subscription._id
        });
    } catch (error) {
        console.error("subscribePush error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * DELETE /api/push/unsubscribe
 * Unsubscribes a device (own subscriptions only).
 */
export const unsubscribePush = async (req, res) => {
    try {
        const userId = req.user._id;
        const endpoint = req.body.endpoint || req.query.endpoint;

        if (!endpoint || typeof endpoint !== "string") {
            return res.status(400).json({ success: false, message: "Endpoint is required to unsubscribe" });
        }

        // Find and delete matching own subscription
        const result = await PushSubscription.findOneAndDelete({
            endpoint,
            userId
        });

        if (!result) {
            // Cannot unsubscribe someone else's subscription or non-existent
            return res.status(404).json({
                success: false,
                message: "Subscription not found for this user account"
            });
        }

        return res.json({
            success: true,
            message: "Push notifications disabled for this device"
        });
    } catch (error) {
        console.error("unsubscribePush error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * POST /api/push/status
 * Returns push status for this user and endpoint (404 if not found).
 */
export const getPushStatus = async (req, res) => {
    try {
        const userId = req.user._id;
        const endpoint = req.body?.endpoint || req.query?.endpoint;

        if (!endpoint || typeof endpoint !== "string") {
            return res.status(400).json({
                success: false,
                message: "Endpoint is required in request body"
            });
        }

        // Look up subscription by endpoint AND authenticated userId (404 otherwise)
        const sub = await PushSubscription.findOne({ endpoint, userId });
        if (!sub) {
            return res.status(404).json({
                success: false,
                isSubscribed: false,
                message: "Subscription not found for this endpoint and authenticated user"
            });
        }

        const totalDevices = await PushSubscription.countDocuments({ userId });

        return res.json({
            success: true,
            isSubscribed: true,
            deviceCount: totalDevices,
            subscriptionId: sub._id
        });
    } catch (error) {
        console.error("getPushStatus error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * POST /api/push/test
 * Sends a test push notification to user's registered device.
 * Looks up subscription by endpoint AND authenticated userId (404 otherwise).
 */
export const sendTestPush = async (req, res) => {
    try {
        const userId = req.user._id;
        const { endpoint } = req.body;

        if (!endpoint || typeof endpoint !== "string") {
            return res.status(400).json({
                success: false,
                message: "Endpoint is required to send a test notification"
            });
        }

        initVapid();

        // Look up subscription by endpoint AND authenticated userId (404 otherwise)
        const sub = await PushSubscription.findOne({ endpoint, userId });
        if (!sub) {
            return res.status(404).json({
                success: false,
                message: "Push subscription not found for this endpoint and authenticated user"
            });
        }

        const testPayload = {
            title: "StrawChat 🏴‍☠️",
            body: "Ahoy! Push notifications are shipshape and ready for the Grand Line!",
            icon: "/icon-192.png",
            badge: "/icon-192.png",
            tag: "strawchat-test",
            data: {
                url: "/",
                test: true
            }
        };

        await sendNotificationToSubscription(sub, testPayload, {
            TTL: 3600,
            urgency: "high"
        });

        return res.json({
            success: true,
            message: "Test notification sent successfully",
            devicesSent: 1
        });
    } catch (error) {
        console.error("sendTestPush error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
