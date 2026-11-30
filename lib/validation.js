import validator from "validator";

// List of very common, easily guessed passwords that must be blocked
export const COMMON_BLOCKED_PASSWORDS = new Set([
  "password",
  "password123",
  "password123!",
  "12345678",
  "123456789",
  "12345678a",
  "qwerty123",
  "qwerty1234",
  "admin123",
  "admin1234",
  "strawhat123",
  "strawhat123!",
  "onepiece123",
  "onepiece123!",
  "monkeydluffy",
  "luffy123",
  "luffy1234",
  "secret123",
  "welcome123",
  "changeme123",
  "letmein123",
  "iloveyou123"
]);

/**
 * Validates and normalizes email address.
 * @param {any} email
 * @returns {{ valid: boolean, message?: string, email?: string }}
 */
export const validateEmail = (email) => {
  if (typeof email !== "string") {
    return { valid: false, message: "Email must be a valid text string" };
  }

  const trimmed = email.trim().toLowerCase();

  if (!trimmed) {
    return { valid: false, message: "Email is required" };
  }

  if (trimmed.length > 254) {
    return { valid: false, message: "Email cannot exceed 254 characters" };
  }

  if (!validator.isEmail(trimmed)) {
    return { valid: false, message: "Please enter a valid email address" };
  }

  return { valid: true, email: trimmed };
};

/**
 * Validates password complexity for signup and password-change.
 * Rules:
 *  - 8..64 characters
 *  - at least one uppercase letter [A-Z]
 *  - at least one lowercase letter [a-z]
 *  - at least one number [0-9]
 *  - at least one special character [^A-Za-z0-9\s]
 *  - no whitespace
 *  - not in common blocked password list
 * @param {any} password
 * @returns {{ valid: boolean, message?: string }}
 */
export const validatePasswordStrength = (password) => {
  if (typeof password !== "string") {
    return { valid: false, message: "Password must be a text string" };
  }

  if (password.length < 8) {
    return { valid: false, message: "Password must be at least 8 characters long" };
  }

  if (password.length > 64) {
    return { valid: false, message: "Password cannot exceed 64 characters" };
  }

  if (/\s/.test(password)) {
    return { valid: false, message: "Password cannot contain spaces" };
  }

  if (!/[A-Z]/.test(password)) {
    return { valid: false, message: "Password must contain at least one uppercase letter" };
  }

  if (!/[a-z]/.test(password)) {
    return { valid: false, message: "Password must contain at least one lowercase letter" };
  }

  if (!/[0-9]/.test(password)) {
    return { valid: false, message: "Password must contain at least one number" };
  }

  if (!/[^A-Za-z0-9\s]/.test(password)) {
    return { valid: false, message: "Password must contain at least one special character" };
  }

  const lower = password.toLowerCase();
  if (COMMON_BLOCKED_PASSWORDS.has(lower)) {
    return {
      valid: false,
      message: "This password is too common and easily guessed. Please choose a stronger password"
    };
  }

  return { valid: true };
};
