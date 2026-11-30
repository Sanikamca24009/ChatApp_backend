import { cloudinary } from "./cloudinary.js";

export const ALLOWED_DOC_EXTENSIONS = [
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "zip"
];

export const ALLOWED_IMAGE_FORMATS = [
    "jpg", "jpeg", "png", "webp", "gif", "svg"
];

export const ALLOWED_VIDEO_FORMATS = [
    "mp4", "webm", "mov", "m4v"
];

export const ALLOWED_AUDIO_FORMATS = [
    "webm", "ogg", "mp4", "m4a", "mp3", "wav", "aac"
];

export const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB
export const MAX_VIDEO_SIZE = 25 * 1024 * 1024; // 25MB
export const MAX_DOC_SIZE = 20 * 1024 * 1024;   // 20MB
export const MAX_AUDIO_SIZE = 5 * 1024 * 1024;  // 5MB
export const MAX_AUDIO_DURATION = 180;          // 3 minutes (180s)

// Helper to determine MIME type from format / extension
export const getMimeType = (format, resourceType, fileName = "") => {
    const ext = (format || fileName.split('.').pop() || "").toLowerCase();
    const mimeMap = {
        pdf: "application/pdf",
        doc: "application/msword",
        docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        xls: "application/vnd.ms-excel",
        xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ppt: "application/vnd.ms-powerpoint",
        pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        txt: "text/plain",
        zip: "application/zip",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        webp: "image/webp",
        gif: "image/gif",
        svg: "image/svg+xml",
        mp4: resourceType === 'audio' ? "audio/mp4" : "video/mp4",
        webm: resourceType === 'audio' ? "audio/webm" : "video/webm",
        mov: "video/quicktime",
        m4v: "video/x-m4v",
        ogg: "audio/ogg",
        mp3: "audio/mpeg",
        m4a: "audio/mp4",
        wav: "audio/wav",
        aac: "audio/aac"
    };
    if (mimeMap[ext]) return mimeMap[ext];
    if (resourceType === 'image') return `image/${ext || 'jpeg'}`;
    if (resourceType === 'audio') return `audio/${ext || 'webm'}`;
    if (resourceType === 'video') return `video/${ext || 'mp4'}`;
    return "application/octet-stream";
};

/**
 * Normalizes client-claimed resource or message type to Cloudinary resource_type:
 * 'image' -> 'image'
 * 'video' -> 'video'
 * 'audio' | 'voice' -> 'video' (Cloudinary manages audio under the video resource_type)
 * 'raw' | 'document' -> 'raw'
 */
export const normalizeResourceType = (type) => {
    if (!type || typeof type !== 'string') return 'image';
    const lower = type.toLowerCase().trim();
    if (lower === 'video') return 'video';
    if (lower === 'audio' || lower === 'voice') return 'video';
    if (lower === 'raw' || lower === 'document') return 'raw';
    if (lower === 'image') return 'image';
    return null;
};

/**
 * Batched Cloudinary media verification:
 * 1. Groups items by resource_type ('image', 'video', 'raw').
 * 2. Calls cloudinary.api.resources_by_ids (one call per resource_type).
 * 3. Enforces publicId starts with strawchat/<userId>/
 * 4. Ensures publicId, resource_type, and format match what the client claimed.
 * 5. Rejects missing/partial results, oversized files, or disallowed types with 400.
 * 6. Never stores client-provided mediaUrl: constructs mediaUrl strictly from Cloudinary secure_url.
 */
export const verifyCloudinaryMediaBatch = async (mediaItems, userId) => {
    if (!Array.isArray(mediaItems) || mediaItems.length === 0) {
        const err = new Error("Media items array is required");
        err.statusCode = 400;
        throw err;
    }

    if (mediaItems.length > 10) {
        const err = new Error("Maximum 10 media files allowed per send");
        err.statusCode = 400;
        throw err;
    }

    const expectedFolderPrefix = `strawchat/${userId.toString()}/`;

    // Group items by normalized resource_type while tracking original order
    const groups = {
        image: [],
        video: [],
        raw: []
    };

    for (let i = 0; i < mediaItems.length; i++) {
        const item = mediaItems[i];
        if (!item || typeof item !== 'object') {
            const err = new Error(`Invalid media item at position ${i + 1}`);
            err.statusCode = 400;
            throw err;
        }

        const publicId = item.mediaPublicId || item.publicId;
        if (!publicId || typeof publicId !== 'string') {
            const err = new Error(`Missing media public ID at position ${i + 1}`);
            err.statusCode = 400;
            throw err;
        }

        // Folder ownership verification
        if (!publicId.startsWith(expectedFolderPrefix)) {
            const err = new Error(`Unauthorized media public ID: "${publicId}" does not belong to user folder`);
            err.statusCode = 400;
            throw err;
        }

        const claimedType = item.resourceType || item.messageType;
        const normalizedType = normalizeResourceType(claimedType);
        if (!normalizedType) {
            const err = new Error(`Invalid media type "${claimedType}" for file "${item.fileName || publicId}"`);
            err.statusCode = 400;
            throw err;
        }

        groups[normalizedType].push({
            item,
            publicId,
            claimedType: normalizedType,
            originalIndex: i
        });
    }

    const verifiedResults = new Array(mediaItems.length);

    // Perform batched lookups (one call per present resource_type)
    for (const [resType, groupList] of Object.entries(groups)) {
        if (groupList.length === 0) continue;

        const publicIds = groupList.map(g => g.publicId);

        let apiResult;
        try {
            apiResult = await cloudinary.api.resources_by_ids(publicIds, {
                resource_type: resType,
                type: 'upload'
            });
        } catch (apiErr) {
            console.error(`Cloudinary resources_by_ids failed for ${resType}:`, apiErr.message);
            const err = new Error(`Cloudinary resource lookup failed for ${resType}: ${apiErr.message}`);
            err.statusCode = 400;
            throw err;
        }

        const resourcesFound = new Map();
        if (apiResult && Array.isArray(apiResult.resources)) {
            apiResult.resources.forEach(r => resourcesFound.set(r.public_id, r));
        }

        // Validate each item in this group
        for (const entry of groupList) {
            const { item, publicId, claimedType, originalIndex } = entry;
            const resource = resourcesFound.get(publicId);

            if (!resource) {
                const err = new Error(`Media file not found on Cloudinary: "${publicId}"`);
                err.statusCode = 400;
                throw err;
            }

            // 1. Verify publicId strictly matches
            if (resource.public_id !== publicId) {
                const err = new Error(`Public ID mismatch: claimed "${publicId}", found "${resource.public_id}"`);
                err.statusCode = 400;
                throw err;
            }

            // 2. Verify resource_type matches claimed
            if (resource.resource_type !== claimedType) {
                const err = new Error(`Resource type mismatch for "${publicId}": claimed "${claimedType}", found "${resource.resource_type}"`);
                err.statusCode = 400;
                throw err;
            }

            const isAudioClaim = item.messageType === 'audio' || item.resourceType === 'audio';
            const verifiedBytes = resource.bytes;
            const verifiedFormat = (resource.format || "").toLowerCase();

            // 3. Size and format verification
            if (isAudioClaim) {
                if (verifiedBytes > MAX_AUDIO_SIZE) {
                    const err = new Error(`Voice message "${item.fileName || publicId}" exceeds 5MB limit (${(verifiedBytes / (1024 * 1024)).toFixed(1)}MB)`);
                    err.statusCode = 400;
                    throw err;
                }
                if (verifiedFormat && !ALLOWED_AUDIO_FORMATS.includes(verifiedFormat)) {
                    const err = new Error(`Disallowed audio format .${verifiedFormat}. Allowed: ${ALLOWED_AUDIO_FORMATS.join(', ')}`);
                    err.statusCode = 400;
                    throw err;
                }
                if (resource.duration && resource.duration > (MAX_AUDIO_DURATION + 5)) {
                    const err = new Error(`Voice message duration exceeds 3-minute limit (${Math.round(resource.duration)}s)`);
                    err.statusCode = 400;
                    throw err;
                }
            } else if (claimedType === 'image') {
                if (verifiedBytes > MAX_IMAGE_SIZE) {
                    const err = new Error(`Image "${item.fileName || publicId}" exceeds 10MB limit (${(verifiedBytes / (1024 * 1024)).toFixed(1)}MB)`);
                    err.statusCode = 400;
                    throw err;
                }
                if (verifiedFormat && !ALLOWED_IMAGE_FORMATS.includes(verifiedFormat)) {
                    const err = new Error(`Disallowed image format .${verifiedFormat}. Allowed: ${ALLOWED_IMAGE_FORMATS.join(', ')}`);
                    err.statusCode = 400;
                    throw err;
                }
            } else if (claimedType === 'video') {
                if (verifiedBytes > MAX_VIDEO_SIZE) {
                    const err = new Error(`Video "${item.fileName || publicId}" exceeds 25MB limit (${(verifiedBytes / (1024 * 1024)).toFixed(1)}MB)`);
                    err.statusCode = 400;
                    throw err;
                }
                if (verifiedFormat && !ALLOWED_VIDEO_FORMATS.includes(verifiedFormat)) {
                    const err = new Error(`Disallowed video format .${verifiedFormat}. Allowed: ${ALLOWED_VIDEO_FORMATS.join(', ')}`);
                    err.statusCode = 400;
                    throw err;
                }
            } else if (claimedType === 'raw') {
                if (verifiedBytes > MAX_DOC_SIZE) {
                    const err = new Error(`Document "${item.fileName || publicId}" exceeds 20MB limit (${(verifiedBytes / (1024 * 1024)).toFixed(1)}MB)`);
                    err.statusCode = 400;
                    throw err;
                }

                const derivedExt = (verifiedFormat || item.fileName?.split('.').pop() || publicId.split('.').pop() || "").toLowerCase();
                if (!ALLOWED_DOC_EXTENSIONS.includes(derivedExt)) {
                    const err = new Error(`Disallowed document format (.${derivedExt || 'unknown'}). Allowed: ${ALLOWED_DOC_EXTENSIONS.join(', ')}`);
                    err.statusCode = 400;
                    throw err;
                }
            }

            // 4. Verify client claimed format matches if provided
            if (item.format) {
                const clientFormat = item.format.toLowerCase().replace(/^\./, '');
                if (clientFormat && verifiedFormat && clientFormat !== verifiedFormat) {
                    const err = new Error(`Format mismatch for "${publicId}": claimed .${clientFormat}, verified .${verifiedFormat}`);
                    err.statusCode = 400;
                    throw err;
                }
            }

            // 5. Build mediaUrl exclusively from verified Cloudinary resource.secure_url
            // Client-provided mediaUrl is NEVER trusted or stored!
            const cleanFileName = item.fileName || resource.original_filename || (publicId.split('/').pop()) || (isAudioClaim ? "voice_message.webm" : "file");
            const mimeType = isAudioClaim
                ? getMimeType(verifiedFormat, 'audio', cleanFileName)
                : getMimeType(verifiedFormat, resource.resource_type, cleanFileName);
            const messageType = isAudioClaim
                ? 'audio'
                : (resource.resource_type === 'raw' ? 'document' : resource.resource_type);

            let cleanWaveform = [];
            if (isAudioClaim && Array.isArray(item.waveform)) {
                cleanWaveform = item.waveform.slice(0, 64).map(v => {
                    const num = Number(v);
                    if (isNaN(num)) return 0.2;
                    return Math.round(Math.max(0, Math.min(1, num)) * 100) / 100;
                });
            }

            const cleanDuration = isAudioClaim
                ? Math.min(180, Math.max(0, Math.round(Number(resource.duration || item.duration || 0))))
                : (resource.duration || 0);

            verifiedResults[originalIndex] = {
                mediaUrl: resource.secure_url,
                mediaPublicId: resource.public_id,
                resourceType: resource.resource_type,
                messageType,
                fileName: cleanFileName,
                fileSize: verifiedBytes,
                mimeType,
                duration: cleanDuration,
                waveform: cleanWaveform
            };
        }
    }

    // Ensure all items were verified
    if (verifiedResults.length !== mediaItems.length || verifiedResults.some(r => !r)) {
        const err = new Error("One or more media items failed Cloudinary verification");
        err.statusCode = 400;
        throw err;
    }

    return verifiedResults;
};

/**
 * Backward-compatible single-item verifier delegating to verifyCloudinaryMediaBatch
 */
export const verifyCloudinaryMedia = async (mediaItem, userId) => {
    const results = await verifyCloudinaryMediaBatch([mediaItem], userId);
    return results[0];
};
