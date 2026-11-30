import mongoose from "mongoose";

const userSchema = new mongoose.Schema({
    email: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        lowercase: true,
        maxlength: 254
    },
    fullName: {
        type: String,
        required: true,
        trim: true,
        maxlength: 100
    },
    password: {
        type: String,
        required: true
    },
    profilePic: {type: String, default: ""},
    bio: {type: String, default: "Sailor of the Straw Hat Crew", maxlength: 500},
    tokenVersion: { type: Number, default: 0 },
    lastSeen: {type: Date, default: Date.now},
    following: [{ type: mongoose.Schema.Types.ObjectId, ref: "User", default: [] }],
    followers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User", default: [] }],
    privacy: {
        lastSeen: { type: String, enum: ["Everyone", "Nobody"], default: "Everyone" },
        profilePic: { type: String, enum: ["Everyone", "Nobody"], default: "Everyone" },
        bio: { type: String, enum: ["Everyone", "Nobody"], default: "Everyone" },
        readReceipts: { type: Boolean, default: true },
        appearInSearch: { type: Boolean, default: true },
        status: { type: String, enum: ["Mutual follows", "Nobody"], default: "Mutual follows" },
        pushEnabledPreview: { type: Boolean, default: true }
    }
}, {timestamps: true});

const User = mongoose.model("User", userSchema);

export default User;

