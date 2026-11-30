import jwt from "jsonwebtoken";
import config from "../config.js";

/**
 * Generates a signed JWT authentication token for a user.
 * Includes userId, tokenVersion, and a 7-day expiration.
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @param {number} [tokenVersion=0]
 * @returns {string} signed JWT
 */
export const generateToken = (userId, tokenVersion = 0) => {
    return jwt.sign(
        {
            userId: userId.toString(),
            tokenVersion: Number(tokenVersion) || 0
        },
        config.JWT_SECRET,
        { expiresIn: "7d" }
    );
};