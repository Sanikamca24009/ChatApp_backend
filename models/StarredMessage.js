import mongoose from 'mongoose';

const starredMessageSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    messageId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Message',
        required: true,
        index: true
    },
    chatType: {
        type: String,
        enum: ['direct', 'crew'],
        required: true
    },
    chatId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        index: true
    },
    createdAt: {
        type: Date,
        default: Date.now
    }
}, { timestamps: false });

// Unique compound index (userId, messageId) to prevent duplicate stars
starredMessageSchema.index({ userId: 1, messageId: 1 }, { unique: true });
// Fast query for starred messages filtered by chat or global
starredMessageSchema.index({ userId: 1, chatId: 1, createdAt: -1 });
starredMessageSchema.index({ userId: 1, createdAt: -1, _id: -1 });

const StarredMessage = mongoose.model('StarredMessage', starredMessageSchema);

export default StarredMessage;
