import mongoose from 'mongoose';
import dns from 'dns';
import 'dotenv/config';
import { validateEmail, validatePasswordStrength } from '../lib/validation.js';

try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch (_) {}

const PORT = process.env.PORT || 5001;
const BASE_URL = `http://localhost:${PORT}/api/auth`;

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runTests() {
  console.log('==================================================');
  console.log('RUNNING VALIDATION & SECURITY TEST SUITE');
  console.log('==================================================\n');

  const uri = process.env.MONGODB_URI;
  const dbName = process.env.DB_NAME || 'strawchat_dev';
  await mongoose.connect(uri, { dbName });
  const connectedDb = mongoose.connection.name || '';
  if (!connectedDb.toLowerCase().includes('dev') && !connectedDb.toLowerCase().includes('test')) {
    console.error(`Refusing to run on non-dev/test database: ${connectedDb}`);
    process.exit(1);
  }

  // Clear test IP rate limit record from MongoDB so test suite starts with clean window
  const RateLimitCol = mongoose.connection.collection('ratelimits');
  await RateLimitCol.deleteMany({ _id: { $regex: /::1|127\.0\.0\.1|auth_/ } });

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

  // ──────────────────────────────────────────
  // TEST 1: Invalid Emails
  // ──────────────────────────────────────────
  console.log('--- TEST 1: Invalid Email Formats ---');
  const invalidEmails = [
    'plainaddress',
    '#@%^%#$@#$@#.com',
    '@example.com',
    'Joe Smith <email@example.com>',
    'email.example.com',
    'email@example@example.com',
    'email@example',
    'email@111.222.333.44444',
    'a'.repeat(250) + '@example.com', // > 254 chars
    '',
    null,
  ];

  for (const email of invalidEmails) {
    const res = validateEmail(email);
    assert(!res.valid, `Correctly rejected invalid email: "${typeof email === 'string' && email.length > 30 ? email.slice(0, 30) + '...' : email}"`);
  }

  const validEmails = [
    'luffy@strawhat.sea',
    'zoro.swordsman@wano.country',
    'sanji+allblue@baratie.ocean',
  ];
  for (const email of validEmails) {
    const res = validateEmail(email);
    assert(res.valid && res.email === email.toLowerCase(), `Correctly accepted and normalized valid email: "${email}"`);
  }

  // ──────────────────────────────────────────
  // TEST 2: Password Complexity Rules (Signup & Change Password)
  // ──────────────────────────────────────────
  console.log('\n--- TEST 2: Password Complexity & Common Password Blocking ---');
  const weakPasswords = [
    { pwd: 'short', reason: '< 8 chars' },
    { pwd: 'alllowercase123!', reason: 'missing uppercase' },
    { pwd: 'ALLUPPERCASE123!', reason: 'missing lowercase' },
    { pwd: 'NoNumbersHere!', reason: 'missing number' },
    { pwd: 'NoSpecialChars123', reason: 'missing special char' },
    { pwd: 'With Spaces 123!', reason: 'contains spaces' },
    { pwd: 'password123', reason: 'blocked common password' },
    { pwd: '12345678', reason: 'blocked common password' },
    { pwd: 'qwerty123', reason: 'blocked common password' },
    { pwd: 'strawhat123!', reason: 'blocked common password' },
  ];

  for (const { pwd, reason } of weakPasswords) {
    const res = validatePasswordStrength(pwd);
    assert(!res.valid, `Blocked weak password (${reason}): "${pwd}" -> ${res.message}`);
  }

  const strongPasswords = [
    'GrandLine#2026',
    'SunnyGo!99',
    'P!rateKing2026',
  ];
  for (const pwd of strongPasswords) {
    const res = validatePasswordStrength(pwd);
    assert(res.valid, `Accepted strong password: "${pwd}"`);
  }

  // ──────────────────────────────────────────
  // TEST 3: HTTP Endpoint - Duplicate Email (Case-Insensitive)
  // ──────────────────────────────────────────
  console.log('\n--- TEST 3: Duplicate Email Rejection (Case-Insensitive) ---');
  {
    const usersCol = mongoose.connection.collection('users');
    let existingUser = await usersCol.findOne({ email: 'shubham@gmail.com' });
    if (!existingUser) {
      await postJson(`${BASE_URL}/signup`, {
        fullName: 'Shubham Original',
        email: 'shubham@gmail.com',
        password: 'GrandLine#2026',
        bio: 'Original sailor'
      });
    }

    // Attempt signup with uppercase version of existing user 'shubham@gmail.com'
    const res = await postJson(`${BASE_URL}/signup`, {
      fullName: 'Shubham Twin',
      email: 'SHUBHAM@GMAIL.COM',
      password: 'GrandLine#2026',
      bio: 'Duplicate test',
    });
    assert(
      res.status === 409 && res.data.message === 'This email is already registered',
      `Duplicate email correctly returned 409: "${res.data.message}"`
    );
  }

  // ──────────────────────────────────────────
  // TEST 4: HTTP Endpoint - Weak Password on Signup Rejected by Server
  // ──────────────────────────────────────────
  console.log('\n--- TEST 4: Server Rejection of Weak Password on Signup ---');
  {
    const res = await postJson(`${BASE_URL}/signup`, {
      fullName: 'New Trainee',
      email: 'newpirate_temp@grandline.sea',
      password: 'weak',
      bio: 'New recruit',
    });
    assert(
      res.status === 400 && res.data.message.includes('8 characters'),
      `Weak password on signup returned 400: "${res.data.message}"`
    );
  }

  // ──────────────────────────────────────────
  // TEST 5: HTTP Endpoint - Existing Old User Login
  // ──────────────────────────────────────────
  console.log('\n--- TEST 5: Existing User Login & Enumeration Protection ---');
  {
    // Nonexistent user
    const res1 = await postJson(`${BASE_URL}/login`, {
      email: 'nonexistent_sailor@gmail.com',
      password: 'anyPassword123',
    });
    assert(
      res1.status === 401 && res1.data.message === 'Invalid email or password',
      `Nonexistent user login returned generic 401: "${res1.data.message}"`
    );

    // Wrong password for existing user
    const res2 = await postJson(`${BASE_URL}/login`, {
      email: 'shubham@gmail.com',
      password: 'wrongpassword',
    });
    assert(
      res2.status === 401 && res2.data.message === 'Invalid email or password',
      `Wrong password returned identical generic 401 (preventing enumeration): "${res2.data.message}"`
    );
  }

  // ──────────────────────────────────────────
  // TEST 6: Rate Limiting (11 rapid login attempts)
  // ──────────────────────────────────────────
  console.log('\n--- TEST 6: Rate Limiting (11 Rapid Attempts) ---');
  let rateLimited = false;
  let rateLimitMsg = '';
  const testEmail = `ratelimit_test_${Date.now()}@test.sea`;

  for (let i = 1; i <= 12; i++) {
    const res = await postJson(`${BASE_URL}/login`, {
      email: testEmail,
      password: 'any_attempt_password',
    });
    if (res.status === 429) {
      rateLimited = true;
      rateLimitMsg = res.data.message;
      console.log(`  -> Triggered 429 Rate Limit on attempt #${i}: "${rateLimitMsg}"`);
      break;
    }
  }

  assert(
    rateLimited && rateLimitMsg.includes('Too many attempts'),
    `Rate limiter triggered 429 with clear message: "${rateLimitMsg}"`
  );

  const RateLimit = mongoose.connection.collection('ratelimits');
  await RateLimit.deleteMany({ _id: new RegExp(testEmail) });
  const leftovers = await RateLimit.countDocuments({ _id: new RegExp(testEmail) });

  console.log(`\nDatabase Used: "${connectedDb}"`);
  console.log(`Leftover Count: ${leftovers}`);
  await mongoose.disconnect();

  console.log('\n==================================================');
  console.log(`TEST SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('==================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('Test suite error:', err);
  process.exit(1);
});
