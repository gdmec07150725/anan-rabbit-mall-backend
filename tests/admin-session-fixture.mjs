import assert from 'node:assert/strict';

export const adminCredentials = {username: 'admin', password: '123456'};

export async function openAdminSession(base) {
  const response = await fetch(base + '/api/admin/auth/login', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(adminCredentials),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';', 1)[0];
}
