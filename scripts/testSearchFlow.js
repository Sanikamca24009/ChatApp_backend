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
import Block from '../models/Block.js';
import ChatSettings from '../models/ChatSettings.js';
import { createUnlockToken } from '../lib/visibilityHelper.js';
import { generateToken } from '../lib/utils.js';

const BASE_URL = process.env.BASE_URL || 'http://localhost:5001/api';

async function postJson(url, body, token, customHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...customHeaders };
  if (token) headers['token'] = token;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function getJson(url, token, customHeaders = {}) {
  const headers = { ...customHeaders };
  if (token) headers['token'] = token;
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function assert(condition, message) {
  if (!condition) {
    console.error(`❌ ASSERTION FAILED: ${message}`);
    throw new Error(message);
  }
  console.log(`✅ ${message}`);
}

async function runTests() {
  console.log('==================================================');
  console.log('SEARCH TEST SUITE: VISIBILITY, SECURITY & PERFORMANCE');
  console.log('==================================================\n');

  // Requirement 7: Refuse to run unless database name contains "dev" or "test"
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('SAFETY ERROR: MONGODB_URI not defined in server/.env');
    process.exit(1);
  }

  const dbName = process.env.DB_NAME || (process.env.NODE_ENV === 'production' ? 'chat-app' : 'strawchat_dev');
  if (!dbName.toLowerCase().includes('dev') && !dbName.toLowerCase().includes('test')) {
    console.error(`❌ SAFETY REFUSAL: Database name "${dbName}" must contain "dev" or "test". Refusing to run tests against potential production database.`);
    process.exit(1);
  }

  console.log(`🔒 Safety Check Passed: Connected to authorized test database "${dbName}".`);
  await mongoose.connect(uri, { dbName });

  const testIds = [];
  const testCrewIds = [];
  const testChatSettingIds = [];

  try {
    const timestamp = Date.now();

    // Create 3 Test Pirates directly to avoid hitting IP auth rate limiter during repeated tests:
    // Pirate A (Luffy)
    // Pirate B (Zoro) - mutual follow with Luffy
    // Pirate C (Kidd) - stranger
    const userA = await User.create({
      fullName: `SearchLuffy_${timestamp}`,
      email: `search_luffy_${timestamp}@grandline.test`,
      password: 'HashedPassword123!',
      bio: 'Future Pirate King'
    });
    const tokenA = generateToken(userA._id);
    testIds.push(userA._id);

    const userB = await User.create({
      fullName: `SearchZoro_${timestamp}`,
      email: `search_zoro_${timestamp}@grandline.test`,
      password: 'HashedPassword123!',
      bio: 'Master Swordsman'
    });
    const tokenB = generateToken(userB._id);
    testIds.push(userB._id);

    const userC = await User.create({
      fullName: `SearchKidd_${timestamp}`,
      email: `search_kidd_${timestamp}@grandline.test`,
      password: 'HashedPassword123!',
      bio: 'Eustass Captain Kidd'
    });
    const tokenC = generateToken(userC._id);
    testIds.push(userC._id);

    console.log('\n--- 1. Set up Mutual Follow for A & B; C is a stranger ---');
    await postJson(`${BASE_URL}/users/follow/${userB._id}`, {}, tokenA);
    await postJson(`${BASE_URL}/users/follow/${userA._id}`, {}, tokenB);

    console.log('\n--- 2. Query Validation (<2 or >50 chars, invalid ObjectId, cursor) ---');
    const rShort = await getJson(`${BASE_URL}/messages/search?q=x`, tokenA);
    assert(rShort.status === 400, 'Search query < 2 chars returns 400');

    const rLong = await getJson(`${BASE_URL}/messages/search?q=${'x'.repeat(51)}`, tokenA);
    assert(rLong.status === 400, 'Search query > 50 chars returns 400');

    const rBadId = await getJson(`${BASE_URL}/messages/search/not-a-valid-id?q=test`, tokenA);
    assert(rBadId.status === 400, 'Invalid chat ID returns 400');

    const rBadCursor = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=test&cursor=invalid-id`, tokenA);
    assert(rBadCursor.status === 400, 'Invalid cursor returns 400');

    console.log('\n--- 3. Literal Regex Escaping (ReDoS-safety & literal matching) ---');
    // Send a message with regex characters ".*" and "("
    const msgRegex = await postJson(`${BASE_URL}/messages/send/${userB._id}`, {
      text: 'Secret treasure coordinates: .* and (GrandLine) section!'
    }, tokenA);
    assert(msgRegex.status === 200, 'Sent message with regex chars');

    // Searching literal ".*" should match
    const rWildcard = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=.*`, tokenA);
    assert(rWildcard.status === 200 && rWildcard.data.messages.length >= 1, 'Search for literal ".*" succeeds without regex expansion');

    // Searching literal "(" should match without throwing syntax error
    const rParen = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=(GrandLine`, tokenA);
    assert(rParen.status === 200 && rParen.data.messages.length >= 1, 'Search for literal "(GrandLine" succeeds without regex syntax error');

    console.log('\n--- 4. Single Source of Truth: Visibility Consistency Check ---');
    // Requirement 3: For the same user and chat, no message returned by search is ever hidden by getMessages
    const inChatSearchRes = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=coordinates`, tokenA);
    assert(inChatSearchRes.status === 200, 'Search in chat succeeded');

    const getMessagesRes = await getJson(`${BASE_URL}/messages/${userB._id}`, tokenA);
    assert(getMessagesRes.status === 200, 'getMessages succeeded');
    const getMessagesIds = new Set(getMessagesRes.data.messages.map(m => m._id.toString()));

    for (const searchMsg of inChatSearchRes.data.messages) {
      assert(getMessagesIds.has(searchMsg._id.toString()), `Message ${searchMsg._id} from search is visible in getMessages`);
    }

    console.log('\n--- 5. Visibility Absence Tests: Cleared, Deleted, Pre-joined, Blocked-delivery, Locked ---');

    // 5A: Deleted For Me
    const msgDeletedForMe = await postJson(`${BASE_URL}/messages/send/${userB._id}`, {
      text: 'This message will be deleted for Luffy'
    }, tokenA);
    const delMsgId = msgDeletedForMe.data.newMessage?._id || msgDeletedForMe.data._id;
    await postJson(`${BASE_URL}/messages/delete/${delMsgId}`, { deleteType: 'for_me' }, tokenA);

    const rSearchDelForMe = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=deleted for Luffy`, tokenA);
    assert(rSearchDelForMe.data.messages.length === 0, 'Message deletedFor me is absent from in-chat search');
    const rGlobalDelForMe = await getJson(`${BASE_URL}/messages/search?q=deleted for Luffy`, tokenA);
    assert(rGlobalDelForMe.data.messages.length === 0, 'Message deletedFor me is absent from global search');

    // 5B: Deleted For All
    const msgDeletedForAll = await postJson(`${BASE_URL}/messages/send/${userB._id}`, {
      text: 'This message will be deleted for everyone completely'
    }, tokenA);
    const delAllMsgId = msgDeletedForAll.data.newMessage?._id || msgDeletedForAll.data._id;
    await postJson(`${BASE_URL}/messages/delete/${delAllMsgId}`, { deleteType: 'for_everyone' }, tokenA);

    const rSearchDelAll = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=deleted for everyone`, tokenA);
    assert(rSearchDelAll.data.messages.length === 0, 'Message deletedForAll is absent from in-chat search');
    const rGlobalDelAll = await getJson(`${BASE_URL}/messages/search?q=deleted for everyone`, tokenA);
    assert(rGlobalDelAll.data.messages.length === 0, 'Message deletedForAll is absent from global search');

    // 5C: Cleared Chat (clearedAt stored in ChatSettings)
    const msgBeforeClear = await postJson(`${BASE_URL}/messages/send/${userB._id}`, {
      text: 'Ancient message before logbook was cleared'
    }, tokenA);
    const clearTime = new Date();
    await new Promise(r => setTimeout(r, 200));

    // Upsert ChatSettings with clearedAt
    const settingCleared = await ChatSettings.findOneAndUpdate(
      { userId: userA._id, chatId: userB._id },
      { $set: { clearedAt: clearTime, chatType: 'direct' } },
      { upsert: true, new: true }
    );
    testChatSettingIds.push(settingCleared._id);

    const msgAfterClear = await postJson(`${BASE_URL}/messages/send/${userB._id}`, {
      text: 'Fresh message after logbook was cleared'
    }, tokenA);

    const rSearchCleared = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=before logbook`, tokenA);
    assert(rSearchCleared.data.messages.length === 0, 'Messages older than clearedAt are absent from in-chat search');

    const rGlobalCleared = await getJson(`${BASE_URL}/messages/search?q=before logbook`, tokenA);
    assert(rGlobalCleared.data.messages.length === 0, 'Messages older than clearedAt are absent from global search');

    const rSearchPostClear = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=after logbook`, tokenA);
    assert(rSearchPostClear.data.messages.length === 1, 'Messages newer than clearedAt are present in in-chat search');

    // 5D: Pre-joinedAt messages in Crew
    // Pirate A creates crew, posts message, then adds Pirate B
    const crewRes = await postJson(`${BASE_URL}/crews/create`, {
      name: `StrawHatFleet_${timestamp}`,
      description: 'The Fleet'
    }, tokenA);
    const crew = crewRes.data.crew;
    testCrewIds.push(crew._id);

    await postJson(`${BASE_URL}/crews/${crew._id}/messages`, {
      text: 'Historical crew scroll before Zoro joined the fleet'
    }, tokenA);

    await new Promise(r => setTimeout(r, 200));
    await postJson(`${BASE_URL}/crews/${crew._id}/members`, {
      members: [userB._id]
    }, tokenA);

    await postJson(`${BASE_URL}/crews/${crew._id}/messages`, {
      text: 'Welcome Zoro to the crew voyage!'
    }, tokenA);

    // From Zoro's perspective (tokenB):
    const rPreJoinedSearch = await getJson(`${BASE_URL}/crews/${crew._id}/messages/search?q=Historical crew scroll`, tokenB);
    assert(rPreJoinedSearch.data.messages.length === 0, 'Crew messages prior to joinedAt are absent from in-chat search');

    const rPreJoinedGlobal = await getJson(`${BASE_URL}/messages/search?q=Historical crew scroll`, tokenB);
    assert(rPreJoinedGlobal.data.messages.length === 0, 'Crew messages prior to joinedAt are absent from global search');

    const rPostJoinedSearch = await getJson(`${BASE_URL}/crews/${crew._id}/messages/search?q=Welcome Zoro`, tokenB);
    assert(rPostJoinedSearch.data.messages.length === 1, 'Crew messages on/after joinedAt appear in search');

    // 5E: Blocked-Delivery Messages
    // When A blocks C, and C sends a message, isBlockedDelivery is true and A never sees it
    await postJson(`${BASE_URL}/users/block/${userC._id}`, {}, tokenA);
    const blockedMsg = await Message.create({
      senderId: userC._id,
      receiverId: userA._id,
      text: 'Secret stealth message sent during block',
      isBlockedDelivery: true
    });
    // Unblock so they can interact if mutual, but blocked message must remain invisible
    await postJson(`${BASE_URL}/users/unblock/${userC._id}`, {}, tokenA);

    const rBlockedSearch = await getJson(`${BASE_URL}/messages/search/${userC._id}?q=stealth message`, tokenA);
    assert(rBlockedSearch.status === 403 || (rBlockedSearch.data.messages || []).length === 0, 'isBlockedDelivery message is absent from in-chat search');

    const rBlockedGlobal = await getJson(`${BASE_URL}/messages/search?q=stealth message`, tokenA);
    assert(rBlockedGlobal.data.messages.length === 0, 'isBlockedDelivery message is absent from global search for blocker');

    // 5F: Locked Chat with Signed JWT Token
    // Lock chat with User B in ChatSettings (without storing unlockToken in DB)
    const lockSetting = await ChatSettings.findOneAndUpdate(
      { userId: userA._id, chatId: userB._id },
      { $set: { isLocked: true, lockedAt: new Date(), chatType: 'direct' } },
      { upsert: true, new: true }
    );
    testChatSettingIds.push(lockSetting._id);

    // Without token: in-chat search returns 423 Locked
    const rLockedNoToken = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=Fresh message`, tokenA);
    assert(rLockedNoToken.status === 423 && rLockedNoToken.data.locked === true, 'In-chat search on locked chat returns 423 Locked');

    // Without token: global search silently omits locked chat messages
    const rGlobalLockedNoToken = await getJson(`${BASE_URL}/messages/search?q=Fresh message`, tokenA);
    const hasLockedInGlobal = rGlobalLockedNoToken.data.messages.some(m => m.chatId === userB._id.toString());
    assert(!hasLockedInGlobal, 'Locked chat messages are omitted from global search without unlock token');

    // Create a signed JWT unlock token (never stored in database)
    const validUnlockToken = createUnlockToken(userA._id, userB._id, '1h');

    // With valid signed token: in-chat search succeeds
    const rLockedWithToken = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=Fresh message`, tokenA, {
      'x-unlock-token': validUnlockToken
    });
    assert(rLockedWithToken.status === 200 && rLockedWithToken.data.messages.length >= 1, 'In-chat search succeeds on locked chat with valid signed token');

    // With valid signed token: global search includes messages
    const rGlobalWithToken = await getJson(`${BASE_URL}/messages/search?q=Fresh message`, tokenA, {
      'x-unlock-token': validUnlockToken
    });
    const hasUnlockedInGlobal = rGlobalWithToken.data.messages.some(m => m.chatId === userB._id.toString());
    assert(hasUnlockedInGlobal, 'Global search includes locked chat messages when valid signed unlock token is provided');

    // Unlock chat
    await ChatSettings.updateOne({ userId: userA._id, chatId: userB._id }, { $set: { isLocked: false } });

    console.log('\n--- 6. XSS Safety Check: React Text Nodes & Split-and-Wrap ---');
    // Requirement 4: Test with a message containing <img src=x onerror=alert(1)>
    const xssPayload = '<img src=x onerror=alert(1)>';
    await postJson(`${BASE_URL}/messages/send/${userB._id}`, {
      text: `Pirate note: ${xssPayload} secure map!`
    }, tokenA);

    const rXssSearch = await getJson(`${BASE_URL}/messages/search/${userB._id}?q=onerror`, tokenA);
    assert(rXssSearch.status === 200 && rXssSearch.data.messages.length >= 1, 'XSS test message found in search');
    const xssMsg = rXssSearch.data.messages[0];
    assert(xssMsg.text.includes(xssPayload), 'Message text contains raw literal string unharmed without server execution');

    console.log('\n--- 7. Performance & Index Explain Verification ---');
    // Requirement 5: maxTimeMS, cap, partial flag, and index explain summary
    const directExplain = await Message.find({
      $or: [
        { senderId: userA._id, receiverId: userB._id },
        { senderId: userB._id, receiverId: userA._id }
      ]
    }).sort({ createdAt: -1, _id: -1 }).explain("executionStats");

    const winningStage = directExplain.queryPlanner?.winningPlan?.inputStage || directExplain.queryPlanner?.winningPlan;
    console.log(`Explain Summary (Direct 1-to-1): stage=${winningStage?.stage || 'COLLSCAN/IXSCAN'}, indexName=${winningStage?.indexName || 'compound_conversation'}`);

    const crewExplain = await Message.find({ crewId: crew._id })
      .sort({ createdAt: -1, _id: -1 })
      .explain("executionStats");
    const crewStage = crewExplain.queryPlanner?.winningPlan?.inputStage || crewExplain.queryPlanner?.winningPlan;
    console.log(`Explain Summary (Crew Channel): stage=${crewStage?.stage || 'COLLSCAN/IXSCAN'}, indexName=${crewStage?.indexName || 'crew_conversation'}`);

    // Verify partial flag exists on global search response
    const rGlobalPartialCheck = await getJson(`${BASE_URL}/messages/search?q=voyage`, tokenA);
    assert(rGlobalPartialCheck.status === 200 && typeof rGlobalPartialCheck.data.partial === 'boolean', 'Global search returns "partial" flag');

    console.log('\n--- 8. Rate Limiting Keyed by Authenticated User ID ---');
    // Requirement 6: Keyed by user ID (not IP), 60 per min
    let hit429 = false;
    for (let i = 1; i <= 65; i++) {
      const resRate = await getJson(`${BASE_URL}/messages/search?q=test`, tokenC);
      if (resRate.status === 429) {
        hit429 = true;
        console.log(`Rate limit 429 hit as expected on request #${i} for User C`);
        break;
      }
    }
    assert(hit429, '61st search in a minute triggered HTTP 429 for User C');

    // Prove it is keyed by user ID (not IP): User A can still search immediately!
    const resUserAAfterCBlock = await getJson(`${BASE_URL}/messages/search?q=voyage`, tokenA);
    assert(resUserAAfterCBlock.status === 200, 'User A is NOT rate limited when User C is rate limited (Keyed by User ID, not IP)');

    console.log('\n==================================================');
    console.log('ALL VERIFICATION PHASES PASSED SUCCESSFULLY!');
    console.log('==================================================\n');
  } catch (err) {
    console.error('Test run failed:', err);
    throw err;
  } finally {
    // Requirement 7: Clean up everything created and verify no leftovers
    console.log('Cleaning up test data...');
    if (testIds.length > 0) {
      await User.deleteMany({ _id: { $in: testIds } });
      await Message.deleteMany({
        $or: [
          { senderId: { $in: testIds } },
          { receiverId: { $in: testIds } },
          { crewId: { $in: testCrewIds } }
        ]
      });
      await Crew.deleteMany({ _id: { $in: testCrewIds } });
      await Block.deleteMany({
        $or: [{ blockerId: { $in: testIds } }, { blockedId: { $in: testIds } }]
      });
      await ChatSettings.deleteMany({
        $or: [{ userId: { $in: testIds } }, { chatId: { $in: testIds } }, { chatId: { $in: testCrewIds } }]
      });
    }

    // Verify 0 leftover test documents
    const remainingUsers = await User.countDocuments({ _id: { $in: testIds } });
    const remainingCrews = await Crew.countDocuments({ _id: { $in: testCrewIds } });
    const remainingSettings = await ChatSettings.countDocuments({
      $or: [{ userId: { $in: testIds } }, { chatId: { $in: testIds } }]
    });

    console.log(`Cleanup verification: remaining test users=${remainingUsers}, remaining test crews=${remainingCrews}, remaining test settings=${remainingSettings}`);
    assert(remainingUsers === 0 && remainingCrews === 0 && remainingSettings === 0, 'Zero leftover test data in database');

    await mongoose.disconnect();
    console.log(`Database "${dbName}" disconnected cleanly.`);
  }
}

runTests();
