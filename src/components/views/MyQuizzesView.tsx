import React, { useCallback, useEffect, useState } from "react";
import { motion } from "motion/react";
import { ArrowLeft, Check, ExternalLink, FileText, KeyRound, LogOut, MessageSquare, Plus, Users } from "lucide-react";
import { ScrollArea } from "../ui/ScrollArea";
import {
  claimQuizzes,
  fetchMyQuizzes,
  loadLocalSavedQuizzes,
  removeLocalQuizRecords,
  type LocalSavedQuiz,
  type LumiSessionUser,
  type MyQuizItem,
  type MyResponseItem,
} from "../../lib/api";

interface Props {
  user: LumiSessionUser;
  issuer: string;
  onBack: () => void;
  onLogout: () => void;
  onOpenQuizResults: (quizId: string) => Promise<void>;
  onCreateNew: () => void;
}

export default function MyQuizzesView({
  user,
  issuer,
  onBack,
  onLogout,
  onOpenQuizResults,
  onCreateNew,
}: Props) {
  const [quizzes, setQuizzes] = useState<MyQuizItem[]>([]);
  const [responses, setResponses] = useState<MyResponseItem[]>([]);
  const [localQuizzes, setLocalQuizzes] = useState<LocalSavedQuiz[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [claimQuizId, setClaimQuizId] = useState("");
  const [claimSecret, setClaimSecret] = useState("");
  const [claimMsg, setClaimMsg] = useState<string | null>(null);
  const [claiming, setClaiming] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchMyQuizzes();
      const ownedIds = new Set(data.quizzes.map((q) => q.id));
      const local = loadLocalSavedQuizzes().filter((item) => !ownedIds.has(item.quizId));
      setQuizzes(data.quizzes);
      setResponses(data.responses);
      setLocalQuizzes(local);
    } catch (err: any) {
      setError(err?.message || "加载题单失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleClaimBatch = async (items: Array<{ quizId: string; secret: string }>) => {
    if (items.length === 0 || claiming) return;
    setClaiming(true);
    setClaimMsg(null);
    try {
      const res = await claimQuizzes(items);
      if (res.claimed.length > 0) {
        removeLocalQuizRecords(res.claimed.map((c) => c.quizId));
        setClaimMsg(`已认领 ${res.claimed.length} 套试卷`);
        setClaimQuizId("");
        setClaimSecret("");
        await loadData();
      } else if (res.failed.length > 0) {
        setClaimMsg(res.failed[0].reason || "认领失败");
      }
    } catch (err: any) {
      setClaimMsg(err?.message || "认领失败");
    } finally {
      setClaiming(false);
    }
  };

  return (
    <motion.div
      layout
      key="my_quizzes"
      initial={{ opacity: 0, y: 30 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 30 }}
      transition={{ duration: 0.35, ease: "easeOut" }}
      className="flex flex-col flex-1 w-full min-h-0 overflow-hidden"
    >
      <div className="px-6 pt-5 pb-4 border-b border-white/40 bg-white/40 backdrop-blur-md flex items-center justify-between gap-3 shrink-0">
        <button
          onClick={onBack}
          className="text-sm font-medium text-gray-500 hover:text-klein-blue flex items-center gap-1 transition-colors"
        >
          <ArrowLeft size={16} /> 返回
        </button>
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-klein-blue truncate max-w-[140px]">
            {user.name || user.username || "xLumi ID"}
          </span>
          <a
            href={`${issuer.replace(/\/+$/, "")}/settings`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-gray-500 hover:text-klein-blue flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-klein-blue/5 transition-colors"
          >
            <ExternalLink size={12} /> 账号
          </a>
          <button
            onClick={onLogout}
            className="text-xs text-gray-500 hover:text-red-600 flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-red-50 transition-colors"
          >
            <LogOut size={12} /> 退出
          </button>
        </div>
      </div>

      <ScrollArea className="flex-1 custom-scrollbar" contentClassName="p-6 space-y-6">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold font-display text-klein-blue">我的题单</h2>
            <p className="text-xs text-gray-500 mt-0.5">与当前 xLumi ID 关联的出题与答卷记录</p>
          </div>
          <button
            onClick={onCreateNew}
            className="text-xs font-semibold text-white bg-klein-blue hover:bg-klein-blue-light px-3 py-2 rounded-xl flex items-center gap-1.5 shadow-sm transition-colors"
          >
            <Plus size={14} /> 新建试卷
          </button>
        </div>

        {localQuizzes.length > 0 && (
          <div className="rounded-2xl border border-klein-blue/25 bg-klein-blue/5 p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-klein-blue">
                检测到本机匿名出题 {localQuizzes.length} 套
              </p>
              <button
                disabled={claiming}
                onClick={() =>
                  void handleClaimBatch(
                    localQuizzes.map((q) => ({ quizId: q.quizId, secret: q.secret })),
                  )
                }
                className="text-xs font-semibold text-white bg-klein-blue hover:bg-klein-blue-light px-3 py-1.5 rounded-lg flex items-center gap-1 disabled:opacity-60"
              >
                <Check size={13} /> 一键认领
              </button>
            </div>
            <div className="space-y-1">
              {localQuizzes.slice(0, 3).map((item) => (
                <p key={item.quizId} className="text-xs text-gray-600 truncate">
                  {item.title}（{item.hostName}）
                </p>
              ))}
            </div>
          </div>
        )}

        {loading ? (
          <p className="text-sm text-gray-500 text-center py-8">正在读取题单...</p>
        ) : error ? (
          <p className="text-sm text-red-600 text-center py-6">{error}</p>
        ) : (
          <>
            <section className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-gray-400 flex items-center gap-1.5">
                <FileText size={13} /> 我出的试卷 ({quizzes.length})
              </h3>
              {quizzes.length === 0 ? (
                <div className="rounded-2xl border border-white/60 bg-white/50 p-5 text-center text-xs text-gray-500">
                  暂无已关联试卷。登录状态下出题会自动归档到这里，或通过下方凭密语认领旧试卷。
                </div>
              ) : (
                <div className="space-y-2.5">
                  {quizzes.map((quiz) => (
                    <div
                      key={quiz.id}
                      className="rounded-2xl border border-white/60 bg-white/75 p-4 shadow-sm flex flex-col gap-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h4 className="font-bold text-gray-800 truncate">{quiz.title}</h4>
                          <p className="text-xs text-gray-500 mt-0.5">
                            {quiz.hostName} · {quiz.questionCount} 题 · {quiz.responseCount} 份答卷
                          </p>
                        </div>
                        <span className="text-[11px] font-mono text-gray-400 shrink-0">
                          {new Date(quiz.createdAt).toLocaleDateString()}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 pt-1">
                        <button
                          onClick={() => void onOpenQuizResults(quiz.id)}
                          className="flex-1 text-xs font-semibold text-klein-blue bg-klein-blue/10 hover:bg-klein-blue/15 py-2 px-3 rounded-xl flex items-center justify-center gap-1.5 transition-colors"
                        >
                          <Users size={14} /> 免密语看答卷
                        </button>
                        <a
                          href={`/customquiz/${encodeURIComponent(quiz.id)}`}
                          className="text-xs font-medium text-gray-600 hover:text-klein-blue bg-gray-100 hover:bg-klein-blue/5 py-2 px-3 rounded-xl flex items-center gap-1 transition-colors"
                        >
                          <ExternalLink size={13} /> 打开
                        </a>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-gray-400 flex items-center gap-1.5">
                <MessageSquare size={13} /> 我答过的试卷 ({responses.length})
              </h3>
              {responses.length === 0 ? (
                <p className="text-xs text-gray-500">暂无登录态下的答题记录。</p>
              ) : (
                <div className="space-y-2">
                  {responses.map((resp) => (
                    <a
                      key={resp.id}
                      href={resp.quizId === "default_quiz" ? "/" : `/customquiz/${encodeURIComponent(resp.quizId)}`}
                      className="block rounded-xl border border-white/60 bg-white/60 hover:bg-white/90 px-4 py-3 transition-colors"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-gray-800 truncate">{resp.quizTitle}</span>
                        <span className="text-[11px] text-gray-400 shrink-0">
                          {new Date(resp.submittedAt).toLocaleDateString()}
                        </span>
                      </div>
                      <p className="text-xs text-gray-500 mt-0.5">
                        出题人：{resp.hostName} · 我的昵称：{resp.participantName}
                      </p>
                    </a>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        <section className="rounded-2xl border border-white/60 bg-white/55 p-4 space-y-2.5">
          <h3 className="text-xs font-bold text-gray-700 flex items-center gap-1.5">
            <KeyRound size={13} className="text-klein-blue" /> 认领历史匿名试卷
          </h3>
          <p className="text-xs text-gray-500">输入以前生成的试卷链接（或 ID）与查询密语，即可并入当前账号。</p>
          <input
            type="text"
            placeholder="试卷链接或 ID"
            value={claimQuizId}
            onChange={(e) => setClaimQuizId(e.target.value)}
            className="w-full px-3 py-2 text-xs rounded-xl border border-gray-200 bg-white/80 focus:outline-none focus:ring-2 focus:ring-klein-blue"
          />
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="查询密语"
              value={claimSecret}
              onChange={(e) => setClaimSecret(e.target.value)}
              className="flex-1 px-3 py-2 text-xs rounded-xl border border-gray-200 bg-white/80 focus:outline-none focus:ring-2 focus:ring-klein-blue"
            />
            <button
              disabled={claiming || !claimQuizId.trim() || !claimSecret.trim()}
              onClick={() => void handleClaimBatch([{ quizId: claimQuizId, secret: claimSecret }])}
              className="px-4 py-2 text-xs font-semibold text-white bg-klein-blue hover:bg-klein-blue-light rounded-xl disabled:opacity-50"
            >
              认领
            </button>
          </div>
          {claimMsg && <p className="text-xs text-klein-blue font-medium">{claimMsg}</p>}
        </section>
      </ScrollArea>
    </motion.div>
  );
}
