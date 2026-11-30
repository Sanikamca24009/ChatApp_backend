import mongoose from 'mongoose';
import User from '../models/User.js';
import Status from '../models/Status.js';
import { isBlockedEitherWay, getBlockedUserIds, getBlockedByUserIds } from './blockHelper.js';

/**
 * Returns a Set of user ID strings that are mutual follows of the given user.
 * A mutual follow requires: user follows other AND other follows user.
 */
export const getMutualFollowUserIds = async (userId) => {
    if (!userId) return new Set();
    const uId = userId._id ? userId._id.toString() : userId.toString();
    if (!mongoose.Types.ObjectId.isValid(uId)) return new Set();

    const user = await User.findById(uId).select('following followers');
    if (!user) return new Set();

    const followingSet = new Set((user.following || []).map(id => id.toString()));
    const followersSet = new Set((user.followers || []).map(id => id.toString()));

    const mutualSet = new Set();
    for (const id of followingSet) {
        if (followersSet.has(id) && id !== uId) {
            mutualSet.add(id);
        }
    }
    return mutualSet;
};

/**
 * Determines whether a viewer can see a target user's statuses.
 * 
 * Rules:
 * 1. Self-view is always allowed.
 * 2. Block in either direction forbids access.
 * 3. Target user's privacy setting: if 'Nobody', only the owner can see.
 * 4. Mutual follows check: viewer and target must mutually follow each other.
 * 
 * @param {string|mongoose.Types.ObjectId} viewerId
 * @param {string|mongoose.Types.ObjectId} targetUserId
 * @returns {Promise<boolean>}
 */
export const canViewerSeeUserStatuses = async (viewerId, targetUserId) => {
    if (!viewerId || !targetUserId) return false;
    const vId = viewerId._id ? viewerId._id.toString() : viewerId.toString();
    const tId = targetUserId._id ? targetUserId._id.toString() : targetUserId.toString();

    if (!mongoose.Types.ObjectId.isValid(vId) || !mongoose.Types.ObjectId.isValid(tId)) {
        return false;
    }

    // 1. Owner always sees their own statuses
    if (vId === tId) return true;

    // 2. Block in either direction
    if (await isBlockedEitherWay(vId, tId)) {
        return false;
    }

    // 3. Target user's status privacy setting
    const targetUser = await User.findById(tId).select('privacy following followers');
    if (!targetUser) return false;

    if (targetUser.privacy?.status === 'Nobody') {
        return false;
    }

    // 4. Mutual follow verification
    const targetFollowing = (targetUser.following || []).map(id => id.toString());
    const targetFollowers = (targetUser.followers || []).map(id => id.toString());

    const targetFollowsViewer = targetFollowing.includes(vId);
    const viewerFollowsTarget = targetFollowers.includes(vId);

    return targetFollowsViewer && viewerFollowsTarget;
};

/**
 * Verifies if a specific status document is visible to the viewer.
 * Checks message existence, non-expiration, and viewer access permissions.
 *
 * @param {string|mongoose.Types.ObjectId} statusId
 * @param {string|mongoose.Types.ObjectId} viewerId
 * @returns {Promise<Status|null>}
 */
export const findVisibleStatus = async (statusId, viewerId) => {
    if (!statusId || !viewerId) return null;
    const sId = statusId._id ? statusId._id.toString() : statusId.toString();
    const vId = viewerId._id ? viewerId._id.toString() : viewerId.toString();

    if (!mongoose.Types.ObjectId.isValid(sId) || !mongoose.Types.ObjectId.isValid(vId)) {
        return null;
    }

    const status = await Status.findById(sId);
    if (!status) return null;

    // Check expiration: must be in the future
    if (!status.expiresAt || new Date(status.expiresAt) <= new Date()) {
        return null;
    }

    const allowed = await canViewerSeeUserStatuses(vId, status.userId);
    if (!allowed) return null;

    return status;
};

/**
 * Retrieves the list of user IDs permitted to see the owner's status updates.
 * Used for targeted live socket emissions (statusPosted, statusDeleted).
 * 
 * @param {string|mongoose.Types.ObjectId} ownerId
 * @returns {Promise<Array<string>>}
 */
export const getVisibleAudienceUserIds = async (ownerId) => {
    if (!ownerId) return [];
    const oId = ownerId._id ? ownerId._id.toString() : ownerId.toString();
    if (!mongoose.Types.ObjectId.isValid(oId)) return [];

    const owner = await User.findById(oId).select('privacy');
    if (!owner || owner.privacy?.status === 'Nobody') {
        return []; // Privacy Nobody: no audience receives live updates
    }

    const mutualSet = await getMutualFollowUserIds(oId);
    if (mutualSet.size === 0) return [];

    const [blockedByMe, blockedMe] = await Promise.all([
        getBlockedUserIds(oId),
        getBlockedByUserIds(oId)
    ]);
    const blockedSet = new Set([...blockedByMe, ...blockedMe]);

    const audience = [];
    for (const uId of mutualSet) {
        if (!blockedSet.has(uId)) {
            audience.push(uId);
        }
    }
    return audience;
};
