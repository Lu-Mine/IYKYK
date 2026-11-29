import { findQuizById, getDb } from './_lib/db.js';
import { resolveSessionFromRequest } from './_lib/oidc.js';

function normalizeQuizId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const pathMatch = trimmed.match(/\/customquiz\/([^/?#]+)/);
  if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]);
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const u = new URL(trimmed);
      const fromParam = u.searchParams.get('id');
      if (fromParam) return fromParam.trim();
    }
  } catch {
    // Fallback to raw ID
  }
  return trimmed;
}

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'no-store');

  const db = getDb();
  const session = resolveSessionFromRequest(req, db);
  if (!session) {
    return res.status(401).json({ error: '请先登录 xLumi ID' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const rawItems = Array.isArray(body.items)
    ? body.items
    : body.quizId
      ? [{ quizId: body.quizId, secret: body.secret }]
      : [];

  if (rawItems.length === 0 || rawItems.length > 50) {
    return res.status(400).json({ error: '请提供要认领的试卷信息' });
  }

  const claimed: Array<{ quizId: string; title: string }> = [];
  const failed: Array<{ quizId: string; reason: string }> = [];

  for (const item of rawItems) {
    const rawId = typeof item?.quizId === 'string' ? item.quizId : '';
    const secret = typeof item?.secret === 'string' ? item.secret : '';
    const quizId = normalizeQuizId(rawId);
    if (!quizId || !secret) {
      failed.push({ quizId: rawId || '(空)', reason: '缺少试卷 ID 或密语' });
      continue;
    }
    if (quizId === 'default_quiz') {
      failed.push({ quizId, reason: '默认示例试卷不可认领' });
      continue;
    }
    const row = findQuizById(db, quizId);
    if (!row) {
      failed.push({ quizId, reason: '未找到该试卷' });
      continue;
    }
    if (row.secret !== secret) {
      failed.push({ quizId: row.id, reason: '密语不正确' });
      continue;
    }
    if (row.owner_sub && row.owner_sub !== session.sub) {
      failed.push({ quizId: row.id, reason: '该试卷已关联其他账号' });
      continue;
    }

    db.prepare('UPDATE quizzes SET owner_sub = ? WHERE id = ?').run(session.sub, row.id);
    claimed.push({ quizId: row.id, title: row.title });
  }

  return res.status(200).json({ claimed, failed });
}
