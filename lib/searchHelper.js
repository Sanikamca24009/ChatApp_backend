/**
 * Search Helper Utilities
 * Provides regex escaping for literal substring search (ReDoS prevention),
 * snippet extraction with customizable length, and delegates visibility/lock
 * rules to visibilityHelper.js (the single source of truth).
 */

export {
    buildVisibleMessageFilter,
    createUnlockToken,
    verifyUnlockToken,
    getChatSettings,
    getUserChatSettingsMap,
    isChatLockedForUser,
    isChatHiddenForUser,
    getChatClearedAt
} from './visibilityHelper.js';

/**
 * Escapes all regular expression special characters in a string
 * so that it can be safely used with new RegExp() as a literal substring match.
 */
export const escapeRegex = (str) => {
    if (typeof str !== 'string') return '';
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

/**
 * Extracts a snippet of roughly targetLen characters centered around the match.
 * Adds ellipses when trimmed at start or end.
 */
export const extractSnippet = (fullText, query, targetLen = 80) => {
    if (!fullText) return '';
    const lower = fullText.toLowerCase();
    const qLower = (query || '').toLowerCase();
    const matchIdx = qLower ? lower.indexOf(qLower) : 0;
    
    if (matchIdx === -1) {
        return fullText.length > targetLen ? fullText.slice(0, targetLen) + '...' : fullText;
    }

    const qLen = (query || '').length;
    const remaining = Math.max(0, targetLen - qLen);
    const half = Math.floor(remaining / 2);
    
    let start = Math.max(0, matchIdx - half);
    let end = Math.min(fullText.length, start + targetLen);
    
    // Adjust start if end hit the boundary
    if (end - start < targetLen) {
        start = Math.max(0, end - targetLen);
    }

    let snippet = fullText.slice(start, end);
    if (start > 0) snippet = '...' + snippet;
    if (end < fullText.length) snippet = snippet + '...';
    return snippet;
};
