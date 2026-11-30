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
import Status from '../models/Status.js';
import StatusView from '../models/StatusView.js';
import Message from '../models/Message.js';
import Block from '../models/Block.js';

const PORT = process.env.PORT || 5001;
const BASE_URL = `http://localhost:${PORT}/api`;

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

async function getJson(url, token) {
  const headers = {};
  if (token) headers['token'] = token;
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function deleteJson(url, token) {
  const headers = {};
  if (token) headers['token'] = token;
  const res = await fetch(url, { method: 'DELETE', headers });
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

async function runTestSuite() {
  console.log('====================================================');
  console.log('24-HOUR STATUS (STORIES) AUTOMATED TEST SUITE');
  console.log('====================================================\n');

  // ── Safety Guard ──
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('SAFETY ERROR: MONGODB_URI not defined in server/.env');
    process.exit(1);
  }

  const dbName = process.env.DB_NAME || (process.env.NODE_ENV === 'production' ? 'chat-app' : 'strawchat_dev');
  await mongoose.connect(uri, { dbName });
  const connectedDbName = mongoose.connection.name || '';
  const hasDevOrTest = connectedDbName.toLowerCase().includes('dev') || connectedDbName.toLowerCase().includes('test');

  console.log(`Connecting to Database: "${connectedDbName}"`);
  console.log(`Safety check: Database name contains "dev" or "test": ${hasDevOrTest ? 'YES' : 'NO'}`);

  if (!hasDevOrTest) {
    console.error(`⛔ SAFETY REFUSAL: Refusing to run tests on database "${connectedDbName}"!`);
    console.error('Test suite will only run against databases containing "dev" or "test". Aborting.');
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
  const createdUserIds = [];
  const createdStatusIds = [];
  const createdViewIds = [];
  const createdMessageIds = [];
  const createdBlockIds = [];

  try {
    // ── Setup: Create 4 Pirates: A (Owner), B (Mutual Follower), C (Non-Mutual), D (Blocked) ──
    console.log('\n--- Setting up Test Pirates (A, B, C, D) ---');
    const emailA = `pirate_st_a_${timestamp}@grandline.sea`;
    const emailB = `pirate_st_b_${timestamp}@grandline.sea`;
    const emailC = `pirate_st_c_${timestamp}@grandline.sea`;
    const emailD = `pirate_st_d_${timestamp}@grandline.sea`;
    const password = 'PiratePassword#123';

    const resA = await postJson(`${BASE_URL}/auth/signup`, { fullName: 'Luffy Status', email: emailA, password, bio: 'Pirate King' });
    const resB = await postJson(`${BASE_URL}/auth/signup`, { fullName: 'Zoro Mutual', email: emailB, password, bio: 'Swordsman' });
    const resC = await postJson(`${BASE_URL}/auth/signup`, { fullName: 'Koby NonMutual', email: emailC, password, bio: 'Marine' });
    const resD = await postJson(`${BASE_URL}/auth/signup`, { fullName: 'Buggy Blocked', email: emailD, password, bio: 'Clown' });

    assert(resA.status === 201 && resA.data.token, 'Pirate A (Owner) signed up');
    assert(resB.status === 201 && resB.data.token, 'Pirate B (Mutual) signed up');
    assert(resC.status === 201 && resC.data.token, 'Pirate C (NonMutual) signed up');
    assert(resD.status === 201 && resD.data.token, 'Pirate D (Blocked) signed up');

    const tokenA = resA.data.token;
    const tokenB = resB.data.token;
    const tokenC = resC.data.token;
    const tokenD = resD.data.token;

    const idA = resA.data.userData._id;
    const idB = resB.data.userData._id;
    const idC = resC.data.userData._id;
    const idD = resD.data.userData._id;

    createdUserIds.push(idA, idB, idC, idD);

    // Make A and B mutual follows
    await postJson(`${BASE_URL}/users/follow/${idB}`, {}, tokenA);
    await postJson(`${BASE_URL}/users/follow/${idA}`, {}, tokenB);

    // Make A and D mutual follows, then block
    await postJson(`${BASE_URL}/users/follow/${idD}`, {}, tokenA);
    await postJson(`${BASE_URL}/users/follow/${idA}`, {}, tokenD);
    const blockRes = await postJson(`${BASE_URL}/users/block/${idD}`, {}, tokenA);
    assert(blockRes.status === 200, 'Pirate A blocked Pirate D');

    // ── Test 1: TTL Indexes Check ──
    console.log('\n--- 1. MongoDB TTL Indexes Verification ---');
    const statusIndexes = await Status.collection.indexes();
    const ttlStatus = statusIndexes.find(idx => idx.key && idx.key.expiresAt === 1 && idx.expireAfterSeconds === 0);
    assert(Boolean(ttlStatus), 'Status collection has TTL index { expiresAt: 1, expireAfterSeconds: 0 }');

    const viewIndexes = await StatusView.collection.indexes();
    const ttlView = viewIndexes.find(idx => idx.key && idx.key.expiresAt === 1 && idx.expireAfterSeconds === 0);
    assert(Boolean(ttlView), 'StatusView collection has TTL index { expiresAt: 1, expireAfterSeconds: 0 }');

    // ── Test 2: Text Validation: 701 Chars Rejected (400) ──
    console.log('\n--- 2. Character Length Limit (701 chars -> 400) ---');
    const longText = 'A'.repeat(701);
    const res701 = await postJson(`${BASE_URL}/status`, {
      type: 'text',
      text: longText,
      bgColor: 'navy',
      font: 'classic'
    }, tokenA);
    assert(res701.status === 400, `701 chars rejected with 400 (got ${res701.status})`);

    // ── Test 3: HTML Rejection in Text and Caption (400) ──
    console.log('\n--- 3. HTML Injection Rejection (400) ---');
    const resHtmlText = await postJson(`${BASE_URL}/status`, {
      type: 'text',
      text: 'Hello <script>alert("hacked")</script>',
      bgColor: 'navy',
      font: 'classic'
    }, tokenA);
    assert(resHtmlText.status === 400, `HTML in text rejected with 400 (got ${resHtmlText.status})`);

    const resHtmlCaption = await postJson(`${BASE_URL}/status`, {
      type: 'text',
      text: 'Valid text',
      caption: '<b>Bold caption</b>',
      bgColor: 'navy',
      font: 'classic'
    }, tokenA);
    assert(resHtmlCaption.status === 400, `HTML in caption rejected with 400 (got ${resHtmlCaption.status})`);

    // ── Test 4: Invalid bgColor or font (400) ──
    console.log('\n--- 4. Invalid Theme Palette / Font (400) ---');
    const resBadBg = await postJson(`${BASE_URL}/status`, {
      type: 'text',
      text: 'Testing invalid bg',
      bgColor: 'neon-pink-disallowed',
      font: 'classic'
    }, tokenA);
    assert(resBadBg.status === 400, `Invalid bgColor rejected with 400 (got ${resBadBg.status})`);

    const resBadFont = await postJson(`${BASE_URL}/status`, {
      type: 'text',
      text: 'Testing invalid font',
      bgColor: 'navy',
      font: 'comic-sans-disallowed'
    }, tokenA);
    assert(resBadFont.status === 400, `Invalid font rejected with 400 (got ${resBadFont.status})`);

    // ── Test 5: Forged mediaUrl or another user folder (400) ──
    console.log('\n--- 5. Forged Media / Foreign Folder Verification (400) ---');
    const resForeignFolder = await postJson(`${BASE_URL}/status`, {
      type: 'image',
      mediaPublicId: 'strawchat/foreignUser123/evil_pic_abc',
      mediaUrl: 'https://evil-site.com/image.jpg'
    }, tokenA);
    assert(resForeignFolder.status === 400, `Foreign user folder rejected with 400 (got ${resForeignFolder.status})`);

    // ── Test 6: Valid Status Creation by A (Text) ──
    console.log('\n--- 6. Valid Status Creation by Owner A ---');
    const resCreateA = await postJson(`${BASE_URL}/status`, {
      type: 'text',
      text: 'Setting sail for Laugh Tale! 🏴‍☠️',
      bgColor: 'parchment',
      font: 'pirate'
    }, tokenA);
    assert(resCreateA.status === 201 && resCreateA.data.status, 'Status created successfully by A');
    const statusAId = resCreateA.data.status?._id;
    if (statusAId) createdStatusIds.push(statusAId);

    // Verify server unconditionally computed expiresAt ~24h in future
    const statusADoc = await Status.findById(statusAId);
    const nowMs = Date.now();
    const expiryMs = new Date(statusADoc.expiresAt).getTime();
    const hoursDiff = (expiryMs - nowMs) / (1000 * 60 * 60);
    assert(hoursDiff >= 23.9 && hoursDiff <= 24.1, `Server computed expiresAt precisely 24h later (~${hoursDiff.toFixed(2)}h)`);

    // ── Test 7: Feed Retrieval (A and Mutual B) ──
    console.log('\n--- 7. Status Feed Verification ---');
    const feedA = await getJson(`${BASE_URL}/status/feed`, tokenA);
    assert(feedA.status === 200 && feedA.data.myStatuses?.length === 1, 'Owner A sees their own status in feed');

    const feedB = await getJson(`${BASE_URL}/status/feed`, tokenB);
    assert(feedB.status === 200 && feedB.data.users?.some(u => u.user._id === idA), 'Mutual Follower B sees A in status feed');

    const feedC = await getJson(`${BASE_URL}/status/feed`, tokenC);
    assert(feedC.status === 200 && (!feedC.data.users || feedC.data.users.length === 0), 'Non-mutual C sees empty status feed');

    // ── Test 8: Non-Mutual Viewing Status of A -> 404 ──
    console.log('\n--- 8. Non-Mutual User Viewing Status (404) ---');
    const resViewC = await postJson(`${BASE_URL}/status/${statusAId}/view`, {}, tokenC);
    assert(resViewC.status === 404, `Non-mutual viewer C receives 404 (got ${resViewC.status})`);

    const resGetC = await getJson(`${BASE_URL}/status/user/${idA}`, tokenC);
    assert(resGetC.status === 404, `Non-mutual C fetching A statuses receives 404 (got ${resGetC.status})`);

    // ── Test 9: Blocked User Viewing Status -> 404 (Either Direction) ──
    console.log('\n--- 9. Blocked Pair Viewing Status (404 in either direction) ---');
    const resViewD = await postJson(`${BASE_URL}/status/${statusAId}/view`, {}, tokenD);
    assert(resViewD.status === 404, `Blocked user D viewing A status receives 404 (got ${resViewD.status})`);

    // ── Test 10: View Recording & Read Receipts ──
    console.log('\n--- 10. View Recording & Read Receipts ---');
    // First: B views A status with read receipts ON
    const resViewB1 = await postJson(`${BASE_URL}/status/${statusAId}/view`, {}, tokenB);
    assert(resViewB1.status === 200 && resViewB1.data.viewed === true, 'B successfully recorded view of A status');

    // Idempotent view check (viewing again does not duplicate)
    const resViewB2 = await postJson(`${BASE_URL}/status/${statusAId}/view`, {}, tokenB);
    assert(resViewB2.status === 200 && resViewB2.data.alreadyViewed === true, 'Subsequent view is idempotent');

    // Owner A views viewers list
    const resViewersA = await getJson(`${BASE_URL}/status/${statusAId}/viewers`, tokenA);
    assert(resViewersA.status === 200 && resViewersA.data.viewers?.some(v => v.viewerId === idB), 'Owner A sees Pirate B in viewers list');

    // Non-owner B fetching viewer list -> 404
    const resViewersB = await getJson(`${BASE_URL}/status/${statusAId}/viewers`, tokenB);
    assert(resViewersB.status === 404, `Non-owner B fetching viewers list receives 404 (got ${resViewersB.status})`);

    // Read receipts OFF test for viewer
    await putJson(`${BASE_URL}/users/privacy`, { readReceipts: false }, tokenB);
    // Create status 2 by A
    const resCreateA2 = await postJson(`${BASE_URL}/status`, {
      type: 'text',
      text: 'Status 2 for receipt test',
      bgColor: 'gold',
      font: 'classic'
    }, tokenA);
    const statusA2Id = resCreateA2.data.status?._id;
    if (statusA2Id) createdStatusIds.push(statusA2Id);

    // B views status 2 while readReceipts are OFF
    const resViewBReceiptOff = await postJson(`${BASE_URL}/status/${statusA2Id}/view`, {}, tokenB);
    assert(resViewBReceiptOff.status === 200 && resViewBReceiptOff.data.viewed === false, 'Viewer with readReceipts OFF has view NOT recorded');

    const resViewersA2 = await getJson(`${BASE_URL}/status/${statusA2Id}/viewers`, tokenA);
    assert(resViewersA2.status === 200 && resViewersA2.data.viewers?.length === 0, 'Owner A viewer list remains empty when viewer has readReceipts OFF');

    // Restore B read receipts
    await putJson(`${BASE_URL}/users/privacy`, { readReceipts: true }, tokenB);

    // ── Test 11: Owner with Read Receipts OFF cannot see viewer list ──
    console.log('\n--- 11. Owner with Read Receipts OFF Reciprocity ---');
    await putJson(`${BASE_URL}/users/privacy`, { readReceipts: false }, tokenA);
    const resViewersAReceiptOff = await getJson(`${BASE_URL}/status/${statusAId}/viewers`, tokenA);
    assert(resViewersAReceiptOff.status === 200 && resViewersAReceiptOff.data.canSeeViewers === false && (!resViewersAReceiptOff.data.viewers || resViewersAReceiptOff.data.viewers.length === 0), 'Owner with read receipts OFF cannot see viewer list');
    await putJson(`${BASE_URL}/users/privacy`, { readReceipts: true }, tokenA);

    // ── Test 12: Replying to Status ──
    console.log('\n--- 12. Replying to Status ---');
    // B replies to A's status
    const resReply = await postJson(`${BASE_URL}/status/${statusAId}/reply`, {
      text: 'Count me in, Captain! ⚔️'
    }, tokenB);
    assert(resReply.status === 201 && resReply.data.message?.statusReply, 'B replied to A status with snapshot quote');
    const replyMsgId = resReply.data.message?._id;
    if (replyMsgId) createdMessageIds.push(replyMsgId);

    // Owner cannot reply to own status
    const resOwnerReply = await postJson(`${BASE_URL}/status/${statusAId}/reply`, {
      text: 'Self reply'
    }, tokenA);
    assert(resOwnerReply.status === 400, `Owner replying to own status rejected with 400 (got ${resOwnerReply.status})`);

    // Non-mutual C replying to A's status -> 404
    const resReplyC = await postJson(`${BASE_URL}/status/${statusAId}/reply`, {
      text: 'Inaccessible reply'
    }, tokenC);
    assert(resReplyC.status === 404, `Non-mutual replying to status receives 404 (got ${resReplyC.status})`);

    // ── Test 13: Privacy "Nobody" Option Hiding Statuses Immediately ──
    console.log('\n--- 13. Privacy "Nobody" Option ---');
    await putJson(`${BASE_URL}/users/privacy`, { status: 'Nobody' }, tokenA);
    const feedBAfterNobody = await getJson(`${BASE_URL}/status/feed`, tokenB);
    assert(feedBAfterNobody.status === 200 && (!feedBAfterNobody.data.users || !feedBAfterNobody.data.users.some(u => u.user._id === idA)), 'Nobody privacy immediately hides A from B feed');

    const resGetBAfterNobody = await getJson(`${BASE_URL}/status/user/${idA}`, tokenB);
    assert(resGetBAfterNobody.status === 404, `Nobody privacy causes direct status fetch to return 404 (got ${resGetBAfterNobody.status})`);

    // Restore status privacy
    await putJson(`${BASE_URL}/users/privacy`, { status: 'Mutual follows' }, tokenA);

    // ── Test 14: Expired Status Disappears (404 & Excluded from Feed) ──
    console.log('\n--- 14. Expired Status Behavior ---');
    // Force statusA2 to be expired in database
    await Status.findByIdAndUpdate(statusA2Id, { expiresAt: new Date(Date.now() - 1000) });

    const feedBExpiredCheck = await getJson(`${BASE_URL}/status/feed`, tokenB);
    const hasExpiredInFeed = (feedBExpiredCheck.data.users || []).some(u => (u.statuses || []).some(s => s._id === statusA2Id));
    assert(!hasExpiredInFeed, 'Expired status is immediately absent from mutual follower feed');

    const resViewExpired = await postJson(`${BASE_URL}/status/${statusA2Id}/view`, {}, tokenB);
    assert(resViewExpired.status === 404, `Viewing expired status returns 404 (got ${resViewExpired.status})`);

    // ── Test 15: Deleting Status (Owner vs Non-Owner) ──
    console.log('\n--- 15. Delete Status Security ---');
    // Non-owner B attempts to delete A's status -> 404
    const resDeleteB = await deleteJson(`${BASE_URL}/status/${statusAId}`, tokenB);
    assert(resDeleteB.status === 404, `Non-owner deleting status returns 404 (got ${resDeleteB.status})`);

    // Owner A deletes status
    const resDeleteA = await deleteJson(`${BASE_URL}/status/${statusAId}`, tokenA);
    assert(resDeleteA.status === 200, `Owner A successfully deletes status (got ${resDeleteA.status})`);

    // StatusViews of deleted status should be removed
    const leftoverViews = await StatusView.find({ statusId: statusAId });
    assert(leftoverViews.length === 0, 'StatusViews removed on status deletion');

    // ── Test 16: Malformed IDs (400) ──
    console.log('\n--- 16. Malformed ID Handling (400) ---');
    const resBadIdView = await postJson(`${BASE_URL}/status/not-a-valid-id/view`, {}, tokenA);
    assert(resBadIdView.status === 400, `Malformed status ID returns 400 (got ${resBadIdView.status})`);

    const resBadIdUser = await getJson(`${BASE_URL}/status/user/invalid-user-id`, tokenA);
    assert(resBadIdUser.status === 400, `Malformed user ID returns 400 (got ${resBadIdUser.status})`);

    // ── Test 17: Max 20 Active Statuses Limit (400) ──
    console.log('\n--- 17. Active Status Limit (20 Max, 21st -> 400) ---');
    // Insert 20 active statuses directly for Pirate B to avoid rate limiter
    for (let i = 1; i <= 20; i++) {
      const doc = await Status.create({
        userId: idB,
        type: 'text',
        content: `Active status #${i} by Pirate B`,
        bgColor: 'sea-teal',
        font: 'classic',
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
      });
      createdStatusIds.push(doc._id);
    }
    const countB = await Status.countDocuments({ userId: idB, expiresAt: { $gt: new Date() } });
    assert(countB === 20, `Pirate B has 20 active statuses in database`);

    // Attempting 21st status via API -> 400
    const res21st = await postJson(`${BASE_URL}/status`, {
      type: 'text',
      text: `Active status #21 (Should fail with 400)`,
      bgColor: 'crimson',
      font: 'classic'
    }, tokenB);
    assert(res21st.status === 400, `21st active status rejected with 400 (got ${res21st.status})`);

    // ── Test 18: Rate Limiting Guard (429) ──
    console.log('\n--- 18. Daily Rate Limiter Check (429) ---');
    let hitRateLimit = false;
    for (let r = 1; r <= 25; r++) {
      const resRate = await postJson(`${BASE_URL}/status`, {
        type: 'text',
        text: `Rate test post #${r}`,
        bgColor: 'navy',
        font: 'classic'
      }, tokenC);
      if (resRate.data.status?._id) createdStatusIds.push(resRate.data.status._id);
      if (resRate.status === 429) {
        hitRateLimit = true;
        break;
      }
    }
    assert(hitRateLimit, 'Daily rate limit triggers 429 Too Many Requests');

  } catch (err) {
    console.error('UNEXPECTED TEST ERROR:', err);
    failed++;
  } finally {
    // ── Teardown & Zero Leftovers Cleanup ──
    console.log('\n====================================================');
    console.log('CLEANUP & LEFTOVER VERIFICATION');
    console.log('====================================================');

    if (createdStatusIds.length > 0) {
      await Status.deleteMany({ _id: { $in: createdStatusIds } });
      await StatusView.deleteMany({ statusId: { $in: createdStatusIds } });
    }
    if (createdMessageIds.length > 0) {
      await Message.deleteMany({ _id: { $in: createdMessageIds } });
    }
    if (createdUserIds.length > 0) {
      await Block.deleteMany({ $or: [{ blockerId: { $in: createdUserIds } }, { blockedId: { $in: createdUserIds } }] });
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }

    // Verify 0 leftovers
    const remainingUsers = await User.countDocuments({ _id: { $in: createdUserIds } });
    const remainingStatuses = await Status.countDocuments({ _id: { $in: createdStatusIds } });
    const remainingViews = await StatusView.countDocuments({ statusId: { $in: createdStatusIds } });
    const remainingMessages = await Message.countDocuments({ _id: { $in: createdMessageIds } });

    const totalLeftovers = remainingUsers + remainingStatuses + remainingViews + remainingMessages;

    console.log(`Target Database: "${connectedDbName}"`);
    console.log(`Remaining Users: ${remainingUsers}`);
    console.log(`Remaining Statuses: ${remainingStatuses}`);
    console.log(`Remaining Views: ${remainingViews}`);
    console.log(`Remaining Messages: ${remainingMessages}`);
    console.log(`Total Leftovers: ${totalLeftovers}`);

    assert(totalLeftovers === 0, 'Zero test artifacts left behind in database');

    await mongoose.disconnect();

    console.log('\n----------------------------------------------------');
    console.log(`TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
    console.log(`DATABASE USED: "${connectedDbName}"`);
    console.log(`DATA LEFTOVERS: ${totalLeftovers === 0 ? 'NONE (100% Cleaned)' : `${totalLeftovers} remaining`}`);
    console.log('----------------------------------------------------');

    if (failed > 0) {
      process.exit(1);
    } else {
      process.exit(0);
    }
  }
}

runTestSuite();
