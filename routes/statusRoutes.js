import express from 'express';
import rateLimit from 'express-rate-limit';
import { createPersistentRateLimitStore } from '../lib/rateLimitStore.js';
import { protectRouter } from '../middleware/auth.js';
import {
    getStatusFeed,
    getUserStatuses,
    createStatus,
    recordStatusView,
    getStatusViewers,
    deleteStatus,
    replyToStatus
} from '../controllers/statusController.js';

const statusRouter = express.Router();

// Rate limiter for status creation: ~20 posts per 24 hours per user
export const statusPostLimiter = rateLimit({
    windowMs: 24 * 60 * 60 * 1000,
    max: 20,
    store: createPersistentRateLimitStore("rl:status_post:"),
    keyGenerator: (req) => {
        const uId = req.user?._id?.toString();
        if (!uId) {
            throw new Error("statusPostLimiter requires authenticated user");
        }
        return uId;
    },
    validate: false,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Daily status post limit reached (max 20 per day). Please wait before posting again."
    }
});

// Status feed (must precede /:id)
statusRouter.get('/feed', protectRouter, getStatusFeed);

// Visible statuses of a user
statusRouter.get('/user/:userId', protectRouter, getUserStatuses);

// Create status
statusRouter.post('/', protectRouter, statusPostLimiter, createStatus);

// View status
statusRouter.post('/:id/view', protectRouter, recordStatusView);

// Viewers of status (owner only)
statusRouter.get('/:id/viewers', protectRouter, getStatusViewers);

// Delete status (owner only)
statusRouter.delete('/:id', protectRouter, deleteStatus);

// Reply to status
statusRouter.post('/:id/reply', protectRouter, replyToStatus);

export default statusRouter;
