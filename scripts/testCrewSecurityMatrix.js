import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../.env") });

import { connectDB } from "../lib/db.js";
import User from "../models/User.js";
import Crew from "../models/Crew.js";
import Message from "../models/Message.js";
import { generateToken } from "../lib/utils.js";

const BASE_URL = "http://localhost:5000";

async function runSecurityTests() {
  console.log("⚓ Starting Crew Management Security & Functional Tests...\n");
  await connectDB();

  try {
    // 1. Setup Test Users
    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash("GrandLine@2026", salt);

    // Clean up old test data if any
    await User.deleteMany({ email: { $regex: /^test_pirate_.*@test\.com$/ } });
    await Crew.deleteMany({ name: { $regex: /^Test Crew / } });

    const luffy = await User.create({
      fullName: "Monkey D. Luffy",
      email: `test_pirate_luffy_${Date.now()}@test.com`,
      password: hash,
      bio: "I'm gonna be King of the Pirates!"
    });

    const zoro = await User.create({
      fullName: "Roronoa Zoro",
      email: `test_pirate_zoro_${Date.now()}@test.com`,
      password: hash,
      bio: "Master swordsman"
    });

    const nami = await User.create({
      fullName: "Nami",
      email: `test_pirate_nami_${Date.now()}@test.com`,
      password: hash,
      bio: "Cat burglar"
    });

    const sanji = await User.create({
      fullName: "Sanji",
      email: `test_pirate_sanji_${Date.now()}@test.com`,
      password: hash,
      bio: "Cook of the ship"
    });

    const chopper = await User.create({
      fullName: "Tony Tony Chopper",
      email: `test_pirate_chopper_${Date.now()}@test.com`,
      password: hash,
      bio: "Doctor reindeer"
    });

    // Make Luffy, Zoro, Nami, and Sanji mutual follows
    luffy.following = [zoro._id, nami._id, sanji._id];
    luffy.followers = [zoro._id, nami._id, sanji._id];
    await luffy.save();

    zoro.following = [luffy._id];
    zoro.followers = [luffy._id];
    await zoro.save();

    nami.following = [luffy._id];
    nami.followers = [luffy._id];
    await nami.save();

    sanji.following = [luffy._id];
    sanji.followers = [luffy._id];
    await sanji.save();

    // Chopper is NOT mutual with Luffy (Luffy does not follow Chopper)
    chopper.followers = [luffy._id];
    await chopper.save();

    const tokenLuffy = generateToken(luffy._id);
    const tokenZoro = generateToken(zoro._id);
    const tokenNami = generateToken(nami._id);
    const tokenSanji = generateToken(sanji._id);

    console.log("✅ Created test users and configured mutual follow relationships.\n");

    // Helper fetch with token header
    const api = async (endpoint, options = {}, token = tokenLuffy) => {
      const headers = {
        "Content-Type": "application/json",
        ...(token ? { token: token, Authorization: `Bearer ${token}` } : {}),
        ...options.headers,
      };
      const res = await fetch(`${BASE_URL}${endpoint}`, {
        ...options,
        headers,
      });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    };

    let passedCount = 0;
    let failedCount = 0;

    const assert = (condition, description) => {
      if (condition) {
        console.log(`  ✅ PASS: ${description}`);
        passedCount++;
      } else {
        console.error(`  ❌ FAIL: ${description}`);
        failedCount++;
      }
    };

    // ── TEST 1: Malformed IDs return 400 ──
    console.log("--- Test Suite 1: Malformed ID Validation (expect 400) ---");
    {
      const res1 = await api("/api/crews/invalid_id/messages", { method: "GET" }, tokenLuffy);
      assert(res1.status === 400, "GET /api/crews/invalid_id/messages returns 400");

      const res2 = await api("/api/crews/123/members", { method: "POST", body: JSON.stringify({ members: ["abc"] }) }, tokenLuffy);
      assert(res2.status === 400, "POST /api/crews/123/members returns 400");

      const res3 = await api("/api/crews/badId/members/anotherBadId", { method: "DELETE" }, tokenLuffy);
      assert(res3.status === 400, "DELETE /api/crews/badId/members/anotherBadId returns 400");
    }

    // ── TEST 2: Create Crew & Verify Roles ──
    console.log("\n--- Test Suite 2: Crew Assembly & Roster Roles ---");
    let crewId;
    {
      const res = await api("/api/crews/create", {
        method: "POST",
        body: JSON.stringify({
          name: "Test Crew Strawhats",
          description: "Going to the Grand Line",
          flag: "🏴‍☠️",
          members: [zoro._id.toString(), sanji._id.toString()]
        })
      }, tokenLuffy);

      assert(res.status === 200 && res.data.success, "Create crew succeeded");
      crewId = res.data.crew._id;

      // Send a message early on (before Nami joins)
      const msgRes = await api(`/api/crews/${crewId}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: "Early message before Nami joined!" })
      }, tokenLuffy);
      assert(msgRes.status === 200, "Sent early message before Nami joins");
    }

    // ── TEST 3: Crewmate Permissions (expect 403 on remove/edit/add) ──
    console.log("\n--- Test Suite 3: Crewmate Forbidden Operations (expect 403) ---");
    {
      // Sanji is Crewmate. Try to edit crew info -> 403
      const resEdit = await api(`/api/crews/${crewId}`, {
        method: "PUT",
        body: JSON.stringify({ name: "Sanji's Cook Fleet" })
      }, tokenSanji);
      assert(resEdit.status === 403, "Crewmate trying to edit crew info returns 403");

      // Sanji trying to remove Zoro -> 403
      const resRemove = await api(`/api/crews/${crewId}/members/${zoro._id}`, {
        method: "DELETE"
      }, tokenSanji);
      assert(resRemove.status === 403, "Crewmate trying to remove someone returns 403");

      // Sanji trying to add someone -> 403
      const resAdd = await api(`/api/crews/${crewId}/members`, {
        method: "POST",
        body: JSON.stringify({ members: [nami._id.toString()] })
      }, tokenSanji);
      assert(resAdd.status === 403, "Crewmate trying to add someone returns 403");
    }

    // ── TEST 4: Captain Promotes Zoro to First Mate ──
    console.log("\n--- Test Suite 4: Captain Promotes Zoro to First Mate ---");
    {
      const resPromote = await api(`/api/crews/${crewId}/members/${zoro._id}/role`, {
        method: "PATCH",
        body: JSON.stringify({ role: "First Mate" })
      }, tokenLuffy);
      assert(resPromote.status === 200 && resPromote.data.success, "Captain promoted Zoro to First Mate");

      // Verify Zoro is First Mate
      const crewCheck = await Crew.findById(crewId);
      const zoroEntry = crewCheck.members.find(m => m.user.toString() === zoro._id.toString());
      assert(zoroEntry && zoroEntry.role === "First Mate", "Zoro role in DB is 'First Mate'");
    }

    // ── TEST 5: First Mate Permissions & Restrictions ──
    console.log("\n--- Test Suite 5: First Mate Permissions & Restrictions ---");
    {
      // Zoro promotes Nami -> wait, First Mate CANNOT promote, only Captain can promote
      const resZoroPromote = await api(`/api/crews/${crewId}/members/${sanji._id}/role`, {
        method: "PATCH",
        body: JSON.stringify({ role: "First Mate" })
      }, tokenZoro);
      assert(resZoroPromote.status === 403, "First Mate trying to promote returns 403");

      // Zoro (First Mate) trying to remove Captain Luffy -> 403
      const resZoroRemoveCaptain = await api(`/api/crews/${crewId}/members/${luffy._id}`, {
        method: "DELETE"
      }, tokenZoro);
      assert(resZoroRemoveCaptain.status === 403, "First Mate trying to remove Captain returns 403");

      // Promote Nami to First Mate via Captain Luffy
      await Crew.updateOne(
        { _id: crewId },
        { $push: { members: { user: nami._id, role: "First Mate", joinedAt: new Date() } } }
      );

      // Zoro (First Mate) trying to remove another First Mate (Nami) -> 403
      const resZoroRemoveFM = await api(`/api/crews/${crewId}/members/${nami._id}`, {
        method: "DELETE"
      }, tokenZoro);
      assert(resZoroRemoveFM.status === 403, "First Mate trying to remove another First Mate returns 403");

      // Zoro (First Mate) CAN remove Sanji (Crewmate) -> 200
      const resZoroRemoveCrewmate = await api(`/api/crews/${crewId}/members/${sanji._id}`, {
        method: "DELETE"
      }, tokenZoro);
      assert(resZoroRemoveCrewmate.status === 200 && resZoroRemoveCrewmate.data.success, "First Mate can remove Crewmate (returns 200)");
    }

    // ── TEST 6: Removed Member Access Check (expect 403) ──
    console.log("\n--- Test Suite 6: Removed Member Access Revocation (expect 403) ---");
    {
      // Sanji was removed from crew! Try to fetch messages -> 403
      const resFetch = await api(`/api/crews/${crewId}/messages`, { method: "GET" }, tokenSanji);
      assert(resFetch.status === 403, "Removed member fetching crew messages returns 403");

      // Sanji trying to send message -> 403
      const resSend = await api(`/api/crews/${crewId}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: "I was kicked out!" })
      }, tokenSanji);
      assert(resSend.status === 403, "Removed member sending message returns 403");

      // Sanji trying to fetch shared media -> 403
      const resMedia = await api(`/api/messages/media/${crewId}`, { method: "GET" }, tokenSanji);
      assert(resMedia.status === 403, "Removed member fetching shared media returns 403");
    }

    // ── TEST 7: Adding non-mutual user (expect skipped without failure) ──
    console.log("\n--- Test Suite 7: Adding Non-Mutual Follower (skipped without failing) ---");
    {
      // Luffy tries to add Chopper (non-mutual) and Sanji (mutual)
      const resAdd = await api(`/api/crews/${crewId}/members`, {
        method: "POST",
        body: JSON.stringify({ members: [chopper._id.toString(), sanji._id.toString()] })
      }, tokenLuffy);

      assert(resAdd.status === 200, "Add members request succeeded with 200");
      assert(Array.isArray(resAdd.data.skipped), "Response contains skipped array");
      const chopperSkipped = (resAdd.data.skipped || []).find(s => s.id === chopper._id.toString());
      assert(chopperSkipped && chopperSkipped.reason.includes("mutual"), "Non-mutual follower (Chopper) was skipped with proper reason");
      const sanjiAdded = (resAdd.data.added || []).find(a => a._id === sanji._id.toString());
      assert(Boolean(sanjiAdded), "Mutual follower (Sanji) was successfully added in same batch");
    }

    // ── TEST 8: joinedAt Message Visibility Boundary ──
    console.log("\n--- Test Suite 8: joinedAt Message Boundary ---");
    {
      // Sanji's new joinedAt is right now.
      // Remember we sent "Early message before Nami joined!" earlier!
      const resMsgs = await api(`/api/crews/${crewId}/messages`, { method: "GET" }, tokenSanji);
      assert(resMsgs.status === 200, "Newly re-added Sanji fetched messages");
      const sawEarlyMsg = (resMsgs.data.messages || []).some(m => m.text === "Early message before Nami joined!");
      assert(!sawEarlyMsg, "Sanji CANNOT see messages sent before his joinedAt timestamp");
    }

    // ── TEST 9: Delete Crew (Captain only, with typed confirmation) ──
    console.log("\n--- Test Suite 9: Delete Crew with Typed Confirmation ---");
    {
      // Zoro (First Mate) tries to delete crew -> 403
      const resDeleteZoro = await api(`/api/crews/${crewId}`, {
        method: "DELETE",
        body: JSON.stringify({ confirmCrewName: "Test Crew Strawhats" })
      }, tokenZoro);
      assert(resDeleteZoro.status === 403, "First Mate trying to delete crew returns 403");

      // Luffy tries to delete crew with wrong name -> 400
      const resDeleteWrongName = await api(`/api/crews/${crewId}`, {
        method: "DELETE",
        body: JSON.stringify({ confirmCrewName: "Wrong Name" })
      }, tokenLuffy);
      assert(resDeleteWrongName.status === 400, "Captain with mismatched crew name returns 400");

      // Luffy deletes crew with exact name -> 200
      const resDeleteSuccess = await api(`/api/crews/${crewId}`, {
        method: "DELETE",
        body: JSON.stringify({ confirmCrewName: "Test Crew Strawhats" })
      }, tokenLuffy);
      assert(resDeleteSuccess.status === 200 && resDeleteSuccess.data.success, "Captain deletes crew with exact name confirmation (200)");

      // Check DB: crew should be gone
      const deletedCrewCheck = await Crew.findById(crewId);
      assert(!deletedCrewCheck, "Crew is deleted from database");
    }

    // Clean up
    await User.deleteMany({ _id: { $in: [luffy._id, zoro._id, nami._id, sanji._id, chopper._id] } });

    console.log(`\n========================================`);
    console.log(`Total tests passed: ${passedCount}`);
    console.log(`Total tests failed: ${failedCount}`);
    console.log(`========================================\n`);

    await mongoose.disconnect();
    process.exit(failedCount === 0 ? 0 : 1);

  } catch (err) {
    console.error("Test execution failed:", err);
    await mongoose.disconnect();
    process.exit(1);
  }
}

runSecurityTests();
