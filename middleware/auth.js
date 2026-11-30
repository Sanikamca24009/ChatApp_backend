import User from "../models/User.js";
import jwt from "jsonwebtoken";
import config from "../config.js";

/**
 * Middleware to protect routes via JWT authentication.
 * Checks token validity, user existence, and verifies tokenVersion claim
 * to ensure tokens invalidated by password change or global logout are rejected.
 */
export const protectRouter = async (req, res, next) => {
    try {
        const token = req.headers.token || (req.headers.authorization && req.headers.authorization.startsWith("Bearer ") ? req.headers.authorization.split(" ")[1] : null);

        if (!token) {
            return res.status(401).json({ success: false, message: "No authentication token provided" });
        }

        const decoded = jwt.verify(token, config.JWT_SECRET);
        if (!decoded || !decoded.userId) {
            return res.status(401).json({ success: false, message: "Invalid authentication token" });
        }

        const user = await User.findById(decoded.userId).select("-password");

        if (!user) {
            return res.status(401).json({ success: false, message: "User not found" });
        }

        const userVersion = user.tokenVersion || 0;

        // Verify tokenVersion claim
        if (decoded.tokenVersion !== undefined) {
            if (Number(decoded.tokenVersion) !== userVersion) {
                return res.status(401).json({
                    success: false,
                    message: "Session expired or invalidated. Please log in again."
                });
            }
        } else {
            // Existing token without tokenVersion claim: valid only if user has not invalidated initial session (version 0)
            if (userVersion !== 0) {
                return res.status(401).json({
                    success: false,
                    message: "Session expired or invalidated. Please log in again."
                });
            }
        }

        req.user = user;
        next();
    } catch (error) {
        return res.status(401).json({ success: false, message: "Authentication failed: " + error.message });
    }
};