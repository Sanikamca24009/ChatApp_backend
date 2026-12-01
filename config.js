import "dotenv/config";

/**
 * Single source of truth for checking if the application is running in production.
 * @returns {boolean}
 */
export const isProduction = () => {
    return process.env.NODE_ENV === "production";
};

/**
 * Validates environment configuration.
 * In production: fails fast naming any missing or invalid variable (never printing secrets).
 * In development: applies safe fallbacks and emits descriptive warnings.
 */
export function validateEnv(customEnv = process.env) {
    const isProd = customEnv.NODE_ENV === "production";
    const missing = [];
    const invalid = [];

    // 1. MONGODB_URI
    const MONGODB_URI = customEnv.MONGODB_URI;
    if (!MONGODB_URI) {
        if (isProd) {
            missing.push("MONGODB_URI");
        } else {
            console.warn("[Config] Warning: MONGODB_URI is not set. Local dev fallback will be used.");
        }
    }

    // 2. JWT_SECRET (must be at least 32 characters in production)
    const JWT_SECRET = customEnv.JWT_SECRET;
    if (!JWT_SECRET) {
        if (isProd) {
            missing.push("JWT_SECRET");
        } else {
            console.warn("[Config] Warning: JWT_SECRET is not set. Using dev fallback key.");
        }
    } else if (isProd && JWT_SECRET.length < 32) {
        invalid.push("JWT_SECRET must be at least 32 characters in production");
    }

    // 3. CLIENT_URL (one or more allowed origins, comma separated)
    const rawClientUrl = customEnv.CLIENT_URL;
    let clientOrigins = [];
    if (rawClientUrl && typeof rawClientUrl === "string") {
        clientOrigins = rawClientUrl
            .split(",")
            .map((url) => url.trim().replace(/\/+$/, ""))
            .filter(Boolean);
    }

    if (!isProd) {
        // Automatically allow local development Vite and server origins
        const devDefaults = [
            "http://localhost:5173",
            "http://localhost:4173",
            "http://localhost:3000",
            "http://localhost:5001",
            "http://127.0.0.1:5173",
            "http://127.0.0.1:4173",
            "http://127.0.0.1:3000",
            "http://127.0.0.1:5001"
        ];
        devDefaults.forEach((origin) => {
            if (!clientOrigins.includes(origin)) {
                clientOrigins.push(origin);
            }
        });
    } else if (clientOrigins.length === 0) {
        missing.push("CLIENT_URL");
    }

    // 4. CLOUDINARY Settings
    const CLOUDINARY_CLOUD_NAME = customEnv.CLOUDINARY_CLOUD_NAME;
    const CLOUDINARY_API_KEY = customEnv.CLOUDINARY_API_KEY;
    const CLOUDINARY_API_SECRET = customEnv.CLOUDINARY_API_SECRET || customEnv.CLOUDINARY_ApI_SECRET;

    if (isProd) {
        if (!CLOUDINARY_CLOUD_NAME) missing.push("CLOUDINARY_CLOUD_NAME");
        if (!CLOUDINARY_API_KEY) missing.push("CLOUDINARY_API_KEY");
        if (!CLOUDINARY_API_SECRET) missing.push("CLOUDINARY_API_SECRET");
    }

    // 5. VAPID Push Notification Keys
    const VAPID_PUBLIC_KEY = customEnv.VAPID_PUBLIC_KEY;
    const VAPID_PRIVATE_KEY = customEnv.VAPID_PRIVATE_KEY;
    const VAPID_SUBJECT = customEnv.VAPID_SUBJECT || "mailto:admin@strawchat.app";

    if (isProd) {
        if (!VAPID_PUBLIC_KEY) missing.push("VAPID_PUBLIC_KEY");
        if (!VAPID_PRIVATE_KEY) missing.push("VAPID_PRIVATE_KEY");
    }

    // 6. Unlock-token secret (falls back to JWT_SECRET if not explicitly separate)
    const UNLOCK_TOKEN_SECRET = customEnv.UNLOCK_TOKEN_SECRET || JWT_SECRET || "dev_unlock_token_secret_key_32_bytes_long";

    // 7. TURN Settings (warn if missing)
    const TURN_URL = customEnv.TURN_URL;
    const TURN_USERNAME = customEnv.TURN_USERNAME;
    const TURN_CREDENTIAL = customEnv.TURN_CREDENTIAL;
    if (!TURN_URL || !TURN_USERNAME || !TURN_CREDENTIAL) {
        console.warn("[Config] Notice: TURN settings (TURN_URL, TURN_USERNAME, TURN_CREDENTIAL) are not provided. Direct STUN/P2P signaling will be used.");
    }

    // 8. REDIS_URL (Optional)
    const REDIS_URL = customEnv.REDIS_URL || null;

    // Fail-fast in production if missing or invalid
    if (isProd && (missing.length > 0 || invalid.length > 0)) {
        const errors = [];
        if (missing.length > 0) {
            errors.push(`Missing required environment variable(s): ${missing.join(", ")}`);
        }
        if (invalid.length > 0) {
            errors.push(...invalid);
        }
        const failMessage = `[CONFIG ERROR] Production startup aborted: ${errors.join(" | ")}`;
        console.error(failMessage);
        throw new Error(failMessage);
    }

    return {
        NODE_ENV: customEnv.NODE_ENV || "development",
        PORT: customEnv.PORT ? parseInt(customEnv.PORT, 10) : 5001,
        MONGODB_URI: MONGODB_URI || "mongodb://localhost:27017/strawchat_dev",
        DB_NAME: customEnv.DB_NAME || (isProd ? "chat-app" : "strawchat_dev"),
        JWT_SECRET: JWT_SECRET || "strawchat_dev_jwt_secret_key_at_least_32_chars_long",
        CLIENT_URL: clientOrigins,
        CLOUDINARY_CLOUD_NAME: CLOUDINARY_CLOUD_NAME || "",
        CLOUDINARY_API_KEY: CLOUDINARY_API_KEY || "",
        CLOUDINARY_API_SECRET: CLOUDINARY_API_SECRET || "",
        VAPID_PUBLIC_KEY: VAPID_PUBLIC_KEY || "",
        VAPID_PRIVATE_KEY: VAPID_PRIVATE_KEY || "",
        VAPID_SUBJECT,
        UNLOCK_TOKEN_SECRET,
        TURN_URL: TURN_URL || null,
        TURN_USERNAME: TURN_USERNAME || null,
        TURN_CREDENTIAL: TURN_CREDENTIAL || null,
        REDIS_URL,
        isProduction: isProd
    };
}

const config = validateEnv(process.env);

export default config;
