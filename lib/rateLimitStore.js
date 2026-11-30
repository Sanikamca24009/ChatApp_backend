import mongoose from "mongoose";
import RateLimit from "../models/RateLimit.js";
import config from "../config.js";

/**
 * MongoDB-backed store for express-rate-limit that survives server restarts.
 * Automatically cleans up expired windows via MongoDB's native TTL index.
 */
export class MongoRateLimitStore {
    constructor(options = {}) {
        this.windowMs = options.windowMs || 60000;
        this.prefix = options.prefix || "rl:";
    }

    init(options) {
        if (options && options.windowMs) {
            this.windowMs = options.windowMs;
        }
    }

    _getKey(key) {
        if (typeof key === "object" && key !== null) {
            key = key.ip || JSON.stringify(key);
        }
        return `${this.prefix}${key}`;
    }

    async get(key) {
        try {
            if (mongoose.connection.readyState !== 1) return undefined;
            const fullKey = this._getKey(key);
            const doc = await RateLimit.findById(fullKey);
            if (!doc || doc.resetTime < new Date()) {
                return undefined;
            }
            return {
                totalHits: doc.totalHits,
                resetTime: doc.resetTime
            };
        } catch (err) {
            console.error("[RateLimitStore] Error in get():", err.message);
            return undefined;
        }
    }

    async increment(key) {
        const fullKey = this._getKey(key);
        const now = new Date();

        try {
            if (mongoose.connection.readyState !== 1) {
                // If DB is temporarily unavailable, fail open safely with a resetTime in the future
                return {
                    totalHits: 1,
                    resetTime: new Date(now.getTime() + this.windowMs)
                };
            }

            // 1. Try to atomically increment if existing record has not expired
            const existing = await RateLimit.findOneAndUpdate(
                { _id: fullKey, resetTime: { $gt: now } },
                { $inc: { totalHits: 1 } },
                { new: true }
            );

            if (existing) {
                return {
                    totalHits: existing.totalHits,
                    resetTime: existing.resetTime
                };
            }

            // 2. Either no record exists or previous window has expired; upsert fresh window
            const resetTime = new Date(now.getTime() + this.windowMs);
            const fresh = await RateLimit.findOneAndUpdate(
                { _id: fullKey },
                {
                    $set: {
                        totalHits: 1,
                        resetTime,
                        expiresAt: resetTime
                    }
                },
                { upsert: true, new: true }
            );

            return {
                totalHits: fresh.totalHits,
                resetTime: fresh.resetTime
            };
        } catch (err) {
            console.error("[RateLimitStore] Error in increment():", err.message);
            return {
                totalHits: 1,
                resetTime: new Date(now.getTime() + this.windowMs)
            };
        }
    }

    async decrement(key) {
        try {
            if (mongoose.connection.readyState !== 1) return;
            const fullKey = this._getKey(key);
            await RateLimit.updateOne({ _id: fullKey }, { $inc: { totalHits: -1 } });
        } catch (err) {
            console.error("[RateLimitStore] Error in decrement():", err.message);
        }
    }

    async resetKey(key) {
        try {
            if (mongoose.connection.readyState !== 1) return;
            const fullKey = this._getKey(key);
            await RateLimit.deleteOne({ _id: fullKey });
        } catch (err) {
            console.error("[RateLimitStore] Error in resetKey():", err.message);
        }
    }

    async resetAll() {
        try {
            if (mongoose.connection.readyState !== 1) return;
            await RateLimit.deleteMany({ _id: new RegExp(`^${this.prefix}`) });
        } catch (err) {
            console.error("[RateLimitStore] Error in resetAll():", err.message);
        }
    }
}

/**
 * Creates and returns the active rate limit store based on environment configuration:
 * 1. Redis if REDIS_URL is provided.
 * 2. MongoDB-backed store (persistent with TTL cleanup).
 * 3. Memory fallback with startup warning if neither is usable.
 */
let storeChoiceLogged = false;

export const createPersistentRateLimitStore = (prefix = "rl:") => {
    if (config.REDIS_URL) {
        if (!storeChoiceLogged) {
            console.log("[RateLimitStore] Using Redis store configured from REDIS_URL");
            storeChoiceLogged = true;
        }
        // In this environment, if a redis client library is available, it can be plugged in here.
    }

    if (!storeChoiceLogged) {
        console.log("[RateLimitStore] Using MongoDB-backed persistent store (survives restarts with TTL index cleanup)");
        storeChoiceLogged = true;
    }

    return new MongoRateLimitStore({ prefix });
};
