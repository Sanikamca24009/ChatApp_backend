import mongoose from "mongoose";
import Crew from "../models/Crew.js";
import Message from "../models/Message.js";
import User from "../models/User.js";
import ConversationSettings from "../models/ConversationSettings.js";
import cloudinary from "../lib/cloudinary.js";
import { verifyCloudinaryMediaBatch, ALLOWED_IMAGE_FORMATS, MAX_IMAGE_SIZE } from "../lib/mediaValidator.js";
import { io, userSocketMap, emitToUser, isUserOnline } from "../server.js";
import { sanitizeUserForViewer } from "../lib/privacyHelper.js";
import { getBlockedUserIds, getBlockedByUserIds } from "../lib/blockHelper.js";
import { buildVisibleMessageFilter, getChatSettings, getUserChatSettingsMap, findVisibleMessage, attachIsStarredToMessages } from "../lib/visibilityHelper.js";
import { sendPushForMessage } from "../lib/pushService.js";
import { normalizeSpecialPayload } from "./messageController.js";

// Helper to determine member role and joinedAt for access boundaries
export const getMemberRoleAndJoinedAt = (crew, userId) => {
    const uIdStr = userId?.toString();
    if (!uIdStr || !crew) return { isMember: false, role: null, joinedAt: null, memberEntry: null };

    const captainIdStr = crew.captain?._id ? crew.captain._id.toString() : crew.captain?.toString();
    const isCaptain = captainIdStr === uIdStr;

    const memberEntry = (crew.members || []).find(m => {
        const mId = m.user?._id ? m.user._id.toString() : m.user?.toString();
        return mId === uIdStr;
    });

    if (!isCaptain && !memberEntry) {
        return { isMember: false, role: null, joinedAt: null, memberEntry: null };
    }

    const role = isCaptain ? "Captain" : (memberEntry?.role || "Crewmate");
    const joinedAt = memberEntry?.joinedAt || crew.createdAt || new Date(0);

    return {
        isMember: true,
        role,
        joinedAt,
        memberEntry
    };
};

// Helper to format crew object for frontend compatibility with privacy and block masking
export const formatCrewResponse = (crew, viewerUser = null, blockedUserIdsSet = null) => {
    const rawCrew = crew.toObject ? crew.toObject() : crew;
    return {
        _id: rawCrew._id.toString(),
        name: rawCrew.name,
        fullName: rawCrew.name, // matched frontend expectations
        description: rawCrew.description || "",
        flag: rawCrew.flag || '🏴‍☠️',
        emblem: rawCrew.image || rawCrew.flag || '🏴‍☠️',
        image: rawCrew.image || null,
        imagePublicId: rawCrew.imagePublicId || null,
        captain: rawCrew.captain ? (() => {
            const cap = rawCrew.captain;
            const capId = cap._id ? cap._id.toString() : cap.toString();
            const isBlocked = blockedUserIdsSet ? blockedUserIdsSet.has(capId) : false;
            const sanitized = viewerUser ? sanitizeUserForViewer(cap, viewerUser, isBlocked) : cap;
            const capObj = {
                _id: capId,
                fullName: cap.fullName || 'Captain'
            };
            if (sanitized.profilePic !== undefined) capObj.profilePic = sanitized.profilePic;
            if (sanitized.bio !== undefined) capObj.bio = sanitized.bio;
            return capObj;
        })() : null,
        members: (rawCrew.members || []).map(m => {
            const u = m.user || {};
            const uId = u._id ? u._id.toString() : (m.user ? m.user.toString() : '');
            const isBlocked = blockedUserIdsSet ? blockedUserIdsSet.has(uId) : false;
            const sanitized = viewerUser ? sanitizeUserForViewer(u, viewerUser, isBlocked) : u;
            const memberObj = {
                _id: uId,
                fullName: u.fullName || 'Crewmate',
                role: m.role || 'Crewmate',
                joinedAt: m.joinedAt || rawCrew.createdAt || new Date(0)
            };
            if (sanitized.profilePic !== undefined) memberObj.profilePic = sanitized.profilePic;
            if (sanitized.bio !== undefined) memberObj.bio = sanitized.bio;
            return memberObj;
        }),
        isGroup: true,
        isCrew: true,
        createdAt: rawCrew.createdAt,
        updatedAt: rawCrew.updatedAt,
    };
};

// Helper to create and broadcast a system message
export const createCrewSystemMessage = async (crewId, text, actorId) => {
    try {
        const sysMsg = await Message.create({
            senderId: actorId,
            crewId,
            senderRole: "System",
            isSystem: true,
            text,
            status: "sent",
            seen: true,
            seenBy: [actorId] // Seen by actor so it does NOT increase unread badge for them
        });

        const formatted = {
            _id: sysMsg._id.toString(),
            crewId: crewId.toString(),
            senderId: actorId.toString(),
            senderName: "System",
            senderRole: "System",
            text,
            isSystem: true,
            createdAt: sysMsg.createdAt,
            status: "sent",
            seen: true,
            seenBy: [actorId.toString()]
        };

        // Touch crew updatedAt
        await Crew.findByIdAndUpdate(crewId, { updatedAt: new Date() });

        // Broadcast to crew room
        io.to(`crew_${crewId}`).emit("newCrewMessage", formatted);

        return formatted;
    } catch (err) {
        console.error("createCrewSystemMessage error:", err);
        return null;
    }
};

// Helper to verify Cloudinary icon upload (same logic as profile pic verification)
export const verifyCrewIconUpload = async (iconUrl, userId) => {
    if (!iconUrl || typeof iconUrl !== "string") {
        return { valid: false, message: "Icon URL must be a valid string" };
    }
    if (iconUrl.startsWith("data:")) {
        return { valid: false, message: "Direct signed upload required for crew icon. Base64 is not permitted." };
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(iconUrl);
    } catch (err) {
        return { valid: false, message: "Invalid icon URL format" };
    }

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    if (parsedUrl.hostname !== "res.cloudinary.com") {
        return { valid: false, message: "Icon URL must be hosted on res.cloudinary.com" };
    }

    if (cloudName && !parsedUrl.pathname.startsWith(`/${cloudName}/`)) {
        return { valid: false, message: `Icon does not belong to authorized Cloudinary cloud (${cloudName})` };
    }

    const expectedFolderPrefix = `strawchat/${userId}/`;
    const uploadIdx = parsedUrl.pathname.indexOf("/upload/");
    if (uploadIdx === -1) {
        return { valid: false, message: "Invalid Cloudinary upload URL path" };
    }

    const afterUpload = parsedUrl.pathname.slice(uploadIdx + "/upload/".length);
    const folderIdx = afterUpload.indexOf(expectedFolderPrefix);
    if (folderIdx === -1) {
        return { valid: false, message: "Crew icon must belong to the authenticated user's folder" };
    }

    const publicIdWithExt = afterUpload.slice(folderIdx);
    const publicId = publicIdWithExt.replace(/\.[a-zA-Z0-9]+$/, "");

    if (!publicId.startsWith(expectedFolderPrefix)) {
        return { valid: false, message: "Crew icon public ID does not match the authenticated user's folder" };
    }

    let resource;
    try {
        resource = await cloudinary.api.resource(publicId, {
            resource_type: "image",
            type: "upload"
        });
    } catch (apiErr) {
        return { valid: false, message: `Cloudinary asset verification failed: ${apiErr.message || "Asset not found"}` };
    }

    if (!resource || resource.public_id !== publicId) {
        return { valid: false, message: "Verified public ID does not match requested asset" };
    }

    if (resource.resource_type !== "image") {
        return { valid: false, message: "Crew icon must be an image resource" };
    }

    const verifiedFormat = (resource.format || "").toLowerCase();
    if (verifiedFormat && !ALLOWED_IMAGE_FORMATS.includes(verifiedFormat)) {
        return { valid: false, message: `Disallowed icon format (.${verifiedFormat}). Allowed: ${ALLOWED_IMAGE_FORMATS.join(", ")}` };
    }

    if (resource.bytes && resource.bytes > MAX_IMAGE_SIZE) {
        return { valid: false, message: `Crew icon exceeds 10MB limit (${(resource.bytes / (1024 * 1024)).toFixed(1)}MB)` };
    }

    return {
        valid: true,
        secure_url: resource.secure_url,
        public_id: resource.public_id
    };
};

// Assemble / Create a new Crew
export const createCrew = async (req, res) => {
    try {
        const { name, flag, members, description } = req.body;
        const captainId = req.user._id;

        if (!name || typeof name !== "string" || !name.trim()) {
            return res.status(400).json({ success: false, message: "Crew name is required (1-40 characters)" });
        }
        const trimmedName = name.trim();
        if (trimmedName.length > 40) {
            return res.status(400).json({ success: false, message: "Crew name cannot exceed 40 characters" });
        }

        let cleanDescription = "";
        if (description !== undefined && description !== null) {
            if (typeof description !== "string") {
                return res.status(400).json({ success: false, message: "Description must be a string" });
            }
            if (description.trim().length > 200) {
                return res.status(400).json({ success: false, message: "Crew description cannot exceed 200 characters" });
            }
            cleanDescription = description.trim();
        }

        // Validate mutual follows for initial members
        const currentUser = await User.findById(captainId).select("following followers");
        const myFollowing = (currentUser?.following || []).map(id => id.toString());
        const myFollowers = (currentUser?.followers || []).map(id => id.toString());
        const mutualFollowSet = new Set(myFollowing.filter(id => myFollowers.includes(id)));

        const memberUserIds = Array.isArray(members) ? members : [];
        const validMemberIds = [];

        for (const uid of memberUserIds) {
            if (mongoose.Types.ObjectId.isValid(uid)) {
                const uidStr = uid.toString();
                if (uidStr !== captainId.toString() && mutualFollowSet.has(uidStr)) {
                    validMemberIds.push(uidStr);
                }
            }
        }

        const uniqueMemberIds = Array.from(new Set([captainId.toString(), ...validMemberIds])).slice(0, 50);

        const now = new Date();
        const membersArray = uniqueMemberIds.map(uid => ({
            user: uid,
            role: uid === captainId.toString() ? "Captain" : "Crewmate",
            joinedAt: now
        }));

        const crew = await Crew.create({
            name: trimmedName,
            description: cleanDescription,
            flag: flag || '🏴‍☠️',
            captain: captainId,
            members: membersArray
        });

        // Populate captain & member users
        const populatedCrew = await Crew.findById(crew._id)
            .populate("captain", "fullName profilePic bio")
            .populate("members.user", "fullName profilePic bio");

        const formatted = formatCrewResponse(populatedCrew);

        // Inaugural welcome message
        const captainName = req.user.fullName || "Captain";
        const otherMembersNames = formatted.members
            .filter(m => m._id !== captainId.toString())
            .map(m => m.fullName);
        const welcomeRoster = otherMembersNames.length > 0 ? otherMembersNames.join(", ") : "all pirates";
        const inauguralText = `${formatted.flag} Crew "${formatted.name}" assembled! 👑 Captain ${captainName} welcomes ${welcomeRoster} aboard! Let's set sail! ⛵`;

        const inauguralMsg = await Message.create({
            senderId: captainId,
            crewId: crew._id,
            senderRole: "Captain",
            isSystem: true,
            text: inauguralText,
            seen: true,
            seenBy: [captainId]
        });

        const formattedMsg = {
            _id: inauguralMsg._id.toString(),
            crewId: crew._id.toString(),
            senderId: captainId.toString(),
            senderName: captainName,
            senderPic: req.user.profilePic || null,
            senderRole: "Captain",
            text: inauguralText,
            isSystem: true,
            createdAt: inauguralMsg.createdAt,
            seen: true
        };

        // Notify all online crew members via Socket.IO
        formatted.members.forEach(member => {
            emitToUser(member._id, "newCrew", formatted);
            const socketSet = userSocketMap[member._id];
            if (socketSet) {
                socketSet.forEach(sockId => {
                    const sock = io.sockets.sockets.get(sockId);
                    if (sock) sock.join(`crew_${crew._id}`);
                });
            }
        });

        // Emit inaugural message to room
        io.to(`crew_${crew._id}`).emit("newCrewMessage", formattedMsg);

        res.json({ success: true, crew: formatted, inauguralMsg: formattedMsg });
    } catch (error) {
        console.error("createCrew error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Get all crews the current user belongs to
export const getUserCrews = async (req, res) => {
    try {
        const userId = req.user._id;
        const crews = await Crew.find({
            $or: [
                { captain: userId },
                { "members.user": userId }
            ]
        })
        .populate("captain", "fullName profilePic bio")
        .populate("members.user", "fullName profilePic bio")
        .sort({ updatedAt: -1 });

        const chatSettingsMap = await getUserChatSettingsMap(userId);
        const unseenMessages = {};
        const lastMessages = {};
        const unreadMentions = {};
        const firstUnreadMention = {};

        const promises = crews.map(async (c) => {
            const memberEntry = (c.members || []).find(m => m.user?._id?.toString() === userId.toString() || m.user?.toString() === userId.toString());
            const joinedAt = memberEntry?.joinedAt || c.createdAt || new Date(0);
            const settings = chatSettingsMap.get(c._id.toString());
            const clearedAt = settings?.clearedAt || null;

            const unreadFilter = buildVisibleMessageFilter(
                userId,
                { crewId: c._id, chatType: 'crew', joinedAt, clearedAt },
                { excludeDeletedForAll: true }
            );

            const unseenCount = await Message.countDocuments({
                $and: [
                    { seenBy: { $ne: userId } },
                    unreadFilter
                ]
            });
            unseenMessages[c._id.toString()] = unseenCount;

            const mentionCount = await Message.countDocuments({
                $and: [
                    { mentions: userId, seenBy: { $ne: userId } },
                    unreadFilter
                ]
            });
            unreadMentions[c._id.toString()] = mentionCount;

            if (mentionCount > 0) {
                const firstMention = await Message.findOne({
                    $and: [
                        { mentions: userId, seenBy: { $ne: userId } },
                        unreadFilter
                    ]
                }).sort({ createdAt: 1 }).select("_id");
                firstUnreadMention[c._id.toString()] = firstMention ? firstMention._id.toString() : null;
            } else {
                firstUnreadMention[c._id.toString()] = null;
            }

            const baseConvFilter = buildVisibleMessageFilter(
                userId,
                { crewId: c._id, chatType: 'crew', joinedAt, clearedAt },
                { excludeDeletedForAll: false }
            );

            const anyMsg = await Message.findOne(baseConvFilter).sort({ createdAt: -1 });

            if (anyMsg) {
                const visibleFilter = buildVisibleMessageFilter(
                    userId,
                    { crewId: c._id, chatType: 'crew', joinedAt, clearedAt },
                    { excludeDeletedForAll: true }
                );

                const lastVisibleMsg = await Message.findOne(visibleFilter)
                .populate("senderId", "fullName")
                .sort({ createdAt: -1 });

                if (lastVisibleMsg) {
                    lastMessages[c._id.toString()] = {
                        _id: lastVisibleMsg._id.toString(),
                        crewId: c._id.toString(),
                        senderId: lastVisibleMsg.senderId?._id ? lastVisibleMsg.senderId._id.toString() : lastVisibleMsg.senderId?.toString(),
                        senderName: lastVisibleMsg.senderId?.fullName || "Crewmate",
                        text: lastVisibleMsg.text,
                        image: lastVisibleMsg.image,
                        messageType: lastVisibleMsg.messageType || (lastVisibleMsg.image ? 'image' : 'text'),
                        mediaUrl: lastVisibleMsg.mediaUrl,
                        fileName: lastVisibleMsg.fileName,
                        duration: lastVisibleMsg.duration || 0,
                        isSystem: Boolean(lastVisibleMsg.isSystem),
                        editedAt: lastVisibleMsg.editedAt,
                        createdAt: lastVisibleMsg.createdAt,
                    };
                } else {
                    lastMessages[c._id.toString()] = {
                        _id: anyMsg._id.toString(),
                        crewId: c._id.toString(),
                        senderId: anyMsg.senderId?.toString(),
                        senderName: "Crewmate",
                        text: "🚫 Message deleted",
                        image: null,
                        isSystem: Boolean(anyMsg.isSystem),
                        createdAt: anyMsg.createdAt,
                    };
                }
            }
        });

        await Promise.all(promises);
        const myBlockedIds = await getBlockedUserIds(userId);
        const blockedByOthersIds = await getBlockedByUserIds(userId);
        const blockedSet = new Set([...myBlockedIds, ...blockedByOthersIds]);

        const formattedCrews = crews.map(c => formatCrewResponse(c, req.user, blockedSet));

        res.json({ success: true, crews: formattedCrews, unseenMessages, lastMessages, unreadMentions, firstUnreadMention });
    } catch (error) {
        console.error("getUserCrews error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Helper to format a single crew message
export const formatCrewMessage = (msg, crew) => {
    const isDeleted = Boolean(msg.isDeletedForAll);
    const isReplyExpired = Boolean(msg.replyTo?.expiresAt && new Date(msg.replyTo.expiresAt) <= new Date()) || msg.replyTo?.text === "This message disappeared";
    const isReplyDeleted = Boolean(msg.replyTo?.isDeletedForAll || msg.replyTo?.text === "This message lost at sea" || msg.replyTo?.text === "This message was lost at sea");
    const replyUnavailable = isReplyExpired || isReplyDeleted;

    return {
        _id: msg._id.toString(),
        crewId: msg.crewId.toString(),
        senderId: msg.senderId ? (msg.senderId._id ? msg.senderId._id.toString() : msg.senderId.toString()) : null,
        senderName: msg.senderId?.fullName || (msg.isSystem ? "System" : "Crewmate"),
        senderPic: msg.senderId?.profilePic || null,
        senderRole: msg.senderRole || (crew?.captain?.toString() === msg.senderId?._id?.toString() ? "Captain" : "Crewmate"),
        text: isDeleted ? "This message was lost at sea" : msg.text,
        image: isDeleted ? null : (msg.image || (msg.messageType === 'image' ? msg.mediaUrl : null)),
        messageType: isDeleted ? 'text' : (msg.messageType || (msg.image ? 'image' : 'text')),
        mediaUrl: isDeleted ? null : (msg.mediaUrl || msg.image || null),
        mediaPublicId: isDeleted ? null : (msg.mediaPublicId || null),
        fileName: isDeleted ? null : (msg.fileName || null),
        fileSize: isDeleted ? null : (msg.fileSize || null),
        mimeType: isDeleted ? null : (msg.mimeType || null),
        duration: isDeleted ? null : (msg.duration || 0),
        waveform: isDeleted ? [] : (msg.waveform || []),
        playedBy: (msg.playedBy || []).map(id => id.toString()),
        contactData: isDeleted ? null : (msg.contactData || null),
        pollData: (!isDeleted && msg.pollData && Array.isArray(msg.pollData.options)) ? {
            question: msg.pollData.question || "",
            allowMultiple: Boolean(msg.pollData.allowMultiple),
            options: msg.pollData.options.map(opt => ({
                text: opt.text,
                votes: (opt.votes || []).map(v => (v?._id ? v._id.toString() : v.toString()))
            }))
        } : null,
        stickerEmoji: isDeleted ? null : (msg.stickerEmoji || null),
        stickerUrl: isDeleted ? null : (msg.stickerUrl || null),
        isForwarded: Boolean(msg.isForwarded),
        isSystem: Boolean(msg.isSystem),
        isPinned: isDeleted ? false : Boolean(msg.isPinned),
        pinnedBy: isDeleted ? null : (msg.pinnedBy ? (msg.pinnedBy._id ? msg.pinnedBy._id.toString() : msg.pinnedBy.toString()) : null),
        pinnedAt: isDeleted ? null : (msg.pinnedAt || null),
        isDeletedForAll: isDeleted,
        expiresAt: msg.expiresAt || null,
        editedAt: msg.editedAt,
        reactions: msg.reactions || [],
        replyTo: msg.replyTo ? {
            _id: msg.replyTo._id.toString(),
            senderId: msg.replyTo.senderId ? (msg.replyTo.senderId._id ? msg.replyTo.senderId._id.toString() : msg.replyTo.senderId.toString()) : null,
            senderName: msg.replyTo.senderId?.fullName || "Pirate",
            text: isReplyExpired ? "This message disappeared" : (isReplyDeleted ? "This message was lost at sea" : msg.replyTo.text),
            image: replyUnavailable ? null : (msg.replyTo.image || (msg.replyTo.messageType === 'image' ? msg.replyTo.mediaUrl : null)),
            messageType: replyUnavailable ? 'text' : (msg.replyTo.messageType || (msg.replyTo.image ? 'image' : 'text')),
            mediaUrl: replyUnavailable ? null : msg.replyTo.mediaUrl,
            fileName: replyUnavailable ? null : msg.replyTo.fileName,
            duration: replyUnavailable ? null : (msg.replyTo.duration || 0),
            waveform: replyUnavailable ? [] : (msg.replyTo.waveform || []),
            isDeletedForAll: isReplyDeleted,
            isExpired: isReplyExpired,
            createdAt: msg.replyTo.createdAt
        } : null,
        createdAt: msg.createdAt,
        status: msg.status || 'sent',
        statusReply: null,
        seen: true,
        seenBy: (msg.seenBy || []).map(id => id.toString()),
        mentions: (msg.mentions || []).map(id => (id._id ? id._id.toString() : id.toString())),
        isEveryoneMention: Boolean(msg.isEveryoneMention),
        readReceipts: (msg.readReceipts || []).map(r => ({ user: r.user?.toString(), readAt: r.readAt })),
        deliveryReceipts: (msg.deliveryReceipts || []).map(d => ({ user: d.user?.toString(), deliveredAt: d.deliveredAt }))
    };
};

// Get messages for a specific crew with cursor-based pagination and joinedAt boundary
export const getCrewMessages = async (req, res) => {
    try {
        const { crewId } = req.params;
        const userId = req.user._id;
        const { before } = req.query;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }

        // Verify user is in crew and get their joinedAt timestamp
        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember, joinedAt } = getMemberRoleAndJoinedAt(crew, userId);
        if (!isMember) {
            return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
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
                    { createdAt: { $lt: beforeMsg.createdAt, $gte: joinedAt } },
                    { createdAt: beforeMsg.createdAt, _id: { $lt: beforeMsg._id } }
                ]
            };
        }

        const chatSettings = await getChatSettings(userId, crewId);
        const clearedAt = chatSettings?.clearedAt || null;

        const visibleFilter = buildVisibleMessageFilter(
            userId,
            { crewId, chatType: 'crew', joinedAt, clearedAt },
            { excludeDeletedForAll: false }
        );

        const queryConditions = [visibleFilter];

        if (beforeCondition) {
            queryConditions.push(beforeCondition);
        }

        // Fetch limit + 1 in descending order to determine hasMore
        const rawMessages = await Message.find({ $and: queryConditions })
            .populate("senderId", "fullName profilePic")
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

        // Mark unseen messages as seen by this user (only messages >= joinedAt and if read receipts enabled)
        const allowsReceipts = req.user.privacy?.readReceipts !== false;
        if (allowsReceipts) {
            const now = new Date();
            await Message.updateMany(
                { crewId, createdAt: { $gte: joinedAt }, seenBy: { $ne: userId }, deletedFor: { $ne: userId }, isDeletedForAll: { $ne: true } },
                {
                    $addToSet: {
                        seenBy: userId,
                        readReceipts: { user: userId, readAt: now }
                    }
                }
            );

            // Real-time broadcast to crew room that this user has seen messages in this crew
            io.to(`crew_${crewId}`).emit("crewMessagesSeen", {
                crewId: crewId.toString(),
                userId: userId.toString()
            });
        }

        const formattedMessages = pagedMessages.map(msg => formatCrewMessage(msg, crew));
        await attachIsStarredToMessages(userId, formattedMessages);

        res.json({ success: true, messages: formattedMessages, hasMore, serverTime: Date.now() });
    } catch (error) {
        console.error("getCrewMessages error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Load a window of crew messages around a specific message id
export const getCrewMessagesAround = async (req, res) => {
    try {
        const { crewId, messageId } = req.params;
        const userId = req.user._id;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }
        if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
            return res.status(400).json({ success: false, message: "Valid message ID is required" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember, joinedAt } = getMemberRoleAndJoinedAt(crew, userId);
        if (!isMember) {
            return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
        }

        const targetMsg = await Message.findOne({ _id: messageId, crewId })
            .populate("senderId", "fullName profilePic")
            .populate({
                path: "replyTo",
                select: "_id senderId text image createdAt isDeletedForAll expiresAt",
                populate: { path: "senderId", select: "_id fullName" }
            })
            .populate("reactions.userId", "_id fullName profilePic");

        const chatSettings = await getChatSettings(userId, crewId);
        const clearedAt = chatSettings?.clearedAt || null;

        // Target message must exist, not be hidden for this user, not expired, and be >= joinedAt & > clearedAt
        const isTargetExpired = Boolean(targetMsg?.expiresAt && new Date(targetMsg.expiresAt) <= new Date());
        if (!targetMsg || isTargetExpired || (targetMsg.deletedFor && targetMsg.deletedFor.some(id => id.toString() === userId.toString())) || new Date(targetMsg.createdAt) < new Date(joinedAt) || (clearedAt && new Date(targetMsg.createdAt) <= new Date(clearedAt))) {
            return res.status(404).json({ success: false, message: "Message not found or unavailable" });
        }

        const convFilter = buildVisibleMessageFilter(
            userId,
            { crewId, chatType: 'crew', joinedAt, clearedAt },
            { excludeDeletedForAll: false }
        );

        // 15 older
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

        // 15 newer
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
        const formattedMessages = combined.map(msg => formatCrewMessage(msg, crew));
        await attachIsStarredToMessages(userId, formattedMessages);

        res.json({
            success: true,
            messages: formattedMessages,
            targetMessageId: targetMsg._id.toString(),
            hasMoreOlder,
            hasMoreNewer,
            serverTime: Date.now()
        });
    } catch (error) {
        console.error("getCrewMessagesAround error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Helper to validate and extract mentions according to strict server rules
export const validateAndExtractMentions = (crew, senderId, senderRole, text, rawMentions, rawIsEveryone) => {
    // Check if text or flag indicates @everyone
    const textHasEveryone = typeof text === "string" && /@everyone\b/i.test(text);
    const isEveryone = Boolean(rawIsEveryone || textHasEveryone);

    if (isEveryone) {
        if (senderRole !== "Captain" && senderRole !== "First Mate") {
            const err = new Error("Forbidden: Only Captain and First Mates can mention @everyone");
            err.statusCode = 403;
            throw err;
        }

        // When @everyone is used, include all other current members of the crew
        const allMemberIds = [];
        const captainIdStr = (crew.captain?._id || crew.captain)?.toString();
        if (captainIdStr && captainIdStr !== senderId.toString()) {
            allMemberIds.push(new mongoose.Types.ObjectId(captainIdStr));
        }
        (crew.members || []).forEach(m => {
            const mIdStr = (m.user?._id || m.user)?.toString();
            if (mIdStr && mIdStr !== senderId.toString() && !allMemberIds.some(id => id.toString() === mIdStr)) {
                allMemberIds.push(new mongoose.Types.ObjectId(mIdStr));
            }
        });

        return {
            mentions: allMemberIds,
            isEveryoneMention: true
        };
    }

    // Specific user mentions
    let mentionsList = Array.isArray(rawMentions) ? rawMentions : [];
    if (mentionsList.length === 0) {
        return { mentions: [], isEveryoneMention: false };
    }

    // Validate that each id is a valid ObjectId and deduplicate
    const uniqueIds = [];
    const seen = new Set();
    for (const id of mentionsList) {
        const idStr = typeof id === "object" && id !== null ? (id._id || id).toString() : String(id);
        if (!mongoose.Types.ObjectId.isValid(idStr)) {
            const err = new Error("Invalid mention ID: not a valid ObjectId");
            err.statusCode = 400;
            throw err;
        }
        if (!seen.has(idStr)) {
            seen.add(idStr);
            uniqueIds.push(idStr);
        }
    }

    // Max 20 unique ids
    if (uniqueIds.length > 20) {
        const err = new Error("Cannot mention more than 20 members in a single message");
        err.statusCode = 400;
        throw err;
    }

    // Build set of current crew member user IDs
    const currentMemberIdSet = new Set();
    if (crew.captain) currentMemberIdSet.add((crew.captain?._id || crew.captain).toString());
    (crew.members || []).forEach(m => {
        const uid = (m.user?._id || m.user)?.toString();
        if (uid) currentMemberIdSet.add(uid);
    });

    // Check every id is currently in crew (reject tampered IDs with 400)
    for (const idStr of uniqueIds) {
        if (!currentMemberIdSet.has(idStr)) {
            const err = new Error(`Invalid mention: User ${idStr} is not a current member of this crew`);
            err.statusCode = 400;
            throw err;
        }
    }

    return {
        mentions: uniqueIds.map(id => new mongoose.Types.ObjectId(id)),
        isEveryoneMention: false
    };
};

// Send message to crew
export const sendCrewMessage = async (req, res) => {
    try {
        const { crewId } = req.params;
        const { text, replyTo, clientMessageId, messageType, contactData, pollData, stickerEmoji, stickerUrl } = req.body;
        const senderId = req.user._id;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember, role, joinedAt } = getMemberRoleAndJoinedAt(crew, senderId);
        if (!isMember) {
            return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
        }

        // Idempotent deduplication: if clientMessageId already processed for this sender, return existing message
        if (clientMessageId && typeof clientMessageId === "string") {
            const existing = await Message.findOne({ senderId, clientMessageId })
                .populate("senderId", "fullName profilePic")
                .populate({
                    path: "replyTo",
                    select: "_id senderId text image createdAt isDeletedForAll expiresAt",
                    populate: { path: "senderId", select: "_id fullName" }
                })
                .populate("reactions.userId", "_id fullName profilePic");
            if (existing) {
                const formatted = formatCrewMessage(existing, crew);
                return res.json({
                    success: true,
                    newMessage: formatted,
                    messages: [formatted],
                    deduplicated: true
                });
            }
        }

        // Validate replyTo: must exist and be visible to sender
        let validReplyToId = null;
        let populatedReplyTo = null;
        if (replyTo) {
            if (!mongoose.Types.ObjectId.isValid(replyTo)) {
                return res.status(400).json({ success: false, message: "Valid replyTo message ID is required" });
            }
            const unlockToken = req.headers['x-unlock-token'] || req.headers['unlock-token'] || req.query.unlockToken;
            const replyMsg = await findVisibleMessage(replyTo, senderId, unlockToken);
            if (!replyMsg || !replyMsg.crewId || replyMsg.crewId.toString() !== crewId.toString()) {
                return res.status(404).json({ success: false, message: "Referenced reply message not found" });
            }

            validReplyToId = replyMsg._id;
            populatedReplyTo = {
                _id: replyMsg._id.toString(),
                senderId: replyMsg.senderId ? (replyMsg.senderId._id ? replyMsg.senderId._id.toString() : replyMsg.senderId.toString()) : null,
                senderName: replyMsg.senderId?.fullName || "Pirate",
                text: replyMsg.text,
                image: replyMsg.image,
                createdAt: replyMsg.createdAt
            };
        }

        // Fetch disappearing messages setting for this crew
        const convSetting = await ConversationSettings.findOne({ crewId });
        const disappearingSecs = convSetting?.disappearingSeconds || 0;
        const expiresAt = disappearingSecs > 0 ? new Date(Date.now() + disappearingSecs * 1000) : null;

        // Validate and extract mentions
        let mentionsData = { mentions: [], isEveryoneMention: false };
        try {
            mentionsData = validateAndExtractMentions(crew, senderId, role, text, req.body.mentions, req.body.isEveryoneMention);
        } catch (mErr) {
            return res.status(mErr.statusCode || 400).json({ success: false, message: mErr.message });
        }

        // Initial delivery receipts for members who are currently online
        const now = new Date();
        const onlineDeliveryReceipts = [];
        (crew.members || []).forEach(m => {
            const mId = (m.user?._id || m.user)?.toString();
            if (mId && mId !== senderId.toString() && isUserOnline(mId)) {
                onlineDeliveryReceipts.push({ user: new mongoose.Types.ObjectId(mId), deliveredAt: now });
            }
        });
        if (crew.captain) {
            const capId = (crew.captain?._id || crew.captain)?.toString();
            if (capId && capId !== senderId.toString() && isUserOnline(capId) && !onlineDeliveryReceipts.some(d => d.user.toString() === capId)) {
                onlineDeliveryReceipts.push({ user: new mongoose.Types.ObjectId(capId), deliveredAt: now });
            }
        }

        // ── Direct Media Uploads (Single or Batch up to 10 files) ──
        const mediaList = Array.isArray(req.body.media) ? req.body.media : (req.body.media ? [req.body.media] : []);

        if (mediaList.length > 0) {
            if (mediaList.length > 10) {
                return res.status(400).json({ success: false, message: "Maximum 10 files can be sent at once" });
            }

            let verifiedMediaList;
            try {
                verifiedMediaList = await verifyCloudinaryMediaBatch(mediaList, senderId);
            } catch (verifyErr) {
                return res.status(verifyErr.statusCode || 400).json({
                    success: false,
                    message: verifyErr.message
                });
            }

            const senderRole = role;
            const createdMessages = [];

            for (let i = 0; i < verifiedMediaList.length; i++) {
                const item = verifiedMediaList[i];
                const messageText = i === 0 ? (text ? text.trim() : "") : "";
                const messageReplyTo = i === 0 ? validReplyToId : null;
                const messagePopulatedReply = i === 0 ? populatedReplyTo : null;
                const msgMentions = i === 0 ? mentionsData.mentions : [];
                const msgIsEveryone = i === 0 ? mentionsData.isEveryoneMention : false;

                const newMsg = await Message.create({
                    senderId,
                    crewId,
                    clientMessageId: clientMessageId ? (i === 0 ? clientMessageId : `${clientMessageId}_${i}`) : null,
                    senderRole,
                    text: messageText,
                    messageType: item.messageType,
                    mediaUrl: item.mediaUrl,
                    mediaPublicId: item.mediaPublicId,
                    fileName: item.fileName,
                    fileSize: item.fileSize,
                    mimeType: item.mimeType,
                    duration: item.duration || 0,
                    waveform: item.waveform || [],
                    playedBy: [senderId],
                    image: item.messageType === 'image' ? item.mediaUrl : null,
                    replyTo: messageReplyTo,
                    status: "sent",
                    seenBy: [senderId],
                    readReceipts: [{ user: senderId, readAt: now }],
                    deliveryReceipts: onlineDeliveryReceipts,
                    mentions: msgMentions,
                    isEveryoneMention: msgIsEveryone,
                    expiresAt
                });

                const formattedMsg = {
                    _id: newMsg._id.toString(),
                    crewId: crewId.toString(),
                    senderId: senderId.toString(),
                    senderName: req.user.fullName || "Pirate",
                    senderPic: req.user.profilePic || null,
                    senderRole,
                    text: messageText,
                    messageType: item.messageType,
                    mediaUrl: item.mediaUrl,
                    mediaPublicId: item.mediaPublicId,
                    fileName: item.fileName,
                    fileSize: item.fileSize,
                    mimeType: item.mimeType,
                    duration: item.duration || 0,
                    waveform: item.waveform || [],
                    playedBy: [senderId.toString()],
                    image: item.messageType === 'image' ? item.mediaUrl : null,
                    isForwarded: false,
                    replyTo: messagePopulatedReply,
                    createdAt: newMsg.createdAt,
                    status: "sent",
                    seen: false,
                    seenBy: [senderId.toString()],
                    readReceipts: [{ user: senderId.toString(), readAt: now }],
                    deliveryReceipts: onlineDeliveryReceipts.map(d => ({ user: d.user.toString(), deliveredAt: d.deliveredAt })),
                    mentions: (msgMentions || []).map(id => id.toString()),
                    isEveryoneMention: Boolean(msgIsEveryone)
                };

                createdMessages.push(formattedMsg);

                // Broadcast to crew room
                io.to(`crew_${crewId}`).emit("newCrewMessage", formattedMsg);

                // Also notify offline/non-joined members
                crew.members.forEach(member => {
                    const mId = (member.user?._id || member.user)?.toString();
                    if (mId && mId !== senderId.toString()) {
                        emitToUser(mId, "newCrewMessage", formattedMsg);
                    }
                });
                if (crew.captain) {
                    const capId = (crew.captain?._id || crew.captain)?.toString();
                    if (capId && capId !== senderId.toString()) {
                        emitToUser(capId, "newCrewMessage", formattedMsg);
                    }
                }
            }

            await Crew.findByIdAndUpdate(crewId, { updatedAt: new Date() });

            if (createdMessages.length > 0) {
                sendPushForMessage({
                    message: createdMessages[0],
                    sender: req.user,
                    chatType: "crew",
                    chatId: crewId.toString(),
                    crew
                }).catch((err) => console.error("[sendPushForMessage crew media]", err.message));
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
                const senderRole = role;
                const newMessage = await Message.create({
                    senderId,
                    crewId,
                    clientMessageId: clientMessageId || null,
                    senderRole,
                    text: special.text,
                    messageType: special.messageType,
                    contactData: special.contactData || null,
                    pollData: special.pollData || null,
                    stickerEmoji: special.stickerEmoji || null,
                    stickerUrl: special.stickerUrl || null,
                    replyTo: validReplyToId,
                    status: "sent",
                    seenBy: [senderId],
                    readReceipts: [{ user: senderId, readAt: now }],
                    deliveryReceipts: onlineDeliveryReceipts,
                    mentions: [],
                    isEveryoneMention: false,
                    expiresAt
                });

                await Crew.findByIdAndUpdate(crewId, { updatedAt: new Date() });

                const formattedMsg = {
                    _id: newMessage._id.toString(),
                    crewId: crewId.toString(),
                    senderId: senderId.toString(),
                    senderName: req.user.fullName || "Pirate",
                    senderPic: req.user.profilePic || null,
                    senderRole,
                    text: special.text,
                    messageType: special.messageType,
                    contactData: special.contactData || null,
                    pollData: special.pollData ? {
                        question: special.pollData.question,
                        allowMultiple: Boolean(special.pollData.allowMultiple),
                        options: special.pollData.options.map(o => ({ text: o.text, votes: [] }))
                    } : null,
                    stickerEmoji: special.stickerEmoji || null,
                    stickerUrl: special.stickerUrl || null,
                    isForwarded: false,
                    replyTo: populatedReplyTo,
                    createdAt: newMessage.createdAt,
                    status: "sent",
                    seen: false,
                    seenBy: [senderId.toString()],
                    readReceipts: [{ user: senderId.toString(), readAt: now }],
                    deliveryReceipts: onlineDeliveryReceipts.map(d => ({ user: d.user.toString(), deliveredAt: d.deliveredAt })),
                    mentions: [],
                    isEveryoneMention: false
                };

                io.to(`crew_${crewId}`).emit("newCrewMessage", formattedMsg);
                crew.members.forEach(member => {
                    const mId = (member.user?._id || member.user)?.toString();
                    if (mId && mId !== senderId.toString()) {
                        emitToUser(mId, "newCrewMessage", formattedMsg);
                    }
                });
                if (crew.captain) {
                    const capId = (crew.captain?._id || crew.captain)?.toString();
                    if (capId && capId !== senderId.toString()) {
                        emitToUser(capId, "newCrewMessage", formattedMsg);
                    }
                }

                sendPushForMessage({
                    message: formattedMsg,
                    sender: req.user,
                    chatType: "crew",
                    chatId: crewId.toString(),
                    crew
                }).catch((err) => console.error("[sendPushForMessage crew special]", err.message));

                return res.json({
                    success: true,
                    messages: [formattedMsg],
                    newMessage: formattedMsg
                });
            }
        }

        // Standard text message
        if (!text || typeof text !== "string" || !text.trim()) {
            return res.status(400).json({ success: false, message: "Message content cannot be empty" });
        }

        const senderRole = role;

        const newMessage = await Message.create({
            senderId,
            crewId,
            clientMessageId: clientMessageId || null,
            senderRole,
            text: text.trim(),
            messageType: "text",
            replyTo: validReplyToId,
            status: "sent",
            seenBy: [senderId],
            readReceipts: [{ user: senderId, readAt: now }],
            deliveryReceipts: onlineDeliveryReceipts,
            mentions: mentionsData.mentions,
            isEveryoneMention: mentionsData.isEveryoneMention,
            expiresAt
        });

        await Crew.findByIdAndUpdate(crewId, { updatedAt: new Date() });

        const formattedMsg = {
            _id: newMessage._id.toString(),
            crewId: crewId.toString(),
            senderId: senderId.toString(),
            senderName: req.user.fullName || "Pirate",
            senderPic: req.user.profilePic || null,
            senderRole,
            text: text.trim(),
            messageType: "text",
            isForwarded: false,
            replyTo: populatedReplyTo,
            createdAt: newMessage.createdAt,
            status: "sent",
            seen: false,
            seenBy: [senderId.toString()],
            readReceipts: [{ user: senderId.toString(), readAt: now }],
            deliveryReceipts: onlineDeliveryReceipts.map(d => ({ user: d.user.toString(), deliveredAt: d.deliveredAt })),
            mentions: (mentionsData.mentions || []).map(id => id.toString()),
            isEveryoneMention: Boolean(mentionsData.isEveryoneMention)
        };

        // Broadcast to crew room
        io.to(`crew_${crewId}`).emit("newCrewMessage", formattedMsg);

        // Also ensure online members receive it
        crew.members.forEach(member => {
            const mId = (member.user?._id || member.user)?.toString();
            if (mId && mId !== senderId.toString()) {
                emitToUser(mId, "newCrewMessage", formattedMsg);
            }
        });
        if (crew.captain) {
            const capId = (crew.captain?._id || crew.captain)?.toString();
            if (capId && capId !== senderId.toString()) {
                emitToUser(capId, "newCrewMessage", formattedMsg);
            }
        }

        sendPushForMessage({
            message: formattedMsg,
            sender: req.user,
            chatType: "crew",
            chatId: crewId.toString(),
            crew
        }).catch((err) => console.error("[sendPushForMessage crew text]", err.message));

        res.json({ success: true, newMessage: formattedMsg });
    } catch (error) {
        if (error.code === 11000 || error.message?.includes("E11000") || error.name === "MongoServerError") {
            const cId = req.body?.clientMessageId;
            if (cId && typeof cId === "string") {
                const existing = await Message.findOne({ senderId: req.user?._id, clientMessageId: cId })
                    .populate("senderId", "fullName profilePic")
                    .populate({
                        path: "replyTo",
                        select: "_id senderId text image createdAt isDeletedForAll expiresAt",
                        populate: { path: "senderId", select: "_id fullName" }
                    })
                    .populate("reactions.userId", "_id fullName profilePic");
                if (existing) {
                    const crewObj = await Crew.findById(req.params?.crewId);
                    const formatted = formatCrewMessage(existing, crewObj);
                    return res.json({
                        success: true,
                        newMessage: formatted,
                        messages: [formatted],
                        deduplicated: true
                    });
                }
            }
        }
        console.error("sendCrewMessage error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ── CREW MANAGEMENT ENDPOINTS ──

// Edit crew info (name 1-40 chars, description max 200, flag/icon)
// Permissions: Captain or First Mate
export const updateCrewInfo = async (req, res) => {
    try {
        const { crewId } = req.params;
        const userId = req.user._id;
        const { name, description, flag, iconUrl } = req.body;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember, role } = getMemberRoleAndJoinedAt(crew, userId);
        if (!isMember) {
            return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
        }

        if (role !== "Captain" && role !== "First Mate") {
            return res.status(403).json({ success: false, message: "Forbidden: Only Captain or First Mate can edit crew info" });
        }

        const updateData = {};
        const changes = [];

        // Validate name (1-40 chars)
        if (name !== undefined) {
            if (typeof name !== "string" || !name.trim()) {
                return res.status(400).json({ success: false, message: "Crew name must be between 1 and 40 characters" });
            }
            const trimmedName = name.trim();
            if (trimmedName.length > 40) {
                return res.status(400).json({ success: false, message: "Crew name must be between 1 and 40 characters" });
            }
            if (trimmedName !== crew.name) {
                updateData.name = trimmedName;
                changes.push("name");
            }
        }

        // Validate description (max 200 chars)
        if (description !== undefined) {
            if (typeof description !== "string") {
                return res.status(400).json({ success: false, message: "Description must be a text string" });
            }
            const trimmedDesc = description.trim();
            if (trimmedDesc.length > 200) {
                return res.status(400).json({ success: false, message: "Description cannot exceed 200 characters" });
            }
            if (trimmedDesc !== crew.description) {
                updateData.description = trimmedDesc;
                changes.push("description");
            }
        }

        // Validate flag
        if (flag !== undefined && typeof flag === "string" && flag.trim()) {
            if (flag.trim() !== crew.flag) {
                updateData.flag = flag.trim();
                changes.push("flag");
            }
        }

        // Validate icon/emblem (signed direct upload verified on Cloudinary, remove any base64)
        if (iconUrl !== undefined) {
            if (iconUrl === null || iconUrl === "") {
                updateData.image = null;
                updateData.imagePublicId = null;
                changes.push("icon");
            } else {
                const verified = await verifyCrewIconUpload(iconUrl, userId);
                if (!verified.valid) {
                    return res.status(400).json({ success: false, message: verified.message });
                }
                updateData.image = verified.secure_url;
                updateData.imagePublicId = verified.public_id;
                changes.push("icon");
            }
        }

        if (Object.keys(updateData).length === 0) {
            const currentFormatted = formatCrewResponse(await Crew.findById(crewId).populate("captain", "fullName profilePic bio").populate("members.user", "fullName profilePic bio"));
            return res.json({ success: true, crew: currentFormatted });
        }

        const updatedCrewDoc = await Crew.findByIdAndUpdate(crewId, updateData, { new: true })
            .populate("captain", "fullName profilePic bio")
            .populate("members.user", "fullName profilePic bio");

        const formatted = formatCrewResponse(updatedCrewDoc);

        // System message for changes
        const actorName = req.user.fullName || "Pirate";
        let sysText = `${actorName} updated the crew details`;
        if (changes.includes("name") && changes.includes("icon")) {
            sysText = `${actorName} changed the crew name to "${formatted.name}" and updated the emblem`;
        } else if (changes.includes("name")) {
            sysText = `${actorName} changed the crew name to "${formatted.name}"`;
        } else if (changes.includes("icon")) {
            sysText = `${actorName} changed the crew emblem`;
        }

        await createCrewSystemMessage(crewId, sysText, userId);

        // Emit crewUpdated to crew room
        io.to(`crew_${crewId}`).emit("crewUpdated", formatted);

        res.json({ success: true, crew: formatted });
    } catch (error) {
        console.error("updateCrewInfo error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Add members to crew (mutual follows of person adding them only, max 50 members per crew, skip invalid/duplicate/non-mutual)
// Permissions: Captain or First Mate
export const addCrewMembers = async (req, res) => {
    try {
        const { crewId } = req.params;
        const userId = req.user._id;
        const { members } = req.body;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember, role } = getMemberRoleAndJoinedAt(crew, userId);
        if (!isMember) {
            return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
        }

        if (role !== "Captain" && role !== "First Mate") {
            return res.status(403).json({ success: false, message: "Forbidden: Only Captain or First Mate can add members" });
        }

        const memberList = Array.isArray(members) ? members : [];
        if (memberList.length === 0) {
            return res.status(400).json({ success: false, message: "Members array is required" });
        }

        // Fetch actor's mutual follows
        const currentUser = await User.findById(userId).select("following followers");
        const myFollowing = (currentUser?.following || []).map(id => id.toString());
        const myFollowers = (currentUser?.followers || []).map(id => id.toString());
        const mutualFollowSet = new Set(myFollowing.filter(id => myFollowers.includes(id)));

        const currentMemberIdSet = new Set((crew.members || []).map(m => m.user.toString()));
        if (crew.captain) currentMemberIdSet.add(crew.captain.toString());

        let availableSlots = Math.max(0, 50 - crew.members.length);
        const added = [];
        const skipped = [];
        const now = new Date();

        // Process distinct target IDs
        const distinctTargets = Array.from(new Set(memberList.map(id => (typeof id === 'string' ? id.trim() : (id?.toString() || '')))));

        for (const targetId of distinctTargets) {
            if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
                skipped.push({ id: targetId, reason: "Malformed user ID" });
                continue;
            }

            if (targetId === userId.toString()) {
                skipped.push({ id: targetId, reason: "Cannot add yourself" });
                continue;
            }

            if (currentMemberIdSet.has(targetId)) {
                skipped.push({ id: targetId, reason: "Already a member of this crew" });
                continue;
            }

            if (!mutualFollowSet.has(targetId)) {
                skipped.push({ id: targetId, reason: "Not a mutual follow of the recruiter" });
                continue;
            }

            if (availableSlots <= 0) {
                skipped.push({ id: targetId, reason: "Crew is at maximum capacity (50 members)" });
                continue;
            }

            const targetUser = await User.findById(targetId).select("fullName profilePic bio");
            if (!targetUser) {
                skipped.push({ id: targetId, reason: "User does not exist" });
                continue;
            }

            crew.members.push({
                user: targetUser._id,
                role: "Crewmate",
                joinedAt: now
            });
            currentMemberIdSet.add(targetId);
            availableSlots--;
            added.push({
                _id: targetUser._id.toString(),
                fullName: targetUser.fullName,
                profilePic: targetUser.profilePic,
                bio: targetUser.bio,
                role: "Crewmate",
                joinedAt: now
            });
        }

        if (added.length > 0) {
            await crew.save();

            const populatedCrew = await Crew.findById(crewId)
                .populate("captain", "fullName profilePic bio")
                .populate("members.user", "fullName profilePic bio");

            const formattedCrew = formatCrewResponse(populatedCrew);

            // Real-time: Join live sockets of added members to room crew_<id>
            added.forEach(m => {
                const socketSet = userSocketMap[m._id];
                if (socketSet) {
                    socketSet.forEach(sockId => {
                        const sock = io.sockets.sockets.get(sockId);
                        if (sock) sock.join(`crew_${crewId}`);
                    });
                }
                emitToUser(m._id, "newCrew", formattedCrew);
            });

            // System message
            const actorName = req.user.fullName || "Pirate";
            const addedNames = added.map(a => a.fullName).join(", ");
            const sysText = `${actorName} added ${addedNames}`;
            await createCrewSystemMessage(crewId, sysText, userId);

            // Socket broadcast
            io.to(`crew_${crewId}`).emit("memberAdded", {
                crewId: crewId.toString(),
                addedMembers: added,
                crew: formattedCrew
            });
            io.to(`crew_${crewId}`).emit("crewUpdated", formattedCrew);

            return res.json({
                success: true,
                added,
                skipped,
                crew: formattedCrew
            });
        }

        return res.json({
            success: true,
            added: [],
            skipped,
            message: "No new members were added",
            crew: formatCrewResponse(crew)
        });
    } catch (error) {
        console.error("addCrewMembers error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Remove member from crew
// Permissions: Captain can remove anyone except self; First Mate can remove Crewmates ONLY
export const removeCrewMember = async (req, res) => {
    try {
        const { crewId, targetUserId } = req.params;
        const actorId = req.user._id;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }
        if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
            return res.status(400).json({ success: false, message: "Valid target user ID is required" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember: isActorMember, role: actorRole } = getMemberRoleAndJoinedAt(crew, actorId);
        if (!isActorMember) {
            return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
        }

        // Crewmates cannot remove anyone
        if (actorRole === "Crewmate") {
            return res.status(403).json({ success: false, message: "Forbidden: Crewmates cannot remove members" });
        }

        // Target must be in crew
        const targetMemberIndex = crew.members.findIndex(m => m.user.toString() === targetUserId.toString());
        const isTargetCaptain = crew.captain.toString() === targetUserId.toString();

        if (targetMemberIndex === -1 && !isTargetCaptain) {
            return res.status(404).json({ success: false, message: "Target user is not a member of this crew" });
        }

        const targetRole = isTargetCaptain ? "Captain" : (crew.members[targetMemberIndex]?.role || "Crewmate");

        // Captain cannot remove themselves using remove (must use exit or transfer)
        if (actorRole === "Captain" && targetUserId.toString() === actorId.toString()) {
            return res.status(400).json({ success: false, message: "Captain cannot remove themselves. Transfer captaincy or exit the crew." });
        }

        // First Mate checks: cannot remove Captain or another First Mate
        if (actorRole === "First Mate") {
            if (isTargetCaptain) {
                return res.status(403).json({ success: false, message: "Forbidden: First Mates cannot remove the Captain" });
            }
            if (targetRole === "First Mate") {
                return res.status(403).json({ success: false, message: "Forbidden: First Mates cannot remove other First Mates" });
            }
        }

        const targetUser = await User.findById(targetUserId).select("fullName");
        const targetName = targetUser?.fullName || "Crewmate";

        // Remove from members
        crew.members = crew.members.filter(m => m.user.toString() !== targetUserId.toString());
        await crew.save();

        const populatedCrew = await Crew.findById(crewId)
            .populate("captain", "fullName profilePic bio")
            .populate("members.user", "fullName profilePic bio");

        const formattedCrew = formatCrewResponse(populatedCrew);

        // Real-time: Target user live sockets leave crew room immediately
        const targetSocketSet = userSocketMap[targetUserId.toString()];
        if (targetSocketSet) {
            targetSocketSet.forEach(sockId => {
                const sock = io.sockets.sockets.get(sockId);
                if (sock) sock.leave(`crew_${crewId}`);
            });
        }

        // Notify removed user
        emitToUser(targetUserId, "removedFromCrew", {
            crewId: crewId.toString(),
            crewName: crew.name,
            selfExit: false
        });

        // Create system message
        const actorName = req.user.fullName || "Captain";
        const sysText = `${actorName} removed ${targetName}`;
        await createCrewSystemMessage(crewId, sysText, actorId);

        // Broadcast to remaining crew members
        io.to(`crew_${crewId}`).emit("memberRemoved", {
            crewId: crewId.toString(),
            removedUserId: targetUserId.toString(),
            removedUserName: targetName,
            crew: formattedCrew
        });
        io.to(`crew_${crewId}`).emit("crewUpdated", formattedCrew);

        res.json({
            success: true,
            message: `Removed ${targetName} from the crew`,
            crew: formattedCrew
        });
    } catch (error) {
        console.error("removeCrewMember error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Promote / Demote member role (First Mate <-> Crewmate)
// Permissions: Captain ONLY
export const updateMemberRole = async (req, res) => {
    try {
        const { crewId, targetUserId } = req.params;
        const actorId = req.user._id;
        const { role } = req.body;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }
        if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
            return res.status(400).json({ success: false, message: "Valid target user ID is required" });
        }

        if (!role || !["First Mate", "Crewmate"].includes(role)) {
            return res.status(400).json({ success: false, message: "Role must be 'First Mate' or 'Crewmate'" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember: isActorMember, role: actorRole } = getMemberRoleAndJoinedAt(crew, actorId);
        if (!isActorMember || actorRole !== "Captain") {
            return res.status(403).json({ success: false, message: "Forbidden: Only the Captain can promote or demote members" });
        }

        if (targetUserId.toString() === actorId.toString()) {
            return res.status(400).json({ success: false, message: "Captain cannot change their own role here. Use transfer captaincy." });
        }

        const memberEntry = crew.members.find(m => m.user.toString() === targetUserId.toString());
        if (!memberEntry) {
            return res.status(404).json({ success: false, message: "Member not found in crew" });
        }

        memberEntry.role = role;
        await crew.save();

        const populatedCrew = await Crew.findById(crewId)
            .populate("captain", "fullName profilePic bio")
            .populate("members.user", "fullName profilePic bio");

        const formattedCrew = formatCrewResponse(populatedCrew);

        const targetUser = await User.findById(targetUserId).select("fullName");
        const targetName = targetUser?.fullName || "Crewmate";
        const actorName = req.user.fullName || "Captain";

        const sysText = role === "First Mate"
            ? `${actorName} promoted ${targetName} to First Mate`
            : `${actorName} demoted ${targetName} to Crewmate`;

        await createCrewSystemMessage(crewId, sysText, actorId);

        io.to(`crew_${crewId}`).emit("crewUpdated", formattedCrew);

        res.json({
            success: true,
            message: `Updated ${targetName}'s role to ${role}`,
            crew: formattedCrew
        });
    } catch (error) {
        console.error("updateMemberRole error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Transfer Captaincy
// Permissions: Captain ONLY
export const transferCaptaincy = async (req, res) => {
    try {
        const { crewId } = req.params;
        const actorId = req.user._id;
        const { newCaptainId } = req.body;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }
        if (!newCaptainId || !mongoose.Types.ObjectId.isValid(newCaptainId)) {
            return res.status(400).json({ success: false, message: "Valid new captain ID is required" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember: isActorMember, role: actorRole } = getMemberRoleAndJoinedAt(crew, actorId);
        if (!isActorMember || actorRole !== "Captain") {
            return res.status(403).json({ success: false, message: "Forbidden: Only the Captain can transfer captaincy" });
        }

        if (newCaptainId.toString() === actorId.toString()) {
            return res.status(400).json({ success: false, message: "You are already the Captain" });
        }

        const newCaptainMember = crew.members.find(m => m.user.toString() === newCaptainId.toString());
        if (!newCaptainMember) {
            return res.status(400).json({ success: false, message: "Chosen pirate is not a current member of this crew" });
        }

        // Old captain becomes First Mate; new captain becomes Captain
        const oldCaptainMember = crew.members.find(m => m.user.toString() === actorId.toString());
        if (oldCaptainMember) {
            oldCaptainMember.role = "First Mate";
        }
        newCaptainMember.role = "Captain";
        crew.captain = newCaptainId;

        await crew.save();

        const populatedCrew = await Crew.findById(crewId)
            .populate("captain", "fullName profilePic bio")
            .populate("members.user", "fullName profilePic bio");

        const formattedCrew = formatCrewResponse(populatedCrew);

        const targetUser = await User.findById(newCaptainId).select("fullName");
        const targetName = targetUser?.fullName || "Pirate";
        const actorName = req.user.fullName || "Captain";

        const sysText = `${actorName} transferred captaincy to ${targetName}`;
        await createCrewSystemMessage(crewId, sysText, actorId);

        io.to(`crew_${crewId}`).emit("crewUpdated", formattedCrew);

        res.json({
            success: true,
            message: `Transferred captaincy to ${targetName}`,
            crew: formattedCrew
        });
    } catch (error) {
        console.error("transferCaptaincy error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Exit crew (Member leaves crew. If Captain leaves, auto-transfers to longest-serving First Mate, else longest-serving member. If empty, deletes crew.)
export const exitCrew = async (req, res) => {
    try {
        const { crewId } = req.params;
        const userId = req.user._id;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember, role } = getMemberRoleAndJoinedAt(crew, userId);
        if (!isMember) {
            return res.status(403).json({ success: false, message: "Forbidden: You are not a member of this crew" });
        }

        const actorName = req.user.fullName || "A pirate";

        // Active sockets for this user leave crew room
        const socketSet = userSocketMap[userId.toString()];
        if (socketSet) {
            socketSet.forEach(sockId => {
                const sock = io.sockets.sockets.get(sockId);
                if (sock) sock.leave(`crew_${crewId}`);
            });
        }

        const remainingMembers = (crew.members || []).filter(m => m.user.toString() !== userId.toString());

        // If the crew would be empty, it is deleted
        if (remainingMembers.length === 0) {
            await Crew.findByIdAndDelete(crewId);
            await Message.deleteMany({ crewId });

            io.to(`crew_${crewId}`).emit("crewDeleted", {
                crewId: crewId.toString(),
                crewName: crew.name
            });

            emitToUser(userId, "removedFromCrew", {
                crewId: crewId.toString(),
                crewName: crew.name,
                selfExit: true
            });

            return res.json({
                success: true,
                message: "You exited the crew. As no pirates remain, the crew was disbanded.",
                disbanded: true
            });
        }

        // If Captain exits: auto-transfer captaincy to longest-serving First Mate, else longest-serving member
        let newCaptainUser = null;
        if (role === "Captain") {
            const firstMates = remainingMembers
                .filter(m => m.role === "First Mate")
                .sort((a, b) => new Date(a.joinedAt || 0) - new Date(b.joinedAt || 0));

            let successor = null;
            if (firstMates.length > 0) {
                successor = firstMates[0];
            } else {
                const sortedAll = [...remainingMembers].sort((a, b) => new Date(a.joinedAt || 0) - new Date(b.joinedAt || 0));
                successor = sortedAll[0];
            }

            successor.role = "Captain";
            crew.captain = successor.user;
            newCaptainUser = await User.findById(successor.user).select("fullName");
        }

        crew.members = remainingMembers;
        await crew.save();

        const populatedCrew = await Crew.findById(crewId)
            .populate("captain", "fullName profilePic bio")
            .populate("members.user", "fullName profilePic bio");

        const formattedCrew = formatCrewResponse(populatedCrew);

        // System messages
        const exitText = `${actorName} left the crew`;
        await createCrewSystemMessage(crewId, exitText, userId);

        if (newCaptainUser) {
            const capText = `${newCaptainUser.fullName || 'A pirate'} is now the Captain`;
            await createCrewSystemMessage(crewId, capText, newCaptainUser._id);
        }

        // Notify exiting user
        emitToUser(userId, "removedFromCrew", {
            crewId: crewId.toString(),
            crewName: crew.name,
            selfExit: true
        });

        // Notify remaining members
        io.to(`crew_${crewId}`).emit("memberRemoved", {
            crewId: crewId.toString(),
            removedUserId: userId.toString(),
            removedUserName: actorName,
            crew: formattedCrew
        });
        io.to(`crew_${crewId}`).emit("crewUpdated", formattedCrew);

        res.json({
            success: true,
            message: "You have left the crew",
            crew: formattedCrew
        });
    } catch (error) {
        console.error("exitCrew error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Delete crew (Captain ONLY, typed confirmation of crew name)
export const deleteCrew = async (req, res) => {
    try {
        const { crewId } = req.params;
        const userId = req.user._id;
        const { confirmCrewName } = req.body;

        if (!crewId || !mongoose.Types.ObjectId.isValid(crewId)) {
            return res.status(400).json({ success: false, message: "Valid crew ID is required" });
        }

        const crew = await Crew.findById(crewId);
        if (!crew) {
            return res.status(404).json({ success: false, message: "Crew not found" });
        }

        const { isMember, role } = getMemberRoleAndJoinedAt(crew, userId);
        if (!isMember || role !== "Captain") {
            return res.status(403).json({ success: false, message: "Forbidden: Only the Captain can delete the crew" });
        }

        // Typed confirmation must match crew name exactly (trimmed)
        if (!confirmCrewName || typeof confirmCrewName !== "string" || confirmCrewName.trim() !== crew.name.trim()) {
            return res.status(400).json({
                success: false,
                message: "Please type the exact crew name to confirm deletion"
            });
        }

        // Real-time: emit crewDeleted to room
        io.to(`crew_${crewId}`).emit("crewDeleted", {
            crewId: crewId.toString(),
            crewName: crew.name
        });

        // Have all connected sockets leave room
        const socketsInRoom = await io.in(`crew_${crewId}`).fetchSockets();
        socketsInRoom.forEach(s => s.leave(`crew_${crewId}`));

        await Crew.findByIdAndDelete(crewId);
        await Message.deleteMany({ crewId });

        res.json({
            success: true,
            message: `Crew "${crew.name}" has been disbanded`
        });
    } catch (error) {
        console.error("deleteCrew error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
