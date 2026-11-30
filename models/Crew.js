import mongoose from "mongoose";

const crewSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true,
        minlength: 1,
        maxlength: 40
    },
    description: {
        type: String,
        default: "",
        maxlength: 200,
        trim: true
    },
    flag: {
        type: String,
        default: "🏴‍☠️"
    },
    image: {
        type: String,
        default: null
    },
    imagePublicId: {
        type: String,
        default: null
    },
    captain: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    members: [
        {
            user: {
                type: mongoose.Schema.Types.ObjectId,
                ref: "User",
                required: true
            },
            role: {
                type: String,
                enum: ["Captain", "First Mate", "Crewmate"],
                default: "Crewmate"
            },
            joinedAt: {
                type: Date,
                default: Date.now
            }
        }
    ],
}, { timestamps: true });

crewSchema.index({ captain: 1 });
crewSchema.index({ "members.user": 1 });

const Crew = mongoose.model("Crew", crewSchema);

export default Crew;
