import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { isProduction } from "../config.js";
import Message from "../models/Message.js";
import User from "../models/User.js";
import Crew from "../models/Crew.js";
import StarredMessage from "../models/StarredMessage.js";
import ConversationSettings from "../models/ConversationSettings.js";
import ChatSettings from "../models/ChatSettings.js";
import { isMuted, parseMuteOption, FAR_FUTURE_MUTE_DATE } from "../lib/muteHelper.js";
import cloudinary from "../lib/cloudinary.js";
import {
    verifyCloudinaryMedia,
    verifyCloudinaryMediaBatch,
    ALLOWED_DOC_EXTENSIONS,
    ALLOWED_IMAGE_FORMATS,
    ALLOWED_VIDEO_FORMATS,
    ALLOWED_AUDIO_FORMATS
} from "../lib/mediaValidator.js";
import { io, userSocketMap, emitToUser, isUserOnline } from "../server.js";
import { getMemberRoleAndJoinedAt, validateAndExtractMentions, formatCrewMessage } from "./crewController.js";
import { isBlockedEitherWay, isBlockedBy, getBlockedUserIds, getBlockedByUserIds } from "../lib/blockHelper.js";
import { sanitizeUserForViewer, canUsersShareReceipts } from "../lib/privacyHelper.js";
import { sendPushForMessage } from "../lib/pushService.js";
import {
    escapeRegex,
    extractSnippet,
    buildVisibleMessageFilter,
    isChatLockedForUser,
    getChatClearedAt,
    isChatHiddenForUser,
    getChatSettings,
    getUserChatSettingsMap,
    createUnlockToken,
    verifyUnlockToken,
    getDirectPairKey,
    getDisappearingSetting,
    findVisibleMessage,
    attachIsStarredToMessages
} from "../lib/visibilityHelper.js";

// get users who are mutual followers (both have followed each other)
export const getUserForSidebar = async (req, res)=>{
    try {
        const userId = req.user._id.toString();
        const currentUser = await User.findById(userId);
        if (!currentUser) {
            return res.json({ success: false, message: "User not found" });
        }

        const myFollowing = (currentUser.following || []).map(id => id.toString());
        const myFollowers = (currentUser.followers || []).map(id => id.toString());

        // Find users that are mutual follows (both follow each other)
        const mutualUserIds = myFollowing.filter(id => myFollowers.includes(id));

        // Get users blocked by me and users who blocked me
        const myBlockedIds = await getBlockedUserIds(userId);
        const blockedByOthersIds = await getBlockedByUserIds(userId);

        // Blocking removes the chat from my sidebar (hidden, like delete chat) and unblocking brings it back
        const visibleUserIds = mutualUserIds.filter(id => !myBlockedIds.includes(id));

        const rawMutualUsers = await User.find({ _id: { $in: visibleUserIds } }).select("-password");

        // Format users: apply privacy omission and block masking
        const mutualUsers = rawMutualUsers.map(u => {
            const uId = u._id.toString();
            const isBlockedByThem = blockedByOthersIds.includes(uId);
            const isBlocked = isBlockedByThem || myBlockedIds.includes(uId);

            const sanitized = sanitizeUserForViewer(u, currentUser, isBlocked);
            const entry = {
                _id: u._id,
                fullName: u.fullName,
                isBlockedByThem
            };

            if (sanitized.profilePic !== undefined) entry.profilePic = sanitized.profilePic;
            if (sanitized.bio !== undefined) entry.bio = sanitized.bio;
            if (sanitized.lastSeen !== undefined) entry.lastSeen = sanitized.lastSeen;

            return entry;
        });

        // count number of messages not seen & fetch last message
        const chatSettingsMap = await getUserChatSettingsMap(userId);
        const unseenMessages = {};
        const lastMessages = {};

        const promises = mutualUsers.map(async (user)=>{
            const uIdStr = user._id.toString();
            const userSetting = chatSettingsMap.get(uIdStr);
            const clearedAt = userSetting?.clearedAt || null;

            // 1. Unseen count: unread messages visible to user
            const unreadFilter = buildVisibleMessageFilter(
                userId,
                { otherUserId: user._id, chatType: 'direct', clearedAt },
                { excludeDeletedForAll: true }
            );
            const unseenCount = await Message.countDocuments({
                $and: [
                    { senderId: user._id, receiverId: userId, seen: false },
                    unreadFilter
                ]
            });
            unseenMessages[uIdStr] = unseenCount > 0 ? unseenCount : (userSetting?.markedUnread ? 1 : 0);

            // 2. Base conversation filter to check if any message exists (including deletedForAll tombstones)
            const baseConvFilter = buildVisibleMessageFilter(
                userId,
                { otherUserId: user._id, chatType: 'direct', clearedAt },
                { excludeDeletedForAll: false }
            );
            const anyMsg = await Message.findOne(baseConvFilter).sort({ createdAt: -1 });

            if (anyMsg) {
                // 3. Last visible message (non-deletedForAll)
                const lastVisFilter = buildVisibleMessageFilter(
                    userId,
                    { otherUserId: user._id, chatType: 'direct', clearedAt },
                    { excludeDeletedForAll: true }
                );
                const lastVisibleMsg = await Message.findOne(lastVisFilter).sort({ createdAt: -1 });

                if (lastVisibleMsg) {
                    lastMessages[uIdStr] = {
                        _id: lastVisibleMsg._id.toString(),
                        senderId: lastVisibleMsg.senderId.toString(),
                        receiverId: lastVisibleMsg.receiverId ? lastVisibleMsg.receiverId.toString() : null,
                        text: lastVisibleMsg.text,
                        image: lastVisibleMsg.image,
                        messageType: lastVisibleMsg.messageType || (lastVisibleMsg.image ? 'image' : 'text'),
                        mediaUrl: lastVisibleMsg.mediaUrl,
                        fileName: lastVisibleMsg.fileName,
                        duration: lastVisibleMsg.duration || 0,
                        status: lastVisibleMsg.status || (lastVisibleMsg.seen ? 'seen' : 'sent'),
                        editedAt: lastVisibleMsg.editedAt,
                        createdAt: lastVisibleMsg.createdAt,
                    };
                } else {
                    lastMessages[uIdStr] = {
                        _id: anyMsg._id.toString(),
                        senderId: anyMsg.senderId.toString(),
                        receiverId: anyMsg.receiverId ? anyMsg.receiverId.toString() : null,
                        text: "🚫 Message deleted",
                        image: null,
                        status: anyMsg.status || (anyMsg.seen ? 'seen' : 'sent'),
                        createdAt: anyMsg.createdAt,
                    };
                }
            }
        });

        await Promise.all(promises);
        res.json({ success: true, users: mutualUsers, unseenMessages, lastMessages });

    } catch (error) {
        console.log(error.message)
        res.json({success: false, message: error.message})
    }
}

// Helper to format 1-to-1 message
export const format1to1Message = (msg) => {
    const m = msg.toObject ? msg.toObject() : { ...msg };
    const isDeleted = Boolean(m.isDeletedForAll);
    if (isDeleted) {
        m.text = "This message was lost at sea";
        m.image = null;
        m.mediaUrl = null;
        m.mediaPublicId = null;
        m.fileName = null;
        m.fileSize = null;
        m.mimeType = null;
        m.duration = null;
        m.waveform = [];
        m.messageType = "text";
        m.isPinned = false;
        m.pinnedBy = null;
        m.pinnedAt = null;
    } else {
        m.messageType = m.messageType || (m.image ? "image" : "text");
        m.mediaUrl = m.mediaUrl || m.image || null;
        m.image = m.messageType === "image" ? (m.mediaUrl || m.image) : null;
        m.duration = m.duration || 0;
        m.waveform = m.waveform || [];
        m.playedBy = (m.playedBy || []).map(id => id.toString());
        m.isPinned = Boolean(m.isPinned);
        m.pinnedBy = m.pinnedBy ? (m.pinnedBy._id ? m.pinnedBy._id.toString() : m.pinnedBy.toString()) : null;
        m.pinnedAt = m.pinnedAt || null;
        if (m.pollData && Array.isArray(m.pollData.options)) {
            m.pollData = {
                question: m.pollData.question || "",
                allowMultiple: Boolean(m.pollData.allowMultiple),
                options: m.pollData.options.map(opt => ({
                    text: opt.text,
                    votes: (opt.votes || []).map(v => (v?._id ? v._id.toString() : v.toString()))
                }))
            };
        }
    }
    if (m.replyTo) {
        const isQuoteExpired = Boolean(m.replyTo.expiresAt && new Date(m.replyTo.expiresAt) <= new Date()) || m.replyTo.text === "This message disappeared";
        const isQuoteDeleted = Boolean(m.replyTo.isDeletedForAll || m.replyTo.text === "This message lost at sea" || m.replyTo.text === "This message was lost at sea");
        const quoteUnavailable = isQuoteExpired || isQuoteDeleted;
        m.replyTo = {
            _id: m.replyTo._id ? m.replyTo._id.toString() : m.replyTo.toString(),
            senderId: m.replyTo.senderId ? (m.replyTo.senderId._id ? m.replyTo.senderId._id.toString() : m.replyTo.senderId.toString()) : null,
            senderName: m.replyTo.senderId?.fullName || "Pirate",
            text: isQuoteExpired ? "This message disappeared" : (isQuoteDeleted ? "This message was lost at sea" : m.replyTo.text),
            image: quoteUnavailable ? null : (m.replyTo.image || (m.replyTo.messageType === 'image' ? m.replyTo.mediaUrl : null)),
            messageType: quoteUnavailable ? 'text' : (m.replyTo.messageType || (m.replyTo.image ? 'image' : 'text')),
            mediaUrl: quoteUnavailable ? null : m.replyTo.mediaUrl,
            fileName: quoteUnavailable ? null : m.replyTo.fileName,
            duration: quoteUnavailable ? null : (m.replyTo.duration || 0),
            waveform: quoteUnavailable ? [] : (m.replyTo.waveform || []),
            isDeletedForAll: isQuoteDeleted,
            isExpired: isQuoteExpired,
            createdAt: m.replyTo.createdAt
        };
    }
    if (m.statusReply && m.statusReply.statusId) {
        const isStatusExpired = Boolean(m.statusReply.expiresAt && new Date(m.statusReply.expiresAt) <= new Date());
        m.statusReply = {
            ...m.statusReply,
            isExpired: isStatusExpired,
            displayText: isStatusExpired ? "This status expired" : (m.statusReply.statusSnippet || "Status")
        };
    } else {
        m.statusReply = null;
    }
    if (m.senderId && typeof m.senderId === 'object' && m.senderId.fullName) {
        m.senderName = m.senderId.fullName;
    }
    return m;
};

// Get message for selected users with cursor-based pagination
export const getMessages = async (req, res) => {
    try {
        const { id: selectedUserId } = req.params;
        const myId = req.user._id;
        const { before } = req.query;

        if (!selectedUserId || !mongoose.Types.ObjectId.isValid(selectedUserId)) {
            return res.status(400).json({ success: false, message: "Valid user ID is required" });
        }

        let limit = parseInt(req.query.limit, 10);
        if (isNaN(limit) || limit < 1) {
            limit = 30;
        } else if (limit > 50) {
            limit = 50;
        }

        let beforeCondition = null;
        if (before) {
            if (!mongoose.Types.ObjectId.isValid(before)) {
                return res.status(400).json({ success: false, message: "Valid before message ID is required" });
            }
            const beforeMsg = await Message.findById(before).select("createdAt _id");
            if (!beforeMsg) {
                return res.status(400).json({ success: false, message: "Referenced before message not found" });
            }
            beforeCondition = {
                $or: [
                    { createdAt: { $lt: beforeMsg.createdAt } },
                    { createdAt: beforeMsg.createdAt, _id: { $lt: beforeMsg._id } }
                ]
            };
        }

        const chatSettings = await getChatSettings(myId, selectedUserId);
        const clearedAt = chatSettings?.clearedAt || null;

        const visibleFilter = buildVisibleMessageFilter(
            myId,
            { otherUserId: selectedUserId, chatType: 'direct', clearedAt },
            { excludeDeletedForAll: false } // getMessages returns deletedForAll with tombstone
        );

        const queryConditions = [visibleFilter];

        if (beforeCondition) {
            queryConditions.push(beforeCondition);
        }

        // Fetch limit + 1 in descending order to determine hasMore
        const rawMessages = await Message.find({ $and: queryConditions })
            .populate({
                path: "replyTo",
                select: "_id senderId text image createdAt isDeletedForAll expiresAt",
                populate: { path: "senderId", select: "_id fullName" }
            })
            .populate("reactions.userId", "_id fullName profilePic")
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit + 1);

        const hasMore = rawMessages.length > limit;
        const pagedMessages = hasMore ? rawMessages.slice(0, limit) : rawMessages;
        pagedMessages.reverse(); // Ascending order for display

        const formattedMessages = pagedMessages.map(msg => format1to1Message(msg));

        // Update all incoming unread messages from selectedUserId as seen (only if read receipts allowed by both sides)
        const otherUser = await User.findById(selectedUserId, "privacy");
        const allowSeen = canUsersShareReceipts(req.user, otherUser);

        if (allowSeen) {
            const now = new Date();
            await Message.updateMany(
                { senderId: selectedUserId, receiverId: myId, status: { $ne: "seen" }, deletedFor: { $ne: myId }, isDeletedForAll: { $ne: true }, isBlockedDelivery: { $ne: true } },
                { status: "seen", seen: true, seenAt: now }
            );

            // Real-time emit to sender that their messages have been seen (only if not blocked)
            if (!await isBlockedEitherWay(myId, selectedUserId)) {
                emitToUser(selectedUserId, "messagesSeen", { byUserId: myId.toString() });
            }
        } else {
            // Read receipts disabled on one or both sides:
            // Advance sent messages to delivered so ticks stay at delivered, but NEVER marked seen or seenAt
            const now = new Date();
            await Message.updateMany(
                { senderId: selectedUserId, receiverId: myId, status: "sent", deletedFor: { $ne: myId }, isDeletedForAll: { $ne: true }, isBlockedDelivery: { $ne: true } },
                { status: "delivered", deliveredAt: now }
            );
        }

        await attachIsStarredToMessages(myId, formattedMessages);

        res.json({ success: true, messages: formattedMessages, hasMore, serverTime: Date.now() });
    } catch (error) {
        console.log(error.message);
        res.json({ success: false, message: error.message });
    }
};

// Load a window of messages around a specific message id (15 older + message + 15 newer)
export const getMessagesAround = async (req, res) => {
    try {
        const { messageId } = req.params;
        const myId = req.user._id;

        if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const unlockToken = req.headers['x-chat-lock-token'] || req.headers['x-unlock-token'] || req.query.unlockToken;
        const targetMsg = await findVisibleMessage(messageId, myId, unlockToken, { excludeDeletedForAll: false });
        if (!targetMsg) {
            return res.status(404).json({ success: false, message: "Message not found or unavailable" });
        }
        await targetMsg.populate("senderId", "fullName profilePic");
        await targetMsg.populate({
            path: "replyTo",
            select: "_id senderId text image createdAt isDeletedForAll expiresAt",
            populate: { path: "senderId", select: "_id fullName" }
        });
        await targetMsg.populate("reactions.userId", "_id fullName profilePic");

        let convFilter;
        let isCrew = Boolean(targetMsg.crewId);

        if (isCrew) {
            const crew = await Crew.findById(targetMsg.crewId);
            if (!crew) {
                return res.status(404).json({ success: false, message: "Crew not found" });
            }
            const { isMember, joinedAt } = getMemberRoleAndJoinedAt(crew, myId);
            if (!isMember) {
                return res.status(403).json({ success: false, message: "Access denied: not a member of this crew" });
            }
            const chatSettings = await getChatSettings(myId, targetMsg.crewId);
            const clearedAt = chatSettings?.clearedAt || null;

            if (new Date(targetMsg.createdAt) < new Date(joinedAt) || (clearedAt && new Date(targetMsg.createdAt) <= new Date(clearedAt))) {
                return res.status(404).json({ success: false, message: "Message not found or unavailable" });
            }

            convFilter = buildVisibleMessageFilter(
                myId,
                { crewId: targetMsg.crewId, chatType: 'crew', joinedAt, clearedAt },
                { excludeDeletedForAll: false }
            );
        } else {
            const isSender = targetMsg.senderId?._id ? targetMsg.senderId._id.toString() === myId.toString() : targetMsg.senderId?.toString() === myId.toString();
            const isReceiver = targetMsg.receiverId ? targetMsg.receiverId.toString() === myId.toString() : false;
            if (!isSender && !isReceiver) {
                return res.status(403).json({ success: false, message: "Access denied: not a participant of this conversation" });
            }
            const otherUserId = isSender ? targetMsg.receiverId : (targetMsg.senderId?._id || targetMsg.senderId);
            const chatSettings = await getChatSettings(myId, otherUserId);
            const clearedAt = chatSettings?.clearedAt || null;

            if (clearedAt && new Date(targetMsg.createdAt) <= new Date(clearedAt)) {
                return res.status(404).json({ success: false, message: "Message not found or unavailable" });
            }

            convFilter = buildVisibleMessageFilter(
                myId,
                { otherUserId, chatType: 'direct', clearedAt },
                { excludeDeletedForAll: false }
            );
        }

        // Query 15 older messages
        const older = await Message.find({
            $and: [
                convFilter,
                {
                    $or: [
                        { createdAt: { $lt: targetMsg.createdAt } },
                        { createdAt: targetMsg.createdAt, _id: { $lt: targetMsg._id } }
                    ]
                }
            ]
        })
        .populate("senderId", "fullName profilePic")
        .populate({
            path: "replyTo",
            select: "_id senderId text image createdAt isDeletedForAll expiresAt",
            populate: { path: "senderId", select: "_id fullName" }
        })
        .populate("reactions.userId", "_id fullName profilePic")
        .sort({ createdAt: -1, _id: -1 })
        .limit(16);

        const hasMoreOlder = older.length > 15;
        const olderSlice = (hasMoreOlder ? older.slice(0, 15) : older).reverse();

        // Query 15 newer messages
        const newer = await Message.find({
            $and: [
                convFilter,
                {
                    $or: [
                        { createdAt: { $gt: targetMsg.createdAt } },
                        { createdAt: targetMsg.createdAt, _id: { $gt: targetMsg._id } }
                    ]
                }
            ]
        })
        .populate("senderId", "fullName profilePic")
        .populate({
            path: "replyTo",
            select: "_id senderId text image createdAt isDeletedForAll expiresAt",
            populate: { path: "senderId", select: "_id fullName" }
        })
        .populate("reactions.userId", "_id fullName profilePic")
        .sort({ createdAt: 1, _id: 1 })
        .limit(16);

        const hasMoreNewer = newer.length > 15;
        const newerSlice = hasMoreNewer ? newer.slice(0, 15) : newer;

        const combined = [...olderSlice, targetMsg, ...newerSlice];
        const formattedMessages = combined.map(msg => format1to1Message(msg));
        await attachIsStarredToMessages(myId, formattedMessages);

        res.json({
            success: true,
            messages: formattedMessages,
            targetMessageId: targetMsg._id.toString(),
            hasMoreOlder,
            hasMoreNewer,
            serverTime: Date.now()
        });
    } catch (error) {
        console.error("getMessagesAround error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// api to mark message as seen using message id
export const markMessageAsSeen = async (req, res) =>{
    try {
        const { id } = req.params;
        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }
        const msg = await Message.findById(id);
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        if (msg.isBlockedDelivery) {
            return res.json({ success: true });
        }

        const sender = await User.findById(msg.senderId, "privacy");
        if (!canUsersShareReceipts(req.user, sender)) {
            if (msg.status === "sent") {
                await Message.findByIdAndUpdate(id, { status: "delivered", deliveredAt: new Date() });
            }
            return res.json({ success: true, readReceiptsDisabled: true });
        }

        const now = new Date();
        const updated = await Message.findByIdAndUpdate(id, { status: "seen", seen: true, seenAt: now }, { new: true });
        if (updated) {
            emitToUser(updated.senderId, "messageSeen", {
                messageId: updated._id.toString(),
                status: "seen",
                seenAt: now,
                byUserId: req.user._id.toString()
            });
        }
        res.json({ success: true });

    } catch (error) {
        console.log(error.message)
        res.json({success: false, message: error.message})
    }
}

export const normalizeSpecialPayload = ({ messageType, contactData, pollData, stickerEmoji, stickerUrl }) => {
    if (messageType === 'contact' && contactData) {
        const fullName = typeof contactData.fullName === 'string' ? contactData.fullName.trim().slice(0, 80) : '';
        if (!fullName) {
            const err = new Error('Contact name is required');
            err.statusCode = 400;
            throw err;
        }
        return {
            messageType: 'contact',
            text: `👤 Contact: ${fullName}`,
            contactData: {
                userId: contactData.userId ? String(contactData.userId) : null,
                fullName,
                profilePic: typeof contactData.profilePic === 'string' ? contactData.profilePic : null,
                bio: typeof contactData.bio === 'string' ? contactData.bio.trim().slice(0, 160) : ''
            }
        };
    }

    if (messageType === 'poll' && pollData) {
        const question = typeof pollData.question === 'string' ? pollData.question.trim().slice(0, 200) : '';
        const rawOptions = Array.isArray(pollData.options) ? pollData.options : [];
        const options = rawOptions
            .map(o => (typeof o === 'string' ? o : o?.text || '').trim().slice(0, 80))
            .filter(Boolean);
        if (!question) {
            const err = new Error('Poll question is required');
            err.statusCode = 400;
            throw err;
        }
        if (options.length < 2 || options.length > 6) {
            const err = new Error('Poll must have 2 to 6 options');
            err.statusCode = 400;
            throw err;
        }
        return {
            messageType: 'poll',
            text: `📊 Poll: ${question}`,
            pollData: {
                question,
                allowMultiple: Boolean(pollData.allowMultiple),
                options: options.map(optText => ({ text: optText, votes: [] }))
            }
        };
    }

    if (messageType === 'sticker') {
        const emoji = typeof stickerEmoji === 'string' ? stickerEmoji.trim().slice(0, 16) : null;
        const url = typeof stickerUrl === 'string' ? stickerUrl.trim() : null;
        if (!emoji && !url) {
            const err = new Error('Sticker content is required');
            err.statusCode = 400;
            throw err;
        }
        return {
            messageType: 'sticker',
            text: emoji || '✨ Sticker',
            stickerEmoji: emoji || null,
            stickerUrl: url || null
        };
    }

    return null;
};

// Send message to selected user (supports text, direct Cloudinary media batch up to 10 files, contact, poll, sticker, and legacy image)
export const sendMessage = async (req, res) => {
    try {
        const { image, text, replyTo, media, clientMessageId, messageType, contactData, pollData, stickerEmoji, stickerUrl } = req.body;
        const receiverId = req.params.id;
        const senderId = req.user._id;

        if (!receiverId || !mongoose.Types.ObjectId.isValid(receiverId)) {
            return res.status(400).json({ success: false, message: "Valid receiver ID is required" });
        }

        // Idempotent deduplication: if clientMessageId already processed for this sender, return existing message
        if (clientMessageId && typeof clientMessageId === "string") {
            const existing = await Message.findOne({ senderId, clientMessageId })
                .populate({
                    path: "replyTo",
                    select: "_id senderId text image createdAt isDeletedForAll expiresAt",
                    populate: { path: "senderId", select: "_id fullName" }
                })
                .populate("reactions.userId", "_id fullName profilePic");
            if (existing) {
                return res.json({
                    success: true,
                    newMessage: existing,
                    messages: [existing],
                    deduplicated: true
                });
            }
        }

        // 1. Check if sender blocked receiver
        if (await isBlockedBy(senderId, receiverId)) {
            return res.status(403).json({
                success: false,
                message: "You have blocked this pirate. Unblock to send messages."
            });
        }

        // 2. Check if receiver blocked sender (Silent acceptance requirement)
        // Accept silently: stored with flag, stays at single "sent" tick, never delivered or notified
        const isSilentlyBlocked = await isBlockedBy(receiverId, senderId);

        // Validate replyTo: must exist and be visible to sender
        let validReplyToId = null;
        let populatedReplyTo = null;
        if (replyTo) {
            if (!mongoose.Types.ObjectId.isValid(replyTo)) {
                return res.status(400).json({ success: false, message: "Valid replyTo message ID is required" });
            }
            const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
            const replyMsg = await findVisibleMessage(replyTo, senderId, unlockToken);
            if (!replyMsg || replyMsg.crewId || (replyMsg.senderId.toString() !== senderId.toString() && replyMsg.senderId.toString() !== receiverId.toString())) {
                return res.status(404).json({ success: false, message: "Referenced reply message not found" });
            }

            validReplyToId = replyMsg._id;
            populatedReplyTo = {
                _id: replyMsg._id.toString(),
                senderId: replyMsg.senderId ? (replyMsg.senderId._id ? replyMsg.senderId._id.toString() : replyMsg.senderId.toString()) : null,
                senderName: replyMsg.senderId?.fullName || "Pirate",
                text: replyMsg.text,
                image: replyMsg.image || (replyMsg.messageType === 'image' ? replyMsg.mediaUrl : null),
                messageType: replyMsg.messageType || (replyMsg.image ? 'image' : 'text'),
                mediaUrl: replyMsg.mediaUrl,
                fileName: replyMsg.fileName,
                createdAt: replyMsg.createdAt
            };
        }

        // Fetch disappearing messages setting for direct conversation
        const pairKey = getDirectPairKey(senderId, receiverId);
        const convSetting = await ConversationSettings.findOne({ pairKey });
        const disappearingSecs = convSetting?.disappearingSeconds || 0;
        const expiresAt = disappearingSecs > 0 ? new Date(Date.now() + disappearingSecs * 1000) : null;

        // ── Direct Media Uploads (Single or Batch up to 10 files) ──
        const mediaList = Array.isArray(media) ? media : (media ? [media] : []);

        if (mediaList.length > 0) {
            if (mediaList.length > 10) {
                return res.status(400).json({ success: false, message: "Maximum 10 files can be sent at once" });
            }

            // Batched verification across Cloudinary resources_by_ids
            let verifiedMediaList;
            try {
                verifiedMediaList = await verifyCloudinaryMediaBatch(mediaList, senderId);
            } catch (verifyErr) {
                return res.status(verifyErr.statusCode || 400).json({
                    success: false,
                    message: verifyErr.message
                });
            }

            const isOnline = isSilentlyBlocked ? false : isUserOnline(receiverId);
            const createdMessages = [];
            for (let i = 0; i < verifiedMediaList.length; i++) {
                const item = verifiedMediaList[i];
                // Attach optional caption to the first message only
                const messageText = i === 0 ? (text ? text.trim() : "") : "";
                const messageReplyTo = i === 0 ? validReplyToId : null;
                const messagePopulatedReply = i === 0 ? populatedReplyTo : null;

                const newMsg = await Message.create({
                    senderId,
                    receiverId,
                    clientMessageId: clientMessageId ? (i === 0 ? clientMessageId : `${clientMessageId}_${i}`) : null,
                    text: messageText,
                    messageType: item.messageType,
                    mediaUrl: item.mediaUrl, // Built on server from verified Cloudinary secure_url
                    mediaPublicId: item.mediaPublicId,
                    fileName: item.fileName,
                    fileSize: item.fileSize,
                    mimeType: item.mimeType,
                    duration: item.duration || 0,
                    waveform: item.waveform || [],
                    playedBy: [],
                    image: item.messageType === 'image' ? item.mediaUrl : null,
                    replyTo: messageReplyTo,
                    status: isOnline ? "delivered" : "sent",
                    deliveredAt: isOnline ? new Date() : null,
                    seen: false,
                    isBlockedDelivery: isSilentlyBlocked,
                    mentions: [],
                    isEveryoneMention: false,
                    expiresAt
                });

                const formattedMsg = {
                    ...newMsg.toObject(),
                    duration: item.duration || 0,
                    waveform: item.waveform || [],
                    playedBy: [],
                    replyTo: messagePopulatedReply,
                    statusReply: null,
                    mentions: [],
                    isEveryoneMention: false
                };

                createdMessages.push(formattedMsg);

                if (isOnline && !isSilentlyBlocked) {
                    emitToUser(receiverId, "newMessage", formattedMsg);
                }
            }

            if (createdMessages.length > 0) {
                sendPushForMessage({
                    message: createdMessages[0],
                    sender: req.user,
                    chatType: "direct",
                    chatId: senderId.toString()
                }).catch((err) => console.error("[sendPushForMessage direct media]", err.message));
            }

            return res.json({
                success: true,
                messages: createdMessages,
                newMessage: createdMessages[0]
            });
        }

        // Special interactive message types: contact, poll, sticker
        if (['contact', 'poll', 'sticker'].includes(messageType)) {
            let special;
            try {
                special = normalizeSpecialPayload({ messageType, contactData, pollData, stickerEmoji, stickerUrl });
            } catch (spErr) {
                return res.status(spErr.statusCode || 400).json({ success: false, message: spErr.message });
            }
            if (special) {
                const isOnline = isSilentlyBlocked ? false : isUserOnline(receiverId);
                const now = new Date();
                const newMessage = await Message.create({
                    senderId,
                    receiverId,
                    clientMessageId: clientMessageId || null,
                    text: special.text,
                    messageType: special.messageType,
                    contactData: special.contactData || null,
                    pollData: special.pollData || null,
                    stickerEmoji: special.stickerEmoji || null,
                    stickerUrl: special.stickerUrl || null,
                    replyTo: validReplyToId,
                    status: isOnline ? "delivered" : "sent",
                    deliveredAt: isOnline ? now : null,
                    seen: false,
                    isBlockedDelivery: isSilentlyBlocked,
                    mentions: [],
                    isEveryoneMention: false,
                    expiresAt
                });

                const formattedMsg = format1to1Message({
                    ...newMessage.toObject(),
                    replyTo: populatedReplyTo,
                    statusReply: null
                });

                if (isOnline && !isSilentlyBlocked) {
                    emitToUser(receiverId, "newMessage", formattedMsg);
                }

                sendPushForMessage({
                    message: formattedMsg,
                    sender: req.user,
                    chatType: "direct",
                    chatId: senderId.toString()
                }).catch((err) => console.error("[sendPushForMessage special]", err.message));

                return res.json({
                    success: true,
                    newMessage: formattedMsg,
                    messages: [formattedMsg]
                });
            }
        }

        // Standard text message (legacy base64 image path removed)
        if (!text || !text.trim()) {
            return res.status(400).json({ success: false, message: "Message content cannot be empty" });
        }

        const isOnline = isSilentlyBlocked ? false : isUserOnline(receiverId);
        const now = new Date();

        const newMessage = await Message.create({
            senderId,
            receiverId,
            clientMessageId: clientMessageId || null,
            text: text.trim(),
            messageType: "text",
            replyTo: validReplyToId,
            status: isOnline ? "delivered" : "sent",
            deliveredAt: isOnline ? now : null,
            seen: false,
            isBlockedDelivery: isSilentlyBlocked,
            mentions: [],
            isEveryoneMention: false,
            expiresAt
        });

        const formattedNewMessage = {
            ...newMessage.toObject(),
            replyTo: populatedReplyTo,
            statusReply: null,
            mentions: [],
            isEveryoneMention: false
        };

        if (isOnline && !isSilentlyBlocked) {
            emitToUser(receiverId, "newMessage", formattedNewMessage);
        }

        sendPushForMessage({
            message: formattedNewMessage,
            sender: req.user,
            chatType: "direct",
            chatId: senderId.toString()
        }).catch((err) => console.error("[sendPushForMessage direct text]", err.message));

        return res.json({ success: true, newMessage: formattedNewMessage });

    } catch (error) {
        if (error.code === 11000 || error.message?.includes("E11000") || error.name === "MongoServerError") {
            const cId = req.body?.clientMessageId;
            if (cId && typeof cId === "string") {
                const existing = await Message.findOne({ senderId: req.user?._id, clientMessageId: cId })
                    .populate({
                        path: "replyTo",
                        select: "_id senderId text image createdAt isDeletedForAll expiresAt",
                        populate: { path: "senderId", select: "_id fullName" }
                    })
                    .populate("reactions.userId", "_id fullName profilePic");
                if (existing) {
                    return res.json({
                        success: true,
                        newMessage: existing,
                        messages: [existing],
                        deduplicated: true
                    });
                }
            }
        }
        console.error("sendMessage error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};


// Forward message to up to 5 targets (direct pirates or crews)
export const forwardMessage = async (req, res) => {
    try {
        const { sourceMessageId, targets } = req.body;
        const myId = req.user._id;

        // 1. Validate sourceMessageId
        if (!sourceMessageId || !mongoose.Types.ObjectId.isValid(sourceMessageId)) {
            return res.status(400).json({ success: false, message: "Valid sourceMessageId is required" });
        }

        // 2. Validate targets payload: must be array of at most 5 {id, type} items with valid ObjectId and type in ["user", "crew"]
        if (!Array.isArray(targets) || targets.length === 0 || targets.length > 5) {
            return res.status(400).json({
                success: false,
                message: "Targets must be an array of 1 to 5 items"
            });
        }

        for (const t of targets) {
            if (!t || typeof t !== 'object' || Array.isArray(t)) {
                return res.status(400).json({
                    success: false,
                    message: "Each target must be an object with 'id' and 'type'"
                });
            }
            if (!t.id || !mongoose.Types.ObjectId.isValid(t.id)) {
                return res.status(400).json({
                    success: false,
                    message: "Each target must have a valid ObjectId 'id'"
                });
            }
            if (!['user', 'crew'].includes(t.type)) {
                return res.status(400).json({
                    success: false,
                    message: "Each target 'type' must be either 'user' or 'crew'"
                });
            }
        }

        // 3. Deduplicate targets
        const uniqueTargets = [];
        const seenTargetIds = new Set();
        for (const t of targets) {
            const idStr = t.id.toString();
            if (!seenTargetIds.has(idStr)) {
                seenTargetIds.add(idStr);
                uniqueTargets.push({ id: idStr, type: t.type });
            }
        }

        // 4. Validate access to source message using single source of truth
        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const sourceMsg = await findVisibleMessage(sourceMessageId, myId, unlockToken);
        if (!sourceMsg) {
            return res.status(404).json({ success: false, message: "Source message not found" });
        }

        // 5. Reject server-side forwarding of crew system/inaugural messages (and any future system message type)
        const isSystemMessage = Boolean(
            sourceMsg.isSystem ||
            sourceMsg.senderRole === "System" ||
            (sourceMsg.crewId && sourceMsg.text && (
                sourceMsg.text.includes("assembled!") && sourceMsg.text.includes("Let's set sail!")
            ))
        );

        if (isSystemMessage) {
            return res.status(400).json({
                success: false,
                message: "System messages cannot be forwarded"
            });
        }

        // 6. Preload user's mutual follows and crew memberships with roles
        const currentUser = await User.findById(myId).select("following followers");
        const myFollowing = (currentUser?.following || []).map(id => id.toString());
        const myFollowers = (currentUser?.followers || []).map(id => id.toString());
        const mutualFollowSet = new Set(myFollowing.filter(id => myFollowers.includes(id)));

        const myCrews = await Crew.find({
            $or: [
                { captain: myId },
                { "members.user": myId }
            ]
        });
        const crewMap = new Map();
        myCrews.forEach(c => {
            const isCaptain = c.captain.toString() === myId.toString();
            const memberEntry = (c.members || []).find(m => m.user?.toString() === myId.toString());
            const role = isCaptain ? "Captain" : (memberEntry?.role || "Crewmate");
            crewMap.set(c._id.toString(), {
                crew: c,
                role
            });
        });

        const successfulTargets = [];
        const skippedTargets = [];
        const createdMessages = [];

        // 5. Forward to each target
        for (const target of uniqueTargets) {
            if (target.type === 'user') {
                // While a block exists in either direction: skip that target and report it as skipped
                if (await isBlockedEitherWay(myId, target.id)) {
                    skippedTargets.push({ id: target.id, type: 'user', reason: "Blocked pirate" });
                    continue;
                }

                // (b) Mutual follow check
                if (!mutualFollowSet.has(target.id) || target.id === myId.toString()) {
                    skippedTargets.push({ id: target.id, type: 'user', reason: "Not a mutual follower" });
                    continue;
                }

                const targetPairKey = getDirectPairKey(myId, target.id);
                const convSetting = await ConversationSettings.findOne({ pairKey: targetPairKey });
                const targetDisappearingSecs = convSetting?.disappearingSeconds || 0;
                const targetExpiresAt = targetDisappearingSecs > 0 ? new Date(Date.now() + targetDisappearingSecs * 1000) : null;

                // Create new forwarded message for direct chat (status starts as sent, no replyTo, seen: false)
                const newMsg = await Message.create({
                    senderId: myId,
                    receiverId: target.id,
                    text: sourceMsg.text || "",
                    image: sourceMsg.image || (sourceMsg.messageType === 'image' ? sourceMsg.mediaUrl : null),
                    messageType: sourceMsg.messageType || (sourceMsg.image ? 'image' : 'text'),
                    mediaUrl: sourceMsg.mediaUrl || sourceMsg.image || null,
                    mediaPublicId: sourceMsg.mediaPublicId || null,
                    fileName: sourceMsg.fileName || null,
                    fileSize: sourceMsg.fileSize || null,
                    mimeType: sourceMsg.mimeType || null,
                    duration: sourceMsg.duration || 0,
                    waveform: sourceMsg.waveform || [],
                    playedBy: [],
                    isForwarded: true,
                    status: "sent",
                    seen: false,
                    replyTo: null,
                    statusReply: null,
                    expiresAt: targetExpiresAt
                });

                const formattedNewMsg = {
                    ...newMsg.toObject(),
                    replyTo: null,
                    statusReply: null
                };

                // Emit newMessage event to receiver if online
                if (isUserOnline(target.id)) {
                    emitToUser(target.id, "newMessage", formattedNewMsg);
                }

                successfulTargets.push({ id: target.id, type: 'user', messageId: newMsg._id.toString() });
                createdMessages.push(formattedNewMsg);

            } else if (target.type === 'crew') {
                // (c) Crew membership check
                if (!crewMap.has(target.id)) {
                    skippedTargets.push({ id: target.id, type: 'crew', reason: "Not a member of this crew" });
                    continue;
                }

                const crewInfo = crewMap.get(target.id);
                const senderRole = crewInfo.role;

                const crewSetting = await ConversationSettings.findOne({ crewId: target.id });
                const targetDisappearingSecs = crewSetting?.disappearingSeconds || 0;
                const targetExpiresAt = targetDisappearingSecs > 0 ? new Date(Date.now() + targetDisappearingSecs * 1000) : null;

                // Create new forwarded message for crew
                const newMsg = await Message.create({
                    senderId: myId,
                    crewId: target.id,
                    senderRole,
                    text: sourceMsg.text || "",
                    image: sourceMsg.image || (sourceMsg.messageType === 'image' ? sourceMsg.mediaUrl : null),
                    messageType: sourceMsg.messageType || (sourceMsg.image ? 'image' : 'text'),
                    mediaUrl: sourceMsg.mediaUrl || sourceMsg.image || null,
                    mediaPublicId: sourceMsg.mediaPublicId || null,
                    fileName: sourceMsg.fileName || null,
                    fileSize: sourceMsg.fileSize || null,
                    mimeType: sourceMsg.mimeType || null,
                    duration: sourceMsg.duration || 0,
                    waveform: sourceMsg.waveform || [],
                    playedBy: [],
                    isForwarded: true,
                    status: "sent",
                    seen: false,
                    seenBy: [myId.toString()],
                    replyTo: null,
                    statusReply: null,
                    expiresAt: targetExpiresAt
                });

                // Update crew updatedAt
                await Crew.findByIdAndUpdate(target.id, { updatedAt: new Date() });

                const formattedCrewMsg = {
                    _id: newMsg._id.toString(),
                    crewId: target.id.toString(),
                    senderId: myId.toString(),
                    senderName: req.user.fullName || "Pirate",
                    senderPic: req.user.profilePic || null,
                    senderRole,
                    text: sourceMsg.text || "",
                    image: sourceMsg.image || null,
                    messageType: newMsg.messageType,
                    mediaUrl: newMsg.mediaUrl,
                    mediaPublicId: newMsg.mediaPublicId,
                    fileName: newMsg.fileName,
                    fileSize: newMsg.fileSize,
                    mimeType: newMsg.mimeType,
                    duration: newMsg.duration || 0,
                    waveform: newMsg.waveform || [],
                    playedBy: [],
                    isForwarded: true,
                    replyTo: null,
                    statusReply: null,
                    createdAt: newMsg.createdAt,
                    status: "sent",
                    seen: false,
                    seenBy: [myId.toString()]
                };

                // Broadcast newCrewMessage to crew room
                io.to(`crew_${target.id}`).emit("newCrewMessage", formattedCrewMsg);

                // Also notify crew members directly if not connected to room
                crewInfo.crew.members.forEach(member => {
                    const mId = member.user.toString();
                    if (mId !== myId.toString()) {
                        emitToUser(mId, "newCrewMessage", formattedCrewMsg);
                    }
                });

                successfulTargets.push({ id: target.id, type: 'crew', messageId: newMsg._id.toString() });
                createdMessages.push(formattedCrewMsg);
            } else {
                skippedTargets.push({ id: target.id, type: target.type, reason: "Unknown target type" });
            }
        }

        return res.json({
            success: true,
            forwardedCount: successfulTargets.length,
            successfulTargets,
            skippedTargets,
            messages: createdMessages
        });

    } catch (error) {
        console.error("forwardMessage error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Edit a message (sender only, within 15 minutes of createdAt, text/caption only, non-system)
export const editMessage = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;
        const { text } = req.body;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const msg = await findVisibleMessage(id, myId, unlockToken);
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        // Ownership: Sender only
        if (msg.senderId.toString() !== myId.toString()) {
            return res.status(403).json({ success: false, message: "Forbidden: You can only edit your own messages" });
        }

        // Not allowed if deleted
        if (msg.isDeletedForAll || (msg.deletedFor || []).some(uid => uid.toString() === myId.toString())) {
            return res.status(400).json({ success: false, message: "Deleted messages cannot be edited" });
        }

        // Not allowed on system messages
        const isSystem = Boolean(
            msg.isSystem ||
            msg.senderRole === "System" ||
            (msg.crewId && msg.text && msg.text.includes("assembled!") && msg.text.includes("Let's set sail!"))
        );
        if (isSystem) {
            return res.status(400).json({ success: false, message: "System messages cannot be edited" });
        }

        // Edit is not available for audio messages
        if (msg.messageType === 'audio') {
            return res.status(400).json({ success: false, message: "Voice messages cannot be edited" });
        }

        // Enforce 15-minute time window from createdAt on server
        const diffMs = Date.now() - new Date(msg.createdAt).getTime();
        if (diffMs > 15 * 60 * 1000) {
            return res.status(400).json({ success: false, message: "Editing time limit (15 minutes) has expired" });
        }

        // Must have valid non-empty trimmed text with max 5000 chars (not allowed on forwarded-only media without text)
        if (typeof text !== "string") {
            return res.status(400).json({ success: false, message: "Text content must be a valid string" });
        }
        const trimmedText = text.trim();
        if (!trimmedText) {
            return res.status(400).json({ success: false, message: "Text content is required to edit message" });
        }
        if (trimmedText.length > 5000) {
            return res.status(400).json({ success: false, message: "Message text cannot exceed 5000 characters" });
        }

        if (msg.crewId) {
            const crew = await Crew.findById(msg.crewId);
            if (!crew) {
                return res.status(404).json({ success: false, message: "Crew not found" });
            }
            const { isMember, role } = getMemberRoleAndJoinedAt(crew, myId);
            if (!isMember) {
                return res.status(403).json({ success: false, message: "Forbidden: You are no longer a member of this crew" });
            }

            let mentionsData;
            try {
                mentionsData = validateAndExtractMentions(crew, myId, role, trimmedText, req.body.mentions, req.body.isEveryoneMention);
            } catch (mErr) {
                return res.status(mErr.statusCode || 400).json({ success: false, message: mErr.message });
            }

            msg.mentions = mentionsData.mentions;
            msg.isEveryoneMention = mentionsData.isEveryoneMention;
        }

        msg.text = trimmedText;
        msg.editedAt = new Date();
        await msg.save();

        const payload = {
            messageId: msg._id.toString(),
            text: msg.text,
            editedAt: msg.editedAt,
            senderId: msg.senderId.toString(),
            receiverId: msg.receiverId ? msg.receiverId.toString() : null,
            crewId: msg.crewId ? msg.crewId.toString() : null,
            mentions: (msg.mentions || []).map(id => id.toString()),
            isEveryoneMention: Boolean(msg.isEveryoneMention)
        };

        if (msg.crewId) {
            io.to(`crew_${msg.crewId}`).emit("messageEdited", payload);
        } else {
            if (msg.receiverId) emitToUser(msg.receiverId, "messageEdited", payload);
            emitToUser(msg.senderId, "messageEdited", payload);
        }

        res.json({ success: true, message: msg });
    } catch (error) {
        console.error("editMessage error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Delete a message (delete for me or delete for everyone)
export const deleteMessage = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;
        const { deleteType } = req.body;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        if (!["for_me", "for_everyone"].includes(deleteType)) {
            return res.status(400).json({ success: false, message: "deleteType must be 'for_me' or 'for_everyone'" });
        }

        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const msg = await findVisibleMessage(id, myId, unlockToken, { excludeDeletedForAll: false });
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        let isCrewCaptain = false;
        if (msg.crewId) {
            const crew = await Crew.findById(msg.crewId);
            if (crew) {
                isCrewCaptain = crew.captain?.toString() === myId.toString();
            }
        }

        const isSender = msg.senderId.toString() === myId.toString();

        if (deleteType === "for_me") {
            // Delete for me: hides only for this user
            await Message.findByIdAndUpdate(id, { $addToSet: { deletedFor: myId } });

            // Notify all active sessions of this user
            emitToUser(myId, "messageDeleted", {
                messageId: msg._id.toString(),
                deleteType: "for_me",
                chatId: msg.crewId ? msg.crewId.toString() : (isSender ? msg.receiverId?.toString() : msg.senderId.toString())
            });

            return res.json({ success: true, deleteType: "for_me", messageId: msg._id.toString() });
        }

        if (deleteType === "for_everyone") {
            // Reject if already deleted for everyone
            if (msg.isDeletedForAll) {
                return res.status(400).json({ success: false, message: "This message has already been deleted for everyone" });
            }

            // System messages cannot be deleted for everyone
            const isSystem = Boolean(
                msg.isSystem ||
                msg.senderRole === "System" ||
                (msg.crewId && msg.text && msg.text.includes("assembled!") && msg.text.includes("Let's set sail!"))
            );
            if (isSystem) {
                return res.status(400).json({ success: false, message: "System messages cannot be deleted for everyone" });
            }

            // Permissions: sender within 1 hour, or crew captain
            let canDeleteForEveryone = false;
            if (isSender) {
                const diffMs = Date.now() - new Date(msg.createdAt).getTime();
                if (diffMs <= 60 * 60 * 1000) {
                    canDeleteForEveryone = true;
                } else if (!isCrewCaptain) {
                    return res.status(400).json({ success: false, message: "Delete for everyone time limit (1 hour) has expired" });
                }
            }

            if (msg.crewId && isCrewCaptain) {
                canDeleteForEveryone = true;
            }

            if (!canDeleteForEveryone) {
                return res.status(403).json({ success: false, message: "Forbidden: You do not have permission to delete this message for everyone" });
            }

            // Track if receiver has seen it before deletion
            const wasUnseen = !msg.seen;

            // Delete for everyone: keep document, clear text, media fields, reactions, and mentions
            msg.isDeletedForAll = true;
            msg.deletedAt = new Date();
            msg.text = "";
            msg.image = null;
            msg.messageType = "text";
            msg.mediaUrl = null;
            msg.mediaPublicId = null;
            msg.fileName = null;
            msg.fileSize = null;
            msg.mimeType = null;
            msg.duration = 0;
            msg.waveform = [];
            msg.reactions = [];
            msg.mentions = [];
            msg.isEveryoneMention = false;
            msg.isPinned = false;
            msg.pinnedBy = null;
            msg.pinnedAt = null;
            await msg.save();
            await StarredMessage.deleteMany({ messageId: id });

            const payload = {
                messageId: msg._id.toString(),
                deleteType: "for_everyone",
                crewId: msg.crewId ? msg.crewId.toString() : null,
                senderId: msg.senderId.toString(),
                receiverId: msg.receiverId ? msg.receiverId.toString() : null,
                wasUnseen: wasUnseen,
                mentions: [],
                isEveryoneMention: false
            };

            if (msg.crewId) {
                io.to(`crew_${msg.crewId}`).emit("messageDeleted", payload);
            } else {
                if (msg.receiverId) emitToUser(msg.receiverId, "messageDeleted", payload);
                emitToUser(msg.senderId, "messageDeleted", payload);
            }

            return res.json({ success: true, deleteType: "for_everyone", messageId: msg._id.toString() });
        }

    } catch (error) {
        console.error("deleteMessage error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// React to a message with an emoji (toggle off if same emoji, replace if different)
export const reactToMessage = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;
        const { emoji } = req.body;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        if (!emoji || typeof emoji !== "string") {
            return res.status(400).json({ success: false, message: "Valid emoji string is required" });
        }

        const trimmedEmoji = emoji.trim();
        if (!trimmedEmoji || trimmedEmoji.length > 8 || /[<>]/.test(trimmedEmoji)) {
            return res.status(400).json({ success: false, message: "Invalid emoji. Must be at most 8 characters without HTML." });
        }

        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const msg = await findVisibleMessage(id, myId, unlockToken);
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        // Neither side can react while a block exists in either direction for 1-to-1 chats
        if (!msg.crewId) {
            const otherUserId = msg.senderId.toString() === myId.toString() ? msg.receiverId : msg.senderId;
            if (await isBlockedEitherWay(myId, otherUserId)) {
                return res.status(403).json({ success: false, message: "Cannot react to message from a blocked pirate" });
            }
        }

        // Neither side can react while a block exists in either direction for 1-to-1 chats
        if (!msg.crewId) {
            const otherUserId = msg.senderId.toString() === myId.toString() ? msg.receiverId : msg.senderId;
            if (await isBlockedEitherWay(myId, otherUserId)) {
                return res.status(403).json({ success: false, message: "Cannot react to message from a blocked pirate" });
            }
        }

        // Restrictions: Not allowed on deleted-for-everyone messages, deleted-for-me messages, or system messages
        if (msg.isDeletedForAll || (msg.deletedFor || []).some(uid => uid.toString() === myId.toString())) {
            return res.status(400).json({ success: false, message: "Reactions are not allowed on deleted messages" });
        }

        const isSystem = Boolean(
            msg.isSystem ||
            msg.senderRole === "System" ||
            (msg.crewId && msg.text && msg.text.includes("assembled!") && msg.text.includes("Let's set sail!"))
        );
        if (isSystem) {
            return res.status(400).json({ success: false, message: "Reactions are not allowed on system messages" });
        }

        // Check if user already has this exact reaction (toggle off) or another reaction (replace)
        const existingReaction = (msg.reactions || []).find(r => {
            const rUid = r.userId?._id ? r.userId._id.toString() : r.userId?.toString();
            return rUid === myId.toString();
        });

        if (existingReaction && existingReaction.emoji === trimmedEmoji) {
            // Remove reaction atomically
            await Message.updateOne(
                { _id: id },
                { $pull: { reactions: { userId: myId } } }
            );
        } else {
            // Atomic update: pull any existing reaction for myId, then push new reaction
            await Message.updateOne(
                { _id: id },
                { $pull: { reactions: { userId: myId } } }
            );
            await Message.updateOne(
                { _id: id, isDeletedForAll: { $ne: true } },
                {
                    $push: {
                        reactions: {
                            userId: myId,
                            emoji: trimmedEmoji,
                            createdAt: new Date()
                        }
                    }
                }
            );
        }

        const updatedMsg = await Message.findById(id).populate("reactions.userId", "_id fullName profilePic");
        const updatedReactions = updatedMsg ? updatedMsg.reactions : [];

        const payload = {
            messageId: msg._id.toString(),
            reactions: updatedReactions,
            crewId: msg.crewId ? msg.crewId.toString() : null,
            senderId: msg.senderId.toString(),
            receiverId: msg.receiverId ? msg.receiverId.toString() : null
        };

        if (msg.crewId) {
            io.to(`crew_${msg.crewId}`).emit("messageReaction", payload);
        } else {
            if (msg.receiverId) emitToUser(msg.receiverId, "messageReaction", payload);
            emitToUser(msg.senderId, "messageReaction", payload);
        }

        res.json({ success: true, reactions: updatedReactions });
    } catch (error) {
        console.error("reactToMessage error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ── Cloudinary Direct Upload Signature Endpoint ──
export const getMediaSignature = async (req, res) => {
    try {
        const userId = req.user._id.toString();
        const { resourceType } = req.body;

        const validTypes = ['image', 'video', 'raw', 'audio'];
        const selectedType = validTypes.includes(resourceType) ? resourceType : 'image';

        // Cloudinary manages audio uploads under the 'video' resource_type endpoint
        const cloudinaryResourceType = selectedType === 'audio' ? 'video' : selectedType;

        const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
        const apiKey = process.env.CLOUDINARY_API_KEY;
        const apiSecret = process.env.CLOUDINARY_API_SECRET || process.env.CLOUDINARY_ApI_SECRET;

        if (!cloudName || !apiKey || !apiSecret) {
            return res.status(500).json({
                success: false,
                message: "Cloudinary credentials are not configured on server"
            });
        }

        const folder = `strawchat/${userId}`;
        const timestamp = Math.round(Date.now() / 1000);

        // Server alone decides allowed formats per resource type and signs them
        // Note: Cloudinary strictly prohibits allowed_formats for 'raw' resource type
        const allowedFormatsMap = {
            image: ALLOWED_IMAGE_FORMATS.join(","),
            video: ALLOWED_VIDEO_FORMATS.join(","),
            raw: null,
            audio: ALLOWED_AUDIO_FORMATS.join(",")
        };
        const allowed_formats = allowedFormatsMap[selectedType];

        const paramsToSign = {
            folder,
            timestamp
        };
        if (allowed_formats) {
            paramsToSign.allowed_formats = allowed_formats;
        }

        const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);

        res.json({
            success: true,
            signature,
            timestamp,
            apiKey,
            cloudName,
            folder,
            allowed_formats: allowed_formats || undefined,
            resourceType: cloudinaryResourceType,
            messageType: selectedType
        });
    } catch (error) {
        console.error("getMediaSignature error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ── Audio Message Played Marker ──
export const markAudioPlayed = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user._id;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const msg = await findVisibleMessage(id, userId, unlockToken);
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        const alreadyPlayed = (msg.playedBy || []).some(u => u.toString() === userId.toString());
        if (!alreadyPlayed) {
            msg.playedBy = msg.playedBy || [];
            msg.playedBy.push(userId);
            await msg.save();
        }

        const payload = {
            messageId: msg._id.toString(),
            userId: userId.toString(),
            crewId: msg.crewId ? msg.crewId.toString() : null
        };

        if (msg.crewId) {
            io.to(`crew_${msg.crewId}`).emit("audioPlayed", payload);
        } else {
            if (msg.receiverId) emitToUser(msg.receiverId, "audioPlayed", payload);
            emitToUser(msg.senderId, "audioPlayed", payload);
        }

        return res.json({ success: true, messageId: msg._id.toString(), playedBy: msg.playedBy });
    } catch (error) {
        console.error("markAudioPlayed error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Shared Media Paginated Query Endpoint ──
export const getSharedMedia = async (req, res) => {
    try {
        const { chatId } = req.params;
        const myId = req.user._id;
        const type = req.query.type === 'docs' ? 'docs' : 'media';
        const { before } = req.query;

        if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        let limit = parseInt(req.query.limit, 10);
        if (isNaN(limit) || limit < 1) limit = 20;
        else if (limit > 50) limit = 50;

        // Check if chatId is a crew or 1-to-1 conversation
        const crewDoc = await Crew.findById(chatId);
        let visibleFilter;
        if (crewDoc) {
            const isCaptain = crewDoc.captain?.toString() === myId.toString();
            const memberEntry = (crewDoc.members || []).find(m => m.user?.toString() === myId.toString());
            if (!isCaptain && !memberEntry) {
                return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
            }
            const joinedAt = memberEntry?.joinedAt || crewDoc.createdAt || new Date(0);
            const chatSettings = await getChatSettings(myId, chatId);
            const clearedAt = chatSettings?.clearedAt || null;

            visibleFilter = buildVisibleMessageFilter(
                myId,
                { crewId: chatId, chatType: 'crew', joinedAt, clearedAt },
                { excludeDeletedForAll: true }
            );
        } else {
            const chatSettings = await getChatSettings(myId, chatId);
            const clearedAt = chatSettings?.clearedAt || null;

            visibleFilter = buildVisibleMessageFilter(
                myId,
                { otherUserId: chatId, chatType: 'direct', clearedAt },
                { excludeDeletedForAll: true }
            );
        }

        const mediaTypeFilter = type === 'docs'
            ? { messageType: 'document' }
            : {
                $or: [
                    { messageType: { $in: ['image', 'video'] } },
                    { image: { $exists: true, $ne: null } }
                ]
            };

        const query = {
            $and: [visibleFilter, mediaTypeFilter]
        };

        if (type === 'docs') {
            query.messageType = 'document';
        } else {
            query.$or = [
                { messageType: { $in: ['image', 'video'] } },
                { image: { $exists: true, $ne: null } }
            ];
        }

        if (before && mongoose.Types.ObjectId.isValid(before)) {
            const beforeMsg = await Message.findById(before).select("createdAt _id");
            if (beforeMsg) {
                query.$and = [
                    {
                        $or: [
                            { createdAt: { $lt: beforeMsg.createdAt } },
                            { createdAt: beforeMsg.createdAt, _id: { $lt: beforeMsg._id } }
                        ]
                    }
                ];
            }
        }

        const messages = await Message.find(query)
            .populate("senderId", "_id fullName profilePic")
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit + 1);

        const hasMore = messages.length > limit;
        const resultItems = hasMore ? messages.slice(0, limit) : messages;

        const formattedItems = resultItems.map(msg => ({
            _id: msg._id.toString(),
            messageType: msg.messageType || (msg.image ? 'image' : 'text'),
            mediaUrl: msg.mediaUrl || msg.image,
            mediaPublicId: msg.mediaPublicId,
            fileName: msg.fileName,
            fileSize: msg.fileSize,
            mimeType: msg.mimeType,
            text: msg.text,
            createdAt: msg.createdAt,
            senderId: msg.senderId?._id ? msg.senderId._id.toString() : msg.senderId?.toString(),
            senderName: msg.senderId?.fullName || "Pirate"
        }));

        res.json({
            success: true,
            items: formattedItems,
            hasMore
        });
    } catch (error) {
        console.error("getSharedMedia error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Get Message Info (sender only: read and delivery receipts for 1-to-1 or crews)
export const getMessageInfo = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const visibleMsg = await findVisibleMessage(id, myId, unlockToken);
        if (!visibleMsg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        const msg = await Message.findById(id)
            .populate("receiverId", "fullName profilePic bio")
            .populate("readReceipts.user", "fullName profilePic")
            .populate("deliveryReceipts.user", "fullName profilePic");

        // Ownership: sender only
        if (msg.senderId.toString() !== myId.toString()) {
            return res.status(403).json({ success: false, message: "Forbidden: Message info is only available for your own messages" });
        }

        // Not allowed on system messages or deleted messages
        const isSystem = Boolean(
            msg.isSystem ||
            msg.senderRole === "System" ||
            (msg.crewId && msg.text && msg.text.includes("assembled!") && msg.text.includes("Let's set sail!"))
        );
        if (isSystem) {
            return res.status(400).json({ success: false, message: "Message info is not available for system messages" });
        }

        if (msg.isDeletedForAll) {
            return res.status(400).json({ success: false, message: "Message info is not available for deleted messages" });
        }

        const messagePreview = {
            _id: msg._id.toString(),
            text: msg.text,
            image: msg.image || (msg.messageType === 'image' ? msg.mediaUrl : null),
            mediaUrl: msg.mediaUrl,
            messageType: msg.messageType,
            fileName: msg.fileName,
            fileSize: msg.fileSize,
            duration: msg.duration,
            createdAt: msg.createdAt,
            editedAt: msg.editedAt
        };

        // 1-to-1 conversation
        if (!msg.crewId) {
            const receiverOnline = msg.receiverId ? isUserOnline(msg.receiverId._id || msg.receiverId) : false;
            let deliveredTime = msg.deliveredAt;
            if (!deliveredTime && (msg.status === "delivered" || msg.status === "seen" || receiverOnline)) {
                deliveredTime = msg.updatedAt || msg.createdAt;
            }

            const canShare = canUsersShareReceipts(req.user, msg.receiverId);
            let readTime = null;
            if (canShare && (msg.status === "seen" || msg.seen)) {
                readTime = msg.seenAt || msg.updatedAt || msg.createdAt;
            }

            const isBlockedRecip = await isBlockedEitherWay(myId, msg.receiverId?._id || msg.receiverId);
            const sanitizedRecip = sanitizeUserForViewer(msg.receiverId, req.user, isBlockedRecip);

            const recipientObj = msg.receiverId ? {
                _id: msg.receiverId._id.toString(),
                fullName: msg.receiverId.fullName || "Pirate"
            } : null;
            if (recipientObj && sanitizedRecip.profilePic !== undefined) {
                recipientObj.profilePic = sanitizedRecip.profilePic;
            }

            return res.json({
                success: true,
                chatType: "direct",
                message: messagePreview,
                recipient: recipientObj,
                sentAt: msg.createdAt,
                deliveredAt: deliveredTime || null,
                readAt: readTime || null
            });
        }

        // Crew conversation
        const crew = await Crew.findById(msg.crewId)
            .populate("captain", "fullName profilePic bio privacy")
            .populate("members.user", "fullName profilePic bio privacy");

        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        // Requirement: "Only members who joined before the message was sent are listed."
        const msgTime = new Date(msg.createdAt).getTime();

        const eligibleMembers = [];
        // Check Captain
        const captainJoinedAt = new Date(crew.createdAt).getTime();
        const captainIdStr = crew.captain?._id ? crew.captain._id.toString() : crew.captain?.toString();
        if (captainIdStr && captainIdStr !== myId.toString() && captainJoinedAt <= msgTime) {
            eligibleMembers.push({
                _id: captainIdStr,
                fullName: crew.captain?.fullName || "Captain",
                profilePic: crew.captain?.profilePic || null,
                privacy: crew.captain?.privacy || {},
                role: "Captain",
                joinedAt: crew.createdAt
            });
        }

        // Check Crew members
        (crew.members || []).forEach(m => {
            const mUser = m.user;
            const uIdStr = mUser?._id ? mUser._id.toString() : mUser?.toString();
            if (!uIdStr || uIdStr === myId.toString()) return;
            const mJoinedTime = new Date(m.joinedAt || crew.createdAt).getTime();
            if (mJoinedTime <= msgTime && !eligibleMembers.some(em => em._id === uIdStr)) {
                eligibleMembers.push({
                    _id: uIdStr,
                    fullName: mUser?.fullName || "Crewmate",
                    profilePic: mUser?.profilePic || null,
                    privacy: mUser?.privacy || {},
                    role: m.role || "Crewmate",
                    joinedAt: m.joinedAt
                });
            }
        });

        // Categorize into "Read by", "Delivered to", and "Not delivered yet"
        const readBy = [];
        const deliveredTo = [];
        const notDelivered = [];

        // Build quick lookup maps from readReceipts and seenBy
        const readMap = new Map();
        (msg.readReceipts || []).forEach(r => {
            const uid = (r.user?._id || r.user)?.toString();
            if (uid) readMap.set(uid, r.readAt || msg.updatedAt);
        });
        (msg.seenBy || []).forEach(uid => {
            const idStr = uid.toString();
            if (!readMap.has(idStr)) {
                readMap.set(idStr, msg.updatedAt || msg.createdAt);
            }
        });

        // Delivery lookup
        const deliveryMap = new Map();
        (msg.deliveryReceipts || []).forEach(d => {
            const uid = (d.user?._id || d.user)?.toString();
            if (uid) deliveryMap.set(uid, d.deliveredAt || msg.createdAt);
        });

        for (const member of eligibleMembers) {
            const isBlockedMember = await isBlockedEitherWay(myId, member._id);
            const sanitized = sanitizeUserForViewer(member, req.user, isBlockedMember);
            const cleanUser = {
                _id: member._id,
                fullName: member.fullName,
                role: member.role,
                joinedAt: member.joinedAt
            };
            if (sanitized.profilePic !== undefined) {
                cleanUser.profilePic = sanitized.profilePic;
            }

            const allowsReceipts = member.privacy?.readReceipts !== false;

            if (allowsReceipts && readMap.has(member._id)) {
                readBy.push({
                    user: cleanUser,
                    time: readMap.get(member._id)
                });
            } else if (deliveryMap.has(member._id) || readMap.has(member._id) || isUserOnline(member._id)) {
                // If member turned read receipts off, they are listed only under Delivered to
                deliveredTo.push({
                    user: cleanUser,
                    time: deliveryMap.get(member._id) || readMap.get(member._id) || msg.createdAt
                });
            } else {
                notDelivered.push({
                    user: cleanUser
                });
            }
        }

        // Sort readBy and deliveredTo by time descending (most recent first)
        readBy.sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());
        deliveredTo.sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());

        return res.json({
            success: true,
            chatType: "crew",
            message: messagePreview,
            readBy,
            deliveredTo,
            notDelivered
        });
    } catch (error) {
        console.error("getMessageInfo error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// SEARCH CONTROLLERS (In-Chat & Global Search)
// ==========================================

/**
 * In-chat search for 1-to-1 conversations and Crew channels.
 * GET /api/messages/search/:chatId?q=...&limit=20&cursor=...
 */
export const searchInChat = async (req, res) => {
    try {
        const chatId = req.params.chatId || req.params.crewId || req.params.id;
        const myId = req.user._id;

        // Validate chatId ObjectId (400)
        if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        // Validate query parameter q: trimmed, 2 to 50 characters (400)
        const rawQ = req.query.q;
        if (typeof rawQ !== 'string') {
            return res.status(400).json({ success: false, message: "Search query string is required" });
        }
        const q = rawQ.trim();
        if (q.length < 2 || q.length > 50) {
            return res.status(400).json({ success: false, message: "Search query must be between 2 and 50 characters" });
        }

        // Limit: default 20, max 50
        let limit = parseInt(req.query.limit, 10);
        if (isNaN(limit) || limit < 1) {
            limit = 20;
        } else if (limit > 50) {
            limit = 50;
        }

        // Cursor validation (400 if invalid ObjectId)
        const cursor = req.query.cursor || req.query.before;
        let cursorCondition = null;
        if (cursor) {
            if (!mongoose.Types.ObjectId.isValid(cursor)) {
                return res.status(400).json({ success: false, message: "Valid cursor ID is required" });
            }
            const cursorMsg = await Message.findById(cursor).select("createdAt _id");
            if (!cursorMsg) {
                return res.status(400).json({ success: false, message: "Referenced cursor message not found" });
            }
            cursorCondition = {
                $or: [
                    { createdAt: { $lt: cursorMsg.createdAt } },
                    { createdAt: cursorMsg.createdAt, _id: { $lt: cursorMsg._id } }
                ]
            };
        }

        const currentUser = await User.findById(myId);
        if (!currentUser) {
            return res.status(401).json({ success: false, message: "User not authenticated" });
        }

        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken || req.query.token;

        // Check if chat is a Crew channel
        const crew = await Crew.findById(chatId);
        let visibleFilter = null;

        if (crew) {
            // Check crew membership (403 if unauthorized)
            const { isMember, joinedAt } = getMemberRoleAndJoinedAt(crew, myId);
            if (!isMember) {
                return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
            }

            // Locked chat check: 423 without valid signed token
            if (await isChatLockedForUser(myId, chatId, unlockToken)) {
                return res.status(423).json({ success: false, message: "Chat is locked. Valid unlock token required.", locked: true });
            }

            // Hidden check
            if (await isChatHiddenForUser(myId, chatId)) {
                return res.json({ success: true, messages: [], totalMatches: 0, count: 0, hasMore: false, nextCursor: null, partial: false });
            }

            const clearedAt = await getChatClearedAt(myId, chatId);
            visibleFilter = buildVisibleMessageFilter(
                myId,
                { crewId: chatId, chatType: 'crew', joinedAt, clearedAt },
                { excludeDeletedForAll: true, excludeSystem: true }
            );
        } else {
            // Direct 1-to-1 chat: verify target user existence
            const targetUser = await User.findById(chatId);
            if (!targetUser) {
                return res.status(404).json({ success: false, message: "Pirate not found" });
            }

            // Mutual follow check (403 if unauthorized)
            const myFollowing = (currentUser.following || []).map(id => id.toString());
            const myFollowers = (currentUser.followers || []).map(id => id.toString());
            const isMutual = myFollowing.includes(chatId.toString()) && myFollowers.includes(chatId.toString());
            if (!isMutual) {
                return res.status(403).json({ success: false, message: "Forbidden: Mutual follow required for 1-to-1 chat" });
            }

            // Locked chat check: 423 without valid signed token
            if (await isChatLockedForUser(myId, chatId, unlockToken)) {
                return res.status(423).json({ success: false, message: "Chat is locked. Valid unlock token required.", locked: true });
            }

            // Hidden check
            if (await isChatHiddenForUser(myId, chatId)) {
                return res.json({ success: true, messages: [], totalMatches: 0, count: 0, hasMore: false, nextCursor: null, partial: false });
            }

            const clearedAt = await getChatClearedAt(myId, chatId);
            visibleFilter = buildVisibleMessageFilter(
                myId,
                { otherUserId: chatId, chatType: 'direct', clearedAt },
                { excludeDeletedForAll: true, excludeSystem: true }
            );
        }

        // Literal regex match (ReDoS-safe)
        const safeRegex = new RegExp(escapeRegex(q), 'i');

        const baseConditions = [
            visibleFilter,
            {
                $or: [
                    { text: safeRegex },
                    { fileName: safeRegex }
                ]
            }
        ];

        let partial = false;
        let totalCount = 0;
        try {
            totalCount = await Message.countDocuments({ $and: baseConditions }).maxTimeMS(3000);
        } catch (e) {
            if (e.name === 'MongoServerError' && (e.code === 50 || e.message?.includes('time limit'))) {
                partial = true;
            } else {
                throw e;
            }
        }
        const totalMatches = totalCount > 100 ? "100+" : totalCount;

        // Query with cursor
        const queryConditions = [...baseConditions];
        if (cursorCondition) {
            queryConditions.push(cursorCondition);
        }

        let rawMessages = [];
        try {
            rawMessages = await Message.find({ $and: queryConditions })
                .populate("senderId", "fullName profilePic privacy")
                .populate({
                    path: "replyTo",
                    select: "_id senderId text image createdAt isDeletedForAll",
                    populate: { path: "senderId", select: "_id fullName" }
                })
                .populate("reactions.userId", "_id fullName profilePic")
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit + 1)
                .maxTimeMS(3000);
        } catch (e) {
            if (e.name === 'MongoServerError' && (e.code === 50 || e.message?.includes('time limit'))) {
                partial = true;
            } else {
                throw e;
            }
        }

        const hasMore = rawMessages.length > limit;
        const pagedMessages = hasMore ? rawMessages.slice(0, limit) : rawMessages;
        const nextCursor = hasMore && pagedMessages.length > 0 ? pagedMessages[pagedMessages.length - 1]._id.toString() : null;

        const formattedMessages = pagedMessages.map(msg => crew ? formatCrewMessage(msg, crew) : format1to1Message(msg));
        await attachIsStarredToMessages(myId, formattedMessages);

        return res.json({
            success: true,
            messages: formattedMessages,
            serverTime: Date.now(),
            totalMatches,
            count: totalCount,
            hasMore,
            nextCursor,
            partial
        });
    } catch (error) {
        console.error("searchInChat error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Global search across accessible chats and messages.
 * GET /api/messages/search?q=...&limit=20&cursor=...
 */
export const searchGlobal = async (req, res) => {
    try {
        const myId = req.user._id;

        // Validate query parameter q: trimmed, 2 to 50 characters (400)
        const rawQ = req.query.q;
        if (typeof rawQ !== 'string') {
            return res.status(400).json({ success: false, message: "Search query string is required" });
        }
        const q = rawQ.trim();
        if (q.length < 2 || q.length > 50) {
            return res.status(400).json({ success: false, message: "Search query must be between 2 and 50 characters" });
        }

        // Limit: default 20, max 50
        let limit = parseInt(req.query.limit, 10);
        if (isNaN(limit) || limit < 1) {
            limit = 20;
        } else if (limit > 50) {
            limit = 50;
        }

        // Cursor validation (400 if invalid ObjectId)
        const cursor = req.query.cursor || req.query.before;
        let cursorCondition = null;
        if (cursor) {
            if (!mongoose.Types.ObjectId.isValid(cursor)) {
                return res.status(400).json({ success: false, message: "Valid cursor ID is required" });
            }
            const cursorMsg = await Message.findById(cursor).select("createdAt _id");
            if (!cursorMsg) {
                return res.status(400).json({ success: false, message: "Referenced cursor message not found" });
            }
            cursorCondition = {
                $or: [
                    { createdAt: { $lt: cursorMsg.createdAt } },
                    { createdAt: cursorMsg.createdAt, _id: { $lt: cursorMsg._id } }
                ]
            };
        }

        const currentUser = await User.findById(myId);
        if (!currentUser) {
            return res.status(401).json({ success: false, message: "User not authenticated" });
        }

        // Unlock tokens support for global search
        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const unlockTokensRaw = req.headers['x-unlock-tokens'] || req.query.unlockTokens;
        const validTokens = new Set([
            unlockToken,
            ...(unlockTokensRaw ? (Array.isArray(unlockTokensRaw) ? unlockTokensRaw : unlockTokensRaw.split(',').map(s => s.trim())) : [])
        ].filter(Boolean));

        const chatSettingsMap = await getUserChatSettingsMap(myId);

        const isChatUnlocked = (chatId) => {
            const settings = chatSettingsMap.get(chatId.toString());
            if (!settings || !settings.isLocked) return true;
            if (unlockToken && verifyUnlockToken(unlockToken, myId, chatId)) return true;
            for (const t of validTokens) {
                if (verifyUnlockToken(t, myId, chatId)) return true;
            }
            return false;
        };

        // Determine accessible 1-to-1 users
        const myBlockedIds = await getBlockedUserIds(myId);
        const myFollowing = (currentUser.following || []).map(id => id.toString());
        const myFollowers = (currentUser.followers || []).map(id => id.toString());
        const mutualUserIds = myFollowing.filter(id => myFollowers.includes(id) && !myBlockedIds.includes(id));

        // Exclude hidden chats and locked chats (without valid token) silently
        const accessibleUserIds = mutualUserIds.filter(uid => {
            const setting = chatSettingsMap.get(uid.toString());
            if (setting && setting.isHidden) return false;
            if (!isChatUnlocked(uid)) return false;
            return true;
        });

        // Determine accessible crews
        const rawCrews = await Crew.find({
            $or: [{ captain: myId }, { 'members.user': myId }]
        });
        const accessibleCrews = rawCrews.filter(c => {
            const setting = chatSettingsMap.get(c._id.toString());
            if (setting && setting.isHidden) return false;
            if (!isChatUnlocked(c._id)) return false;
            return true;
        });

        // Cap number of chats scanned in global search for performance (Requirement 5)
        const MAX_GLOBAL_CHATS = 50;
        let partial = false;
        const totalAccessibleChats = accessibleUserIds.length + accessibleCrews.length;
        let scannedUserIds = accessibleUserIds;
        let scannedCrews = accessibleCrews;
        if (totalAccessibleChats > MAX_GLOBAL_CHATS) {
            partial = true;
            if (scannedUserIds.length >= MAX_GLOBAL_CHATS) {
                scannedUserIds = scannedUserIds.slice(0, MAX_GLOBAL_CHATS);
                scannedCrews = [];
            } else {
                const remaining = MAX_GLOBAL_CHATS - scannedUserIds.length;
                scannedCrews = scannedCrews.slice(0, remaining);
            }
        }

        // Safe literal regex
        const safeRegex = new RegExp(escapeRegex(q), 'i');

        // ── Group 1: "Chats" (matching pirates and crews) ──
        const matchingUsers = scannedUserIds.length > 0
            ? await User.find({ _id: { $in: scannedUserIds }, fullName: safeRegex }).select("-password")
            : [];

        const matchingChatsUsers = matchingUsers.map(u => {
            const sanitized = sanitizeUserForViewer(u, currentUser);
            return {
                _id: u._id.toString(),
                chatId: u._id.toString(),
                name: u.fullName,
                fullName: u.fullName,
                profilePic: sanitized.profilePic || "",
                bio: sanitized.bio || "",
                isCrew: false,
                isGroup: false
            };
        });

        const matchingCrews = scannedCrews
            .filter(c => c.name && safeRegex.test(c.name))
            .map(c => ({
                _id: c._id.toString(),
                chatId: c._id.toString(),
                name: c.name,
                fullName: c.name,
                image: c.image || null,
                flag: c.flag || '🏴‍☠️',
                isCrew: true,
                isGroup: true
            }));

        const chats = [...matchingChatsUsers, ...matchingCrews];

        // ── Group 2: "Messages" ──
        const convScopes = [];
        scannedUserIds.forEach(uid => {
            const setting = chatSettingsMap.get(uid.toString());
            const clearedAt = setting?.clearedAt || null;
            convScopes.push(
                buildVisibleMessageFilter(
                    myId,
                    { otherUserId: uid, chatType: 'direct', clearedAt },
                    { excludeDeletedForAll: true, excludeSystem: true }
                )
            );
        });

        scannedCrews.forEach(c => {
            const { joinedAt } = getMemberRoleAndJoinedAt(c, myId);
            const setting = chatSettingsMap.get(c._id.toString());
            const clearedAt = setting?.clearedAt || null;
            convScopes.push(
                buildVisibleMessageFilter(
                    myId,
                    { crewId: c._id, chatType: 'crew', joinedAt, clearedAt },
                    { excludeDeletedForAll: true, excludeSystem: true }
                )
            );
        });

        if (convScopes.length === 0) {
            return res.json({
                success: true,
                chats,
                messages: [],
                partial,
                hasMore: false,
                nextCursor: null
            });
        }

        const msgFilter = [
            { $or: convScopes },
            {
                $or: [
                    { text: safeRegex },
                    { fileName: safeRegex }
                ]
            }
        ];

        if (cursorCondition) {
            msgFilter.push(cursorCondition);
        }

        let rawMessages = [];
        try {
            rawMessages = await Message.find({ $and: msgFilter })
                .populate("senderId", "fullName profilePic privacy")
                .populate("receiverId", "fullName profilePic privacy")
                .populate("crewId", "name image flag")
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit + 1)
                .maxTimeMS(3000);
        } catch (e) {
            if (e.name === 'MongoServerError' && (e.code === 50 || e.message?.includes('time limit'))) {
                partial = true;
            } else {
                throw e;
            }
        }

        const hasMore = rawMessages.length > limit;
        const pagedMessages = hasMore ? rawMessages.slice(0, limit) : rawMessages;
        const nextCursor = hasMore && pagedMessages.length > 0 ? pagedMessages[pagedMessages.length - 1]._id.toString() : null;

        const formattedMessages = pagedMessages.map(msg => {
            const matchedField = msg.text && safeRegex.test(msg.text) ? 'text' : 'fileName';
            const rawContent = matchedField === 'fileName' ? (msg.fileName || '') : (msg.text || '');
            const snippet = extractSnippet(rawContent, q, 80);

            let chatId, chatName, chatAvatar, isCrew;
            if (msg.crewId) {
                chatId = msg.crewId._id.toString();
                chatName = msg.crewId.name;
                chatAvatar = msg.crewId.image || msg.crewId.flag || '🏴‍☠️';
                isCrew = true;
            } else {
                const isSender = msg.senderId?._id ? msg.senderId._id.toString() === myId.toString() : msg.senderId?.toString() === myId.toString();
                const otherUserObj = isSender ? msg.receiverId : msg.senderId;
                const sanitizedOther = otherUserObj ? sanitizeUserForViewer(otherUserObj, currentUser) : {};
                chatId = otherUserObj?._id ? otherUserObj._id.toString() : (otherUserObj?.toString() || '');
                chatName = otherUserObj?.fullName || "Pirate";
                chatAvatar = sanitizedOther.profilePic || "";
                isCrew = false;
            }

            const isMine = msg.senderId?._id ? msg.senderId._id.toString() === myId.toString() : msg.senderId?.toString() === myId.toString();
            const senderName = isMine ? "You" : (msg.senderId?.fullName || "Pirate");

            return {
                _id: msg._id.toString(),
                messageId: msg._id.toString(),
                chatId,
                chatName,
                chatAvatar,
                isCrew,
                isGroup: isCrew,
                senderName,
                createdAt: msg.createdAt,
                snippet,
                matchedField,
                text: msg.text,
                fileName: msg.fileName,
                messageType: msg.messageType,
                statusReply: (msg.statusReply && msg.statusReply.statusId) ? msg.statusReply : null
            };
        });

        return res.json({
            success: true,
            chats,
            messages: formattedMessages,
            partial,
            hasMore,
            nextCursor
        });
    } catch (error) {
        console.error("searchGlobal error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const formatDurationLabel = (seconds) => {
    if (seconds === 30) return "30 seconds";
    if (seconds === 86400) return "24 hours";
    if (seconds === 604800) return "7 days";
    if (seconds === 7776000) return "90 days";
    return `${seconds} seconds`;
};

/**
 * Star a message (private to viewer, max 500 stars, idempotent)
 * POST /api/messages/:id/star
 */
export const starMessage = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const msg = await findVisibleMessage(id, myId, unlockToken);
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        if (msg.isSystem || msg.isDeletedForAll) {
            return res.status(400).json({ success: false, message: "Cannot star system or deleted messages" });
        }

        const existing = await StarredMessage.findOne({ userId: myId, messageId: id });
        if (!existing) {
            const starCount = await StarredMessage.countDocuments({ userId: myId });
            if (starCount >= 500) {
                return res.status(400).json({ success: false, message: "Star limit reached (maximum 500 starred messages)" });
            }
        }

        const chatType = msg.crewId ? 'crew' : 'direct';
        const chatId = msg.crewId || (msg.senderId.toString() === myId.toString() ? msg.receiverId : msg.senderId);

        await StarredMessage.findOneAndUpdate(
            { userId: myId, messageId: id },
            { userId: myId, messageId: id, chatType, chatId, createdAt: new Date() },
            { upsert: true, new: true }
        );

        // Sync across viewer's own tabs only
        emitToUser(myId, "messageStarUpdated", {
            messageId: id.toString(),
            isStarred: true,
            chatId: chatId.toString()
        });

        return res.json({ success: true, message: "Message starred", isStarred: true, messageId: id.toString() });
    } catch (error) {
        console.error("starMessage error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Unstar a message (private to viewer, idempotent)
 * POST /api/messages/:id/unstar or DELETE /api/messages/:id/star
 */
export const unstarMessage = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const msg = await findVisibleMessage(id, myId, unlockToken);
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        await StarredMessage.findOneAndDelete({ userId: myId, messageId: id });

        const chatId = msg.crewId || (msg.senderId.toString() === myId.toString() ? msg.receiverId : msg.senderId);
        emitToUser(myId, "messageStarUpdated", {
            messageId: id.toString(),
            isStarred: false,
            chatId: chatId.toString()
        });

        return res.json({ success: true, message: "Message unstarred", isStarred: false, messageId: id.toString() });
    } catch (error) {
        console.error("unstarMessage error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get starred messages with cursor pagination and optional chatId filter
 * GET /api/messages/starred?cursor=...&limit=20&chatId=...
 */
export const getStarredMessages = async (req, res) => {
    try {
        const myId = req.user._id;
        const { cursor, chatId } = req.query;
        const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;

        let limit = parseInt(req.query.limit, 10);
        if (isNaN(limit) || limit < 1) limit = 20;
        else if (limit > 50) limit = 50;

        if (chatId) {
            if (!mongoose.Types.ObjectId.isValid(chatId)) {
                return res.status(400).json({ success: false, message: "Valid chat ID is required" });
            }
            if (await isChatLockedForUser(myId, chatId, unlockToken)) {
                return res.status(423).json({ success: false, message: "Chat is locked. Valid unlock token required.", locked: true });
            }
        }

        const starQuery = { userId: myId };
        if (chatId) {
            starQuery.chatId = new mongoose.Types.ObjectId(chatId.toString());
        }

        if (cursor) {
            if (!mongoose.Types.ObjectId.isValid(cursor)) {
                return res.status(400).json({ success: false, message: "Valid cursor ID is required" });
            }
            const cursorRecord = await StarredMessage.findById(cursor);
            if (!cursorRecord) {
                return res.status(400).json({ success: false, message: "Cursor not found" });
            }
            starQuery.$or = [
                { createdAt: { $lt: cursorRecord.createdAt } },
                { createdAt: cursorRecord.createdAt, _id: { $lt: cursorRecord._id } }
            ];
        }

        const rawStars = await StarredMessage.find(starQuery)
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit + 1);

        const hasMore = rawStars.length > limit;
        const pagedStars = hasMore ? rawStars.slice(0, limit) : rawStars;
        const nextCursor = hasMore && pagedStars.length > 0 ? pagedStars[pagedStars.length - 1]._id.toString() : null;

        const formattedItems = [];
        for (const star of pagedStars) {
            const verifiedMsg = await findVisibleMessage(star.messageId, myId, unlockToken);
            if (!verifiedMsg) {
                // Clean up orphaned star record lazily
                await StarredMessage.deleteOne({ _id: star._id });
                continue;
            }
            await verifiedMsg.populate("senderId", "fullName profilePic");

            let chatMeta = {};
            let formattedMsg = null;

            if (verifiedMsg.crewId) {
                const crew = await Crew.findById(verifiedMsg.crewId);
                chatMeta = {
                    _id: verifiedMsg.crewId.toString(),
                    name: crew?.name || "Crew Fleet",
                    fullName: crew?.name || "Crew Fleet",
                    avatar: crew?.image || crew?.flag || "🏴‍☠️",
                    isCrew: true,
                    isGroup: true
                };
                formattedMsg = formatCrewMessage(verifiedMsg, crew);
            } else {
                const senderIdStr = verifiedMsg.senderId?._id ? verifiedMsg.senderId._id.toString() : verifiedMsg.senderId?.toString();
                const receiverIdStr = verifiedMsg.receiverId?._id ? verifiedMsg.receiverId._id.toString() : verifiedMsg.receiverId?.toString();
                const otherId = senderIdStr === myId.toString() ? receiverIdStr : senderIdStr;
                const otherUser = await User.findById(otherId);
                const sanitized = otherUser ? sanitizeUserForViewer(otherUser, req.user) : {};

                chatMeta = {
                    _id: otherId,
                    name: otherUser?.fullName || "Pirate",
                    fullName: otherUser?.fullName || "Pirate",
                    avatar: sanitized.profilePic || "",
                    isCrew: false,
                    isGroup: false
                };
                formattedMsg = format1to1Message(verifiedMsg);
            }

            formattedMsg.isStarred = true;

            formattedItems.push({
                _id: star._id.toString(),
                messageId: star.messageId.toString(),
                message: formattedMsg,
                chat: chatMeta,
                createdAt: star.createdAt
            });
        }

        return res.json({
            success: true,
            messages: formattedItems,
            count: formattedItems.length,
            hasMore,
            nextCursor,
            serverTime: Date.now()
        });
    } catch (error) {
        console.error("getStarredMessages error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get disappearing messages setting for a conversation
 * GET /api/messages/settings/disappearing/:chatId
 */
export const getDisappearingSettingController = async (req, res) => {
    try {
        const { chatId } = req.params;
        const myId = req.user._id;

        let targetId = chatId;
        if (typeof chatId === 'string' && chatId.includes('_')) {
            const parts = chatId.split('_');
            if (parts.length === 2 && mongoose.Types.ObjectId.isValid(parts[0]) && mongoose.Types.ObjectId.isValid(parts[1])) {
                const myIdStr = myId.toString();
                if (parts[0] !== myIdStr && parts[1] !== myIdStr) {
                    return res.status(403).json({ success: false, message: "Forbidden: You are not a participant in this conversation" });
                }
                targetId = parts[0] === myIdStr ? parts[1] : parts[0];
            } else {
                return res.status(400).json({ success: false, message: "Valid chat ID is required" });
            }
        } else if (!mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        const crew = await Crew.findById(targetId);
        if (crew) {
            const { isMember, role } = getMemberRoleAndJoinedAt(crew, myId);
            if (!isMember) {
                return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
            }
            const canChange = role === 'Captain' || role === 'First Mate';
            const setting = await ConversationSettings.findOne({ crewId: targetId });
            return res.json({
                success: true,
                disappearingSeconds: setting?.disappearingSeconds || 0,
                changedBy: setting?.changedBy || null,
                changedAt: setting?.changedAt || null,
                canChange
            });
        }

        const targetUser = await User.findById(targetId);
        if (!targetUser) {
            return res.status(404).json({ success: false, message: "Chat not found" });
        }

        const isBlocked = await isBlockedEitherWay(myId, targetId);
        const pairKey = getDirectPairKey(myId, targetId);
        const setting = await ConversationSettings.findOne({ pairKey });

        return res.json({
            success: true,
            disappearingSeconds: setting?.disappearingSeconds || 0,
            changedBy: setting?.changedBy || null,
            changedAt: setting?.changedAt || null,
            canChange: !isBlocked
        });
    } catch (error) {
        console.error("getDisappearingSettingController error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Update disappearing messages setting for a conversation
 * PUT /api/messages/settings/disappearing/:chatId
 */
export const updateDisappearingSettingController = async (req, res) => {
    try {
        const { chatId } = req.params;
        const myId = req.user._id;
        const { disappearingSeconds } = req.body;

        let targetId = chatId;
        if (typeof chatId === 'string' && chatId.includes('_')) {
            const parts = chatId.split('_');
            if (parts.length === 2 && mongoose.Types.ObjectId.isValid(parts[0]) && mongoose.Types.ObjectId.isValid(parts[1])) {
                const myIdStr = myId.toString();
                if (parts[0] !== myIdStr && parts[1] !== myIdStr) {
                    return res.status(403).json({ success: false, message: "Forbidden: You are not a participant in this conversation" });
                }
                targetId = parts[0] === myIdStr ? parts[1] : parts[0];
            } else {
                return res.status(400).json({ success: false, message: "Valid chat ID is required" });
            }
        } else if (!mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        if (disappearingSeconds === undefined || disappearingSeconds === null) {
            return res.status(400).json({ success: false, message: "disappearingSeconds is required" });
        }

        const duration = Number(disappearingSeconds);
        const validStandard = [0, 86400, 604800, 7776000];

        if (duration === 30) {
            const dbName = mongoose.connection.name || '';
            if (isProduction() || !dbName.toLowerCase().includes('dev')) {
                return res.status(400).json({
                    success: false,
                    message: "The 30-second option is only allowed in development environment"
                });
            }
        } else if (!validStandard.includes(duration)) {
            return res.status(400).json({ success: false, message: "Invalid disappearing message duration" });
        }

        const crew = await Crew.findById(targetId);
        if (crew) {
            const { isMember, role } = getMemberRoleAndJoinedAt(crew, myId);
            if (!isMember) {
                return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
            }
            if (role !== 'Captain' && role !== 'First Mate') {
                return res.status(403).json({ success: false, message: "Forbidden: Only the Captain and First Mates can change disappearing messages" });
            }

            await ConversationSettings.findOneAndUpdate(
                { crewId: targetId },
                { crewId: targetId, disappearingSeconds: duration, changedBy: myId, changedAt: new Date() },
                { upsert: true, new: true }
            );

            const durationText = formatDurationLabel(duration);
            const actorName = req.user.fullName || "Captain";
            const sysText = duration > 0
                ? `${actorName} turned on disappearing messages. New messages will disappear after ${durationText}.`
                : `${actorName} turned off disappearing messages.`;

            const sysMsg = await Message.create({
                senderId: myId,
                crewId: targetId,
                senderRole: role,
                isSystem: true,
                text: sysText,
                expiresAt: null
            });

            const formattedCrewSys = formatCrewMessage(sysMsg, crew);

            io.to(`crew_${targetId}`).emit("disappearingUpdated", {
                crewId: targetId.toString(),
                disappearingSeconds: duration,
                changedBy: myId.toString()
            });
            io.to(`crew_${targetId}`).emit("newCrewMessage", formattedCrewSys);

            return res.json({
                success: true,
                disappearingSeconds: duration,
                changedAt: new Date(),
                message: sysText
            });
        }

        const targetUser = await User.findById(targetId);
        if (!targetUser) {
            return res.status(404).json({ success: false, message: "Chat not found" });
        }

        if (await isBlockedEitherWay(myId, targetId)) {
            return res.status(403).json({ success: false, message: "Blocked pirates cannot change conversation settings" });
        }

        const pairKey = getDirectPairKey(myId, targetId);
        await ConversationSettings.findOneAndUpdate(
            { pairKey },
            { pairKey, disappearingSeconds: duration, changedBy: myId, changedAt: new Date() },
            { upsert: true, new: true }
        );

        const durationText = formatDurationLabel(duration);
        const actorName = req.user.fullName || "Pirate";
        const sysText = duration > 0
            ? `${actorName} turned on disappearing messages. New messages will disappear after ${durationText}.`
            : `${actorName} turned off disappearing messages.`;

        const sysMsg = await Message.create({
            senderId: myId,
            receiverId: chatId,
            text: sysText,
            isSystem: true,
            expiresAt: null
        });

        const formattedSysMsg = format1to1Message(sysMsg);

        emitToUser(myId, "disappearingUpdated", {
            chatId: chatId.toString(),
            disappearingSeconds: duration,
            changedBy: myId.toString()
        });
        emitToUser(chatId, "disappearingUpdated", {
            chatId: myId.toString(),
            disappearingSeconds: duration,
            changedBy: myId.toString()
        });

        emitToUser(myId, "newMessage", formattedSysMsg);
        emitToUser(chatId, "newMessage", formattedSysMsg);

        return res.json({
            success: true,
            disappearingSeconds: duration,
            changedAt: new Date(),
            message: sysText
        });
    } catch (error) {
        console.error("updateDisappearingSettingController error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * GET /api/messages/settings/mute/:chatId
 * Returns the current mute status for the authenticated user and chat.
 */
export const getMuteSettingController = async (req, res) => {
    try {
        const myId = req.user._id;
        const { chatId } = req.params;

        if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        const settings = await ChatSettings.findOne({ userId: myId, chatId });
        return res.json({
            success: true,
            chatId: chatId.toString(),
            mutedUntil: settings?.mutedUntil || null,
            isMuted: isMuted(settings)
        });
    } catch (error) {
        console.error("getMuteSettingController error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * PUT /api/messages/settings/mute/:chatId
 * Updates the mute setting for the authenticated user and chat.
 * Strictly accepts only: "8 hours", "1 week", "always", or "unmute".
 * Returns 400 for any other value.
 */
export const updateMuteSettingController = async (req, res) => {
    try {
        const myId = req.user._id;
        const { chatId } = req.params;

        if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        const rawOption = req.body?.option !== undefined
            ? req.body.option
            : (req.body?.duration !== undefined
                ? req.body.duration
                : (req.body?.muteOption !== undefined ? req.body.muteOption : req.body?.mutedUntil));

        const parsed = parseMuteOption(rawOption);
        if (!parsed.valid) {
            return res.status(400).json({
                success: false,
                message: "Invalid mute option. Allowed options: 8 hours, 1 week, always, or unmute"
            });
        }

        // Determine if target chat is a Crew or a Direct User
        let chatType = "direct";
        const crew = await Crew.findById(chatId);
        if (crew) {
            const { isMember } = getMemberRoleAndJoinedAt(crew, myId);
            if (!isMember) {
                return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
            }
            chatType = "crew";
        } else {
            const recipient = await User.findById(chatId);
            if (!recipient) {
                return res.status(404).json({ success: false, message: "Chat recipient not found" });
            }
        }

        const updatedSettings = await ChatSettings.findOneAndUpdate(
            { userId: myId, chatId },
            {
                userId: myId,
                chatId,
                chatType,
                mutedUntil: parsed.mutedUntil
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        return res.json({
            success: true,
            chatId: chatId.toString(),
            mutedUntil: updatedSettings.mutedUntil,
            isMuted: isMuted(updatedSettings),
            message: parsed.mutedUntil ? `Chat muted for ${parsed.label}` : "Chat unmuted"
        });
    } catch (error) {
        console.error("updateMuteSettingController error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Pin a message in a direct or crew conversation (shared across participants, max 5 per chat)
 * POST /api/messages/:id/pin
 */
export const pinMessage = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const unlockToken = req.headers['x-chat-lock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const msg = await findVisibleMessage(id, myId, unlockToken);
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        if (msg.isSystem || msg.isDeletedForAll) {
            return res.status(400).json({ success: false, message: "Cannot pin system or deleted messages" });
        }

        let crew = null;
        if (msg.crewId) {
            crew = await Crew.findById(msg.crewId);
            if (!crew) {
                return res.status(404).json({ success: false, message: "Crew not found" });
            }
        } else {
            const otherUserId = msg.senderId.toString() === myId.toString() ? msg.receiverId : msg.senderId;
            if (await isBlockedEitherWay(myId, otherUserId)) {
                return res.status(403).json({ success: false, message: "Cannot pin message in a blocked conversation" });
            }
        }

        // Limit pinned messages per conversation to 5 (unpin oldest if limit exceeded)
        if (!msg.isPinned) {
            const chatScopeFilter = msg.crewId
                ? { crewId: msg.crewId, isPinned: true, isDeletedForAll: { $ne: true } }
                : {
                    $or: [
                        { senderId: msg.senderId, receiverId: msg.receiverId },
                        { senderId: msg.receiverId, receiverId: msg.senderId }
                    ],
                    crewId: { $in: [null, undefined] },
                    isPinned: true,
                    isDeletedForAll: { $ne: true }
                };

            const existingPinned = await Message.find(chatScopeFilter).sort({ pinnedAt: 1, createdAt: 1 });
            if (existingPinned.length >= 5) {
                const toUnpin = existingPinned.slice(0, existingPinned.length - 4);
                const unpinIds = toUnpin.map(m => m._id);
                await Message.updateMany(
                    { _id: { $in: unpinIds } },
                    { isPinned: false, pinnedBy: null, pinnedAt: null }
                );
            }
        }

        msg.isPinned = true;
        msg.pinnedBy = myId;
        msg.pinnedAt = new Date();
        await msg.save();

        await msg.populate("senderId", "fullName profilePic");
        await msg.populate("pinnedBy", "fullName");
        await msg.populate("reactions.userId", "_id fullName profilePic");

        const formattedMsg = crew ? formatCrewMessage(msg, crew) : format1to1Message(msg);
        formattedMsg.pinnedByName = req.user.fullName;

        const senderIdStr = msg.senderId?._id ? msg.senderId._id.toString() : msg.senderId?.toString();
        const receiverIdStr = msg.receiverId ? msg.receiverId.toString() : null;
        const crewIdStr = msg.crewId ? msg.crewId.toString() : null;

        const payload = {
            messageId: msg._id.toString(),
            isPinned: true,
            pinnedBy: myId.toString(),
            pinnedByName: req.user.fullName,
            pinnedAt: msg.pinnedAt,
            crewId: crewIdStr,
            senderId: senderIdStr,
            receiverId: receiverIdStr,
            pinnedMessage: formattedMsg
        };

        if (crewIdStr) {
            io.to(`crew_${crewIdStr}`).emit("messagePinUpdated", payload);
        } else {
            if (receiverIdStr) emitToUser(receiverIdStr, "messagePinUpdated", payload);
            if (senderIdStr) emitToUser(senderIdStr, "messagePinUpdated", payload);
        }

        return res.json({
            success: true,
            message: "Message pinned",
            isPinned: true,
            messageId: msg._id.toString(),
            pinnedMessage: formattedMsg
        });
    } catch (error) {
        console.error("pinMessage error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Unpin a message in a direct or crew conversation
 * POST /api/messages/:id/unpin or DELETE /api/messages/:id/pin
 */
export const unpinMessage = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const unlockToken = req.headers['x-chat-lock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
        const msg = await findVisibleMessage(id, myId, unlockToken);
        if (!msg) {
            return res.status(404).json({ success: false, message: "Message not found" });
        }

        if (!msg.crewId) {
            const otherUserId = msg.senderId.toString() === myId.toString() ? msg.receiverId : msg.senderId;
            if (await isBlockedEitherWay(myId, otherUserId)) {
                return res.status(403).json({ success: false, message: "Cannot unpin message in a blocked conversation" });
            }
        }

        msg.isPinned = false;
        msg.pinnedBy = null;
        msg.pinnedAt = null;
        await msg.save();

        const senderIdStr = msg.senderId?._id ? msg.senderId._id.toString() : msg.senderId?.toString();
        const receiverIdStr = msg.receiverId ? msg.receiverId.toString() : null;
        const crewIdStr = msg.crewId ? msg.crewId.toString() : null;

        const payload = {
            messageId: msg._id.toString(),
            isPinned: false,
            pinnedBy: null,
            pinnedByName: null,
            pinnedAt: null,
            crewId: crewIdStr,
            senderId: senderIdStr,
            receiverId: receiverIdStr,
            pinnedMessage: null
        };

        if (crewIdStr) {
            io.to(`crew_${crewIdStr}`).emit("messagePinUpdated", payload);
        } else {
            if (receiverIdStr) emitToUser(receiverIdStr, "messagePinUpdated", payload);
            if (senderIdStr) emitToUser(senderIdStr, "messagePinUpdated", payload);
        }

        return res.json({
            success: true,
            message: "Message unpinned",
            isPinned: false,
            messageId: msg._id.toString()
        });
    } catch (error) {
        console.error("unpinMessage error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get active pinned messages for a direct or crew conversation
 * GET /api/messages/pinned/:chatId
 */
export const getPinnedMessages = async (req, res) => {
    try {
        const { chatId } = req.params;
        const myId = req.user._id;

        if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        const chatSettings = await getChatSettings(myId, chatId);
        const clearedAt = chatSettings?.clearedAt || null;

        let visibleFilter;
        const crew = await Crew.findById(chatId);
        if (crew) {
            const { isMember, joinedAt } = getMemberRoleAndJoinedAt(crew, myId);
            if (!isMember) {
                return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
            }
            visibleFilter = buildVisibleMessageFilter(
                myId,
                { crewId: chatId, chatType: 'crew', joinedAt, clearedAt },
                { excludeDeletedForAll: true }
            );
        } else {
            const otherUser = await User.findById(chatId).select('_id');
            if (!otherUser) {
                return res.status(404).json({ success: false, message: "Conversation not found" });
            }
            visibleFilter = buildVisibleMessageFilter(
                myId,
                { otherUserId: chatId, chatType: 'direct', clearedAt },
                { excludeDeletedForAll: true }
            );
        }

        const rawPinned = await Message.find({
            $and: [visibleFilter, { isPinned: true }]
        })
            .populate("senderId", "fullName profilePic")
            .populate("pinnedBy", "fullName")
            .populate("reactions.userId", "_id fullName profilePic")
            .sort({ pinnedAt: -1, createdAt: -1 })
            .limit(5);

        const pinnedMessages = rawPinned.map((m) => {
            const formatted = crew ? formatCrewMessage(m, crew) : format1to1Message(m);
            formatted.pinnedByName = m.pinnedBy?.fullName || null;
            return formatted;
        });

        return res.json({
            success: true,
            chatId: chatId.toString(),
            pinnedMessages,
            serverTime: Date.now()
        });
    } catch (error) {
        console.error("getPinnedMessages error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Format a ChatSettings doc cleanly for client state
const formatChatSettingsEntry = (s) => ({
    chatId: s.chatId.toString(),
    chatType: s.chatType || 'direct',
    isArchived: Boolean(s.isArchived),
    archivedAt: s.archivedAt || null,
    isPinned: Boolean(s.isPinned),
    pinnedAt: s.pinnedAt || null,
    isFavourite: Boolean(s.isFavourite),
    isLocked: Boolean(s.isLocked),
    lockedAt: s.lockedAt || null,
    markedUnread: Boolean(s.markedUnread),
    clearedAt: s.clearedAt || null,
    mutedUntil: s.mutedUntil || null,
    isMuted: isMuted(s)
});

/**
 * GET /api/messages/settings/chat
 * Returns all per-chat settings (archive, pin, favourite, lock, mute, unread, cleared) for current user
 */
export const getAllChatSettingsController = async (req, res) => {
    try {
        const myId = req.user._id;
        const docs = await ChatSettings.find({ userId: myId });
        const settings = {};
        for (const doc of docs) {
            settings[doc.chatId.toString()] = formatChatSettingsEntry(doc);
        }
        return res.json({ success: true, settings });
    } catch (error) {
        console.error("getAllChatSettingsController error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * PUT /api/messages/settings/chat/:chatId
 * Performs chat-level actions: archive, unarchive, pin, unpin, favourite, unfavourite,
 * mark_unread, mark_read, clear, lock, unlock_remove
 */
export const updateChatActionController = async (req, res) => {
    try {
        const myId = req.user._id;
        const { chatId } = req.params;
        const { action, pin } = req.body || {};

        if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        const ALLOWED_ACTIONS = [
            'archive', 'unarchive',
            'pin', 'unpin',
            'favourite', 'unfavourite',
            'mark_unread', 'mark_read',
            'clear',
            'lock', 'unlock_remove'
        ];
        if (!action || !ALLOWED_ACTIONS.includes(action)) {
            return res.status(400).json({ success: false, message: "Invalid chat action" });
        }

        // Verify target chat exists and user has access
        let chatType = "direct";
        const crew = await Crew.findById(chatId);
        if (crew) {
            const { isMember } = getMemberRoleAndJoinedAt(crew, myId);
            if (!isMember) {
                return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
            }
            chatType = "crew";
        } else {
            const recipient = await User.findById(chatId).select('_id');
            if (!recipient) {
                return res.status(404).json({ success: false, message: "Conversation not found" });
            }
        }

        const existing = await ChatSettings.findOne({ userId: myId, chatId });
        const updateFields = { userId: myId, chatId, chatType };

        if (action === 'archive') {
            updateFields.isArchived = true;
            updateFields.archivedAt = new Date();
        } else if (action === 'unarchive') {
            updateFields.isArchived = false;
            updateFields.archivedAt = null;
        } else if (action === 'pin') {
            updateFields.isPinned = true;
            updateFields.pinnedAt = new Date();
        } else if (action === 'unpin') {
            updateFields.isPinned = false;
            updateFields.pinnedAt = null;
        } else if (action === 'favourite') {
            updateFields.isFavourite = true;
        } else if (action === 'unfavourite') {
            updateFields.isFavourite = false;
        } else if (action === 'mark_unread') {
            updateFields.markedUnread = true;
        } else if (action === 'mark_read') {
            updateFields.markedUnread = false;
        } else if (action === 'clear') {
            updateFields.clearedAt = new Date();
            updateFields.markedUnread = false;
        } else if (action === 'lock') {
            if (!pin || typeof pin !== 'string' || !/^\d{4}$/.test(pin.trim())) {
                return res.status(400).json({ success: false, message: "A 4-digit numeric PIN is required to lock this chat" });
            }
            const salt = await bcrypt.genSalt(10);
            updateFields.lockPinHash = await bcrypt.hash(pin.trim(), salt);
            updateFields.isLocked = true;
            updateFields.lockedAt = new Date();
        } else if (action === 'unlock_remove') {
            if (existing?.isLocked && existing?.lockPinHash) {
                if (!pin || typeof pin !== 'string') {
                    return res.status(400).json({ success: false, message: "Enter your 4-digit PIN to unlock this chat" });
                }
                const matches = await bcrypt.compare(pin.trim(), existing.lockPinHash);
                if (!matches) {
                    return res.status(401).json({ success: false, message: "Incorrect PIN" });
                }
            }
            updateFields.isLocked = false;
            updateFields.lockedAt = null;
            updateFields.lockPinHash = null;
        }

        const updated = await ChatSettings.findOneAndUpdate(
            { userId: myId, chatId },
            updateFields,
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        return res.json({
            success: true,
            action,
            settings: formatChatSettingsEntry(updated)
        });
    } catch (error) {
        console.error("updateChatActionController error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * POST /api/messages/settings/chat/:chatId/verify-pin
 * Verifies the 4-digit PIN for a locked chat and issues a short-lived unlock token
 */
export const verifyChatPinController = async (req, res) => {
    try {
        const myId = req.user._id;
        const { chatId } = req.params;
        const { pin } = req.body || {};

        if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) {
            return res.status(400).json({ success: false, message: "Valid chat ID is required" });
        }

        const settings = await ChatSettings.findOne({ userId: myId, chatId });
        if (!settings || !settings.isLocked) {
            return res.json({
                success: true,
                unlockToken: createUnlockToken(myId, chatId, '1h')
            });
        }

        if (!pin || typeof pin !== 'string') {
            return res.status(400).json({ success: false, message: "PIN is required" });
        }

        if (settings.lockPinHash) {
            const valid = await bcrypt.compare(pin.trim(), settings.lockPinHash);
            if (!valid) {
                return res.status(401).json({ success: false, message: "Incorrect PIN" });
            }
        }

        const unlockToken = createUnlockToken(myId, chatId, '1h');
        return res.json({ success: true, unlockToken });
    } catch (error) {
        console.error("verifyChatPinController error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/messages/mark-all-read
export const markAllMessagesAsRead = async (req, res) => {
    try {
        const myId = req.user._id;
        const now = new Date();

        // 1. Clear 1-to-1 unseen messages received by me
        await Message.updateMany(
            {
                receiverId: myId,
                seen: false,
                isBlockedDelivery: { $ne: true },
                deletedFor: { $ne: myId },
                isDeletedForAll: { $ne: true }
            },
            {
                $set: { seen: true, seenAt: now, status: "seen" }
            }
        );

        // 2. Clear crew unseen messages for crews the user belongs to
        const userCrews = await Crew.find({ "members.user": myId }).select("_id").lean();
        if (userCrews.length > 0) {
            const crewIds = userCrews.map(c => c._id);
            await Message.updateMany(
                {
                    crewId: { $in: crewIds },
                    seenBy: { $ne: myId },
                    isDeletedForAll: { $ne: true }
                },
                {
                    $addToSet: { seenBy: myId }
                }
            );
        }

        // 3. Clear any manual markedUnread flags in ChatSettings
        await ChatSettings.updateMany(
            { userId: myId, markedUnread: true },
            { $set: { markedUnread: false } }
        );

        return res.json({ success: true, message: "All chats marked as read" });
    } catch (error) {
        console.error("markAllMessagesAsRead error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/messages/:id/vote — Toggle user's vote on a poll message
export const votePoll = async (req, res) => {
    try {
        const { id } = req.params;
        const { optionIndex } = req.body;
        const myId = req.user._id;
        const myIdStr = myId.toString();

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid poll message ID is required" });
        }

        const msg = await Message.findById(id);
        if (!msg || msg.isDeletedForAll) {
            return res.status(404).json({ success: false, message: "Poll message not found" });
        }
        if (msg.messageType !== "poll" || !msg.pollData || !Array.isArray(msg.pollData.options)) {
            return res.status(400).json({ success: false, message: "Message is not an active poll" });
        }

        const idx = Number(optionIndex);
        if (!Number.isInteger(idx) || idx < 0 || idx >= msg.pollData.options.length) {
            return res.status(400).json({ success: false, message: "Valid option index is required" });
        }

        if (msg.crewId) {
            const crew = await Crew.findById(msg.crewId);
            if (!crew) return res.status(404).json({ success: false, message: "Crew not found" });
            const isCap = (crew.captain?._id || crew.captain)?.toString() === myIdStr;
            const isMem = (crew.members || []).some(m => (m.user?._id || m.user)?.toString() === myIdStr);
            if (!isCap && !isMem) {
                return res.status(403).json({ success: false, message: "Forbidden" });
            }
        } else {
            const sId = msg.senderId?.toString();
            const rId = msg.receiverId?.toString();
            if (sId !== myIdStr && rId !== myIdStr) {
                return res.status(403).json({ success: false, message: "Forbidden" });
            }
        }

        const currentOption = msg.pollData.options[idx];
        const alreadyVoted = (currentOption.votes || []).some(v => v.toString() === myIdStr);

        if (!msg.pollData.allowMultiple) {
            msg.pollData.options.forEach((opt) => {
                opt.votes = (opt.votes || []).filter(v => v.toString() !== myIdStr);
            });
            if (!alreadyVoted) {
                currentOption.votes.push(myId);
            }
        } else {
            if (alreadyVoted) {
                currentOption.votes = currentOption.votes.filter(v => v.toString() !== myIdStr);
            } else {
                currentOption.votes.push(myId);
            }
        }

        msg.markModified("pollData");
        await msg.save();

        const formattedPoll = {
            question: msg.pollData.question,
            allowMultiple: Boolean(msg.pollData.allowMultiple),
            options: msg.pollData.options.map(opt => ({
                text: opt.text,
                votes: (opt.votes || []).map(v => v.toString())
            }))
        };

        const payload = {
            messageId: msg._id.toString(),
            pollData: formattedPoll
        };

        if (msg.crewId) {
            io.to(`crew_${msg.crewId.toString()}`).emit("pollUpdated", payload);
        } else {
            emitToUser(msg.senderId.toString(), "pollUpdated", payload);
            if (msg.receiverId && msg.receiverId.toString() !== msg.senderId.toString()) {
                emitToUser(msg.receiverId.toString(), "pollUpdated", payload);
            }
        }

        return res.json({ success: true, ...payload });
    } catch (error) {
        console.error("votePoll error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};