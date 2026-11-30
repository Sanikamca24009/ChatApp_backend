/**
 * Privacy helper utility for StrawChat
 * Enforces server-side privacy policies:
 * - Last seen & online: Everyone / Nobody (Reciprocal: if I hide mine, I can't see others')
 * - Profile photo: Everyone / Nobody
 * - About (bio): Everyone / Nobody
 * - Read receipts: On / Off (true / false)
 * - Appear in Find Pirates search: On / Off (true / false; mutual follows unaffected)
 * - Blocked pairs omit lastSeen, online state, profilePic, and bio completely
 */

export const sanitizeUserForViewer = (targetUser, viewerUser, isBlocked = false) => {
    if (!targetUser) return null;
    const target = targetUser.toObject ? targetUser.toObject() : { ...targetUser };
    const viewer = viewerUser ? (viewerUser.toObject ? viewerUser.toObject() : viewerUser) : null;

    const targetIdStr = (target._id || target.id)?.toString();
    const viewerIdStr = viewer ? (viewer._id || viewer.id)?.toString() : null;

    // Self-view always sees own fields
    if (viewerIdStr && targetIdStr === viewerIdStr) {
        return target;
    }

    if (isBlocked) {
        delete target.lastSeen;
        delete target.profilePic;
        delete target.bio;
        return target;
    }

    const targetPrivacy = target.privacy || {};
    const viewerPrivacy = (viewer && viewer.privacy) || {};

    // 1. Profile photo
    if (targetPrivacy.profilePic === "Nobody") {
        delete target.profilePic;
    }

    // 2. About (bio)
    if (targetPrivacy.bio === "Nobody") {
        delete target.bio;
    }

    // 3. Last seen & online presence: Reciprocal rule
    // If either party sets lastSeen to Nobody, neither can see the other's last seen
    const targetHidesLastSeen = targetPrivacy.lastSeen === "Nobody";
    const viewerHidesLastSeen = viewerPrivacy.lastSeen === "Nobody";

    if (targetHidesLastSeen || viewerHidesLastSeen) {
        delete target.lastSeen;
    }

    return target;
};

export const canViewerSeePresence = (targetUser, viewerUser, isBlocked = false) => {
    if (!targetUser || !viewerUser) return false;
    const targetId = (targetUser._id || targetUser.id)?.toString();
    const viewerId = (viewerUser._id || viewerUser.id)?.toString();
    if (targetId === viewerId) return true;
    if (isBlocked) return false;

    const targetHides = targetUser.privacy?.lastSeen === "Nobody";
    const viewerHides = viewerUser.privacy?.lastSeen === "Nobody";
    return !targetHides && !viewerHides;
};

export const canUsersShareReceipts = (userA, userB) => {
    if (!userA || !userB) return false;
    const userAReceipts = userA.privacy?.readReceipts !== false;
    const userBReceipts = userB.privacy?.readReceipts !== false;
    return userAReceipts && userBReceipts;
};
