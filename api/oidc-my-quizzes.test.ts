import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { generateKeyPair, SignJWT } from 'jose';
import { closeDb } from './_lib/db.js';
import { OIDC_SESSION_COOKIE, sealPayload } from './_lib/oidc.js';

process.env.IYKYK_DISABLE_AUTOSTART = '1';
process.env.DB_PATH = ':memory:';
process.env.XLUMI_ID_CLIENT_SECRET = '{{SECRET_j5uob4y4}}';
process.env.IYKYK_SESSION_SECRET = '{{SECRET_j5uob4y4}}';
process.env.XLUMI_ID_ISSUER = 'https://id.xlumi.cn';
process.env.XLUMI_ID_CLIENT_ID = 'iykyk';

const { createIykykApp } = await import('../server.js');

test('IYKYK 保留匿名出题/作答并支持 xLumi ID 关联、我的题单、认领与 Back-Channel Logout', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const secretKey = process.env.IYKYK_SESSION_SECRET!;
  const issuer = process.env.XLUMI_ID_ISSUER!;
  const clientId = process.env.XLUMI_ID_CLIENT_ID!;

  const app = createIykykApp({
    oidc: {
      enabled: true,
      issuer,
      clientId,
      clientSecret: secretKey,
      sessionSecret: secretKey,
      verifyJwt: async (token) => {
        const { jwtVerify } = await import('jose');
        return jwtVerify(token, publicKey, { issuer, audience: clientId });
      },
    },
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    closeDb();
  });
  await once(server, 'listening');
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  const makeCookie = (sub: string, name: string, sv = 1) =>
    `${OIDC_SESSION_COOKIE}=${encodeURIComponent(
      sealPayload(
        { sub, name, username: name.toLowerCase(), email: `${name.toLowerCase()}@example.com`, sessionVersion: sv, issuedAt: Date.now() },
        secretKey,
      ),
    )}`;

  const cookieAlice = makeCookie('sub_alice', 'Alice');
  const cookieBob = makeCookie('sub_bob', 'Bob');

  // 1. 匿名创建试卷 + 匿名作答仍然可用
  const anonCreate = await fetch(`${base}/api/create-quiz`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hostName: 'AnonHost',
      title: '匿名试卷',
      questions: ['Q1'],
      hostScores: [5],
      secret: 'Secret1234',
    }),
  });
  assert.equal(anonCreate.status, 200);
  const anonQuiz = (await anonCreate.json()) as { userId: string };

  const anonSubmit = await fetch(`${base}/api/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      quizId: anonQuiz.userId,
      participantName: 'Friend1',
      participantScores: [4],
    }),
  });
  assert.equal(anonSubmit.status, 200);

  // 未登录不可查看我的题单
  const unauthMy = await fetch(`${base}/api/my-quizzes`);
  assert.equal(unauthMy.status, 401);

  // 2. 登录态创建试卷自动绑定 owner_sub，且支持免密语查看答卷
  const aliceCreate = await fetch(`${base}/api/create-quiz`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: cookieAlice },
    body: JSON.stringify({
      hostName: 'Alice',
      title: 'Alice的试卷',
      questions: ['Q1'],
      hostScores: [6],
      secret: 'AliceSec99',
    }),
  });
  assert.equal(aliceCreate.status, 200);
  const aliceQuiz = (await aliceCreate.json()) as { userId: string; ownedByAccount: boolean };
  assert.equal(aliceQuiz.ownedByAccount, true);

  // Bob 登录后作答 Alice 的试卷
  const bobSubmit = await fetch(`${base}/api/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: cookieBob },
    body: JSON.stringify({
      quizId: aliceQuiz.userId,
      participantName: 'Bob',
      participantScores: [6],
    }),
  });
  assert.equal(bobSubmit.status, 200);

  // Alice 无需传入 secret 即可查看自己题单内的答卷；Bob 无 secret 被拒
  const aliceResults = await fetch(`${base}/api/results?quizId=${aliceQuiz.userId}`, {
    headers: { Cookie: cookieAlice },
  });
  assert.equal(aliceResults.status, 200);
  const aliceResultsList = (await aliceResults.json()) as Array<{ participantName: string }>;
  assert.equal(aliceResultsList.length, 1);
  assert.equal(aliceResultsList[0].participantName, 'Bob');

  const bobResultsNoSecret = await fetch(`${base}/api/results?quizId=${aliceQuiz.userId}`, {
    headers: { Cookie: cookieBob },
  });
  assert.equal(bobResultsNoSecret.status, 401);

  // 3. 认领匿名试卷（错误密语被拒、正确密语认领成功、不可抢占他人已认领试卷）
  const claimBad = await fetch(`${base}/api/claim-quiz`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: cookieAlice },
    body: JSON.stringify({ quizId: anonQuiz.userId, secret: 'WrongSecret' }),
  });
  const claimBadJson = (await claimBad.json()) as { claimed: unknown[]; failed: Array<{ reason: string }> };
  assert.equal(claimBadJson.claimed.length, 0);
  assert.equal(claimBadJson.failed[0].reason, '密语不正确');

  const claimGood = await fetch(`${base}/api/claim-quiz`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: cookieAlice },
    body: JSON.stringify({ quizId: `https://iykyk.xlumi.cn/customquiz/${anonQuiz.userId}`, secret: 'Secret1234' }),
  });
  const claimGoodJson = (await claimGood.json()) as { claimed: Array<{ quizId: string }> };
  assert.equal(claimGoodJson.claimed.length, 1);

  const bobHijack = await fetch(`${base}/api/claim-quiz`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: cookieBob },
    body: JSON.stringify({ quizId: anonQuiz.userId, secret: 'Secret1234' }),
  });
  const bobHijackJson = (await bobHijack.json()) as { claimed: unknown[]; failed: Array<{ reason: string }> };
  assert.equal(bobHijackJson.claimed.length, 0);
  assert.equal(bobHijackJson.failed[0].reason, '该试卷已关联其他账号');

  // 查询我的题单
  const aliceMy = await fetch(`${base}/api/my-quizzes`, { headers: { Cookie: cookieAlice } });
  assert.equal(aliceMy.status, 200);
  const aliceMyJson = (await aliceMy.json()) as { quizzes: Array<{ id: string }>; responses: unknown[] };
  assert.equal(aliceMyJson.quizzes.length, 2);

  const bobMy = await fetch(`${base}/api/my-quizzes`, { headers: { Cookie: cookieBob } });
  assert.equal(bobMy.status, 200);
  const bobMyJson = (await bobMy.json()) as { quizzes: unknown[]; responses: Array<{ quizId: string }> };
  assert.equal(bobMyJson.responses.length, 1);
  assert.equal(bobMyJson.responses[0].quizId, aliceQuiz.userId);

  // 4. Back-Channel Logout 即刻吊销
  const logoutJwt = await new SignJWT({
    events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
    session_version: 2,
  })
    .setProtectedHeader({ alg: 'RS256', typ: 'logout+jwt' })
    .setIssuer(issuer)
    .setSubject('sub_alice')
    .setAudience(clientId)
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(privateKey);

  const bcRes = await fetch(`${base}/api/auth/backchannel-logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ logout_token: logoutJwt }).toString(),
  });
  assert.equal(bcRes.status, 200);

  const aliceSessionAfter = await fetch(`${base}/api/auth/session`, { headers: { Cookie: cookieAlice } });
  assert.equal((await aliceSessionAfter.json()).authenticated, false);
  const aliceMyAfter = await fetch(`${base}/api/my-quizzes`, { headers: { Cookie: cookieAlice } });
  assert.equal(aliceMyAfter.status, 401);
});
