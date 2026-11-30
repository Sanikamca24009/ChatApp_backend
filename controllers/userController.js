import mongoose from "mongoose";
import { cloudinary } from "../lib/cloudinary.js";
import { ALLOWED_IMAGE_FORMATS, MAX_IMAGE_SIZE } from "../lib/mediaValidator.js";
import { generateToken } from "../lib/utils.js";
import User from "../models/User.js";
import Block from "../models/Block.js";
import bcrypt from "bcryptjs";
import { validateEmail, validatePasswordStrength } from "../lib/validation.js";
import { isBlockedEitherWay, getBlockedUserIds, getBlockedByUserIds } from "../lib/blockHelper.js";
import { sanitizeUserForViewer } from "../lib/privacyHelper.js";
import { emitToUser, broadcastOnlineUsersToAll, io } from "../server.js";

// SignUp new user with robust validation and security
export const Signup = async (req, res) => {
    try {
        if (!req.body || typeof req.body !== "object") {
            return res.status(400).json({ success: false, message: "Invalid request body" });
        }

        const { fullName, email, password, bio } = req.body;

        // 1. Validate Full Name
        if (typeof fullName !== "string" || !fullName.trim()) {
            return res.status(400).json({ success: false, message: "Full Name is required" });
        }
        const trimmedName = fullName.trim();
        if (trimmedName.length < 2 || trimmedName.length > 100) {
            return res.status(400).json({ success: false, message: "Full Name must be between 2 and 100 characters" });
        }

        // 2. Validate Email
        const emailCheck = validateEmail(email);
        if (!emailCheck.valid) {
            return res.status(400).json({ success: false, message: emailCheck.message });
        }
        const normalizedEmail = emailCheck.email;

        // 3. Validate Password Strength (Signup only)
        const passwordCheck = validatePasswordStrength(password);
        if (!passwordCheck.valid) {
            return res.status(400).json({ success: false, message: passwordCheck.message });
        }

        // 4. Validate / Clean Bio
        let cleanBio = "Sailor of the Straw Hat Crew";
        if (bio !== undefined && bio !== null) {
            if (typeof bio !== "string") {
                return res.status(400).json({ success: false, message: "Bio must be a text string" });
            }
            cleanBio = bio.trim().slice(0, 500) || cleanBio;
        }

        // 5. Check if user already exists
        const existingUser = await User.findOne({ email: normalizedEmail });
        if (existingUser) {
            return res.status(409).json({ success: false, message: "This email is already registered" });
        }

        // 6. Hash password and save user
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        let newUser;
        try {
            newUser = await User.create({
                fullName: trimmedName,
                email: normalizedEmail,
                password: hashedPassword,
                bio: cleanBio
            });
        } catch (dbErr) {
            if (dbErr.code === 11000) {
                return res.status(409).json({ success: false, message: "This email is already registered" });
            }
            throw dbErr;
        }

        const token = generateToken(newUser._id, newUser.tokenVersion || 0);
        const userData = newUser.toObject();
        delete userData.password;

        return res.status(201).json({
            success: true,
            userData,
            token,
            message: "Account created successfully"
        });
    } catch (error) {
        console.error("Signup error:", error.message);
        return res.status(500).json({ success: false, message: "Account creation failed" });
    }
};

// Controller to login a user with non-enumerating generic errors
export const login = async (req, res) => {
    try {
        if (!req.body || typeof req.body !== "object") {
            return res.status(400).json({ success: false, message: "Invalid request body" });
        }

        const { email, password } = req.body;

        if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password) {
            return res.status(400).json({ success: false, message: "Please provide both email and password" });
        }

        if (email.length > 254 || password.length > 128) {
            return res.status(400).json({ success: false, message: "Input exceeds allowed length" });
        }

        const normalizedEmail = email.trim().toLowerCase();

        // Query user by normalized email
        const userData = await User.findOne({ email: normalizedEmail });
        if (!userData) {
            // Generic error prevents account enumeration
            return res.status(401).json({ success: false, message: "Invalid email or password" });
        }

        // Do NOT apply complexity rules on login so existing users can still log in
        const isPasswordCorrect = await bcrypt.compare(password, userData.password);
        if (!isPasswordCorrect) {
            // Generic error prevents account enumeration
            return res.status(401).json({ success: false, message: "Invalid email or password" });
        }

        const token = generateToken(userData._id, userData.tokenVersion || 0);
        const safeUser = userData.toObject();
        delete safeUser.password;

        return res.json({ success: true, userData: safeUser, token, message: "Login successfully" });
    } catch (error) {
        console.error("Login error:", error.message);
        return res.status(500).json({ success: false, message: "Login failed" });
    }
};

// Controller to change password for authenticated user
export const changePassword = async (req, res) => {
    try {
        if (!req.body || typeof req.body !== "object") {
            return res.status(400).json({ success: false, message: "Invalid request body" });
        }

        const { currentPassword, newPassword } = req.body;

        if (typeof currentPassword !== "string" || !currentPassword) {
            return res.status(400).json({ success: false, message: "Current password is required" });
        }

        if (typeof newPassword !== "string" || !newPassword) {
            return res.status(400).json({ success: false, message: "New password is required" });
        }

        const strengthCheck = validatePasswordStrength(newPassword);
        if (!strengthCheck.valid) {
            return res.status(400).json({ success: false, message: strengthCheck.message });
        }

        if (currentPassword === newPassword) {
            return res.status(400).json({ success: false, message: "New password must be different from current password" });
        }

        const user = await User.findById(req.user._id);
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        const isCurrentCorrect = await bcrypt.compare(currentPassword, user.password);
        if (!isCurrentCorrect) {
            return res.status(400).json({ success: false, message: "Current password is incorrect" });
        }

        const salt = await bcrypt.genSalt(10);
        user.password = await bcrypt.hash(newPassword, salt);
        user.tokenVersion = (user.tokenVersion || 0) + 1;
        await user.save();

        const token = generateToken(user._id, user.tokenVersion);
        return res.json({ success: true, message: "Password updated successfully", token });
    } catch (error) {
        console.error("changePassword error:", error.message);
        return res.status(500).json({ success: false, message: "Failed to update password" });
    }
};

// Controller to invalidate all active sessions / devices for the authenticated user
export const logoutAllDevices = async (req, res) => {
    try {
        const user = await User.findById(req.user._id);
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }
        user.tokenVersion = (user.tokenVersion || 0) + 1;
        await user.save();
        return res.json({ success: true, message: "Logged out of all devices successfully" });
    } catch (error) {
        console.error("logoutAllDevices error:", error.message);
        return res.status(500).json({ success: false, message: "Failed to log out of all devices" });
    }
};

// Controller to check if user is authenticated
export const checkAuth = (req, res) => {
    res.json({ success: true, user: req.user });
};

// Controller to update user profile details
export const updateProfile = async (req, res) => {
    try {
        const { profilePic, bio, fullName } = req.body;
        const userId = req.user._id.toString();

        const updateData = {};
        if (typeof fullName === "string" && fullName.trim()) {
            updateData.fullName = fullName.trim().slice(0, 100);
        }
        if (typeof bio === "string") {
            updateData.bio = bio.trim().slice(0, 500);
        }

        // 1. updateProfile must only accept a profilePic URL that belongs to our Cloudinary cloud
        // and the authenticated user's folder (verify the publicId through the Cloudinary API, build the URL server-side).
        // Reject any other URL with 400.
        if (profilePic !== undefined) {
            if (typeof profilePic !== "string" || !profilePic.trim()) {
                return res.status(400).json({
                    success: false,
                    message: "Profile picture must be a valid Cloudinary URL"
                });
            }

            if (profilePic.startsWith("data:")) {
                return res.status(400).json({
                    success: false,
                    message: "Direct signed upload required for profile pictures. Base64 is not permitted."
                });
            }

            let parsedUrl;
            try {
                parsedUrl = new URL(profilePic);
            } catch (err) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid profile picture URL format"
                });
            }

            const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
            if (parsedUrl.hostname !== "res.cloudinary.com") {
                return res.status(400).json({
                    success: false,
                    message: "Profile picture URL must be hosted on res.cloudinary.com"
                });
            }

            if (cloudName && !parsedUrl.pathname.startsWith(`/${cloudName}/`)) {
                return res.status(400).json({
                    success: false,
                    message: `Profile picture does not belong to authorized Cloudinary cloud (${cloudName})`
                });
            }

            const expectedFolderPrefix = `strawchat/${userId}/`;
            const uploadIdx = parsedUrl.pathname.indexOf("/upload/");
            if (uploadIdx === -1) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid Cloudinary upload URL path"
                });
            }

            const afterUpload = parsedUrl.pathname.slice(uploadIdx + "/upload/".length);
            const folderIdx = afterUpload.indexOf(expectedFolderPrefix);
            if (folderIdx === -1) {
                return res.status(400).json({
                    success: false,
                    message: "Profile picture must belong to the authenticated user's folder"
                });
            }

            const publicIdWithExt = afterUpload.slice(folderIdx);
            const publicId = publicIdWithExt.replace(/\.[a-zA-Z0-9]+$/, "");

            if (!publicId.startsWith(expectedFolderPrefix)) {
                return res.status(400).json({
                    success: false,
                    message: "Profile picture public ID does not match the authenticated user's folder"
                });
            }

            // Verify the publicId through the Cloudinary API
            let resource;
            try {
                resource = await cloudinary.api.resource(publicId, {
                    resource_type: "image",
                    type: "upload"
                });
            } catch (apiErr) {
                return res.status(400).json({
                    success: false,
                    message: `Cloudinary asset verification failed: ${apiErr.message || "Asset not found"}`
                });
            }

            if (!resource || resource.public_id !== publicId) {
                return res.status(400).json({
                    success: false,
                    message: "Verified public ID does not match requested asset"
                });
            }

            if (resource.resource_type !== "image") {
                return res.status(400).json({
                    success: false,
                    message: "Profile picture must be an image resource"
                });
            }

            const verifiedFormat = (resource.format || "").toLowerCase();
            if (verifiedFormat && !ALLOWED_IMAGE_FORMATS.includes(verifiedFormat)) {
                return res.status(400).json({
                    success: false,
                    message: `Disallowed profile picture format (.${verifiedFormat}). Allowed: ${ALLOWED_IMAGE_FORMATS.join(", ")}`
                });
            }

            if (resource.bytes && resource.bytes > MAX_IMAGE_SIZE) {
                return res.status(400).json({
                    success: false,
                    message: `Profile picture exceeds 10MB limit (${(resource.bytes / (1024 * 1024)).toFixed(1)}MB)`
                });
            }

            // Build URL server-side from verified secure_url
            updateData.profilePic = resource.secure_url;
        }

        const updatedUser = await User.findByIdAndUpdate(userId, updateData, { new: true }).select("-password");

        res.json({ success: true, user: updatedUser });
    } catch (error) {
        console.error("updateProfile error:", error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Controller to get all users with follow status for discovery
export const getAllUsers = async (req, res) => {
    try {
        const myId = req.user._id.toString();
        const currentUser = await User.findById(myId);
        if (!currentUser) {
            return res.json({ success: false, message: "User not found" });
        }

        const myFollowing = (currentUser.following || []).map(id => id.toString());
        const myFollowers = (currentUser.followers || []).map(id => id.toString());

        const myBlockedIds = await getBlockedUserIds(myId);
        const blockedByOthersIds = await getBlockedByUserIds(myId);

        const users = await User.find({ _id: { $ne: myId } }).select("-password");

        const formattedUsers = [];
        for (const u of users) {
            const uId = u._id.toString();
            const isBlockedByMe = myBlockedIds.includes(uId);
            const isBlockedByThem = blockedByOthersIds.includes(uId);
            const isBlocked = isBlockedByMe || isBlockedByThem;

            const isFollowing = myFollowing.includes(uId);
            const isFollower = myFollowers.includes(uId);
            const isMutual = !isBlocked && isFollowing && isFollower;

            const userPrivacy = u.privacy || {};
            // Privacy rule: Appear in Find Pirates search: On / Off (off hides me from search results; existing mutual follows are unaffected)
            if (userPrivacy.appearInSearch === false && !isMutual) {
                continue;
            }

            const sanitized = sanitizeUserForViewer(u, currentUser, isBlocked);

            const entry = {
                _id: u._id,
                fullName: u.fullName,
                isFollowing,
                isFollower,
                isMutual,
                isBlocked: isBlockedByMe,
                isBlockedByThem,
                isBlockedEitherWay: isBlocked,
            };

            if (!isBlocked && u.email) {
                entry.email = u.email;
            }
            if (sanitized.profilePic !== undefined) {
                entry.profilePic = sanitized.profilePic;
            }
            if (sanitized.bio !== undefined) {
                entry.bio = sanitized.bio;
            }
            if (sanitized.lastSeen !== undefined) {
                entry.lastSeen = sanitized.lastSeen;
            }

            formattedUsers.push(entry);
        }

        res.json({ success: true, users: formattedUsers });
    } catch (error) {
        console.log(error.message);
        res.json({ success: false, message: error.message });
    }
};

// Controller to get privacy settings of authenticated user
export const getPrivacySettings = async (req, res) => {
    try {
        const user = await User.findById(req.user._id, "privacy");
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }
        const defaultPrivacy = {
            lastSeen: "Everyone",
            profilePic: "Everyone",
            bio: "Everyone",
            readReceipts: true,
            appearInSearch: true,
            status: "Mutual follows",
            pushEnabledPreview: true
        };
        const privacy = {
            ...defaultPrivacy,
            ...(user.privacy ? (user.privacy.toObject ? user.privacy.toObject() : user.privacy) : {})
        };
        return res.json({ success: true, privacy });
    } catch (error) {
        console.error("getPrivacySettings error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Controller to update privacy settings
export const updatePrivacySettings = async (req, res) => {
    try {
        const userId = req.user._id;
        const { lastSeen, profilePic, bio, readReceipts, appearInSearch } = req.body;

        const updateFields = {};
        if (lastSeen !== undefined) {
            if (!["Everyone", "Nobody"].includes(lastSeen)) {
                return res.status(400).json({ success: false, message: "lastSeen must be 'Everyone' or 'Nobody'" });
            }
            updateFields["privacy.lastSeen"] = lastSeen;
        }
        if (profilePic !== undefined) {
            if (!["Everyone", "Nobody"].includes(profilePic)) {
                return res.status(400).json({ success: false, message: "profilePic must be 'Everyone' or 'Nobody'" });
            }
            updateFields["privacy.profilePic"] = profilePic;
        }
        if (bio !== undefined) {
            if (!["Everyone", "Nobody"].includes(bio)) {
                return res.status(400).json({ success: false, message: "bio must be 'Everyone' or 'Nobody'" });
            }
            updateFields["privacy.bio"] = bio;
        }
        if (readReceipts !== undefined) {
            if (typeof readReceipts !== "boolean") {
                return res.status(400).json({ success: false, message: "readReceipts must be a boolean" });
            }
            updateFields["privacy.readReceipts"] = readReceipts;
        }
        if (appearInSearch !== undefined) {
            if (typeof appearInSearch !== "boolean") {
                return res.status(400).json({ success: false, message: "appearInSearch must be a boolean" });
            }
            updateFields["privacy.appearInSearch"] = appearInSearch;
        }
        if (req.body.status !== undefined) {
            if (!["Mutual follows", "Nobody"].includes(req.body.status)) {
                return res.status(400).json({ success: false, message: "status must be 'Mutual follows' or 'Nobody'" });
            }
            updateFields["privacy.status"] = req.body.status;
        }
        if (req.body.pushEnabledPreview !== undefined) {
            if (typeof req.body.pushEnabledPreview !== "boolean") {
                return res.status(400).json({ success: false, message: "pushEnabledPreview must be a boolean" });
            }
            updateFields["privacy.pushEnabledPreview"] = req.body.pushEnabledPreview;
        }

        const updatedUser = await User.findByIdAndUpdate(
            userId,
            { $set: updateFields },
            { new: true, select: "-password" }
        );

        // Sync live across my tabs
        emitToUser(userId, "privacyUpdated", updatedUser.privacy);

        // Notify open chats without refresh
        io.emit("userPrivacyChanged", {
            userId: userId.toString(),
            privacy: updatedUser.privacy
        });

        // Live refresh of online status if lastSeen setting changed
        if (lastSeen !== undefined) {
            await broadcastOnlineUsersToAll();
        }

        return res.json({
            success: true,
            message: "Privacy settings updated successfully",
            privacy: updatedUser.privacy
        });
    } catch (error) {
        console.error("updatePrivacySettings error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Controller to follow or unfollow a user
export const toggleFollowUser = async (req, res) => {
    try {
        const myId = req.user._id;
        const targetId = req.params.id;

        if (myId.toString() === targetId.toString()) {
            return res.status(400).json({ success: false, message: "You cannot follow yourself" });
        }

        if (!mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ success: false, message: "Invalid user ID" });
        }

        // Neither side can perform follow actions while a block exists in either direction
        const blocked = await isBlockedEitherWay(myId, targetId);
        if (blocked) {
            return res.status(403).json({ success: false, message: "Cannot follow a blocked pirate" });
        }

        const currentUser = await User.findById(myId);
        const targetUser = await User.findById(targetId);

        if (!targetUser) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        const isCurrentlyFollowing = (currentUser.following || []).some(
            id => id.toString() === targetId.toString()
        );

        if (isCurrentlyFollowing) {
            // Unfollow
            currentUser.following = (currentUser.following || []).filter(
                id => id.toString() !== targetId.toString()
            );
            targetUser.followers = (targetUser.followers || []).filter(
                id => id.toString() !== myId.toString()
            );
        } else {
            // Follow
            if (!currentUser.following) currentUser.following = [];
            currentUser.following.push(targetId);

            if (!targetUser.followers) targetUser.followers = [];
            targetUser.followers.push(myId);
        }

        await currentUser.save();
        await targetUser.save();

        const isFollowing = !isCurrentlyFollowing;
        const targetFollowersStrings = (targetUser.followers || []).map(id => id.toString());
        const targetFollowingStrings = (targetUser.following || []).map(id => id.toString());
        const isMutual = isFollowing && targetFollowingStrings.includes(myId.toString());

        res.json({
            success: true,
            isFollowing,
            isMutual,
            message: isFollowing ? `You are now following ${targetUser.fullName}` : `Unfollowed ${targetUser.fullName}`
        });
    } catch (error) {
        console.log(error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Controller to block a pirate
export const blockUser = async (req, res) => {
    try {
        const myId = req.user._id;
        const targetId = req.params.id;

        if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ success: false, message: "Invalid pirate ID" });
        }

        if (myId.toString() === targetId.toString()) {
            return res.status(400).json({ success: false, message: "You cannot block yourself" });
        }

        const targetUser = await User.findById(targetId, "fullName");
        if (!targetUser) {
            return res.status(404).json({ success: false, message: "Pirate not found" });
        }

        // Upsert block record
        await Block.findOneAndUpdate(
            { blockerId: myId, blockedId: targetId },
            { blockerId: myId, blockedId: targetId, createdAt: new Date() },
            { upsert: true, new: true }
        );

        // Sync block change live to all my own sockets
        emitToUser(myId, "userBlocked", { blockedId: targetId.toString() });

        return res.json({
            success: true,
            message: `${targetUser.fullName} has been blocked`,
            blockedId: targetId.toString()
        });
    } catch (error) {
        console.error("blockUser error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Controller to unblock a pirate
export const unblockUser = async (req, res) => {
    try {
        const myId = req.user._id;
        const targetId = req.params.id;

        if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ success: false, message: "Invalid pirate ID" });
        }

        await Block.findOneAndDelete({ blockerId: myId, blockedId: targetId });

        // Sync unblock change live to all my own sockets
        emitToUser(myId, "userUnblocked", { unblockedId: targetId.toString() });

        const targetUser = await User.findById(targetId, "fullName");
        const name = targetUser?.fullName || "Pirate";

        return res.json({
            success: true,
            message: `${name} has been unblocked`,
            unblockedId: targetId.toString()
        });
    } catch (error) {
        console.error("unblockUser error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Controller to get blocked pirates list for Settings
export const getBlockedUsers = async (req, res) => {
    try {
        const myId = req.user._id;
        const blocks = await Block.find({ blockerId: myId })
            .populate("blockedId", "fullName email profilePic bio lastSeen")
            .sort({ createdAt: -1 });

        const blockedPirates = blocks
            .filter(b => b.blockedId)
            .map(b => ({
                _id: b.blockedId._id,
                fullName: b.blockedId.fullName,
                email: b.blockedId.email,
                profilePic: b.blockedId.profilePic,
                bio: b.blockedId.bio,
                lastSeen: b.blockedId.lastSeen,
                blockedAt: b.createdAt
            }));

        return res.json({ success: true, blockedUsers: blockedPirates });
    } catch (error) {
        console.error("getBlockedUsers error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};