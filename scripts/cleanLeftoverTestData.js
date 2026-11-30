import mongoose from 'mongoose';
import dns from 'dns';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

dns.setServers(['8.8.8.8', '1.1.1.1']);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

import User from '../models/User.js';
import Message from '../models/Message.js';
import Block from '../models/Block.js';
import Report from '../models/Report.js';

async function cleanup() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("MONGODB_URI is not defined in server/.env");
    process.exit(1);
  }

  await mongoose.connect(uri, { dbName: 'chat-app' });
  console.log("Connected to MongoDB:", mongoose.connection.name);

  // Find any test users with grandline.sea email
  const testUsers = await User.find({
    $or: [
      { email: { $regex: /@grandline\.sea$/i } },
      { email: { $regex: /^pirate_[abc]_/i } }
    ]
  });

  console.log(`Found ${testUsers.length} leftover test users in database '${mongoose.connection.name}':`);
  testUsers.forEach(u => console.log(` - ${u.fullName} (${u.email}) [ID: ${u._id}]`));

  if (testUsers.length > 0) {
    const userIds = testUsers.map(u => u._id);

    const delMsgs = await Message.deleteMany({
      $or: [{ senderId: { $in: userIds } }, { receiverId: { $in: userIds } }]
    });
    console.log(`Deleted ${delMsgs.deletedCount} test messages.`);

    const delBlocks = await Block.deleteMany({
      $or: [{ blockerId: { $in: userIds } }, { blockedId: { $in: userIds } }]
    });
    console.log(`Deleted ${delBlocks.deletedCount} test blocks.`);

    const delReports = await Report.deleteMany({
      $or: [{ reporterId: { $in: userIds } }, { targetUserId: { $in: userIds } }]
    });
    console.log(`Deleted ${delReports.deletedCount} test reports.`);

    const delUsers = await User.deleteMany({ _id: { $in: userIds } });
    console.log(`Deleted ${delUsers.deletedCount} test users.`);
  }

  await mongoose.disconnect();
  console.log("Cleanup complete.");
}

cleanup().catch(err => {
  console.error("Cleanup error:", err);
  process.exit(1);
});
