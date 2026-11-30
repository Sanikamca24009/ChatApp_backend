import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import ChatSettings from '../models/ChatSettings.js';
import Message from '../models/Message.js';
import Crew from '../models/Crew.js';
import ConversationSettings from '../models/ConversationSettings.js';
import StarredMessage from '../models/StarredMessage.js';
import { isMuted } from './muteHelper.js';

export { isMuted };

/**
 * Builds a single, unified MongoDB query filter that encodes every message visibility rule.
 * 
 * Rules enforced:
 * 1. deletedFor: Viewer has not soft-deleted the message for themselves ({ deletedFor: { $ne: userId } })
 * 2. isDeletedForAll: Completely excluded if options.excludeDeletedForAll !== false ({ isDeletedForAll: { $ne: true } })
 * 3. isSystem: Excluded if options.excludeSystem === true ({ isSystem: { $ne: true }, senderRole: { $ne: 'System' } })
 * 4. isBlockedDelivery: Blocker never sees silent blocked deliveries ({ $nor: [{ receiverId: userId, isBlockedDelivery: true }] })
 * 5. clearedAt / joinedAt: Messages strictly after clearedAt ($gt) and on/after crew joinedAt ($gte)
 * 6. expiresAt: If set, must be in the future (prepared for disappearing messages)
 * 7. Conversation scoping: Strictly scopes to direct chat or crew channel if context provided
 * 
 * @param {string|mongoose.Types.ObjectId} userId - Current authenticated user ID
 * @param {object} [chatContext={}] - Information about the conversation
 *        - chatId: ObjectId | string
 *        - chatType: 'direct' | 'crew'
 *        - otherUserId: ObjectId | string (for 1-to-1)
 *        - crewId: ObjectId | string (for crews)
 *        - joinedAt: Date (for crew membership boundary)
 *        - clearedAt: Date (from ChatSettings)
 * @param {object} [options={}] - Customization options
 *        - excludeDeletedForAll: boolean (default true; set false if tombstone is needed, e.g. in getMessages)
 *        - excludeSystem: boolean (default false; set true for search and message info)
 * @returns {object} MongoDB query filter object
 */
export const buildVisibleMessageFilter = (userId, chatContext = {}, options = {}) => {
    if (!userId) {
        throw new Error("buildVisibleMessageFilter requires a valid userId");
    }

    const uId = new mongoose.Types.ObjectId(userId.toString());
    const conditions = [];

    // 1. Viewer has not deleted message for themselves
    conditions.push({ deletedFor: { $ne: uId } });

    // 2. Globally deleted messages (filtered out by default in search, media, unread counts)
    if (options.excludeDeletedForAll !== false) {
        conditions.push({ isDeletedForAll: { $ne: true } });
    }

    // 3. System messages (e.g. search excludes system messages)
    if (options.excludeSystem) {
        conditions.push({
            isSystem: { $ne: true },
            senderRole: { $ne: 'System' }
        });
    }

    // 4. Blocker never sees silent blocked deliveries even after unblock
    conditions.push({
        $nor: [{ receiverId: uId, isBlockedDelivery: true }]
    });

    // 5. Time boundary: clearedAt and crew joinedAt
    const clearedAt = chatContext.clearedAt ? new Date(chatContext.clearedAt) : null;
    const joinedAt = chatContext.joinedAt ? new Date(chatContext.joinedAt) : null;

    if (clearedAt && joinedAt) {
        if (clearedAt.getTime() >= joinedAt.getTime()) {
            conditions.push({ createdAt: { $gt: clearedAt } });
        } else {
            conditions.push({ createdAt: { $gte: joinedAt } });
        }
    } else if (clearedAt) {
        conditions.push({ createdAt: { $gt: clearedAt } });
    } else if (joinedAt) {
        conditions.push({ createdAt: { $gte: joinedAt } });
    }

    // 6. expiresAt: If an expiration date is configured, only future messages are visible
    conditions.push({
        $or: [
            { expiresAt: { $exists: false } },
            { expiresAt: null },
            { expiresAt: { $gt: new Date() } }
        ]
    });

    // 7. Conversation scoping if provided in context
    const isCrew = chatContext.chatType === 'crew' || Boolean(chatContext.crewId);
    if (isCrew) {
        const crewId = chatContext.crewId || chatContext.chatId;
        if (crewId) {
            conditions.push({ crewId: new mongoose.Types.ObjectId(crewId.toString()) });
        }
    } else {
        const otherId = chatContext.otherUserId || (chatContext.chatType === 'direct' ? chatContext.chatId : null);
        if (otherId) {
            const oId = new mongoose.Types.ObjectId(otherId.toString());
            conditions.push({
                $or: [
                    { senderId: uId, receiverId: oId },
                    { senderId: oId, receiverId: uId }
                ]
            });
        }
    }

    if (conditions.length === 1) {
        return conditions[0];
    }
    return { $and: conditions };
};

/**
 * Creates a signed JWT unlock token for a specific chat.
 * Tokens are NEVER stored in the database.
 */
export const createUnlockToken = (userId, chatId, expiresIn = '1h') => {
    const secret = process.env.JWT_SECRET || 'grand_line_secret_key';
    return jwt.sign(
        {
            userId: userId.toString(),
            chatId: chatId.toString(),
            purpose: 'chat_unlock'
        },
        secret,
        { expiresIn }
    );
};

/**
 * Verifies a signed unlock token against the current user and chat.
 * Returns true if valid, false otherwise.
 */
export const verifyUnlockToken = (token, userId, chatId) => {
    if (!token || typeof token !== 'string') return false;
    const secret = process.env.JWT_SECRET || 'grand_line_secret_key';
    try {
        const decoded = jwt.verify(token, secret);
        return (
            decoded &&
            decoded.userId?.toString() === userId.toString() &&
            decoded.chatId?.toString() === chatId.toString() &&
            (decoded.purpose === 'chat_unlock' || !decoded.purpose)
        );
    } catch {
        return false;
    }
};

/**
 * Retrieves the ChatSettings document for a given user and chat.
 */
export const getChatSettings = async (userId, chatId) => {
    if (!userId || !chatId) return null;
    return await ChatSettings.findOne({
        userId: new mongoose.Types.ObjectId(userId.toString()),
        chatId: new mongoose.Types.ObjectId(chatId.toString())
    });
};

/**
 * Retrieves a Map of chatId -> ChatSettings for the given user in one fast batch query.
 */
export const getUserChatSettingsMap = async (userId) => {
    if (!userId) return new Map();
    const settingsList = await ChatSettings.find({
        userId: new mongoose.Types.ObjectId(userId.toString())
    });
    const map = new Map();
    for (const setting of settingsList) {
        map.set(setting.chatId.toString(), setting);
    }
    return map;
};

/**
 * Determines whether a chat is locked for a user.
 * If the chat is locked in ChatSettings, the request must supply a valid signed unlock token.
 * 
 * @param {string|ObjectId} userId
 * @param {string|ObjectId} chatId
 * @param {string} [unlockToken]
 * @param {object} [cachedSettings] Optional preloaded ChatSettings
 * @returns {Promise<boolean>|boolean} true if locked (access forbidden), false if unlocked
 */
export const isChatLockedForUser = async (userId, chatId, unlockToken, cachedSettings = null) => {
    const settings = cachedSettings !== null
        ? cachedSettings
        : await getChatSettings(userId, chatId);

    if (!settings || !settings.isLocked) {
        return false;
    }

    // Chat is locked: verify signed unlock token
    if (unlockToken && verifyUnlockToken(unlockToken, userId, chatId)) {
        return false; // Valid signed token supplied
    }

    return true; // Locked and no valid token
};

/**
 * Determines whether a chat has been hidden by the user.
 */
export const isChatHiddenForUser = async (userId, chatId, cachedSettings = null) => {
    const settings = cachedSettings !== null
        ? cachedSettings
        : await getChatSettings(userId, chatId);

    return Boolean(settings && settings.isHidden);
};

/**
 * Returns clearedAt timestamp if user cleared this conversation, or null.
 */
export const getChatClearedAt = async (userId, chatId, cachedSettings = null) => {
    const settings = cachedSettings !== null
        ? cachedSettings
        : await getChatSettings(userId, chatId);

    return settings?.clearedAt || null;
};

/**
 * Escapes all regular expression special characters in a string
 * so that it can be safely used with new RegExp() as a literal substring match.
 */
export const escapeRegex = (str) => {
    if (typeof str !== 'string') return '';
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

/**
 * Extracts a snippet of roughly targetLen characters centered around the match.
 * Adds ellipses when trimmed at start or end.
 */
export const extractSnippet = (fullText, query, targetLen = 80) => {
    if (!fullText) return '';
    const lower = fullText.toLowerCase();
    const qLower = (query || '').toLowerCase();
    const matchIdx = qLower ? lower.indexOf(qLower) : 0;
    
    if (matchIdx === -1) {
        return fullText.length > targetLen ? fullText.slice(0, targetLen) + '...' : fullText;
    }

    const qLen = (query || '').length;
    const remaining = Math.max(0, targetLen - qLen);
    const half = Math.floor(remaining / 2);
    
    let start = Math.max(0, matchIdx - half);
    let end = Math.min(fullText.length, start + targetLen);
    
    // Adjust start if end hit the boundary
    if (end - start < targetLen) {
        start = Math.max(0, end - targetLen);
    }

    let snippet = fullText.slice(start, end);
    if (start > 0) snippet = '...' + snippet;
    if (end < fullText.length) snippet = snippet + '...';
    return snippet;
};

/**
 * Computes a deterministic canonical pairKey for two user IDs in a direct conversation.
 */
export const getDirectPairKey = (id1, id2) => {
    if (!id1 || !id2) return null;
    return [id1.toString(), id2.toString()].sort().join('_');
};

/**
 * Retrieves the disappearing message setting (in seconds) for a given conversation.
 */
export const getDisappearingSetting = async (chatType, chatId, otherUserId = null) => {
    if (!chatId) return 0;
    try {
        if (chatType === 'crew' || (!otherUserId && mongoose.Types.ObjectId.isValid(chatId))) {
            const crewSetting = await ConversationSettings.findOne({ crewId: chatId });
            if (crewSetting) return crewSetting.disappearingSeconds || 0;
        }
        if (otherUserId) {
            const pairKey = getDirectPairKey(chatId, otherUserId);
            const setting = await ConversationSettings.findOne({ pairKey });
            if (setting) return setting.disappearingSeconds || 0;
        }
    } catch (err) {
        console.error("getDisappearingSetting error:", err.message);
    }
    return 0;
};

/**
 * Single source of truth to check if a specific message is visible and accessible
 * to a viewer, routed completely through buildVisibleMessageFilter.
 * 
 * Verifies:
 * - Message existence
 * - Locked chat status (requires valid unlock token)
 * - Crew membership & joinedAt boundary
 * - Direct chat participant check
 * - clearedAt boundary
 * - deletedFor viewer check
 * - isDeletedForAll check (or tombstone if options.excludeDeletedForAll === false)
 * - isBlockedDelivery check (blocker never sees silent blocked deliveries)
 * - expiresAt check (expired messages return null immediately)
 * 
 * @param {string|mongoose.Types.ObjectId} messageId
 * @param {string|mongoose.Types.ObjectId} userId
 * @param {string} [unlockToken=null]
 * @param {object} [options={}]
 * @returns {Promise<Message|null>} Verified message document or null if not visible / unauthorized
 */
export const findVisibleMessage = async (messageId, userId, unlockToken = null, options = {}) => {
    if (!messageId || !mongoose.Types.ObjectId.isValid(messageId) || !userId) {
        return null;
    }

    const msg = await Message.findById(messageId);
    if (!msg) return null;

    const uId = userId._id ? userId._id.toString() : userId.toString();
    let chatContext = {};
    let chatId = null;

    if (msg.crewId) {
        chatId = msg.crewId;
        // Enforce chat lock check
        if (await isChatLockedForUser(uId, chatId, unlockToken)) {
            return null;
        }

        const crew = await Crew.findById(msg.crewId);
        if (!crew) return null;

        const isCaptain = crew.captain?.toString() === uId;
        const memberEntry = (crew.members || []).find(m => {
            const memId = m.user?._id ? m.user._id.toString() : (m.user ? m.user.toString() : (m._id ? m._id.toString() : null));
            return memId === uId;
        });

        if (!isCaptain && !memberEntry) {
            return null;
        }

        const joinedAt = memberEntry?.joinedAt || crew.createdAt || new Date(0);
        const clearedAt = await getChatClearedAt(uId, chatId);

        chatContext = {
            crewId: msg.crewId,
            chatType: 'crew',
            joinedAt,
            clearedAt
        };
    } else {
        const senderIdStr = msg.senderId?._id ? msg.senderId._id.toString() : msg.senderId?.toString();
        const receiverIdStr = msg.receiverId?._id ? msg.receiverId._id.toString() : msg.receiverId?.toString();
        const otherUserId = senderIdStr === uId ? receiverIdStr : senderIdStr;
        chatId = otherUserId;

        if (senderIdStr !== uId && receiverIdStr !== uId) {
            return null;
        }

        // Enforce chat lock check
        if (await isChatLockedForUser(uId, chatId, unlockToken)) {
            return null;
        }

        const clearedAt = await getChatClearedAt(uId, chatId);
        chatContext = {
            otherUserId,
            chatType: 'direct',
            clearedAt
        };
    }

    // Evaluate message against buildVisibleMessageFilter
    const visibleFilter = buildVisibleMessageFilter(uId, chatContext, options);
    const verified = await Message.findOne({ _id: messageId, $and: [visibleFilter] });
    return verified;
};

/**
 * Attaches isStarred boolean to an array of formatted message objects for the specified viewer.
 *
 * @param {string|mongoose.Types.ObjectId} userId
 * @param {Array<object>} formattedMessages
 * @returns {Promise<Array<object>>}
 */
export const attachIsStarredToMessages = async (userId, formattedMessages) => {
    if (!userId || !Array.isArray(formattedMessages) || formattedMessages.length === 0) {
        return formattedMessages;
    }
    try {
        const uId = new mongoose.Types.ObjectId(userId.toString());
        const messageIds = formattedMessages
            .map(m => m._id)
            .filter(id => id && mongoose.Types.ObjectId.isValid(id))
            .map(id => new mongoose.Types.ObjectId(id.toString()));

        if (messageIds.length === 0) return formattedMessages;

        const starredRecords = await StarredMessage.find({
            userId: uId,
            messageId: { $in: messageIds }
        }).select('messageId');

        const starredSet = new Set(starredRecords.map(s => s.messageId.toString()));
        for (const msg of formattedMessages) {
            msg.isStarred = Boolean(msg._id && starredSet.has(msg._id.toString()));
        }
    } catch (err) {
        console.error("attachIsStarredToMessages error:", err.message);
    }
    return formattedMessages;
};

