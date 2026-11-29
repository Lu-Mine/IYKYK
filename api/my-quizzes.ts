import { getDb, safeJsonParse, DEFAULT_QUIZ_SETTINGS, type QuizSettings } from './_lib/db.js';
import { resolveSessionFromRequest } from './_lib/oidc.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'no-store');

  const db = getDb();
  const session = resolveSessionFromRequest(req, db);
  if (!session) {
    return res.status(401).json({ error: '请先登录 xLumi ID' });
  }

  const ownedRows = db
    .prepare(`
      SELECT q.id, q.user_id, q.host_name, q.title, q.description, q.questions, q.settings, q.created_at,
        (SELECT COUNT(*) FROM responses r WHERE r.quiz_id = q.id OR r.quiz_id = q.user_id) AS response_count
      FROM quizzes q
      WHERE q.owner_sub = ?
      ORDER BY q.created_at DESC
    `)
    .all(session.sub) as Array<{
      id: string;
      user_id: string;
      host_name: string | null;
      title: string;
      description: string | null;
      questions: string;
      settings: string;
      created_at: string;
      response_count: number;
    }>;

  const quizzes = ownedRows.map((row) => ({
    id: row.id,
    userId: row.user_id || row.id,
    hostName: row.host_name || '匿名出题人',
    title: row.title,
    description: row.description || '',
    questionCount: safeJsonParse<string[]>(row.questions, []).length,
    responseCount: Number(row.response_count || 0),
    settings: safeJsonParse<QuizSettings>(row.settings, DEFAULT_QUIZ_SETTINGS),
    createdAt: row.created_at,
  }));

  const answerRows = db
    .prepare(`
      SELECT r.id, r.response_id, r.quiz_id, r.participant_name, r.submitted_at, r.created_at,
        q.title AS quiz_title, q.host_name AS quiz_host_name
      FROM responses r
      LEFT JOIN quizzes q ON (q.id = r.quiz_id OR q.user_id = r.quiz_id)
      WHERE r.respondent_sub = ?
      ORDER BY r.submitted_at DESC, r.created_at DESC
      LIMIT 50
    `)
    .all(session.sub) as Array<{
      id: string;
      response_id: string;
      quiz_id: string;
      participant_name: string;
      submitted_at: string;
      created_at: string;
      quiz_title: string | null;
      quiz_host_name: string | null;
    }>;

  const responses = answerRows.map((row) => ({
    id: row.id,
    responseId: row.response_id || row.id,
    quizId: row.quiz_id,
    participantName: row.participant_name,
    quizTitle: row.quiz_title || (row.quiz_id === 'default_quiz' ? '你和我，见识同一个我吗？' : '定制试卷'),
    hostName: row.quiz_host_name || (row.quiz_id === 'default_quiz' ? 'Lumine' : '匿名出题人'),
    submittedAt: row.submitted_at || row.created_at,
  }));

  return res.status(200).json({ quizzes, responses });
}
