import mongoose from "mongoose";

const messageSchema = new mongoose.Schema({
    senderId: {type: mongoose.Schema.Types.ObjectId, ref:"User", required: true},
    receiverId: {type: mongoose.Schema.Types.ObjectId, ref:"User"},
    crewId: {type: mongoose.Schema.Types.ObjectId, ref:"Crew"},
    senderRole: {type: String, default: "Crewmate"},
    text: {type: String},
    image: {type: String},
    messageType: {
        type: String,
        enum: ["text", "image", "video", "document", "audio", "contact", "poll", "sticker"],
        default: "text"
    },
    mediaUrl: { type: String, default: null },
    mediaPublicId: { type: String, default: null },
    fileName: { type: String, default: null },
    fileSize: { type: Number, default: null },
    mimeType: { type: String, default: null },
    duration: { type: Number, default: 0 },
    waveform: { type: [Number], default: [] },
    playedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    contactData: {
        type: {
            userId: { type: String, default: null },
            fullName: { type: String, default: "" },
            profilePic: { type: String, default: null },
            bio: { type: String, default: "" }
        },
        default: null
    },
    pollData: {
        type: {
            question: { type: String, default: "" },
            allowMultiple: { type: Boolean, default: false },
            options: [
                {
                    _id: false,
                    text: { type: String, required: true },
                    votes: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }]
                }
            ]
        },
        default: null
    },
    stickerEmoji: { type: String, default: null },
    stickerUrl: { type: String, default: null },
    status: {type: String, enum: ["sent", "delivered", "seen"], default: "sent"},
    isBlockedDelivery: { type: Boolean, default: false },
    deliveredAt: { type: Date, default: null },
    seen: {type: Boolean, default: false},
    seenAt: { type: Date, default: null },
    seenBy: [{type: mongoose.Schema.Types.ObjectId, ref:"User"}],
    readReceipts: [
        {
            user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
            readAt: { type: Date, default: Date.now }
        }
    ],
    deliveryReceipts: [
        {
            user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
            deliveredAt: { type: Date, default: Date.now }
        }
    ],
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    isEveryoneMention: { type: Boolean, default: false },
    replyTo: {type: mongoose.Schema.Types.ObjectId, ref: "Message", default: null},
    isForwarded: {type: Boolean, default: false},
    isSystem: {type: Boolean, default: false},
    isPinned: {type: Boolean, default: false},
    pinnedBy: {type: mongoose.Schema.Types.ObjectId, ref: "User", default: null},
    pinnedAt: {type: Date, default: null},
    editedAt: {type: Date, default: null},
    deletedFor: [{type: mongoose.Schema.Types.ObjectId, ref: "User"}],
    isDeletedForAll: {type: Boolean, default: false},
    deletedAt: {type: Date, default: null},
    reactions: [
        {
            userId: {type: mongoose.Schema.Types.ObjectId, ref: "User", required: true},
            emoji: {type: String, required: true},
            createdAt: {type: Date, default: Date.now}
        }
    ],
    statusReply: {
        type: new mongoose.Schema({
            statusId: { type: mongoose.Schema.Types.ObjectId, ref: "Status", default: null },
            statusType: { type: String, default: null },
            statusSnippet: { type: String, default: null },
            mediaUrl: { type: String, default: null },
            expiresAt: { type: Date, default: null }
        }, { _id: false }),
        default: null
    },
    clientMessageId: { type: String, default: null },
    expiresAt: {type: Date, default: null}
}, {timestamps: true});

// Compound indexes for fast cursor pagination and media queries on 1-to-1 conversations and crew channels
messageSchema.index({ senderId: 1, receiverId: 1, createdAt: -1, _id: -1 });
messageSchema.index({ receiverId: 1, senderId: 1, createdAt: -1, _id: -1 });
messageSchema.index({ crewId: 1, createdAt: -1, _id: -1 });
messageSchema.index({ crewId: 1, mentions: 1, createdAt: -1 });
messageSchema.index({ senderId: 1, receiverId: 1, messageType: 1, createdAt: -1 });
messageSchema.index({ crewId: 1, messageType: 1, createdAt: -1 });

// Unique sparse index on (senderId, clientMessageId) for idempotent send deduplication
messageSchema.index({ senderId: 1, clientMessageId: 1 }, { unique: true, sparse: true, name: "senderId_clientMessageId_unique_sparse_1" });

// MongoDB TTL index: automatically deletes expired messages when current time reaches expiresAt
messageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Message = mongoose.model("Message", messageSchema);

export default Message;

