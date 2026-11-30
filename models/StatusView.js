import mongoose from "mongoose";

const statusViewSchema = new mongoose.Schema({
    statusId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Status",
        required: true,
        index: true
    },
    statusOwnerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true
    },
    viewerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true
    },
    viewedAt: {
        type: Date,
        default: Date.now
    },
    // Same expiration as parent status so view documents TTL purge automatically
    expiresAt: {
        type: Date,
        required: true
    }
}, { timestamps: true });

// One unique view record per (status, viewer)
statusViewSchema.index({ statusId: 1, viewerId: 1 }, { unique: true });
statusViewSchema.index({ statusOwnerId: 1, viewedAt: -1 });

// TTL index to purge views once status expires
statusViewSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const StatusView = mongoose.model("StatusView", statusViewSchema);

export default StatusView;
