import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createPersistentRateLimitStore } from '../lib/rateLimitStore.js';
import { protectRouter } from '../middleware/auth.js';
import {
    editMessage,
    deleteMessage,
    forwardMessage,
    getMessages,
    getMessagesAround,
    getUserForSidebar,
    markMessageAsSeen,
    reactToMessage,
    sendMessage,
    getMediaSignature,
    getSharedMedia,
    markAudioPlayed,
    getMessageInfo,
    searchInChat,
    searchGlobal,
    starMessage,
    unstarMessage,
    getStarredMessages,
    pinMessage,
    unpinMessage,
    getPinnedMessages,
    getDisappearingSettingController,
    updateDisappearingSettingController,
    getMuteSettingController,
    updateMuteSettingController,
    getAllChatSettingsController,
    updateChatActionController,
    verifyChatPinController,
    markAllMessagesAsRead,
    votePoll
} from '../controllers/messageController.js';

const messageRouter = express.Router();

// Rate limiter for message searches: ~60 searches per minute per authenticated user
export const searchLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: createPersistentRateLimitStore("rl:search:"),
    keyGenerator: (req) => {
        const uId = req.user?._id?.toString();
        if (!uId) {
            throw new Error("searchLimiter requires authenticated user");
        }
        return uId;
    },
    validate: false,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Too many search requests. Please wait a minute before searching again."
    }
});

// Rate limiter for star/unstar operations: ~60 operations per minute per authenticated user
export const starLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: createPersistentRateLimitStore("rl:star:"),
    keyGenerator: (req) => {
        const uId = req.user?._id?.toString();
        if (!uId) {
            throw new Error("starLimiter requires authenticated user");
        }
        return uId;
    },
    validate: false,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Too many star requests. Please wait a minute before trying again."
    }
});

// Rate limiter for upload signatures: ~20 signatures per minute per user
const mediaSignatureLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    store: createPersistentRateLimitStore("rl:media_sig:"),
    keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req),
    validate: { keyGeneratorIpFallback: false },
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: {
        success: false,
        message: "Too many upload requests. Please wait a minute before requesting another upload signature."
    }
});

messageRouter.get("/users", protectRouter, getUserForSidebar);
messageRouter.post("/mark-all-read", protectRouter, markAllMessagesAsRead);
messageRouter.get("/info/:id", protectRouter, getMessageInfo);
messageRouter.post("/media-signature", protectRouter, mediaSignatureLimiter, getMediaSignature);
messageRouter.get("/media/:chatId", protectRouter, getSharedMedia);
messageRouter.post("/forward", protectRouter, forwardMessage);
messageRouter.put("/edit/:id", protectRouter, editMessage);
messageRouter.post("/delete/:id", protectRouter, deleteMessage);
messageRouter.post("/react/:id", protectRouter, reactToMessage);
messageRouter.post("/:id/react", protectRouter, reactToMessage);
messageRouter.post("/:id/play", protectRouter, markAudioPlayed);
messageRouter.post("/:id/vote", protectRouter, votePoll);
messageRouter.get("/around/:messageId", protectRouter, getMessagesAround);
messageRouter.get("/search", protectRouter, searchLimiter, searchGlobal);
messageRouter.get("/search/:chatId", protectRouter, searchLimiter, searchInChat);
messageRouter.get("/:chatId/search", protectRouter, searchLimiter, searchInChat);

// Starred messages endpoints (MUST be defined before /:id)
messageRouter.get("/starred", protectRouter, getStarredMessages);
messageRouter.post("/:id/star", protectRouter, starLimiter, starMessage);
messageRouter.post("/:id/unstar", protectRouter, starLimiter, unstarMessage);
messageRouter.delete("/:id/star", protectRouter, starLimiter, unstarMessage);

// Pinned messages endpoints (MUST be defined before /:id)
messageRouter.get("/pinned/:chatId", protectRouter, getPinnedMessages);
messageRouter.post("/:id/pin", protectRouter, starLimiter, pinMessage);
messageRouter.post("/:id/unpin", protectRouter, starLimiter, unpinMessage);
messageRouter.delete("/:id/pin", protectRouter, starLimiter, unpinMessage);

// Disappearing settings endpoints (MUST be defined before /:id)
messageRouter.get("/settings/disappearing/:chatId", protectRouter, getDisappearingSettingController);
messageRouter.put("/settings/disappearing/:chatId", protectRouter, updateDisappearingSettingController);

// Chat settings endpoints (archive, pin chat, lock, favourite, unread, clear) (MUST be defined before /:id)
messageRouter.get("/settings/chat", protectRouter, getAllChatSettingsController);
messageRouter.put("/settings/chat/:chatId", protectRouter, updateChatActionController);
messageRouter.post("/settings/chat/:chatId/verify-pin", protectRouter, verifyChatPinController);

// Mute settings endpoints (MUST be defined before /:id)
messageRouter.get("/settings/mute/:chatId", protectRouter, getMuteSettingController);
messageRouter.put("/settings/mute/:chatId", protectRouter, updateMuteSettingController);
messageRouter.post("/settings/mute/:chatId", protectRouter, updateMuteSettingController);
messageRouter.get("/mute/:chatId", protectRouter, getMuteSettingController);
messageRouter.put("/mute/:chatId", protectRouter, updateMuteSettingController);
messageRouter.post("/mute/:chatId", protectRouter, updateMuteSettingController);

messageRouter.get("/:id", protectRouter, getMessages);
messageRouter.put("/mark/:id", protectRouter, markMessageAsSeen);
messageRouter.post("/send/:id", protectRouter, sendMessage);

export default messageRouter;