import mongoose from "mongoose";

const rateLimitSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    totalHits: { type: Number, default: 0 },
    resetTime: { type: Date, required: true },
    expiresAt: { type: Date, required: true, index: { expires: 0 } }
}, { timestamps: true });

const RateLimit = mongoose.models.RateLimit || mongoose.model("RateLimit", rateLimitSchema);

export default RateLimit;
