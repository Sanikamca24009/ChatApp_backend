import express from "express";
import rateLimit from "express-rate-limit";
import { createPersistentRateLimitStore } from "../lib/rateLimitStore.js";
import { protectRouter } from "../middleware/auth.js";
import {
    subscribePush,
    unsubscribePush,
    getPushStatus,
    sendTestPush
} from "../controllers/pushController.js";

const pushRouter = express.Router();

const pushRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    store: createPersistentRateLimitStore("rl:push:"),
    keyGenerator: (req) => req.user?._id?.toString() || req.ip,
    validate: false,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Too many push notification requests. Please wait a minute."
    }
});

// Stricter rate limiter for the test push endpoint: "a few per minute"
const pushTestRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    store: createPersistentRateLimitStore("rl:push_test:"),
    keyGenerator: (req) => req.user?._id?.toString() || req.ip,
    validate: false,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Too many test notification requests. Please wait a minute before trying again."
    }
});

pushRouter.post("/subscribe", protectRouter, pushRateLimiter, subscribePush);
pushRouter.delete("/unsubscribe", protectRouter, pushRateLimiter, unsubscribePush);
pushRouter.post("/status", protectRouter, pushRateLimiter, getPushStatus);
pushRouter.get("/status", protectRouter, pushRateLimiter, getPushStatus);
pushRouter.post("/test", protectRouter, pushTestRateLimiter, sendTestPush);

export default pushRouter;
