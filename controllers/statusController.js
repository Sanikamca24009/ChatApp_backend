import mongoose from 'mongoose';
import Status from '../models/Status.js';
import StatusView from '../models/StatusView.js';
import User from '../models/User.js';
import Message from '../models/Message.js';
import { cloudinary } from '../lib/cloudinary.js';
import { verifyCloudinaryMedia, ALLOWED_IMAGE_FORMATS, ALLOWED_VIDEO_FORMATS } from '../lib/mediaValidator.js';
import {
    getMutualFollowUserIds,
    canViewerSeeUserStatuses,
    findVisibleStatus,
    getVisibleAudienceUserIds
} from '../lib/statusHelper.js';
import { getBlockedUserIds, getBlockedByUserIds, isBlockedEitherWay } from '../lib/blockHelper.js';
import { sanitizeUserForViewer } from '../lib/privacyHelper.js';
import { getDisappearingSetting } from '../lib/visibilityHelper.js';
import { format1to1Message } from './messageController.js';
import { io, emitToUser, isUserOnline } from '../server.js';
import { sendPushForMessage } from '../lib/pushService.js';

const ALLOWED_BG_COLORS = ['parchment', 'navy', 'crimson', 'gold', 'sea-teal'];
const ALLOWED_FONTS = ['classic', 'pirate', 'typewriter'];
const MAX_ACTIVE_STATUSES = 20;

const hasHtmlTags = (str) => {
    if (!str || typeof str !== 'string') return false;
    return /<[a-z][\s\S]*>/i.test(str);
};

/**
 * GET /api/status/feed
 * Returns current user's statuses and active updates from permitted mutual follows.
 */
export const getStatusFeed = async (req, res) => {
    try {
        const myId = req.user._id;
        const now = new Date();

        // 1. Fetch own active statuses
        const myRawStatuses = await Status.find({
            userId: myId,
            expiresAt: { $gt: now }
        }).sort({ createdAt: 1 });

        const myStatuses = [];
        for (const s of myRawStatuses) {
            const viewsCount = await StatusView.countDocuments({ statusId: s._id });
            myStatuses.push({
                ...s.toObject(),
                viewsCount,
                isViewed: true
            });
        }

        // 2. Discover permitted mutual follows
        const mutualSet = await getMutualFollowUserIds(myId);
        const [blockedByMe, blockedMe] = await Promise.all([
            getBlockedUserIds(myId),
            getBlockedByUserIds(myId)
        ]);
        const blockedSet = new Set([...blockedByMe, ...blockedMe]);

        const candidateUserIds = [];
        for (const uid of mutualSet) {
            if (!blockedSet.has(uid) && uid !== myId.toString()) {
                candidateUserIds.push(new mongoose.Types.ObjectId(uid));
            }
        }

        if (candidateUserIds.length === 0) {
            return res.json({
                success: true,
                myStatuses,
                feed: [],
                users: [],
                serverTime: Date.now()
            });
        }

        // Exclude users whose status privacy is 'Nobody'
        const permittedUsers = await User.find({
            _id: { $in: candidateUserIds },
            'privacy.status': { $ne: 'Nobody' }
        }).select('fullName profilePic privacy lastSeen bio');

        const permittedUserIds = permittedUsers.map(u => u._id);
        const userMap = new Map();
        permittedUsers.forEach(u => {
            const sanitized = sanitizeUserForViewer(u, req.user);
            userMap.set(u._id.toString(), sanitized);
        });

        // 3. Aggregate active statuses for these users
        const activeStatuses = await Status.find({
            userId: { $in: permittedUserIds },
            expiresAt: { $gt: now }
        }).sort({ createdAt: 1 });

        if (activeStatuses.length === 0) {
            return res.json({
                success: true,
                myStatuses,
                feed: [],
                users: [],
                serverTime: Date.now()
            });
        }

        // Group active statuses by user
        const groupedByUser = new Map();
        const allActiveStatusIds = [];

        for (const s of activeStatuses) {
            const uIdStr = s.userId.toString();
            allActiveStatusIds.push(s._id);

            if (!groupedByUser.has(uIdStr)) {
                groupedByUser.set(uIdStr, {
                    user: userMap.get(uIdStr),
                    statuses: [],
                    latestStatusAt: s.createdAt
                });
            }
            const entry = groupedByUser.get(uIdStr);
            entry.statuses.push(s);
            if (new Date(s.createdAt) > new Date(entry.latestStatusAt)) {
                entry.latestStatusAt = s.createdAt;
            }
        }

        // 4. Batch query my views for all these active statuses
        const myViews = await StatusView.find({
            viewerId: myId,
            statusId: { $in: allActiveStatusIds }
        }).select('statusId');

        const viewedStatusIdSet = new Set(myViews.map(v => v.statusId.toString()));

        // 5. Construct feed items
        const feed = [];
        for (const [uIdStr, entry] of groupedByUser.entries()) {
            const statusCount = entry.statuses.length;
            const viewedCount = entry.statuses.filter(s => viewedStatusIdSet.has(s._id.toString())).length;
            const allViewed = statusCount > 0 && viewedCount === statusCount;
            const hasUnviewed = !allViewed;

            feed.push({
                user: entry.user,
                statuses: entry.statuses,
                statusesCount: statusCount,
                activeCount: statusCount,
                viewedCount,
                allViewed,
                hasUnviewed,
                latestStatusAt: entry.latestStatusAt,
                statusIds: entry.statuses.map(s => s._id.toString())
            });
        }

        // Sort: unviewed users first, then by latestStatusAt descending
        feed.sort((a, b) => {
            if (a.allViewed !== b.allViewed) {
                return a.allViewed ? 1 : -1;
            }
            return new Date(b.latestStatusAt).getTime() - new Date(a.latestStatusAt).getTime();
        });

        // Cap at 100 users
        const cappedFeed = feed.slice(0, 100);

        return res.json({
            success: true,
            myStatuses,
            feed: cappedFeed,
            users: cappedFeed,
            serverTime: Date.now()
        });
    } catch (error) {
        console.error("getStatusFeed error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * GET /api/status/user/:userId
 * Retrieves visible statuses for a specific user, with viewer view flags.
 */
export const getUserStatuses = async (req, res) => {
    try {
        const { userId } = req.params;
        const myId = req.user._id;

        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ success: false, message: "Valid user ID is required" });
        }

        // Check permission: 404 on rejection
        const isPermitted = await canViewerSeeUserStatuses(myId, userId);
        if (!isPermitted) {
            return res.status(404).json({ success: false, message: "Status not found or unavailable" });
        }

        const now = new Date();
        const rawStatuses = await Status.find({
            userId,
            expiresAt: { $gt: now }
        }).sort({ createdAt: 1 });

        if (rawStatuses.length === 0) {
            return res.status(404).json({ success: false, message: "No active statuses found" });
        }

        const targetUser = await User.findById(userId).select('fullName profilePic privacy lastSeen bio');
        const sanitizedUser = sanitizeUserForViewer(targetUser, req.user);

        const isOwner = myId.toString() === userId.toString();
        const ownerCanSeeViewers = req.user.privacy?.readReceipts !== false;

        const statusIds = rawStatuses.map(s => s._id);
        const myViews = await StatusView.find({
            viewerId: myId,
            statusId: { $in: statusIds }
        }).select('statusId');
        const viewedSet = new Set(myViews.map(v => v.statusId.toString()));

        const statuses = [];
        for (const s of rawStatuses) {
            const item = {
                ...s.toObject(),
                isViewed: isOwner ? true : viewedSet.has(s._id.toString())
            };
            if (isOwner) {
                item.viewsCount = await StatusView.countDocuments({ statusId: s._id });
                item.canSeeViewers = ownerCanSeeViewers;
            }
            statuses.push(item);
        }

        return res.json({
            success: true,
            user: sanitizedUser,
            statuses,
            serverTime: Date.now()
        });
    } catch (error) {
        console.error("getUserStatuses error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * POST /api/status
 * Create a new text, image, or video status.
 */
export const createStatus = async (req, res) => {
    try {
        const myId = req.user._id;
        const now = new Date();

        // 1. Check active statuses count (max 20)
        const activeCount = await Status.countDocuments({
            userId: myId,
            expiresAt: { $gt: now }
        });
        if (activeCount >= MAX_ACTIVE_STATUSES) {
            return res.status(400).json({
                success: false,
                message: "You can only have up to 20 active statuses at a time."
            });
        }

        const { type, content, caption, bgColor, font, mediaPublicId, resourceType } = req.body;

        if (!type || !['text', 'image', 'video'].includes(type)) {
            return res.status(400).json({
                success: false,
                message: "Status type must be 'text', 'image', or 'video'"
            });
        }

        let cleanContent = "";
        let cleanCaption = "";
        let cleanBgColor = "navy";
        let cleanFont = "classic";
        let cleanMediaUrl = null;
        let cleanPublicId = null;
        let cleanDuration = 5;
        let cleanFileSize = null;
        let cleanFormat = null;

        // Validate optional caption (plain text, max 200 chars, no HTML)
        if (caption) {
            if (typeof caption !== 'string') {
                return res.status(400).json({ success: false, message: "Caption must be a string" });
            }
            if (caption.length > 200) {
                return res.status(400).json({ success: false, message: "Caption cannot exceed 200 characters" });
            }
            if (hasHtmlTags(caption)) {
                return res.status(400).json({ success: false, message: "HTML tags are not allowed in caption" });
            }
            cleanCaption = caption.trim();
        }

        // 2. Validate Text Status
        if (type === 'text') {
            const textToValidate = content || req.body.text || "";
            if (!textToValidate || typeof textToValidate !== 'string' || !textToValidate.trim()) {
                return res.status(400).json({ success: false, message: "Text status content is required" });
            }
            if (textToValidate.length > 700) {
                return res.status(400).json({ success: false, message: "Text status cannot exceed 700 characters" });
            }
            if (hasHtmlTags(textToValidate)) {
                return res.status(400).json({ success: false, message: "HTML tags are not allowed in status text" });
            }
            cleanContent = textToValidate.trim();

            const bg = (bgColor || 'navy').toLowerCase().trim();
            if (!ALLOWED_BG_COLORS.includes(bg)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid bgColor. Allowed: ${ALLOWED_BG_COLORS.join(', ')}`
                });
            }
            cleanBgColor = bg;

            const f = (font || 'classic').toLowerCase().trim();
            if (!ALLOWED_FONTS.includes(f)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid font. Allowed: ${ALLOWED_FONTS.join(', ')}`
                });
            }
            cleanFont = f;
            cleanDuration = 5;
        }

        // 3. Validate Image Status
        if (type === 'image') {
            if (!mediaPublicId || typeof mediaPublicId !== 'string') {
                return res.status(400).json({ success: false, message: "mediaPublicId is required for image status" });
            }

            // Verify Cloudinary asset ownership and dimensions
            let verified;
            try {
                verified = await verifyCloudinaryMedia({
                    mediaPublicId,
                    resourceType: 'image'
                }, myId);
            } catch (vErr) {
                return res.status(vErr.statusCode || 400).json({ success: false, message: vErr.message });
            }

            cleanMediaUrl = verified.mediaUrl;
            cleanPublicId = verified.mediaPublicId;
            cleanFileSize = verified.fileSize;
            cleanDuration = 5;

            if (caption) {
                if (typeof caption !== 'string') {
                    return res.status(400).json({ success: false, message: "Caption must be a string" });
                }
                if (caption.length > 200) {
                    return res.status(400).json({ success: false, message: "Caption cannot exceed 200 characters" });
                }
                if (hasHtmlTags(caption)) {
                    return res.status(400).json({ success: false, message: "HTML tags are not allowed in caption" });
                }
                cleanCaption = caption.trim();
            }
        }

        // 4. Validate Video Status
        if (type === 'video') {
            if (!mediaPublicId || typeof mediaPublicId !== 'string') {
                return res.status(400).json({ success: false, message: "mediaPublicId is required for video status" });
            }

            let verified;
            try {
                verified = await verifyCloudinaryMedia({
                    mediaPublicId,
                    resourceType: 'video'
                }, myId);
            } catch (vErr) {
                return res.status(vErr.statusCode || 400).json({ success: false, message: vErr.message });
            }

            // Enforce max 30 seconds (allow small 0.5s float tolerance)
            if (verified.duration && verified.duration > 30.5) {
                return res.status(400).json({
                    success: false,
                    message: `Video status cannot exceed 30 seconds (${Math.round(verified.duration)}s)`
                });
            }

            // Enforce max 25MB
            if (verified.fileSize > 25 * 1024 * 1024) {
                return res.status(400).json({
                    success: false,
                    message: "Video status cannot exceed 25MB"
                });
            }

            cleanMediaUrl = verified.mediaUrl;
            cleanPublicId = verified.mediaPublicId;
            cleanFileSize = verified.fileSize;
            cleanDuration = Math.max(1, Math.min(30, Math.round(verified.duration || 5)));

            if (caption) {
                if (typeof caption !== 'string') {
                    return res.status(400).json({ success: false, message: "Caption must be a string" });
                }
                if (caption.length > 200) {
                    return res.status(400).json({ success: false, message: "Caption cannot exceed 200 characters" });
                }
                if (hasHtmlTags(caption)) {
                    return res.status(400).json({ success: false, message: "HTML tags are not allowed in caption" });
                }
                cleanCaption = caption.trim();
            }
        }

        // 5. Server calculates expiresAt (always 24h, client values strictly ignored)
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

        const newStatus = await Status.create({
            userId: myId,
            type,
            content: cleanContent,
            caption: cleanCaption,
            bgColor: cleanBgColor,
            font: cleanFont,
            mediaUrl: cleanMediaUrl,
            mediaPublicId: cleanPublicId,
            duration: cleanDuration,
            fileSize: cleanFileSize,
            format: cleanFormat,
            expiresAt
        });

        // 6. Realtime emission to allowed audience & own tabs
        const audience = await getVisibleAudienceUserIds(myId);
        const payload = { userId: myId.toString(), statusId: newStatus._id.toString() };

        for (const uid of audience) {
            emitToUser(uid, "statusPosted", payload);
        }
        // Always sync my own active sessions
        emitToUser(myId, "statusPosted", payload);

        return res.status(201).json({
            success: true,
            status: {
                ...newStatus.toObject(),
                viewsCount: 0,
                isViewed: true
            }
        });
    } catch (error) {
        console.error("createStatus error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * POST /api/status/:id/view
 * Record a view for a status, respecting read receipts.
 */
export const recordStatusView = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid status ID is required" });
        }

        const status = await findVisibleStatus(id, myId);
        if (!status) {
            return res.status(404).json({ success: false, message: "Status not found or unavailable" });
        }

        // Viewing own status does not record a viewer record
        if (status.userId.toString() === myId.toString()) {
            return res.json({ success: true, recorded: false, message: "Own status" });
        }

        // Viewer read receipt check: if viewer has read receipts OFF, view is NOT recorded
        if (req.user.privacy?.readReceipts === false) {
            return res.json({
                success: true,
                recorded: false,
                viewed: false,
                message: "View not recorded because read receipts are turned off"
            });
        }

        // Check if already viewed (idempotent)
        const existingView = await StatusView.findOne({ statusId: status._id, viewerId: myId });
        if (existingView) {
            return res.json({ success: true, recorded: true, viewed: true, alreadyViewed: true });
        }

        // Create new view
        const viewDoc = await StatusView.create({
            statusId: status._id,
            statusOwnerId: status.userId,
            viewerId: myId,
            expiresAt: status.expiresAt,
            viewedAt: new Date()
        });

        // Realtime notification to status owner if owner has read receipts ON
        const owner = await User.findById(status.userId).select('privacy');
        if (owner && owner.privacy?.readReceipts !== false) {
            emitToUser(status.userId, "statusViewed", {
                statusId: status._id.toString(),
                viewerId: myId.toString(),
                viewedAt: viewDoc.viewedAt
            });
        }

        return res.json({ success: true, recorded: true, viewed: true });
    } catch (error) {
        console.error("recordStatusView error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * GET /api/status/:id/viewers
 * Fetch viewers list for a status (owner only, cursor pagination).
 */
export const getStatusViewers = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;
        const { cursor } = req.query;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid status ID is required" });
        }

        const status = await Status.findById(id);
        if (!status || !status.expiresAt || new Date(status.expiresAt) <= new Date()) {
            return res.status(404).json({ success: false, message: "Status not found or unavailable" });
        }

        // Owner only check: 404 for anyone else
        if (status.userId.toString() !== myId.toString()) {
            return res.status(404).json({ success: false, message: "Status not found or unavailable" });
        }

        // If owner has read receipts OFF, owner cannot see the viewer list
        if (req.user.privacy?.readReceipts === false) {
            return res.json({
                success: true,
                viewers: [],
                count: 0,
                canSeeViewers: false,
                message: "Turn on read receipts in Privacy Settings to see who viewed your status."
            });
        }

        let limit = parseInt(req.query.limit, 10);
        if (isNaN(limit) || limit < 1) limit = 20;
        if (limit > 50) limit = 50;

        const query = { statusId: status._id };

        if (cursor) {
            if (!mongoose.Types.ObjectId.isValid(cursor)) {
                return res.status(400).json({ success: false, message: "Valid cursor is required" });
            }
            const cursorRecord = await StatusView.findById(cursor);
            if (cursorRecord) {
                query.$or = [
                    { viewedAt: { $lt: cursorRecord.viewedAt } },
                    { viewedAt: cursorRecord.viewedAt, _id: { $lt: cursorRecord._id } }
                ];
            }
        }

        const rawViews = await StatusView.find(query)
            .sort({ viewedAt: -1, _id: -1 })
            .limit(limit + 1)
            .populate('viewerId', 'fullName profilePic privacy bio lastSeen');

        const hasMore = rawViews.length > limit;
        const pagedViews = hasMore ? rawViews.slice(0, limit) : rawViews;
        const nextCursor = hasMore && pagedViews.length > 0 ? pagedViews[pagedViews.length - 1]._id.toString() : null;

        const totalCount = await StatusView.countDocuments({ statusId: status._id });

        const viewers = pagedViews
            .filter(v => v.viewerId)
            .map(v => {
                const sanitized = sanitizeUserForViewer(v.viewerId, req.user);
                return {
                    _id: v._id.toString(),
                    viewId: v._id.toString(),
                    viewerId: v.viewerId._id.toString(),
                    fullName: sanitized.fullName,
                    profilePic: sanitized.profilePic,
                    bio: sanitized.bio,
                    lastSeen: sanitized.lastSeen,
                    viewedAt: v.viewedAt,
                    viewer: sanitized
                };
            });

        return res.json({
            success: true,
            viewers,
            count: totalCount,
            hasMore,
            nextCursor,
            canSeeViewers: true
        });
    } catch (error) {
        console.error("getStatusViewers error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * DELETE /api/status/:id
 * Delete a status (owner only) and clean up Cloudinary assets if unreferenced.
 */
export const deleteStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid status ID is required" });
        }

        const status = await Status.findById(id);
        if (!status) {
            return res.status(404).json({ success: false, message: "Status not found" });
        }

        // Owner only check: 404 for anyone else
        if (status.userId.toString() !== myId.toString()) {
            return res.status(404).json({ success: false, message: "Status not found" });
        }

        const mediaPublicId = status.mediaPublicId;
        const statusType = status.type;

        // 1. Delete associated views and status
        await StatusView.deleteMany({ statusId: status._id });
        await Status.deleteOne({ _id: status._id });

        // 2. Cloudinary asset cleanup if not referenced elsewhere
        if (mediaPublicId) {
            try {
                const [inMessages, inOtherStatuses] = await Promise.all([
                    Message.exists({
                        $or: [
                            { mediaPublicId },
                            { mediaUrl: { $regex: mediaPublicId } },
                            { 'statusReply.mediaUrl': { $regex: mediaPublicId } }
                        ]
                    }),
                    Status.exists({
                        _id: { $ne: status._id },
                        mediaPublicId
                    })
                ]);

                if (!inMessages && !inOtherStatuses) {
                    await cloudinary.uploader.destroy(mediaPublicId, {
                        resource_type: statusType === 'video' ? 'video' : 'image'
                    });
                }
            } catch (cloudErr) {
                console.error("Cloudinary asset deletion error on status delete:", cloudErr.message);
            }
        }

        // 3. Live socket broadcast
        const audience = await getVisibleAudienceUserIds(myId);
        const payload = { statusId: id, userId: myId.toString() };
        for (const uid of audience) {
            emitToUser(uid, "statusDeleted", payload);
        }
        emitToUser(myId, "statusDeleted", payload);

        return res.json({ success: true, message: "Status deleted successfully", statusId: id });
    } catch (error) {
        console.error("deleteStatus error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * POST /api/status/:id/reply
 * Reply to a status with text or quick emoji, sending a 1-to-1 message to owner with quote snapshot.
 */
export const replyToStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const myId = req.user._id;
        const { text } = req.body;

        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Valid status ID is required" });
        }

        if (!text || typeof text !== 'string' || !text.trim()) {
            return res.status(400).json({ success: false, message: "Reply text is required" });
        }

        const cleanReplyText = text.trim().slice(0, 1000);
        if (hasHtmlTags(cleanReplyText)) {
            return res.status(400).json({ success: false, message: "HTML tags are not allowed in replies" });
        }

        // Access check: 404 on rejection
        const status = await findVisibleStatus(id, myId);
        if (!status) {
            return res.status(404).json({ success: false, message: "Status not found or unavailable" });
        }

        const receiverId = status.userId;
        if (receiverId.toString() === myId.toString()) {
            return res.status(400).json({ success: false, message: "You cannot reply to your own status" });
        }

        // Block check
        if (await isBlockedEitherWay(myId, receiverId)) {
            return res.status(403).json({ success: false, message: "Cannot reply to blocked pirate" });
        }

        // Status snapshot
        const statusSnapshot = {
            statusId: status._id,
            statusType: status.type,
            statusSnippet: status.type === 'text'
                ? status.content.slice(0, 100)
                : (status.caption || (status.type === 'image' ? 'Photo status' : 'Video status')),
            mediaUrl: status.mediaUrl || null,
            expiresAt: status.expiresAt
        };

        // Disappearing messages check for the 1-to-1 chat
        const disappearingSec = await getDisappearingSetting('direct', receiverId, myId);
        const msgExpiresAt = disappearingSec > 0
            ? new Date(Date.now() + disappearingSec * 1000)
            : null;

        const isOnline = isUserOnline(receiverId);

        const newMsg = await Message.create({
            senderId: myId,
            receiverId,
            text: cleanReplyText,
            messageType: 'text',
            statusReply: statusSnapshot,
            status: isOnline ? "delivered" : "sent",
            deliveredAt: isOnline ? new Date() : null,
            seen: false,
            expiresAt: msgExpiresAt
        });

        await newMsg.populate("senderId", "fullName profilePic");

        const formattedMsg = format1to1Message(newMsg);

        if (isOnline) {
            emitToUser(receiverId, "newMessage", formattedMsg);
        }
        emitToUser(myId, "newMessage", formattedMsg);

        sendPushForMessage({
            message: formattedMsg,
            sender: req.user,
            chatType: "direct",
            chatId: myId.toString()
        }).catch((err) => console.error("[sendPushForMessage status reply]", err.message));

        return res.status(201).json({
            success: true,
            message: formattedMsg
        });
    } catch (error) {
        console.error("replyToStatus error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
