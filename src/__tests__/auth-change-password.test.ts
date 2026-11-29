import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import type { Database } from '../db/compat-sqlite.js';
import { createTestDb, ensureTestProfile, seedTestData } from './helpers.js';
import { saveConfig } from '../utils/config.js';
import { startDashboardServer, stopDashboardServer } from '../dashboard/server.js';
import { setInitialProfile, closeAll } from '../dashboard/db-manager.js';
import { createUser, enableAuth, resetPasswordChangeThrottle, validateToken, verifyLogin } from '../dashboard/auth.js';

/** #218: POST /api/auth/password, a signed-in user changes their own password. */

describe('POST /api/auth/password', () => {
  let db: Database;
  let server: Awaited<ReturnType<typeof startDashboardServer>>['server'];
  let base: string;

  beforeEach(async () => {
    ensureTestProfile();
    saveConfig({});
    resetPasswordChangeThrottle();
    db = createTestDb();
    seedTestData(db);
    await createUser(db, 'owner', 'oldpassword1', 'admin');
    enableAuth(db);
    setInitialProfile('test', db);
    ({ server } = await startDashboardServer(db, 0));
    base = `http://localhost:${server.port}`;
  });

  afterEach(() => {
    stopDashboardServer(server);
    closeAll();
  });

  const post = (token: string | null, body: unknown) =>
    fetch(`${base}/api/auth/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });

  test('changes the password, keeps this session, ends the other sessions', async () => {
    const a = (await verifyLogin(db, 'owner', 'oldpassword1'))!.token;
    const b = (await verifyLogin(db, 'owner', 'oldpassword1'))!.token;
    const res = await post(a, { currentPassword: 'oldpassword1', newPassword: 'newpassword2' });
    expect(res.status).toBe(200);
    expect(validateToken(db, a)).not.toBeNull();
    expect(validateToken(db, b)).toBeNull();
    expect(await verifyLogin(db, 'owner', 'oldpassword1')).toBeNull();
    expect(await verifyLogin(db, 'owner', 'newpassword2')).not.toBeNull();
  });

  test('a wrong current password is refused and changes nothing', async () => {
    const a = (await verifyLogin(db, 'owner', 'oldpassword1'))!.token;
    const res = await post(a, { currentPassword: 'nope-nope', newPassword: 'newpassword2' });
    expect(res.status).toBe(403);
    expect(await verifyLogin(db, 'owner', 'oldpassword1')).not.toBeNull();
  });

  test('five wrong passwords end that session only; another session can still change the password', async () => {
    const a = (await verifyLogin(db, 'owner', 'oldpassword1'))!.token;
    const b = (await verifyLogin(db, 'owner', 'oldpassword1'))!.token;
    for (let i = 0; i < 5; i++) {
      expect((await post(a, { currentPassword: 'wrong-pass', newPassword: 'newpassword2' })).status).toBe(403);
    }
    expect(validateToken(db, a)).toBeNull();
    expect((await post(a, { currentPassword: 'oldpassword1', newPassword: 'newpassword2' })).status).toBe(401);
    expect((await post(b, { currentPassword: 'oldpassword1', newPassword: 'newpassword2' })).status).toBe(200);
  });

  test('parallel wrong guesses cannot exceed the limit', async () => {
    const a = (await verifyLogin(db, 'owner', 'oldpassword1'))!.token;
    const statuses = await Promise.all(
      Array.from({ length: 20 }, () => post(a, { currentPassword: 'wrong-pass', newPassword: 'newpassword2' }).then((r) => r.status))
    );
    expect(statuses.filter((s) => s === 403).length).toBeLessThanOrEqual(5);
    expect(validateToken(db, a)).toBeNull();
  });

  test('requires a login, and a valid body', async () => {
    expect((await post(null, { currentPassword: 'oldpassword1', newPassword: 'newpassword2' })).status).toBe(401);
    const a = (await verifyLogin(db, 'owner', 'oldpassword1'))!.token;
    expect((await post(a, { currentPassword: 'oldpassword1', newPassword: 'short' })).status).toBe(400);
    expect((await post(a, { currentPassword: 'oldpassword1', newPassword: 'oldpassword1' })).status).toBe(400);
    expect((await post(a, { currentPassword: 'oldpassword1' })).status).toBe(400);
    expect((await post(a, { currentPassword: 1, newPassword: ['x'] })).status).toBe(400);
    expect(await verifyLogin(db, 'owner', 'oldpassword1')).not.toBeNull();
  });
});
