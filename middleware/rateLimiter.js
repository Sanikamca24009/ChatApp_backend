import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import config, { isProduction } from "../config.js";
import { createPersistentRateLimitStore } from "../lib/rateLimitStore.js";

/**
 * Extracts normalized client IP string.
 */
export const getClientIp = (req) => {
    return req.ip || req.socket?.remoteAddress || "127.0.0.1";
};

/**
 * Universal key generator that prefers authenticated user ID (from req.user or decoded JWT token header),
 * falling back to IP string. This ensures users on the same IP (e.g. office NAT, localhost) don't starve each other.
 */
export const getUserOrIpKey = (req) => {
    if (req.user && (req.user._id || req.user.id)) {
        return `user_${(req.user._id || req.user.id).toString()}`;
    }
    const token = req.headers?.token || (req.headers?.authorization?.startsWith("Bearer ") ? req.headers.authorization.split(" ")[1] : null);
    if (token) {
        try {
            const decoded = jwt.decode(token);
            if (decoded?.userId) {
                return `user_${decoded.userId}`;
            }
        } catch (_) {}
    }
    return `ip_${getClientIp(req)}`;
};

// General API rate limiter: 300 requests/min in production (1000 in dev for HMR/testing)
export const generalApiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: isProduction() ? 300 : 1000,
    store: createPersistentRateLimitStore("rl:api:"),
    keyGenerator: getUserOrIpKey,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Too many requests across the Grand Line. Please slow down."
    }
});

// Rate limiter per IP for auth: 10 attempts per 15 minutes
export const ipAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    store: createPersistentRateLimitStore("rl:auth_ip:"),
    keyGenerator: (req) => `ip_${getClientIp(req)}`,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Too many attempts from this IP. Please try again after 15 minutes."
    }
});

// Rate limiter per Email: 10 attempts per 15 minutes per target email
export const emailAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    store: createPersistentRateLimitStore("rl:auth_email:"),
    keyGenerator: (req) => {
        const email = req.body?.email;
        if (typeof email === "string" && email.trim()) {
            return `auth_email_${email.trim().toLowerCase()}`;
        }
        return `ip_${getClientIp(req)}`;
    },
    validate: { keyGeneratorIpFallback: false },
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Too many attempts for this account. Please try again after 15 minutes."
    }
});

// Rate limiter for reports: 15 reports per 1 hour per user/IP
export const reportLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 15,
    store: createPersistentRateLimitStore("rl:report:"),
    keyGenerator: getUserOrIpKey,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Report rate limit reached. Please try again after an hour."
    }
});

/**
 * Socket event rate limiter: tracks events per socket instance
 * @param {import('socket.io').Socket} socket
 * @param {string} category - e.g. "typing", "call", "crew"
 * @param {number} maxEvents - max permitted in window
 * @param {number} windowMs - time window in ms
 * @returns {boolean} true if allowed, false if exceeded
 */
export const checkSocketRateLimit = (socket, category, maxEvents, windowMs) => {
    if (!socket.rateLimits) {
        socket.rateLimits = new Map();
    }
    const now = Date.now();
    let record = socket.rateLimits.get(category);
    if (!record || now > record.resetTime) {
        socket.rateLimits.set(category, { count: 1, resetTime: now + windowMs });
        return true;
    }
    if (record.count >= maxEvents) {
        return false;
    }
    record.count++;
    return true;
};
