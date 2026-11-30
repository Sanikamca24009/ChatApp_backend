import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../.env") });
import mongoose from "mongoose";
import readline from "readline";
import { connectDB } from "../lib/db.js";
import Message from "../models/Message.js";
import User from "../models/User.js";
import Crew from "../models/Crew.js";
import Status from "../models/Status.js";
import { cloudinary } from "../lib/cloudinary.js";

const CONFIRMATION_WORD = "DELETE_ORPHANS";
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function formatBytes(bytes) {
  if (!bytes || isNaN(bytes)) return "0 B";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(2) + " MB";
}

/**
 * Extracts Cloudinary public_id from a secure_url or path if public_id was not explicitly stored
 * e.g. https://res.cloudinary.com/cloud/image/upload/v12345/strawchat/usr/xyz.jpg -> strawchat/usr/xyz
 */
function extractPublicIdFromUrl(url) {
  if (!url || typeof url !== "string") return null;
  const match = url.match(/(?:^|\/)(strawchat\/[^?#]+)/);
  if (!match) return null;
  return match[1].replace(/\.[a-zA-Z0-9]+$/, "");
}

/**
 * NOTE ON DISAPPEARING MESSAGES & EXPIRED MEDIA ASSETS:
 * When disappearing messages expire, MongoDB TTL automatically purges the Message record.
 * However, Cloudinary media assets are intentionally NOT deleted automatically at message expiry
 * because forwarded copies of that message in other chats may still reference the same Cloudinary
 * asset (mediaUrl/mediaPublicId).
 * 
 * This script scans active MongoDB documents across all messages, profiles, and crews:
 * 1. An asset is only deemed orphaned once ALL messages referencing it (including forwarded copies)
 *    have been deleted or expired, AND the asset is older than the safety threshold (24 hours).
 * 2. Dry run remains the default mode (`node scripts/listOrphanUploads.js`).
 * 3. Only run `--delete` with the confirmation word after verifying that no active chats need
 *    the expired media.
 */
async function listOrphanUploads() {
  const isDeleteMode = process.argv.includes("--delete");
  const isDryRun = !isDeleteMode;

  console.log("══════════════════════════════════════════════════════════════");
  console.log("⚓ STRAWCHAT CLOUDINARY ORPHAN ASSET DETECTOR");
  console.log(`Mode: ${isDryRun ? "🔍 DRY RUN (Inspect only, no deletions - DEFAULT)" : "🗑️ DELETE MODE (Requires confirmation word)"}`);
  console.log("Safety: Expired disappearing message assets preserved if forwarded copies exist.");
  console.log("══════════════════════════════════════════════════════════════\n");

  try {
    console.log("Connecting to MongoDB...");
    await connectDB();

    // 1. Gather all referenced Cloudinary identifiers from MongoDB across all models
    console.log("Scanning MongoDB for referenced media public IDs across all models...");
    const referencedSet = new Set();

    // Messages: mediaPublicId
    const messagePublicIds = await Message.distinct("mediaPublicId", {
      mediaPublicId: { $exists: true, $ne: null, $ne: "" }
    });
    messagePublicIds.forEach(id => {
      if (id) {
        referencedSet.add(id);
        referencedSet.add(id.replace(/\.[^/.]+$/, ""));
      }
    });

    // Messages: mediaUrl & image
    const mediaUrls = await Message.distinct("mediaUrl", {
      mediaUrl: { $exists: true, $ne: null, $ne: "" }
    });
    mediaUrls.forEach(url => {
      if (!url) return;
      referencedSet.add(url);
      const extracted = extractPublicIdFromUrl(url);
      if (extracted) {
        referencedSet.add(extracted);
        referencedSet.add(extracted.replace(/\.[^/.]+$/, ""));
      }
    });

    const legacyImages = await Message.distinct("image", {
      image: { $exists: true, $ne: null, $ne: "" }
    });
    legacyImages.forEach(url => {
      if (!url) return;
      referencedSet.add(url);
      const extracted = extractPublicIdFromUrl(url);
      if (extracted) {
        referencedSet.add(extracted);
        referencedSet.add(extracted.replace(/\.[^/.]+$/, ""));
      }
    });

    // Messages: text content containing Cloudinary references
    const textMatches = await Message.find({
      text: { $regex: "strawchat/", $options: "i" }
    }).select("text").lean();
    textMatches.forEach(m => {
      if (m.text) {
        const matches = m.text.match(/strawchat\/[^\s\)"']+/g);
        if (matches) {
          matches.forEach(match => {
            const cleanId = match.replace(/\.[a-zA-Z0-9]+$/, "");
            referencedSet.add(cleanId);
            referencedSet.add(match);
          });
        }
      }
    });

    // Users: profilePic
    const profilePics = await User.distinct("profilePic", {
      profilePic: { $exists: true, $ne: null, $ne: "" }
    });
    profilePics.forEach(pic => {
      if (!pic) return;
      referencedSet.add(pic);
      const extracted = extractPublicIdFromUrl(pic);
      if (extracted) {
        referencedSet.add(extracted);
        referencedSet.add(extracted.replace(/\.[^/.]+$/, ""));
      }
    });

    // Crews: flag (emblem / custom flag)
    const crewFlags = await Crew.distinct("flag", {
      flag: { $exists: true, $ne: null, $ne: "" }
    });
    crewFlags.forEach(flag => {
      if (!flag) return;
      referencedSet.add(flag);
      const extracted = extractPublicIdFromUrl(flag);
      if (extracted) {
        referencedSet.add(extracted);
        referencedSet.add(extracted.replace(/\.[^/.]+$/, ""));
      }
    });

    // 24-Hour Statuses: mediaPublicId and mediaUrl of ACTIVE statuses only (expiresAt > now)
    // Assets of expired statuses are excluded from referencedSet so they show up as orphan candidates once >24h old
    const now = new Date();
    const activeStatusPublicIds = await Status.distinct("mediaPublicId", {
      mediaPublicId: { $exists: true, $ne: null, $ne: "" },
      expiresAt: { $gt: now }
    });
    activeStatusPublicIds.forEach(id => {
      if (id) {
        referencedSet.add(id);
        referencedSet.add(id.replace(/\.[^/.]+$/, ""));
      }
    });

    const activeStatusMediaUrls = await Status.distinct("mediaUrl", {
      mediaUrl: { $exists: true, $ne: null, $ne: "" },
      expiresAt: { $gt: now }
    });
    activeStatusMediaUrls.forEach(url => {
      if (!url) return;
      referencedSet.add(url);
      const extracted = extractPublicIdFromUrl(url);
      if (extracted) {
        referencedSet.add(extracted);
        referencedSet.add(extracted.replace(/\.[^/.]+$/, ""));
      }
    });

    console.log(`Found ${referencedSet.size} unique media references currently active in MongoDB.\n`);

    // 2. Fetch all Cloudinary assets under prefix 'strawchat/' across image, video, raw
    console.log("Scanning Cloudinary storage under prefix 'strawchat/'...");
    const resourceTypes = ["image", "video", "raw"];
    const allCloudinaryAssets = [];

    for (const resType of resourceTypes) {
      let nextCursor = null;
      let typeTotal = 0;

      do {
        const queryOptions = {
          type: "upload",
          prefix: "strawchat/",
          max_results: 500,
          resource_type: resType
        };
        if (nextCursor) queryOptions.next_cursor = nextCursor;

        try {
          const res = await cloudinary.api.resources(queryOptions);
          if (res && Array.isArray(res.resources)) {
            res.resources.forEach(asset => {
              allCloudinaryAssets.push(asset);
              typeTotal++;
            });
          }
          nextCursor = res.next_cursor;
        } catch (fetchErr) {
          console.warn(`Note: Could not scan resource_type '${resType}' (${fetchErr.message})`);
          break;
        }
      } while (nextCursor);

      console.log(`   - Found ${typeTotal} assets in Cloudinary for resource_type '${resType}'.`);
    }

    console.log(`\nTotal Cloudinary assets under 'strawchat/': ${allCloudinaryAssets.length}`);

    // 3. Find orphan assets:
    // ONLY consider assets older than 24 hours (protects in-flight user uploads)
    // EXCLUDE any asset referenced by User profilePic, Message media, or Crew models
    const orphanAssets = [];
    let totalOrphanBytes = 0;
    let youngProtectedCount = 0;
    let youngProtectedBytes = 0;
    const now = Date.now();

    for (const asset of allCloudinaryAssets) {
      const createdAtMs = asset.created_at ? new Date(asset.created_at).getTime() : 0;
      const ageMs = now - createdAtMs;

      // Filter: only consider assets older than 24 hours
      if (ageMs < TWENTY_FOUR_HOURS_MS) {
        youngProtectedCount++;
        youngProtectedBytes += (asset.bytes || 0);
        continue;
      }

      const pid = asset.public_id;
      const pidWithoutExt = pid.replace(/\.[^/.]+$/, "");
      const isReferenced = referencedSet.has(pid) || referencedSet.has(pidWithoutExt);

      if (!isReferenced) {
        orphanAssets.push(asset);
        totalOrphanBytes += (asset.bytes || 0);
      }
    }

    console.log("\n══════════════════════════════════════════════════════════════");
    console.log("📋 ORPHAN SCAN RESULTS");
    console.log("══════════════════════════════════════════════════════════════");
    console.log(`Total Cloudinary Assets:      ${allCloudinaryAssets.length}`);
    console.log(`Protected (<24h old):         ${youngProtectedCount} (${formatBytes(youngProtectedBytes)})`);
    console.log(`Eligible for Scan (>24h old):  ${allCloudinaryAssets.length - youngProtectedCount}`);
    console.log(`Referenced by Database:       ${allCloudinaryAssets.length - youngProtectedCount - orphanAssets.length}`);
    console.log(`Orphan Uploads Identified:    ${orphanAssets.length}`);
    console.log(`Wasted Cloudinary Storage:    ${formatBytes(totalOrphanBytes)}\n`);

    if (orphanAssets.length === 0) {
      console.log("🎉 Great news! No orphan uploads older than 24 hours found in Cloudinary storage.");
      return;
    }

    // Display sample of orphan assets
    console.log("Orphan Assets Sample:");
    const sample = orphanAssets.slice(0, 25);
    sample.forEach((orphan, i) => {
      console.log(`  ${i + 1}. [${orphan.resource_type.toUpperCase()}] ${orphan.public_id} (${formatBytes(orphan.bytes)}) - Created: ${orphan.created_at || "N/A"}`);
    });
    if (orphanAssets.length > 25) {
      console.log(`  ... and ${orphanAssets.length - 25} more orphan files.`);
    }

    // 4. Handle Deletion or Dry Run Notice
    if (isDeleteMode) {
      console.log("\n⚠️  DELETION CONFIRMATION REQUIRED");
      console.log(`You are about to PERMANENTLY DELETE ${orphanAssets.length} orphan assets (${formatBytes(totalOrphanBytes)}) from Cloudinary.`);
      console.log(`Confirmation word required: "${CONFIRMATION_WORD}"\n`);

      // Check for --confirm=DELETE_ORPHANS CLI argument or prompt interactively via readline
      const confirmArg = process.argv.find(arg => arg.startsWith("--confirm="));
      let userTypedWord = confirmArg ? confirmArg.split("=")[1].trim() : null;

      if (!userTypedWord) {
        if (!process.stdin.isTTY) {
          console.error(`❌ Non-interactive environment detected. Provide --confirm=${CONFIRMATION_WORD} to confirm deletion.`);
          process.exitCode = 1;
          return;
        }

        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout
        });

        userTypedWord = await new Promise(resolve => {
          rl.question(`Please type "${CONFIRMATION_WORD}" to confirm permanent deletion: `, answer => {
            rl.close();
            resolve(answer.trim());
          });
        });
      }

      if (userTypedWord !== CONFIRMATION_WORD) {
        console.log(`\n❌ Confirmation word "${userTypedWord}" did NOT match "${CONFIRMATION_WORD}".`);
        console.log("   Deletion cancelled. Dry-run preserved. No assets were deleted.");
        return;
      }

      console.log("\n🗑️  Confirmation verified! Commencing deletion of orphan uploads from Cloudinary...");

      // Group orphans by resource_type for batched deletion
      const orphansByType = { image: [], video: [], raw: [] };
      orphanAssets.forEach(o => {
        const type = o.resource_type || "image";
        if (!orphansByType[type]) orphansByType[type] = [];
        orphansByType[type].push(o.public_id);
      });

      let deletedCount = 0;
      for (const [resType, ids] of Object.entries(orphansByType)) {
        if (ids.length === 0) continue;

        // Cloudinary delete_resources accepts up to 100 at a time
        for (let i = 0; i < ids.length; i += 100) {
          const batch = ids.slice(i, i + 100);
          try {
            const delRes = await cloudinary.api.delete_resources(batch, { resource_type: resType });
            deletedCount += Object.keys(delRes.deleted || {}).length;
          } catch (delErr) {
            console.error(`Failed to delete batch for ${resType}:`, delErr.message);
          }
        }
      }

      console.log(`✅ Successfully deleted ${deletedCount} orphan assets from Cloudinary! Reclaimed ${formatBytes(totalOrphanBytes)}.`);
    } else {
      console.log("\n💡 [DRY RUN NOTICE - DEFAULT]");
      console.log("   No assets were deleted.");
      console.log("   To permanently delete these orphan files from Cloudinary, run:");
      console.log("   node server/scripts/listOrphanUploads.js --delete");
      console.log(`   (You will be required to type '${CONFIRMATION_WORD}' to confirm)`);
    }
  } catch (error) {
    console.error("❌ Error running orphan scan:", error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log("\nDatabase disconnected.");
  }
}

listOrphanUploads();
