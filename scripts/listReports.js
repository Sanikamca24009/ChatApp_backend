import mongoose from 'mongoose';
import dns from 'dns';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

dns.setServers(['8.8.8.8', '1.1.1.1']);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

import Report from '../models/Report.js';
import User from '../models/User.js';
import Message from '../models/Message.js';

async function listReports() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("MONGODB_URI is not defined in server/.env");
    process.exit(1);
  }

  // Parse optional --status flag (e.g. --status open, --status pending)
  let statusFilter = null;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--status' && args[i + 1]) {
      statusFilter = args[i + 1].trim();
      break;
    } else if (args[i].startsWith('--status=')) {
      statusFilter = args[i].split('=')[1].trim();
      break;
    }
  }

  await mongoose.connect(uri, { dbName: 'chat-app' });
  console.log(`Connected to database '${mongoose.connection.name}'. Fetching reports...\n`);

  const query = {};
  if (statusFilter) {
    query.status = statusFilter;
    console.log(`Filtering by status: "${statusFilter}"`);
  }

  const reports = await Report.find(query)
    .populate("reporterId", "fullName email")
    .populate("targetUserId", "fullName email")
    .populate("messageId", "text messageType createdAt")
    .sort({ createdAt: -1 });

  console.log(`Total Reports Found: ${reports.length}\n`);
  console.log('='.repeat(70));

  if (reports.length === 0) {
    console.log("No reports matching criteria.");
  } else {
    reports.forEach((rep, idx) => {
      console.log(`\n[REPORT #${idx + 1}] ID: ${rep._id}`);
      console.log(`  Status       : ${rep.status.toUpperCase()}`);
      console.log(`  Filed At     : ${new Date(rep.createdAt).toLocaleString()}`);
      console.log(`  Reporter     : ${rep.reporterId?.fullName || 'Unknown'} (${rep.reporterId?.email || 'N/A'}) [ID: ${rep.reporterId?._id || rep.reporterId}]`);
      console.log(`  Reported User: ${rep.targetUserId?.fullName || 'Unknown'} (${rep.targetUserId?.email || 'N/A'}) [ID: ${rep.targetUserId?._id || rep.targetUserId}]`);
      console.log(`  Reason       : ${rep.reason}`);
      console.log(`  Details      : ${rep.details || '(None provided)'}`);

      if (rep.messageId) {
        console.log(`  Target Msg ID: ${rep.messageId._id} [Type: ${rep.messageId.messageType || 'text'}, Text: "${(rep.messageId.text || '').slice(0, 50)}"]`);
      }

      console.log(`  Evidence Snapshot (${(rep.snapshot || []).length} message(s)):`);
      if (!rep.snapshot || rep.snapshot.length === 0) {
        console.log(`    (No message snapshot captured)`);
      } else {
        rep.snapshot.forEach((snap, sIdx) => {
          const time = snap.createdAt ? new Date(snap.createdAt).toLocaleTimeString() : 'Unknown';
          const textPreview = snap.text ? `"${snap.text.replace(/\n/g, ' ')}"` : '(no text)';
          const media = snap.mediaUrl ? `[Media: ${snap.mediaUrl}]` : '';
          console.log(`    ${sIdx + 1}. [${time}] (${snap.messageType}) ${textPreview} ${media}`);
        });
      }
      console.log('-'.repeat(70));
    });
  }

  console.log('='.repeat(70));
  await mongoose.disconnect();
}

listReports().catch(err => {
  console.error("listReports error:", err);
  process.exit(1);
});
