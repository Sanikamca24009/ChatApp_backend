import mongoose from "mongoose";
import Block from "../models/Block.js";

/**
 * Checks if a block exists in either direction between user A and user B.
 * Returns true if a blocked b OR b blocked a.
 */
export const isBlockedEitherWay = async (userA, userB) => {
    if (!userA || !userB) return false;
    const idA = userA._id ? userA._id.toString() : userA.toString();
    const idB = userB._id ? userB._id.toString() : userB.toString();
    if (!mongoose.Types.ObjectId.isValid(idA) || !mongoose.Types.ObjectId.isValid(idB)) {
        return false;
    }
    if (idA === idB) return false;

    const block = await Block.exists({
        $or: [
            { blockerId: idA, blockedId: idB },
            { blockerId: idB, blockedId: idA }
        ]
    });
    return Boolean(block);
};

/**
 * Checks if blocker specifically blocked blockedId.
 */
export const isBlockedBy = async (blocker, blocked) => {
    if (!blocker || !blocked) return false;
    const idBlocker = blocker._id ? blocker._id.toString() : blocker.toString();
    const idBlocked = blocked._id ? blocked._id.toString() : blocked.toString();
    if (!mongoose.Types.ObjectId.isValid(idBlocker) || !mongoose.Types.ObjectId.isValid(idBlocked)) {
        return false;
    }
    const block = await Block.exists({
        blockerId: idBlocker,
        blockedId: idBlocked
    });
    return Boolean(block);
};

/**
 * Returns array of user IDs that this user has blocked.
 */
export const getBlockedUserIds = async (userId) => {
    if (!userId) return [];
    const id = userId._id ? userId._id.toString() : userId.toString();
    if (!mongoose.Types.ObjectId.isValid(id)) return [];
    const blocks = await Block.find({ blockerId: id }).select("blockedId");
    return blocks.map(b => b.blockedId.toString());
};

/**
 * Returns array of user IDs that have blocked this user.
 */
export const getBlockedByUserIds = async (userId) => {
    if (!userId) return [];
    const id = userId._id ? userId._id.toString() : userId.toString();
    if (!mongoose.Types.ObjectId.isValid(id)) return [];
    const blocks = await Block.find({ blockedId: id }).select("blockerId");
    return blocks.map(b => b.blockerId.toString());
};
