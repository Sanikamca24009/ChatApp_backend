import express from "express";
import { createReport } from "../controllers/reportController.js";
import { protectRouter } from "../middleware/auth.js";
import { reportLimiter } from "../middleware/rateLimiter.js";

const reportRouter = express.Router();

reportRouter.post("/", protectRouter, reportLimiter, createReport);

export default reportRouter;
