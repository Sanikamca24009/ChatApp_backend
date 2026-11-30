import express from 'express'
import { checkAuth, getAllUsers, login, Signup, toggleFollowUser, updateProfile, changePassword, logoutAllDevices, blockUser, unblockUser, getBlockedUsers, getPrivacySettings, updatePrivacySettings } from '../controllers/userController.js';
import { protectRouter } from '../middleware/auth.js';
import { ipAuthLimiter, emailAuthLimiter } from '../middleware/rateLimiter.js';

const userRouter = express.Router();

userRouter.post('/signup', ipAuthLimiter, emailAuthLimiter, Signup);
userRouter.post('/login', ipAuthLimiter, emailAuthLimiter, login);
userRouter.post('/logout-all', protectRouter, logoutAllDevices);
userRouter.put('/change-password', protectRouter, ipAuthLimiter, changePassword);
userRouter.put('/update-profile', protectRouter, updateProfile);
userRouter.get('/privacy', protectRouter, getPrivacySettings);
userRouter.put('/privacy', protectRouter, updatePrivacySettings);
userRouter.get('/check', protectRouter, checkAuth);
userRouter.get('/all', protectRouter, getAllUsers);
userRouter.post('/follow/:id', protectRouter, toggleFollowUser);
userRouter.post('/block/:id', protectRouter, blockUser);
userRouter.post('/unblock/:id', protectRouter, unblockUser);
userRouter.get('/blocked', protectRouter, getBlockedUsers);

export default userRouter;

