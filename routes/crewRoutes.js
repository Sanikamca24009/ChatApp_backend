import express from 'express';
import { protectRouter } from '../middleware/auth.js';
import {
    createCrew,
    getUserCrews,
    getCrewMessages,
    getCrewMessagesAround,
    sendCrewMessage,
    updateCrewInfo,
    addCrewMembers,
    removeCrewMember,
    updateMemberRole,
    transferCaptaincy,
    exitCrew,
    deleteCrew
} from '../controllers/crewController.js';
import { searchInChat } from '../controllers/messageController.js';
import { searchLimiter } from './messageRoutes.js';

const crewRouter = express.Router();

// Existing endpoints
crewRouter.post("/create", protectRouter, createCrew);
crewRouter.get("/", protectRouter, getUserCrews);
crewRouter.get("/:crewId/messages/search", protectRouter, searchLimiter, searchInChat);
crewRouter.get("/:crewId/search", protectRouter, searchLimiter, searchInChat);
crewRouter.get("/:crewId/messages/around/:messageId", protectRouter, getCrewMessagesAround);
crewRouter.get("/:crewId/messages", protectRouter, getCrewMessages);
crewRouter.post("/:crewId/messages", protectRouter, sendCrewMessage);

// Crew Management endpoints
crewRouter.put("/:crewId", protectRouter, updateCrewInfo);
crewRouter.post("/:crewId/members", protectRouter, addCrewMembers);
crewRouter.delete("/:crewId/members/:targetUserId", protectRouter, removeCrewMember);
crewRouter.patch("/:crewId/members/:targetUserId/role", protectRouter, updateMemberRole);
crewRouter.post("/:crewId/transfer-captaincy", protectRouter, transferCaptaincy);
crewRouter.post("/:crewId/exit", protectRouter, exitCrew);
crewRouter.delete("/:crewId", protectRouter, deleteCrew);

export default crewRouter;
