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

const BASE_URL = 'http://localhost:5000/api';

async function postJson(url, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['token'] = token;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function putJson(url, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['token'] = token;
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function getJson(url, token) {
  const headers = {};
  if (token) headers['token'] = token;
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runTests() {
  console.log('==================================================');
  console.log('BLOCK, REPORT & PRIVACY SUITE: SAFETY & INTEGRATION');
  console.log('==================================================\n');

  // ── Safety Guard ──
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('SAFETY ERROR: MONGODB_URI not defined in server/.env');
    process.exit(1);
  }

  await mongoose.connect(uri, { dbName: 'chat-app' });
  const dbName = mongoose.connection.name || '';
  const isProd = process.env.NODE_ENV === 'production';
  const hasDevOrTest = dbName.toLowerCase().includes('dev') || dbName.toLowerCase().includes('test');
  const overrideFlag = process.argv.includes('--i-know-this-is-not-prod');

  console.log(`Environment: NODE_ENV=${process.env.NODE_ENV || 'development'}`);
  console.log(`Database Name: "${dbName}"`);
  console.log(`Override Flag: ${overrideFlag ? 'PRESENT' : 'NOT PRESENT'}\n`);

  if ((isProd || !hasDevOrTest) && !overrideFlag) {
    console.error('⛔ SAFETY REFUSAL: Refusing to run tests!');
    console.error(`Reason: NODE_ENV is '${process.env.NODE_ENV}' and database '${dbName}' does not contain 'dev' or 'test'.`);
    console.error('To run against this database safely, pass the explicit flag:');
    console.error('  node server/scripts/testBlockAndReportFlow.js --i-know-this-is-not-prod\n');
    await mongoose.disconnect();
    process.exit(1);
  }

  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`  ✓ PASS: ${message}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${message}`);
      failed++;
    }
  }

  const timestamp = Date.now();
  const userAEmail = `pirate_a_${timestamp}@grandline.sea`;
  const userBEmail = `pirate_b_${timestamp}@grandline.sea`;
  const userCEmail = `pirate_c_${timestamp}@grandline.sea`;
  const userDEmail = `pirate_d_${timestamp}@grandline.sea`;
  const password = 'PiratePassword#123';

  let idA, idB, idC, idD;
  let tokenA, tokenB, tokenC, tokenD;

  try {
    // 1. Create Test Pirates
    console.log('--- 1. Creating Test Pirates (A, B, C, D) ---');
    const resA = await postJson(`${BASE_URL}/auth/signup`, {
      fullName: 'Luffy Test',
      email: userAEmail,
      password,
      bio: 'King of the Pirates',
    });
    assert(resA.status === 201 && resA.data.token, 'Created Pirate A (Luffy)');
    tokenA = resA.data.token;
    idA = resA.data.userData._id;

    const resB = await postJson(`${BASE_URL}/auth/signup`, {
      fullName: 'Zoro Test',
      email: userBEmail,
      password,
      bio: 'Greatest Swordsman',
    });
    assert(resB.status === 201 && resB.data.token, 'Created Pirate B (Zoro)');
    tokenB = resB.data.token;
    idB = resB.data.userData._id;

    const resC = await postJson(`${BASE_URL}/auth/signup`, {
      fullName: 'Buggy Test',
      email: userCEmail,
      password,
      bio: 'Genius Jester Clown',
    });
    assert(resC.status === 201 && resC.data.token, 'Created Pirate C (Buggy)');
    tokenC = resC.data.token;
    idC = resC.data.userData._id;

    const resD = await postJson(`${BASE_URL}/auth/signup`, {
      fullName: 'Shanks Test',
      email: userDEmail,
      password,
      bio: 'Red Hair Emperor',
    });
    assert(resD.status === 201 && resD.data.token, 'Created Pirate D (Shanks - Isolated)');
    tokenD = resD.data.token;
    idD = resD.data.userData._id;

    // Mutual Follow A <-> B and A <-> C
    console.log('\n--- 2. Establishing Follow Relationships ---');
    await postJson(`${BASE_URL}/users/follow/${idB}`, {}, tokenA);
    await postJson(`${BASE_URL}/users/follow/${idA}`, {}, tokenB);
    await postJson(`${BASE_URL}/users/follow/${idC}`, {}, tokenA);
    await postJson(`${BASE_URL}/users/follow/${idA}`, {}, tokenC);

    const followCheck = await getJson(`${BASE_URL}/users/all`, tokenA);
    const zoro = followCheck.data.users?.find(u => u._id === idB);
    assert(zoro && zoro.isMutual, 'A and B are mutual followers');

    // Initial message A -> B
    const sendRes1 = await postJson(`${BASE_URL}/messages/send/${idB}`, { text: 'Ahoy Zoro! Join my crew.' }, tokenA);
    assert(sendRes1.status === 200 && sendRes1.data.success, 'Pirate A sent initial message to Pirate B');
    const initialMsgId = sendRes1.data.newMessage._id;

    // Initial message C -> A
    await postJson(`${BASE_URL}/messages/send/${idA}`, { text: 'Flashy message 1 from Buggy!' }, tokenC);
    await postJson(`${BASE_URL}/messages/send/${idA}`, { text: 'Flashy message 2 from Buggy!' }, tokenC);

    // ── 3. Test Privacy Settings & Server Field Omission ──
    console.log('\n--- 3. Privacy Settings & Field Omission ---');
    // Pirate B sets profilePic: Nobody, bio: Nobody, lastSeen: Nobody
    const privUpdateRes = await putJson(`${BASE_URL}/users/privacy`, {
      profilePic: 'Nobody',
      bio: 'Nobody',
      lastSeen: 'Nobody'
    }, tokenB);
    assert(privUpdateRes.status === 200 && privUpdateRes.data.privacy.bio === 'Nobody', 'Pirate B hid profilePic, bio, and lastSeen');

    // Pirate A views users list - verify API response contains NONE of those fields for B!
    const usersForA = await getJson(`${BASE_URL}/users/all`, tokenA);
    const zoroForA = usersForA.data.users?.find(u => u._id === idB);
    assert(zoroForA !== undefined, 'Pirate B found in user list');
    assert(!('profilePic' in zoroForA), 'API response strictly omits profilePic for user who set photo to Nobody');
    assert(!('bio' in zoroForA), 'API response strictly omits bio for user who set bio to Nobody');
    assert(!('lastSeen' in zoroForA), 'API response strictly omits lastSeen for user who set lastSeen to Nobody');

    // Test Search Visibility: Pirate B sets appearInSearch: false and unfollows
    await putJson(`${BASE_URL}/users/privacy`, { appearInSearch: false }, tokenB);
    // Unfollow between D and B (D has no relationship with B)
    const usersForD = await getJson(`${BASE_URL}/users/all`, tokenD);
    const zoroForD = usersForD.data.users?.find(u => u._id === idB);
    assert(zoroForD === undefined, 'Searching for user with appearInSearch=false returns nothing for non-mutual viewer');

    // Restore B search visibility
    await putJson(`${BASE_URL}/users/privacy`, { appearInSearch: true }, tokenB);

    // ── 4. Test Read Receipts ──
    console.log('\n--- 4. Read Receipts Privacy Gate ---');
    // Pirate B turns read receipts OFF
    await putJson(`${BASE_URL}/users/privacy`, { readReceipts: false }, tokenB);

    // Pirate A sends a new message to B
    const sendRes2 = await postJson(`${BASE_URL}/messages/send/${idB}`, { text: 'Zoro, read receipts test!' }, tokenA);
    const msgId2 = sendRes2.data.newMessage._id;

    // Pirate B reads messages
    await getJson(`${BASE_URL}/messages/${idA}`, tokenB);
    await putJson(`${BASE_URL}/messages/mark/${msgId2}`, {}, tokenB);

    // Check message status in database: must stay at delivered, NOT seen
    const checkedMsg = await Message.findById(msgId2);
    assert(checkedMsg.status === 'delivered' && !checkedMsg.seen, 'When recipient has read receipts off, status remains delivered (ticks stay at delivered)');

    // ── 5. Test Block & Silent Delivery ──
    console.log('\n--- 5. Block & Silent Delivery Verification ---');
    const blockRes = await postJson(`${BASE_URL}/users/block/${idB}`, {}, tokenA);
    assert(blockRes.status === 200 && blockRes.data.success, 'Pirate A blocked Pirate B');

    // Verify A cannot send messages to B
    const aSendsToB = await postJson(`${BASE_URL}/messages/send/${idB}`, { text: 'Should fail' }, tokenA);
    assert(aSendsToB.status === 403, 'Blocker is forbidden from sending messages to blocked user (403)');

    // B sends message to A during block -> Silent Acceptance
    const bSendsToA = await postJson(`${BASE_URL}/messages/send/${idA}`, { text: 'I am lost again Luffy!' }, tokenB);
    assert(bSendsToA.status === 200 && bSendsToA.data.success, 'Blocked message accepted silently with 200');
    const silentMsg = bSendsToA.data.newMessage;
    assert(silentMsg.isBlockedDelivery === true, 'Message flagged with isBlockedDelivery: true');
    assert(silentMsg.status === 'sent', 'Message remains at single sent tick');

    // Verify blocker cannot see silent delivery message in getMessages
    const aMessages = await getJson(`${BASE_URL}/messages/${idB}`, tokenA);
    const containsBlocked = aMessages.data.messages?.some(m => m.isBlockedDelivery || m.text === 'I am lost again Luffy!');
    assert(!containsBlocked, 'Blocker messages endpoint excludes isBlockedDelivery: true messages');

    // Verify blocker cannot access silent message via around endpoint
    const aroundRes = await getJson(`${BASE_URL}/messages/around/${silentMsg._id}`, tokenA);
    assert(aroundRes.status === 404, 'Blocker around endpoint returns 404 for isBlockedDelivery message');

    // ── 6. Test Reports Security & Snapshot ──
    console.log('\n--- 6. Admiralty Reports & Snapshot Verification ---');

    // Malformed ID check (400)
    const malformedRes = await postJson(`${BASE_URL}/reports`, {
      targetUserId: 'not-an-id',
      reason: 'Spam'
    }, tokenA);
    assert(malformedRes.status === 400, 'Malformed target pirate ID rejected (400)');

    // Self-reporting check (400)
    const selfReportRes = await postJson(`${BASE_URL}/reports`, {
      targetUserId: idA,
      reason: 'Spam'
    }, tokenA);
    assert(selfReportRes.status === 400, 'Reporting oneself rejected (400)');

    // Reporting someone with NO conversation check (403)
    const noChatReportRes = await postJson(`${BASE_URL}/reports`, {
      targetUserId: idD, // Pirate D has no chat or crew with Pirate A
      reason: 'Spam',
      details: 'No conversation exists between us'
    }, tokenA);
    assert(noChatReportRes.status === 403, 'Reporting someone with no chat or conversation rejected (403)');

    // Valid report with snapshot capture (A reports C)
    const validReportRes = await postJson(`${BASE_URL}/reports`, {
      targetUserId: idC,
      reason: 'Harassment',
      details: 'Buggy is sending flashy threats'
    }, tokenA);
    assert(validReportRes.status === 201 && validReportRes.data.success, 'Valid report created (201)');

    const savedReport = await Report.findById(validReportRes.data.reportId);
    assert(savedReport && savedReport.status === 'open', 'Report document has status "open"');
    assert(savedReport.snapshot && savedReport.snapshot.length > 0, `Report snapshot captured ${savedReport.snapshot.length} messages as evidence`);
    assert(savedReport.snapshot[0].text.includes('Buggy'), 'Snapshot contains evidence of reported user message text');

    // Test 10 reports per day rate limit (429 on 11th)
    console.log('\n--- 7. Rate Limit: 10 Reports Per Day (429) ---');
    // Currently 1 report created by A today. Create 9 more dummy reports from A to B:
    for (let r = 2; r <= 10; r++) {
      await Report.create({
        reporterId: idA,
        targetUserId: idB,
        reason: 'Spam',
        details: `Rate limit test report #${r}`,
        status: 'open',
        createdAt: new Date()
      });
    }

    const eleventhReportRes = await postJson(`${BASE_URL}/reports`, {
      targetUserId: idB,
      reason: 'Spam',
      details: 'This is report #11 and must fail'
    }, tokenA);
    assert(eleventhReportRes.status === 429, 'The 11th report in a day is blocked with 429 Too Many Requests');

    // ── 8. Unblock & Invisibility Persistence ──
    console.log('\n--- 8. Unblock & Permanent Invisibility of Past Blocked Messages ---');
    await postJson(`${BASE_URL}/users/unblock/${idB}`, {}, tokenA);
    const postUnblockMsgsA = await getJson(`${BASE_URL}/messages/${idB}`, tokenA);
    const stillHidden = !postUnblockMsgsA.data.messages?.some(m => m.isBlockedDelivery);
    assert(stillHidden, 'Silently accepted blocked message remains permanently invisible to blocker even after unblock');

  } finally {
    // ── Clean Up All Created Data ──
    console.log('\n--- 9. Safety Cleanup: Removing Test Data ---');
    const testIds = [idA, idB, idC, idD].filter(Boolean);
    if (testIds.length > 0) {
      const delMsgs = await Message.deleteMany({
        $or: [{ senderId: { $in: testIds } }, { receiverId: { $in: testIds } }]
      });
      const delBlocks = await Block.deleteMany({
        $or: [{ blockerId: { $in: testIds } }, { blockedId: { $in: testIds } }]
      });
      const delReports = await Report.deleteMany({
        $or: [{ reporterId: { $in: testIds } }, { targetUserId: { $in: testIds } }]
      });
      const delUsers = await User.deleteMany({ _id: { $in: testIds } });
      console.log(`Cleaned up ${delUsers.deletedCount} users, ${delMsgs.deletedCount} messages, ${delBlocks.deletedCount} blocks, ${delReports.deletedCount} reports.`);
    }
    await mongoose.disconnect();
  }

  console.log('\n==================================================');
  console.log(`TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch(err => {
  console.error('Test execution error:', err);
  process.exit(1);
});
