import mongoose from "mongoose";
import Report from "../models/Report.js";
import User from "../models/User.js";
import Message from "../models/Message.js";
import Crew from "../models/Crew.js";
import Block from "../models/Block.js";
import { emitToUser } from "../server.js";

const VALID_REASONS = ["Spam", "Harassment", "Inappropriate content", "Other"];

export const createReport = async (req, res) => {
    try {
        const reporterId = req.user._id;
        const { targetUserId, messageId, reason, details, blockPirate } = req.body;

        // 1. Validate targetUserId (400)
        if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
            return res.status(400).json({ success: false, message: "Valid target pirate ID is required" });
        }

        // 2. Cannot report myself (400)
        if (targetUserId.toString() === reporterId.toString()) {
            return res.status(400).json({ success: false, message: "You cannot report yourself" });
        }

        // Verify target user exists
        const targetUser = await User.findById(targetUserId, "fullName");
        if (!targetUser) {
            return res.status(404).json({ success: false, message: "Target pirate not found" });
        }

        // 3. Validate reason
        if (!reason || !VALID_REASONS.includes(reason)) {
            return res.status(400).json({
                success: false,
                message: `Reason must be one of: ${VALID_REASONS.join(", ")}`
            });
        }

        // 4. Validate details: max 300 chars, plain text (reject HTML)
        let cleanDetails = "";
        if (details !== undefined && details !== null) {
            if (typeof details !== "string") {
                return res.status(400).json({ success: false, message: "Details must be a text string" });
            }
            if (details.length > 300) {
                return res.status(400).json({ success: false, message: "Details must not exceed 300 characters" });
            }
            // Reject HTML tags
            if (/<[a-z][\s\S]*>/i.test(details)) {
                return res.status(400).json({ success: false, message: "HTML is not allowed in report details" });
            }
            cleanDetails = details.trim();
        }

        // 5. Validate messageId if provided (400 & 403 access check) or verify conversation existence
        let verifiedMessage = null;
        let verifiedMessageId = null;
        if (messageId) {
            if (!mongoose.Types.ObjectId.isValid(messageId)) {
                return res.status(400).json({ success: false, message: "Invalid message ID" });
            }

            verifiedMessage = await Message.findById(messageId);
            if (!verifiedMessage) {
                return res.status(404).json({ success: false, message: "Reported message not found" });
            }

            // Access check: reporter must be sender, receiver, or a member of the crew
            let hasAccess = false;
            if (verifiedMessage.crewId) {
                hasAccess = await Crew.exists({
                    _id: verifiedMessage.crewId,
                    $or: [{ captain: reporterId }, { "members.user": reporterId }]
                });
            } else {
                hasAccess = verifiedMessage.senderId?.toString() === reporterId.toString() ||
                            verifiedMessage.receiverId?.toString() === reporterId.toString();
            }

            if (!hasAccess) {
                return res.status(403).json({ success: false, message: "You do not have permission to access or report this message" });
            }

            verifiedMessageId = verifiedMessage._id;
        } else {
            // Verify reporter has a chat or conversation with target user
            const hasDirectChat = await Message.exists({
                $or: [
                    { senderId: reporterId, receiverId: targetUserId },
                    { senderId: targetUserId, receiverId: reporterId }
                ]
            });

            const sharedCrew = !hasDirectChat ? await Crew.findOne({
                $and: [
                    { $or: [{ captain: reporterId }, { "members.user": reporterId }] },
                    { $or: [{ captain: targetUserId }, { "members.user": targetUserId }] }
                ]
            }) : null;

            if (!hasDirectChat && !sharedCrew) {
                return res.status(403).json({
                    success: false,
                    message: "You cannot report a pirate you have no chat or shared crew with"
                });
            }
        }

        // 6. Capture snapshot of the reported user's last 5 messages in that conversation
        let targetMessages = [];
        if (verifiedMessage && verifiedMessage.crewId) {
            targetMessages = await Message.find({
                crewId: verifiedMessage.crewId,
                senderId: targetUserId
            }).sort({ createdAt: -1 }).limit(5);
        } else if (verifiedMessage && !verifiedMessage.crewId) {
            targetMessages = await Message.find({
                senderId: targetUserId,
                receiverId: reporterId
            }).sort({ createdAt: -1 }).limit(5);
        } else {
            // Check direct chat first
            targetMessages = await Message.find({
                senderId: targetUserId,
                receiverId: reporterId
            }).sort({ createdAt: -1 }).limit(5);

            if (targetMessages.length === 0) {
                const crew = await Crew.findOne({
                    $and: [
                        { $or: [{ captain: reporterId }, { "members.user": reporterId }] },
                        { $or: [{ captain: targetUserId }, { "members.user": targetUserId }] }
                    ]
                });
                if (crew) {
                    targetMessages = await Message.find({
                        crewId: crew._id,
                        senderId: targetUserId
                    }).sort({ createdAt: -1 }).limit(5);
                }
            }
        }

        const snapshot = targetMessages.map(m => ({
            messageId: m._id,
            text: m.text || "",
            messageType: m.messageType || (m.image ? "image" : "text"),
            mediaUrl: m.mediaUrl || m.image || "",
            createdAt: m.createdAt
        }));

        // 7. Rate limit: max 10 reports per day per user (429)
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const recentCount = await Report.countDocuments({
            reporterId,
            createdAt: { $gte: oneDayAgo }
        });

        if (recentCount >= 10) {
            return res.status(429).json({
                success: false,
                message: "Admiralty report rate limit exceeded (maximum 10 reports per day). Please try again tomorrow."
            });
        }

        // 8. Deduplicate same (reporter, target, message) combination
        const dedupeQuery = {
            reporterId,
            targetUserId,
            messageId: verifiedMessageId
        };

        const existingReport = await Report.findOne(dedupeQuery);
        if (existingReport) {
            return res.status(409).json({
                success: false,
                message: "You have already filed a report for this pirate/message. The Admiralty has recorded it."
            });
        }

        // 9. Create Report with status 'open' and snapshot
        const newReport = await Report.create({
            reporterId,
            targetUserId,
            messageId: verifiedMessageId,
            reason,
            details: cleanDetails,
            snapshot,
            status: "open"
        });

        // 10. If "Also block this pirate" checked, create block record
        let isBlocked = false;
        if (blockPirate) {
            await Block.findOneAndUpdate(
                { blockerId: reporterId, blockedId: targetUserId },
                { blockerId: reporterId, blockedId: targetUserId, createdAt: new Date() },
                { upsert: true, new: true }
            );
            emitToUser(reporterId, "userBlocked", { blockedId: targetUserId.toString() });
            isBlocked = true;
        }

        return res.status(201).json({
            success: true,
            message: `Report filed successfully for ${targetUser.fullName}. The Admiralty will investigate.`,
            reportId: newReport._id,
            blocked: isBlocked
        });
    } catch (error) {
        console.error("createReport error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};
