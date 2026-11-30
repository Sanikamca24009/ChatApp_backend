import mongoose from 'mongoose';
import dns from 'dns';
import 'dotenv/config';

try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch (_) {}

const PORT = process.env.PORT || 5001;
const BASE_URL = `http://localhost:${PORT}/api/auth`;

async function postJson(url, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['token'] = token;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function putJson(url, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['token'] = token;
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function run() {
  console.log('--- TESTING CHANGE PASSWORD & AUTH LIFECYCLE ---');

  const uri = process.env.MONGODB_URI;
  const dbName = process.env.DB_NAME || 'strawchat_dev';
  await mongoose.connect(uri, { dbName });
  const connectedDb = mongoose.connection.name || '';
  if (!connectedDb.toLowerCase().includes('dev') && !connectedDb.toLowerCase().includes('test')) {
    console.error(`Refusing to run on non-dev/test database: ${connectedDb}`);
    process.exit(1);
  }

  const testEmail = `temp_voyager_${Date.now()}@grandline.sea`;
  const initialPassword = 'InitialP@ssword123';
  const newStrongPassword = 'NewSecretCipher#2026';

  try {
    // 1. Signup
    const signupRes = await postJson(`${BASE_URL}/signup`, {
      fullName: 'Temp Voyager',
      email: testEmail,
      password: initialPassword,
      bio: 'Testing change password lifecycle',
    });
    console.log('1. Signup response status:', signupRes.status);
    if (!signupRes.data.success || !signupRes.data.token) {
      throw new Error(`Signup failed: ${JSON.stringify(signupRes.data)}`);
    }
    if (signupRes.data.userData?.password) {
      throw new Error('SECURITY VIOLATION: Password hash was returned in signup response!');
    }
    console.log('   ✓ Signup successful, password hash properly redacted');

    const token = signupRes.data.token;

    // 2. Change password with wrong current password
    const wrongCurrentRes = await putJson(`${BASE_URL}/change-password`, {
      currentPassword: 'WrongPassword!123',
      newPassword: newStrongPassword,
    }, token);
    console.log('2. Wrong current password status:', wrongCurrentRes.status, `("${wrongCurrentRes.data.message}")`);
    if (wrongCurrentRes.status !== 400 || !wrongCurrentRes.data.message.includes('Current password is incorrect')) {
      throw new Error('Expected 400 for incorrect current password');
    }
    console.log('   ✓ Correctly rejected incorrect current password');

    // 3. Change password with identical new password
    const samePasswordRes = await putJson(`${BASE_URL}/change-password`, {
      currentPassword: initialPassword,
      newPassword: initialPassword,
    }, token);
    console.log('3. Same password status:', samePasswordRes.status, `("${samePasswordRes.data.message}")`);
    if (samePasswordRes.status !== 400 || !samePasswordRes.data.message.includes('different')) {
      throw new Error('Expected 400 for identical new password');
    }
    console.log('   ✓ Correctly rejected identical new password');

    // 4. Change password with weak new password
    const weakNewRes = await putJson(`${BASE_URL}/change-password`, {
      currentPassword: initialPassword,
      newPassword: 'weak',
    }, token);
    console.log('4. Weak new password status:', weakNewRes.status, `("${weakNewRes.data.message}")`);
    if (weakNewRes.status !== 400) {
      throw new Error('Expected 400 for weak new password');
    }
    console.log('   ✓ Correctly rejected weak new password');

    // 5. Change password successfully
    const successChangeRes = await putJson(`${BASE_URL}/change-password`, {
      currentPassword: initialPassword,
      newPassword: newStrongPassword,
    }, token);
    console.log('5. Successful password change status:', successChangeRes.status, `("${successChangeRes.data.message}")`);
    if (successChangeRes.status !== 200 || !successChangeRes.data.success) {
      throw new Error(`Failed to change password: ${JSON.stringify(successChangeRes.data)}`);
    }
    console.log('   ✓ Password updated successfully');

    // 6. Old password login attempt
    const oldLoginRes = await postJson(`${BASE_URL}/login`, {
      email: testEmail,
      password: initialPassword,
    });
    console.log('6. Old password login attempt status:', oldLoginRes.status, `("${oldLoginRes.data.message}")`);
    if (oldLoginRes.status !== 401) {
      throw new Error('Expected 401 login with old password');
    }
    console.log('   ✓ Old password successfully invalidated');

    // 7. New password login attempt
    const newLoginRes = await postJson(`${BASE_URL}/login`, {
      email: testEmail,
      password: newStrongPassword,
    });
    console.log('7. New password login attempt status:', newLoginRes.status);
    if (newLoginRes.status !== 200 || !newLoginRes.data.success) {
      throw new Error(`Login with new password failed: ${JSON.stringify(newLoginRes.data)}`);
    }
    if (newLoginRes.data.userData?.password) {
      throw new Error('SECURITY VIOLATION: Password hash was returned in login response!');
    }
    console.log('   ✓ Login with new password succeeded, password hash redacted');

    console.log('\nALL CHANGE-PASSWORD & SECURITY CHECKS PASSED PERFECTLY!');
  } catch (err) {
    console.error('Error during test:', err);
    process.exit(1);
  } finally {
    const User = mongoose.connection.collection('users');
    await User.deleteMany({ email: testEmail });
    const leftovers = await User.countDocuments({ email: testEmail });
    console.log(`Database Used: "${connectedDb}"`);
    console.log(`Leftover Count: ${leftovers}`);
    await mongoose.disconnect();
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
