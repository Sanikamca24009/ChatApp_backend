import { isProduction } from "../config.js";

export const STANDARD_RING_TIMEOUT_MS = 30000;

/**
 * Returns validated ring timeout for calls.
 * In production: strictly rejects shortened timeouts (< 30s) to prevent dev shortcut abuses.
 * In development: permits custom timeouts for rapid automated testing.
 * @param {number} [requestedTimeout]
 * @returns {number} timeout in ms
 */
export const getCallRingTimeout = (requestedTimeout) => {
    if (isProduction()) {
        if (requestedTimeout !== undefined && Number(requestedTimeout) < STANDARD_RING_TIMEOUT_MS) {
            throw new Error("Shortened call/ring timeouts are not permitted in production");
        }
        return STANDARD_RING_TIMEOUT_MS;
    }
    return requestedTimeout !== undefined ? Number(requestedTimeout) : STANDARD_RING_TIMEOUT_MS;
};
