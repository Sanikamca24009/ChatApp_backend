/**
 * Shared Mute Helper for StrawChat
 * Used by Web Push notifications, in-app toasts, and audio alert sounds.
 *
 * @param {object|null} settings ChatSettings document or plain object with { mutedUntil, isMuted }
 * @param {Date|number|string} [now=new Date()] Optional reference date for testing
 * @returns {boolean} true if currently muted, false otherwise
 */
export const isMuted = (settings, now = new Date()) => {
    if (!settings) return false;

    // Direct boolean flag support
    if (settings.isMuted === true) return true;

    const val = settings.mutedUntil;
    if (val === null || val === undefined || val === false) return false;

    // "forever", "always", "indefinite" string values
    if (typeof val === "string") {
        const lower = val.trim().toLowerCase();
        if (lower === "forever" || lower === "always" || lower === "indefinite") {
            return true;
        }
    }

    if (val === true) return true;

    // Parse as Date or timestamp
    const muteDate = val instanceof Date ? val : new Date(val);
    if (isNaN(muteDate.getTime())) {
        return false;
    }

    const nowDate = now instanceof Date ? now : new Date(now);
    return muteDate.getTime() > nowDate.getTime();
};

/**
 * Far-future date used to represent permanent "Always" mute in strict Date format.
 */
export const FAR_FUTURE_MUTE_DATE = new Date("9999-12-31T23:59:59.999Z");

/**
 * Validates and parses user-supplied mute options.
 * Allowed options:
 *   - "8 hours" (8h, 8_hours)
 *   - "1 week" (1w, 1_week, 7 days, 7d)
 *   - "always" (forever, indefinite)
 *   - "unmute" (off, none, null, 0)
 *
 * @param {any} rawOption Input from request body
 * @returns {{ valid: boolean, mutedUntil: Date|null, label: string|null }}
 */
export const parseMuteOption = (rawOption) => {
    if (rawOption === null || rawOption === undefined || rawOption === 0 || rawOption === false) {
        return { valid: true, mutedUntil: null, label: "unmute" };
    }

    if (typeof rawOption === "string") {
        const normalized = rawOption.trim().toLowerCase().replace(/[-_]/g, " ");

        if (normalized === "unmute" || normalized === "off" || normalized === "none" || normalized === "") {
            return { valid: true, mutedUntil: null, label: "unmute" };
        }
        if (normalized === "8 hours" || normalized === "8h" || normalized === "8 hour") {
            return {
                valid: true,
                mutedUntil: new Date(Date.now() + 8 * 60 * 60 * 1000),
                label: "8 hours"
            };
        }
        if (normalized === "1 week" || normalized === "1w" || normalized === "7 days" || normalized === "7d") {
            return {
                valid: true,
                mutedUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
                label: "1 week"
            };
        }
        if (normalized === "always" || normalized === "forever" || normalized === "indefinite") {
            return {
                valid: true,
                mutedUntil: FAR_FUTURE_MUTE_DATE,
                label: "always"
            };
        }
    }

    return { valid: false, mutedUntil: null, label: null };
};

export default { isMuted, parseMuteOption, FAR_FUTURE_MUTE_DATE };
