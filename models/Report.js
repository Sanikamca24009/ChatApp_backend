import mongoose from "mongoose";

const reportSchema = new mongoose.Schema({
    reporterId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    targetUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    messageId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Message",
        default: null
    },
    reason: {
        type: String,
        enum: ["Spam", "Harassment", "Inappropriate content", "Other"],
        required: true
    },
    details: {
        type: String,
        maxlength: 300,
        default: ""
    },
    snapshot: [
        {
            messageId: { type: mongoose.Schema.Types.ObjectId, ref: "Message" },
            text: { type: String, default: "" },
            messageType: { type: String, default: "text" },
            mediaUrl: { type: String, default: "" },
            createdAt: { type: Date }
        }
    ],
    status: {
        type: String,
        enum: ["open", "pending", "reviewed", "dismissed"],
        default: "open"
    },
    createdAt: {
        type: Date,
        default: Date.now
    }
});

reportSchema.index({ reporterId: 1, targetUserId: 1, messageId: 1 });
reportSchema.index({ reporterId: 1, createdAt: -1 });

const Report = mongoose.model("Report", reportSchema);

export default Report;
