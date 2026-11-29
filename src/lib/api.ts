export interface QuizDataPayload {
  userId: string;
  hostName: string;
  secret: string;
  title: string;
  description: string;
  questions: string[];
  hostScores: number[];
  deviceInfo: string;
  createdAt: string;
}

export interface QuizSubmissionPayload {
  quizId: string;
  participantName: string;
  participantScores: number[];
  deviceInfo: string;
  createdAt: string;
  browserId?: string;
}

/**
 * 提交试卷数据到 Vercel Serverless API
 */
export async function saveQuizToVercel(payload: QuizDataPayload): Promise<string> {
  const response = await fetch('/api/create-quiz', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to save quiz');
  }

  const data = await response.json();
  return data.userId;
}

/**
 * 提交答案到 Vercel Serverless API
 */
export async function submitQuizResponse(payload: QuizSubmissionPayload): Promise<string> {
  const response = await fetch('/api/submit', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorData = await response.json();
    const error = new Error(errorData.error || 'Failed to submit response');
    (error as any).debug = errorData.debug;
    throw error;
  }

  const data = await response.json();
  return data.responseId;
}

/**
 * 从 Vercel Serverless API 获取试卷内容
 */
export async function fetchQuiz(quizId: string, browserId?: string, participantName?: string) {
  let url = `/api/get-quiz?quizId=${encodeURIComponent(quizId)}`;
  if (browserId) {
    url += `&browserId=${encodeURIComponent(browserId)}`;
  }
  if (participantName) {
    url += `&participantName=${encodeURIComponent(participantName)}`;
  }
  const response = await fetch(url);

  if (!response.ok) {
    if (response.status === 404) {
      throw new Error('QUIZ_NOT_FOUND');
    }
    const error = await response.json();
    throw new Error(error.error || 'Failed to fetch quiz');
  }

  return await response.json();
}

export interface LumiSessionUser {
  sub: string;
  name: string;
  username: string | null;
  email: string | null;
}

export interface LumiSessionInfo {
  enabled: boolean;
  issuer: string;
  authenticated: boolean;
  user: LumiSessionUser | null;
}

export interface MyQuizItem {
  id: string;
  userId: string;
  hostName: string;
  title: string;
  description: string;
  questionCount: number;
  responseCount: number;
  createdAt: string;
}

export interface MyResponseItem {
  id: string;
  responseId: string;
  quizId: string;
  participantName: string;
  quizTitle: string;
  hostName: string;
  submittedAt: string;
}

export interface LocalSavedQuiz {
  quizId: string;
  secret: string;
  title: string;
  hostName: string;
  createdAt: string;
}

const LOCAL_QUIZ_KEY = 'iykyk_local_quizzes_v1';

export function loadLocalSavedQuizzes(): LocalSavedQuiz[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(LOCAL_QUIZ_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.quizId === 'string' && typeof item.secret === 'string')
      : [];
  } catch {
    return [];
  }
}

export function saveLocalQuizRecord(entry: LocalSavedQuiz): void {
  if (typeof localStorage === 'undefined' || !entry.quizId || !entry.secret) return;
  try {
    const prev = loadLocalSavedQuizzes().filter((item) => item.quizId !== entry.quizId);
    const next = [entry, ...prev].slice(0, 30);
    localStorage.setItem(LOCAL_QUIZ_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

export function removeLocalQuizRecords(quizIds: string[]): void {
  if (typeof localStorage === 'undefined' || quizIds.length === 0) return;
  try {
    const drop = new Set(quizIds);
    const next = loadLocalSavedQuizzes().filter((item) => !drop.has(item.quizId));
    localStorage.setItem(LOCAL_QUIZ_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

export async function fetchLumiSession(): Promise<LumiSessionInfo> {
  const response = await fetch('/api/auth/session', {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!response.ok) {
    throw new Error('Failed to fetch auth session');
  }
  return await response.json();
}

export async function logoutLumiSession(): Promise<void> {
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
  });
}

export async function fetchMyQuizzes(): Promise<{ quizzes: MyQuizItem[]; responses: MyResponseItem[] }> {
  const response = await fetch('/api/my-quizzes', {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || '获取我的题单失败');
  }
  return await response.json();
}

export async function claimQuizzes(
  items: Array<{ quizId: string; secret: string }>,
): Promise<{ claimed: Array<{ quizId: string; title: string }>; failed: Array<{ quizId: string; reason: string }> }> {
  const response = await fetch('/api/claim-quiz', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ items }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || '认领试卷失败');
  }
  return await response.json();
}

/**
 * 获取试卷的所有回答（需要密语或已关联的 xLumi ID 会话）
 */
export async function fetchResults(quizId: string, secret?: string) {
  const params = new URLSearchParams({ quizId });
  if (secret) params.set('secret', secret);
  const response = await fetch(`/api/results?${params.toString()}`, {
    credentials: 'same-origin',
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to fetch results');
  }

  return await response.json();
}
