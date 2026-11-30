import mongoose from "mongoose";

const statusSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true
    },
    type: {
        type: String,
        enum: ["text", "image", "video"],
        required: true
    },
    // Plain text content for text status (max 700 chars, no HTML)
    content: {
        type: String,
        default: "",
        maxlength: 700
    },
    // Optional caption for image/video status (max 200 chars, no HTML)
    caption: {
        type: String,
        default: "",
        maxlength: 200
    },
    // Fixed themed palette
    bgColor: {
        type: String,
        enum: ["parchment", "navy", "crimson", "gold", "sea-teal"],
        default: "navy"
    },
    // Fixed typography list
    font: {
        type: String,
        enum: ["classic", "pirate", "typewriter"],
        default: "classic"
    },
    // Server-constructed verified Cloudinary secure_url (never client-provided)
    mediaUrl: {
        type: String,
        default: null
    },
    mediaPublicId: {
        type: String,
        default: null
    },
    // Display duration in seconds (5 for text/image, actual video duration <= 30 for video)
    duration: {
        type: Number,
        default: 5
    },
    fileSize: {
        type: Number,
        default: null
    },
    format: {
        type: String,
        default: null
    },
    // Server computes expiresAt = createdAt + 24 hours
    expiresAt: {
        type: Date,
        required: true
    }
}, { timestamps: true });

// Compound query index for fetching active statuses by user
statusSchema.index({ userId: 1, expiresAt: 1, createdAt: -1 });

// MongoDB TTL index: automatically deletes status document after expiresAt
statusSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Status = mongoose.model("Status", statusSchema);

export default Status;
