import mongoose from 'mongoose';
import { FAR_FUTURE_MUTE_DATE } from '../lib/muteHelper.js';

const chatSettingsSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    chatId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        index: true
    },
    chatType: {
        type: String,
        enum: ['direct', 'crew'],
        default: 'direct'
    },
    isLocked: {
        type: Boolean,
        default: false
    },
    lockedAt: {
        type: Date,
        default: null
    },
    clearedAt: {
        type: Date,
        default: null
    },
    isHidden: {
        type: Boolean,
        default: false
    },
    hiddenAt: {
        type: Date,
        default: null
    },
    isArchived: {
        type: Boolean,
        default: false
    },
    archivedAt: {
        type: Date,
        default: null
    },
    isPinned: {
        type: Boolean,
        default: false
    },
    pinnedAt: {
        type: Date,
        default: null
    },
    isFavourite: {
        type: Boolean,
        default: false
    },
    markedUnread: {
        type: Boolean,
        default: false
    },
    lockPinHash: {
        type: String,
        default: null
    },
    mutedUntil: {
        type: Date,
        default: null,
        set: function(val) {
            if (val === null || val === undefined) return null;
            if (typeof val === 'string') {
                const lower = val.trim().toLowerCase();
                if (lower === 'forever' || lower === 'always' || lower === 'indefinite') {
                    return FAR_FUTURE_MUTE_DATE;
                }
            }
            return val;
        }
    }
}, { timestamps: true });

// Custom cast hook to cleanly hydrate legacy string values from existing MongoDB documents
const origMutedUntilCast = chatSettingsSchema.path('mutedUntil').cast.bind(chatSettingsSchema.path('mutedUntil'));
chatSettingsSchema.path('mutedUntil').cast = function(val, doc, isInit) {
    if (val === null || val === undefined) return null;
    if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        if (lower === 'forever' || lower === 'always' || lower === 'indefinite') {
            return FAR_FUTURE_MUTE_DATE;
        }
    }
    return origMutedUntilCast(val, doc, isInit);
};

// Compound unique index ensuring one settings record per user per chat
chatSettingsSchema.index({ userId: 1, chatId: 1 }, { unique: true });

const ChatSettings = mongoose.model('ChatSettings', chatSettingsSchema);

export default ChatSettings;
