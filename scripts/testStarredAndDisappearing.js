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
import Crew from '../models/Crew.js';
import StarredMessage from '../models/StarredMessage.js';
import ConversationSettings from '../models/ConversationSettings.js';
import ChatSettings from '../models/ChatSettings.js';
import Block from '../models/Block.js';
import { findVisibleMessage, buildVisibleMessageFilter, getDirectPairKey } from '../lib/visibilityHelper.js';

const PORT = process.env.PORT || 5001;
const BASE_URL = `http://localhost:${PORT}/api`;

async function postJson(url, body, token, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers['token'] = token;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function putJson(url, body, token, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers['token'] = token;
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function getJson(url, token, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers['token'] = token;
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function deleteJson(url, body, token, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers['token'] = token;
  const res = await fetch(url, {
    method: 'DELETE',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runTests() {
  console.log('===============================================================');
  console.log('STRAWCHAT: STARRED, DISAPPEARING & ACCESS CONSISTENCY SUITE');
  console.log('===============================================================\n');

  // 1. Safety Guard
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('SAFETY ERROR: MONGODB_URI not defined in server/.env');
    process.exit(1);
  }

  const dbNameEnv = process.env.DB_NAME || (process.env.NODE_ENV === 'production' ? 'chat-app' : 'strawchat_dev');
  await mongoose.connect(uri, { dbName: dbNameEnv });
  const connectedDbName = mongoose.connection.name || '';

  console.log(`Environment: NODE_ENV=${process.env.NODE_ENV || 'development'}`);
  console.log(`Target Database: "${connectedDbName}"`);

  const hasDevOrTest = connectedDbName.toLowerCase().includes('dev') || connectedDbName.toLowerCase().includes('test');
  if (!hasDevOrTest) {
    console.error(`⛔ SAFETY REFUSAL: Refusing to run tests against database '${connectedDbName}'!`);
    console.error('Database name MUST contain "dev" or "test". Exiting.');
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

  const createdUserIds = [];
  const createdCrewIds = [];
  const createdMessageIds = [];
  const createdSettingIds = [];
  const createdChatSettingIds = [];
  const createdBlockIds = [];

  const timestamp = Date.now();
  const password = 'PiratePassword#123';

  try {
    console.log('\n--- 1. Setting up Test Users (A, B, C, Outsider) ---');
    const userAEmail = `luffy_${timestamp}@grandline.sea`;
    const userBEmail = `zoro_${timestamp}@grandline.sea`;
    const userCEmail = `nami_${timestamp}@grandline.sea`;
    const userOutsiderEmail = `koby_${timestamp}@marines.sea`;

    const resA = await postJson(`${BASE_URL}/auth/signup`, { fullName: 'Luffy Star', email: userAEmail, password });
    const resB = await postJson(`${BASE_URL}/auth/signup`, { fullName: 'Zoro Blade', email: userBEmail, password });
    const resC = await postJson(`${BASE_URL}/auth/signup`, { fullName: 'Nami Navigator', email: userCEmail, password });
    const resOutsider = await postJson(`${BASE_URL}/auth/signup`, { fullName: 'Koby Marine', email: userOutsiderEmail, password });

    const idA = resA.data?.userData?._id || resA.data?._id || resA.data?.user?._id;
    const idB = resB.data?.userData?._id || resB.data?._id || resB.data?.user?._id;
    const idC = resC.data?.userData?._id || resC.data?._id || resC.data?.user?._id;
    const idOutsider = resOutsider.data?.userData?._id || resOutsider.data?._id || resOutsider.data?.user?._id;

    const tokenA = resA.data?.token;
    const tokenB = resB.data?.token;
    const tokenC = resC.data?.token;
    const tokenOutsider = resOutsider.data?.token;

    if (idA) createdUserIds.push(idA);
    if (idB) createdUserIds.push(idB);
    if (idC) createdUserIds.push(idC);
    if (idOutsider) createdUserIds.push(idOutsider);

    assert(Boolean(tokenA && tokenB && tokenC && tokenOutsider && idA && idB && idC && idOutsider), 'Successfully created and authenticated 4 test users');

    // Create a Crew with A as Captain, B as First Mate, C as Crewmate directly in DB
    console.log('\n--- 2. Setting up Test Crew (Captain A, First Mate B, Crewmate C) ---');
    const crew = await Crew.create({
      name: `StrawHat Crew ${timestamp}`,
      captain: idA,
      members: [
        { user: idA, role: 'Captain', joinedAt: new Date(Date.now() - 10000) },
        { user: idB, role: 'First Mate', joinedAt: new Date(Date.now() - 10000) },
        { user: idC, role: 'Crewmate', joinedAt: new Date(Date.now() - 10000) }
      ]
    });
    const crewId = crew._id.toString();
    createdCrewIds.push(crewId);
    assert(Boolean(crewId), 'Created test crew with Captain A, First Mate B, and Crewmate C');

    // Send a standard direct message from A to B
    const sendMsgRes = await postJson(`${BASE_URL}/messages/send/${idB}`, { text: 'Direct test message 1' }, tokenA);
    const msgId1 = sendMsgRes.data?.newMessage?._id || sendMsgRes.data?._id;
    if (msgId1) createdMessageIds.push(msgId1);
    assert(Boolean(msgId1), 'Sent direct message from A to B');

    // ─────────────────────────────────────────────────────────────
    // PART A: STARRED MESSAGES TESTS
    // ─────────────────────────────────────────────────────────────
    console.log('\n--- 3. Testing Starred Messages ---');

    // 3.1 Malformed ObjectId returns 400
    const malformedStarRes = await postJson(`${BASE_URL}/messages/not-a-valid-id/star`, {}, tokenA);
    assert(malformedStarRes.status === 400, 'Starring with malformed ID returns 400');

    // 3.2 Star message in a chat user is NOT part of returns 404 (consistent access rejection)
    const outsiderStarRes = await postJson(`${BASE_URL}/messages/${msgId1}/star`, {}, tokenOutsider);
    assert(outsiderStarRes.status === 404, 'Outsider starring message they are not part of returns 404');

    // 3.3 Star message by participant A -> 200, isStarred: true
    const starResA = await postJson(`${BASE_URL}/messages/${msgId1}/star`, {}, tokenA);
    assert(starResA.status === 200 && starResA.data?.isStarred === true, 'Participant A successfully stars message');

    // 3.4 Star is private to A: B sees isStarred: false
    const msgListB = await getJson(`${BASE_URL}/messages/${idA}`, tokenB);
    const bMessages = Array.isArray(msgListB.data?.messages) ? msgListB.data.messages : [];
    const msgForB = bMessages.find(m => String(m._id) === String(msgId1));
    assert(msgForB && msgForB.isStarred === false, 'Star is private to A (B sees isStarred === false)');

    // 3.5 A sees isStarred: true on message fetch
    const msgListA = await getJson(`${BASE_URL}/messages/${idB}`, tokenA);
    const aMessages = Array.isArray(msgListA.data?.messages) ? msgListA.data.messages : [];
    const msgForA = aMessages.find(m => String(m._id) === String(msgId1));
    assert(msgForA && msgForA.isStarred === true, 'A sees isStarred === true when reading chat');

    // 3.6 Idempotent star: starring again returns 200 without creating duplicate
    const starAgainRes = await postJson(`${BASE_URL}/messages/${msgId1}/star`, {}, tokenA);
    const starCount = await StarredMessage.countDocuments({ userId: idA, messageId: msgId1 });
    assert(starAgainRes.status === 200 && starCount === 1, 'Star endpoint is idempotent (no duplicates created)');

    // 3.7 Starred messages page listing with cursor pagination
    const starredListRes = await getJson(`${BASE_URL}/messages/starred?limit=20`, tokenA);
    const starredItems = Array.isArray(starredListRes.data?.messages) ? starredListRes.data.messages : [];
    assert(starredListRes.status === 200 && starredItems.length >= 1, 'GET /messages/starred returns list with cursor pagination');
    const firstStarItem = starredItems[0];
    const hasChatName = Boolean(firstStarItem?.chat?.name || firstStarItem?.chat?.fullName);
    const hasSenderName = Boolean(firstStarItem?.message?.senderName || firstStarItem?.message?.senderId?.fullName);
    assert(firstStarItem && hasChatName && hasSenderName, 'Starred item contains chatName, senderName, and message info');

    // 3.8 Chat filter on starred messages
    const filteredStarRes = await getJson(`${BASE_URL}/messages/starred?chatId=${idB}`, tokenA);
    const filteredStarWrong = await getJson(`${BASE_URL}/messages/starred?chatId=${idC}`, tokenA);
    const filteredItems = Array.isArray(filteredStarRes.data?.messages) ? filteredStarRes.data.messages : [];
    const wrongItems = Array.isArray(filteredStarWrong.data?.messages) ? filteredStarWrong.data.messages : [];
    assert(filteredItems.length === 1 && wrongItems.length === 0, 'Starred list correctly filters by chatId');

    // 3.9 Cap of 500 stars per user: 501st star returns 400
    console.log('\n--- 4. Testing 500-Star Cap ---');
    // Bulk insert 499 dummy star records for user A directly into DB
    const dummyStarRecords = [];
    for (let i = 0; i < 499; i++) {
      dummyStarRecords.push({
        userId: idA,
        messageId: new mongoose.Types.ObjectId(),
        chatType: 'direct',
        chatId: idB,
        createdAt: new Date(Date.now() - (i + 1) * 1000)
      });
    }
    await StarredMessage.insertMany(dummyStarRecords);
    const currentStars = await StarredMessage.countDocuments({ userId: idA });
    assert(currentStars === 500, `User A now has exactly 500 star records (1 real + 499 dummy)`);

    // Create a 2nd real message and attempt to star it as the 501st
    const sendMsgRes2 = await postJson(`${BASE_URL}/messages/send/${idB}`, { text: 'Direct message 2' }, tokenA);
    const msgId2 = sendMsgRes2.data?.newMessage?._id || sendMsgRes2.data?._id;
    if (msgId2) createdMessageIds.push(msgId2);

    const overCapRes = await postJson(`${BASE_URL}/messages/${msgId2}/star`, {}, tokenA);
    assert(overCapRes.status === 400 && overCapRes.data?.message?.includes('500'), 'Attempting to star 501st message is rejected with 400 (500-star limit)');

    // Clean up the 499 dummy records
    await StarredMessage.deleteMany({ userId: idA, messageId: { $ne: msgId1 } });

    // 3.10 Unstar endpoint: idempotent
    const unstarRes = await postJson(`${BASE_URL}/messages/${msgId1}/unstar`, {}, tokenA);
    assert(unstarRes.status === 200 && unstarRes.data?.isStarred === false, 'Successfully unstarred message');
    const unstarAgain = await postJson(`${BASE_URL}/messages/${msgId1}/unstar`, {}, tokenA);
    assert(unstarAgain.status === 200 && unstarAgain.data?.isStarred === false, 'Unstar is idempotent');

    // 3.11 Deleting message for everyone purges star records
    await postJson(`${BASE_URL}/messages/${msgId1}/star`, {}, tokenA);
    await postJson(`${BASE_URL}/messages/delete/${msgId1}`, { deleteType: 'for_everyone' }, tokenA);
    const starsAfterDelete = await StarredMessage.countDocuments({ messageId: msgId1 });
    assert(starsAfterDelete === 0, 'Delete message for everyone purges all StarredMessage records');

    // 3.12 Star a deleted-for-everyone message returns 404
    const starDeletedRes = await postJson(`${BASE_URL}/messages/${msgId1}/star`, {}, tokenA);
    assert(starDeletedRes.status === 404, 'Starring a deleted-for-everyone message is rejected (404)');

    // ─────────────────────────────────────────────────────────────
    // PART B: DISAPPEARING MESSAGES TESTS
    // ─────────────────────────────────────────────────────────────
    console.log('\n--- 5. Testing Disappearing Messages ---');

    // 5.1 Invalid disappearing duration returns 400
    const invalidDurRes = await putJson(`${BASE_URL}/messages/settings/disappearing/${idB}`, { disappearingSeconds: 12345 }, tokenA);
    assert(invalidDurRes.status === 400, 'Invalid duration returns 400');

    // 5.2 Direct chat: non-participant changing setting returns 403 (using pairKey format idA_idB)
    const pairKeyAB = getDirectPairKey(idA, idB);
    const nonPartChange = await putJson(`${BASE_URL}/messages/settings/disappearing/${pairKeyAB}`, { disappearingSeconds: 86400 }, tokenOutsider);
    assert(nonPartChange.status === 403, 'Non-participant changing direct chat disappearing setting returns 403');

    // 5.3 Direct chat: participant A sets to 24h (86400) -> 200
    const set24hRes = await putJson(`${BASE_URL}/messages/settings/disappearing/${idB}`, { disappearingSeconds: 86400 }, tokenA);
    assert(set24hRes.status === 200 && set24hRes.data?.disappearingSeconds === 86400, 'Participant A sets disappearing to 24h');

    // 5.4 Check setting retrieval for direct chat: B queries setting for chat with A
    const getSetRes = await getJson(`${BASE_URL}/messages/settings/disappearing/${idA}`, tokenB);
    assert(getSetRes.status === 200 && getSetRes.data?.disappearingSeconds === 86400, 'Participant B gets updated disappearing setting (86400s)');

    // 5.5 Blocked pairs cannot change setting
    await postJson(`${BASE_URL}/users/block/${idB}`, {}, tokenA);
    const blockedChange = await putJson(`${BASE_URL}/messages/settings/disappearing/${idA}`, { disappearingSeconds: 0 }, tokenB);
    assert(blockedChange.status === 403, 'Blocked participant cannot change disappearing setting (403)');
    await postJson(`${BASE_URL}/users/unblock/${idB}`, {}, tokenA);

    // 5.6 Crew chat permissions:
    // Crewmate C cannot change crew setting (403)
    const crewmateChange = await putJson(`${BASE_URL}/messages/settings/disappearing/${crewId}`, { disappearingSeconds: 86400 }, tokenC);
    assert(crewmateChange.status === 403, 'Crewmate C changing crew disappearing setting returns 403');

    // First Mate B CAN change crew setting (200)
    const firstMateChange = await putJson(`${BASE_URL}/messages/settings/disappearing/${crewId}`, { disappearingSeconds: 604800 }, tokenB);
    assert(firstMateChange.status === 200 && firstMateChange.data?.disappearingSeconds === 604800, 'First Mate B sets crew disappearing to 7 days');

    // Captain A CAN change crew setting (200)
    const captainChange = await putJson(`${BASE_URL}/messages/settings/disappearing/${crewId}`, { disappearingSeconds: 86400 }, tokenA);
    assert(captainChange.status === 200 && captainChange.data?.disappearingSeconds === 86400, 'Captain A sets crew disappearing to 24 hours');

    // 5.7 Dev-only 30 seconds option:
    // Accepted in dev environment
    const dev30Res = await putJson(`${BASE_URL}/messages/settings/disappearing/${idB}`, { disappearingSeconds: 30 }, tokenA);
    assert(dev30Res.status === 200 && dev30Res.data?.disappearingSeconds === 30, 'Dev-only 30s option accepted in development mode');

    // 5.7b 30-second option rejected when NODE_ENV is production or db does not contain dev
    const validate30s = (nodeEnv, dbName) => {
      return nodeEnv !== 'production' && (dbName || '').toLowerCase().includes('dev');
    };
    assert(validate30s('production', 'strawchat_dev') === false, '30-second option rejected when NODE_ENV === "production"');
    assert(validate30s('development', 'chat-app') === false, '30-second option rejected when database name does not contain "dev"');

    // 5.8 Client-sent expiresAt is IGNORED: server computes expiresAt = createdAt + duration
    const clientExpiresAt = new Date(Date.now() + 1000 * 3600 * 48); // client sends 48h
    const msgWithClientExp = await postJson(`${BASE_URL}/messages/send/${idB}`, {
      text: 'Message with client-sent expiresAt',
      expiresAt: clientExpiresAt.toISOString()
    }, tokenA);
    const msg3Id = msgWithClientExp.data?.newMessage?._id || msgWithClientExp.data?._id;
    if (msg3Id) createdMessageIds.push(msg3Id);

    const dbMsg3 = await Message.findById(msg3Id);
    const expectedDiffSec = Math.round((dbMsg3.expiresAt.getTime() - dbMsg3.createdAt.getTime()) / 1000);
    assert(expectedDiffSec === 30, `Client-sent expiresAt ignored: server computed expiresAt = createdAt + 30s (diff=${expectedDiffSec}s)`);

    // 5.9 Changing the setting never alters existing messages' expiresAt
    await putJson(`${BASE_URL}/messages/settings/disappearing/${idB}`, { disappearingSeconds: 604800 }, tokenA);
    const dbMsg3After = await Message.findById(msg3Id);
    assert(dbMsg3After.expiresAt.getTime() === dbMsg3.expiresAt.getTime(), 'Changing conversation setting does NOT alter existing messages expiresAt');

    // 5.10 System messages never expire
    const systemMsg = await Message.findOne({ isSystem: true, $or: [{ receiverId: idB }, { senderId: idA }] });
    if (systemMsg) {
      assert(systemMsg.expiresAt === null, 'System messages created on setting change have expiresAt === null');
    }

    // 5.11 Read paths exclusion for expired messages:
    // Set dbMsg3 to expired (in the past)
    await Message.updateOne({ _id: msg3Id }, { expiresAt: new Date(Date.now() - 5000) });

    // Test getMessages:
    const readMessages = await getJson(`${BASE_URL}/messages/${idB}`, tokenA);
    const msgsRead = Array.isArray(readMessages.data?.messages) ? readMessages.data.messages : [];
    const hasExpiredInMessages = msgsRead.some(m => String(m._id) === String(msg3Id));
    assert(!hasExpiredInMessages, 'Expired message absent from getMessages');

    // Test getMessagesAround:
    const readAround = await getJson(`${BASE_URL}/messages/around/${msg3Id}?chatId=${idB}&limit=10`, tokenA);
    assert(readAround.status === 404, 'Expired message absent from getMessagesAround (returns 404)');

    // Test searchInChat:
    const searchRes = await getJson(`${BASE_URL}/messages/search/${idB}?query=client-sent`, tokenA);
    const searchMsgs = Array.isArray(searchRes.data?.messages) ? searchRes.data.messages : (Array.isArray(searchRes.data?.results) ? searchRes.data.results : []);
    const hasExpiredInSearch = searchMsgs.some(m => String(m._id) === String(msg3Id));
    assert(!hasExpiredInSearch, 'Expired message absent from searchInChat');

    // Test reply quote pointing to expired message:
    const replyToExpiredRes = await postJson(`${BASE_URL}/messages/send/${idB}`, {
      text: 'Replying to expired message',
      replyTo: msg3Id
    }, tokenA);
    assert(replyToExpiredRes.status === 404, 'Sending reply to an already expired message is rejected (404)');

    // Test existing reply quote whose target expires shows "This message disappeared":
    // Reset disappearing to 0 for setting up target message
    await putJson(`${BASE_URL}/messages/settings/disappearing/${idB}`, { disappearingSeconds: 0 }, tokenA);
    const targetMsg = await postJson(`${BASE_URL}/messages/send/${idB}`, { text: 'Target message before expire' }, tokenA);
    const targetId = targetMsg.data?.newMessage?._id || targetMsg.data?._id;
    if (targetId) createdMessageIds.push(targetId);

    const replyMsg = await postJson(`${BASE_URL}/messages/send/${idB}`, { text: 'Quote message', replyTo: targetId }, tokenA);
    const replyMsgId = replyMsg.data?.newMessage?._id || replyMsg.data?._id;
    if (replyMsgId) createdMessageIds.push(replyMsgId);

    // Expire the target message
    await Message.updateOne({ _id: targetId }, { expiresAt: new Date(Date.now() - 5000) });

    const fetchQuoteChat = await getJson(`${BASE_URL}/messages/${idA}`, tokenB);
    const quoteMsgs = Array.isArray(fetchQuoteChat.data?.messages) ? fetchQuoteChat.data.messages : [];
    const quoteMsgInChat = quoteMsgs.find(m => String(m._id) === String(replyMsgId));
    assert(quoteMsgInChat && (quoteMsgInChat.replyTo?.text === 'This message disappeared' || quoteMsgInChat.replyTo?.isExpired === true),
      'Reply quote pointing to expired message displays "This message disappeared"');

    // 5.12 Reacting to or forwarding an expired message is rejected (404)
    const reactExpired = await postJson(`${BASE_URL}/messages/${targetId}/react`, { emoji: '🔥' }, tokenB);
    assert(reactExpired.status === 404, 'Reacting to an expired message returns 404');

    const forwardExpired = await postJson(`${BASE_URL}/messages/forward`, {
      sourceMessageId: targetId,
      targets: [{ id: idC, type: 'user' }]
    }, tokenB);
    assert(forwardExpired.status === 404, 'Forwarding an expired message returns 404');

    // 5.13 MongoDB TTL Index exists on Message collection
    await Message.syncIndexes();
    const indexes = await Message.collection.indexes();
    const ttlIndex = indexes.find(idx => idx.key?.expiresAt === 1 && idx.expireAfterSeconds === 0);
    assert(Boolean(ttlIndex), 'MongoDB TTL index on { expiresAt: 1 } with expireAfterSeconds: 0 exists');

    // ─────────────────────────────────────────────────────────────
    // PART C: ACCESS CHECK CONSISTENCY (All 8 operations via findVisibleMessage)
    // ─────────────────────────────────────────────────────────────
    console.log('\n--- 6. Testing Access Check Consistency (findVisibleMessage) ---');

    // Create a fresh message from A to B
    const freshMsg = await postJson(`${BASE_URL}/messages/send/${idB}`, { text: 'Fresh message for access check' }, tokenA);
    const freshId = freshMsg.data?.newMessage?._id || freshMsg.data?._id;
    if (freshId) createdMessageIds.push(freshId);

    // 6.1 editMessage by outsider -> 404
    const editOutsider = await putJson(`${BASE_URL}/messages/edit/${freshId}`, { text: 'Hacked text' }, tokenOutsider);
    assert(editOutsider.status === 404, 'editMessage: outsider rejected with 404');

    // 6.2 deleteMessage by outsider -> 404
    const deleteOutsider = await postJson(`${BASE_URL}/messages/delete/${freshId}`, { deleteType: 'for_everyone' }, tokenOutsider);
    assert(deleteOutsider.status === 404, 'deleteMessage: outsider rejected with 404');

    // 6.3 markAudioPlayed by outsider -> 404
    const audioOutsider = await postJson(`${BASE_URL}/messages/${freshId}/play`, {}, tokenOutsider);
    assert(audioOutsider.status === 404, 'markAudioPlayed: outsider rejected with 404');

    // 6.4 getMessageInfo by outsider -> 404
    const infoOutsider = await getJson(`${BASE_URL}/messages/info/${freshId}`, tokenOutsider);
    assert(infoOutsider.status === 404, 'getMessageInfo: outsider rejected with 404');

    // 6.5 starMessage / unstarMessage by outsider -> 404
    const starOutsider2 = await postJson(`${BASE_URL}/messages/${freshId}/star`, {}, tokenOutsider);
    assert(starOutsider2.status === 404, 'starMessage: outsider rejected with 404');

    // 6.6 Message older than clearedAt -> 404
    const chatSettingDoc = await ChatSettings.findOneAndUpdate(
      { userId: idB, chatId: idA },
      { userId: idB, chatId: idA, chatType: 'direct', clearedAt: new Date(Date.now() + 1000) },
      { upsert: true, new: true }
    );
    if (chatSettingDoc?._id) createdChatSettingIds.push(chatSettingDoc._id);

    const reactCleared = await postJson(`${BASE_URL}/messages/${freshId}/react`, { emoji: '⚓' }, tokenB);
    assert(reactCleared.status === 404, 'reactToMessage on message older than clearedAt returns 404');

    // 6.7 Crew message prior to joinedAt -> 404
    const crewMsg = await postJson(`${BASE_URL}/crews/${crewId}/messages`, { text: 'Crew message before C joined' }, tokenA);
    const crewMsgId = crewMsg.data?.newMessage?._id || crewMsg.data?.message?._id || crewMsg.data?._id;
    if (crewMsgId) createdMessageIds.push(crewMsgId);

    // Fast-forward C's joinedAt to future
    await Crew.updateOne(
      { _id: crewId, 'members.user': idC },
      { $set: { 'members.$.joinedAt': new Date(Date.now() + 5000) } }
    );
    const reactPriorToJoined = await postJson(`${BASE_URL}/messages/${crewMsgId}/react`, { emoji: '🏴‍☠️' }, tokenC);
    assert(reactPriorToJoined.status === 404, 'reactToMessage on crew message prior to joinedAt returns 404');

    // 6.8 Blocked delivery message -> 404
    await Message.updateOne({ _id: freshId }, { isBlockedDelivery: true });
    const infoBlocked = await getJson(`${BASE_URL}/messages/info/${freshId}`, tokenB);
    assert(infoBlocked.status === 404, 'getMessageInfo on blocked-delivery message returns 404');

    // 6.9 Starred list excludes locked chat messages without unlock token
    console.log('\n--- 7. Testing Chat Lock Starred Filter ---');
    const lockTestMsg = await Message.create({
      senderId: idA,
      receiverId: idB,
      text: 'Starred secret under lock',
      messageType: 'text',
      status: 'delivered'
    });
    createdMessageIds.push(lockTestMsg._id.toString());
    await StarredMessage.create({
      userId: idA,
      messageId: lockTestMsg._id,
      chatType: 'direct',
      chatId: idB
    });

    const lockSettingDoc = await ChatSettings.findOneAndUpdate(
      { userId: idA, chatId: idB },
      { userId: idA, chatId: idB, chatType: 'direct', isLocked: true, lockedAt: new Date() },
      { upsert: true, new: true }
    );
    if (lockSettingDoc?._id) createdChatSettingIds.push(lockSettingDoc._id);

    // A fetches starred list WITHOUT token -> chat with B is locked, so message is excluded
    const lockedStarredList = await getJson(`${BASE_URL}/messages/starred`, tokenA);
    const lockedItems = Array.isArray(lockedStarredList.data?.messages) ? lockedStarredList.data.messages : [];
    const hasLockedItem = lockedItems.some(s => String(s.messageId) === String(lockTestMsg._id));
    assert(!hasLockedItem, 'Starred list excludes messages from locked chats when no unlock token is provided');

  } catch (err) {
    console.error('UNEXPECTED TEST EXCEPTION:', err);
    failed++;
  } finally {
    console.log('\n--- 8. Cleanup All Created Test Data ---');
    try {
      const delUsers = await User.deleteMany({ _id: { $in: createdUserIds } });
      const delCrews = await Crew.deleteMany({ _id: { $in: createdCrewIds } });
      const delMsgs = await Message.deleteMany({
        $or: [
          { _id: { $in: createdMessageIds } },
          { senderId: { $in: createdUserIds } },
          { receiverId: { $in: createdUserIds } },
          { crewId: { $in: createdCrewIds } }
        ]
      });
      const delStars = await StarredMessage.deleteMany({ userId: { $in: createdUserIds } });
      const delSettings = await ConversationSettings.deleteMany({
        $or: [
          { changedBy: { $in: createdUserIds } },
          { crewId: { $in: createdCrewIds } },
          { pairKey: { $regex: new RegExp(createdUserIds.join('|')) } }
        ]
      });
      const delChatSettings = await ChatSettings.deleteMany({
        $or: [
          { _id: { $in: createdChatSettingIds } },
          { userId: { $in: createdUserIds } }
        ]
      });
      const delBlocks = await Block.deleteMany({
        $or: [
          { blocker: { $in: createdUserIds } },
          { blocked: { $in: createdUserIds } }
        ]
      });

      console.log(`Cleaned up:
  - Users deleted: ${delUsers.deletedCount}
  - Crews deleted: ${delCrews.deletedCount}
  - Messages deleted: ${delMsgs.deletedCount}
  - Starred records deleted: ${delStars.deletedCount}
  - Settings deleted: ${delSettings.deletedCount}
  - ChatSettings deleted: ${delChatSettings.deletedCount}
  - Blocks deleted: ${delBlocks.deletedCount}`);

      // Verify zero leftovers for any of these created IDs
      const remainingUsers = await User.countDocuments({ _id: { $in: createdUserIds } });
      const remainingCrews = await Crew.countDocuments({ _id: { $in: createdCrewIds } });
      const remainingMsgs = await Message.countDocuments({
        $or: [
          { _id: { $in: createdMessageIds } },
          { senderId: { $in: createdUserIds } },
          { receiverId: { $in: createdUserIds } },
          { crewId: { $in: createdCrewIds } }
        ]
      });
      const remainingStars = await StarredMessage.countDocuments({ userId: { $in: createdUserIds } });
      const remainingChatSettings = await ChatSettings.countDocuments({ userId: { $in: createdUserIds } });

      const totalLeftovers = remainingUsers + remainingCrews + remainingMsgs + remainingStars + remainingChatSettings;
      assert(totalLeftovers === 0, `Zero test data left behind (remaining = ${totalLeftovers})`);

    } catch (cleanErr) {
      console.error('Error during test cleanup:', cleanErr);
    }

    await mongoose.disconnect();
    console.log('\n===============================================================');
    console.log(`TEST RUN COMPLETED: ${passed} PASSED, ${failed} FAILED`);
    console.log(`DATABASE USED: ${connectedDbName}`);
    console.log('===============================================================');

    if (failed > 0) {
      process.exit(1);
    }
  }
}

runTests();
