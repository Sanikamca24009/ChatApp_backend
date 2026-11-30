import mongoose from 'mongoose';

const conversationSettingsSchema = new mongoose.Schema({
    // For direct chats: sorted concatenated IDs (e.g., id1_id2 where id1 < id2)
    pairKey: {
        type: String,
        default: null
    },
    // For crew chats: crewId
    crewId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Crew',
        default: null
    },
    // Disappearing duration in seconds: 0 (Off), 86400 (24h), 604800 (7d), 7776000 (90d), or dev-only 30s
    disappearingSeconds: {
        type: Number,
        default: 0,
        required: true
    },
    changedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    changedAt: {
        type: Date,
        default: Date.now
    }
}, { timestamps: true });

conversationSettingsSchema.index({ pairKey: 1 }, { unique: true, sparse: true, name: "pairKey_unique_sparse_1" });
conversationSettingsSchema.index({ crewId: 1 }, { unique: true, sparse: true, name: "crewId_unique_sparse_1" });

const ConversationSettings = mongoose.model('ConversationSettings', conversationSettingsSchema);

export default ConversationSettings;
