/**
 * Recursively checks if an object or value contains MongoDB operator injection keys ($ or .)
 * @param {any} value
 * @returns {boolean} true if forbidden key found
 */
export const containsMongoOperators = (value) => {
    if (!value || typeof value !== "object") {
        return false;
    }

    if (Array.isArray(value)) {
        for (const item of value) {
            if (containsMongoOperators(item)) {
                return true;
            }
        }
        return false;
    }

    for (const key of Object.keys(value)) {
        if (key.startsWith("$") || key.includes(".")) {
            return true;
        }
        if (containsMongoOperators(value[key])) {
            return true;
        }
    }

    return false;
};

/**
 * Express middleware that rejects requests containing MongoDB operator injection keys ($ or .)
 * in req.body, req.query, or req.params with HTTP 400.
 * Fully compatible with Express 5 (does not attempt to mutate read-only req.query).
 */
export const mongoSanitizeMiddleware = (req, res, next) => {
    try {
        if (req.body && containsMongoOperators(req.body)) {
            return res.status(400).json({
                success: false,
                message: "Invalid input: Prohibited query operator in request body"
            });
        }
        if (req.query && containsMongoOperators(req.query)) {
            return res.status(400).json({
                success: false,
                message: "Invalid input: Prohibited query operator in query parameters"
            });
        }
        if (req.params && containsMongoOperators(req.params)) {
            return res.status(400).json({
                success: false,
                message: "Invalid input: Prohibited query operator in path parameters"
            });
        }
        next();
    } catch (err) {
        next(err);
    }
};

export default mongoSanitizeMiddleware;
