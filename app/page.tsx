"use client";

import { FormEvent, useEffect, useState } from "react";

type SetupState = {
  unlocked: boolean;
  apiKey?: string;
};

type Report = {
  id: string;
  at: string;
  model: string;
  stream: boolean;
  request?: { messages?: Array<{ role?: string; text?: string; tool_calls?: Array<{ name?: string; arguments?: string }> }>; images?: Array<{ width?: number; height?: number; thumb?: string; mime?: string }> };
  trace?: { bots?: string[]; departments?: string[]; decision?: string; geometry?: Record<string, unknown> | null; eye?: Record<string, unknown> | null; gemini?: Array<{ model?: string; latency_ms?: number; status?: string | number; error?: string }> };
  response?: { text?: string; tool_calls?: Array<{ name?: string; arguments?: string }> };
};

export default function HomePage() {
  const [password, setPassword] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reports, setReports] = useState<Report[]>([]);
  const [openReport, setOpenReport] = useState("");

  useEffect(() => {
    setBaseUrl(`${window.location.origin}/v1`);
    void refresh();
  }, []);

  async function refresh() {
    const response = await fetch("/api/setup/status", { credentials: "same-origin" });
    const data = (await response.json()) as SetupState;
    setUnlocked(Boolean(data.unlocked));
    if (data.unlocked && data.apiKey) {
      setApiKey(data.apiKey);
      await loadReports();
    } else {
      setApiKey("");
      setReports([]);
    }
  }

  async function loadReports() {
    const response = await fetch("/api/setup/reports?limit=20", { credentials: "same-origin" });
    if (!response.ok) {
      setReports([]);
      return;
    }
    const data = (await response.json()) as { entries?: Report[] };
    setReports(Array.isArray(data.entries) ? data.entries : []);
  }

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(`تم نسخ ${label}.`);
      setError("");
    } catch {
      setError("تعذر النسخ. انسخ القيمة يدويًا.");
    }
  }

  async function unlock(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/setup/unlock", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = (await response.json()) as { ok?: boolean; error?: string; apiKey?: string };
      if (!response.ok) {
        setError(data.error || "كلمة المرور غير صحيحة.");
        return;
      }
      setUnlocked(true);
      setApiKey(data.apiKey || "");
      setPassword("");
      await loadReports();
      setMessage("تم فتح الصفحة.");
    } finally {
      setBusy(false);
    }
  }

  async function rotate() {
    const dialog = document.getElementById("rotate-dialog") as HTMLDialogElement | null;
    dialog?.close();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/setup/rotate", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      const data = (await response.json()) as { ok?: boolean; error?: string; apiKey?: string };
      if (!response.ok) {
        setError(data.error || "تعذر توليد مفتاح جديد.");
        return;
      }
      setApiKey(data.apiKey || "");
      setMessage("تم توليد مفتاح جديد. انسخه الآن إلى Nexus.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>catmorc</h1>
      <p>نموذج فارغ باسم catmorc 1.0. هذه الصفحة تعطيك الرابط والمفتاح لإضافتهما في Nexus.</p>

      {!unlocked ? (
        <section className="card">
          <h2>فتح الصفحة</h2>
          <p>المفتاح مخفي عن الزوار. أدخل كلمة المرور لعرضه.</p>
          <form onSubmit={unlock}>
            <label htmlFor="password">كلمة المرور</label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <p>
              <button type="submit" disabled={busy}>
                دخول
              </button>
            </p>
          </form>
          {error ? <p className="err">{error}</p> : null}
        </section>
      ) : (
        <>
          <section className="card">
            <h2>القيم الثلاث</h2>
            <label htmlFor="base-url">الرابط الأساسي Base URL</label>
            <div className="row">
              <input id="base-url" type="text" readOnly value={baseUrl} />
              <button type="button" onClick={() => copy(baseUrl, "الرابط")}>
                نسخ
              </button>
            </div>
            <p>هذا هو عنوان الواجهة. يجب أن ينتهي بـ /v1.</p>

            <label htmlFor="model">اسم النموذج</label>
            <div className="row">
              <input id="model" type="text" readOnly value="catmorc-1.0" />
              <button type="button" onClick={() => copy("catmorc-1.0", "اسم النموذج")}>
                نسخ
              </button>
            </div>
            <p>الاسم الظاهر: catmorc 1.0</p>

            <label htmlFor="api-key">مفتاح API</label>
            <div className="row">
              <input id="api-key" type="text" readOnly value={apiKey} />
              <button type="button" onClick={() => copy(apiKey, "المفتاح")}>
                نسخ
              </button>
            </div>
            <p>يُرسل مع كل طلب في الترويسة Authorization: Bearer ثم المفتاح.</p>
          </section>

          <section className="card">
            <h2>تقارير التنفيذ</h2>
            <p>هذه التقارير تُقرأ من ذاكرة الموقع فقط، بلا أي نموذج وبلا أي بوت. تظهر ما قيل، وما ردّ Gemini، ولماذا تم الضغط، وكيف نُفّذ. تبقى حتى إعادة التشغيل أو ست ساعات.</p>
            <p>
              <button type="button" onClick={() => void loadReports()}>
                تحديث التقارير
              </button>
            </p>
            {reports.length === 0 ? <p>لا توجد تقارير بعد.</p> : null}
            {reports.map((report) => {
              const said = report.request?.messages?.filter((item) => item.role === "user").map((item) => item.text || "").filter(Boolean).slice(-1)[0] || "";
              const calls = report.response?.tool_calls || [];
              return (
                <article key={report.id} className="report">
                  <button type="button" onClick={() => setOpenReport(openReport === report.id ? "" : report.id)}>
                    {report.at} · {calls[0]?.name || (report.response?.text ? "رد نصي" : "طلب")}
                  </button>
                  {openReport === report.id ? (
                    <div>
                      <p>ما قيل: {said || "—"}</p>
                      <p>لماذا: {report.trace?.decision || "لم يُسجَّل سبب ضغط."}</p>
                      <p>رد Gemini: {(report.trace?.gemini || []).map((item) => `${item.model || ""} ${item.status || ""} ${item.latency_ms || 0}ms ${item.error || ""}`).join(" | ") || "لا استدعاء"}</p>
                      <p>ما ردّ به: {report.response?.text || "—"}</p>
                      <p>ما نُفّذ: {calls.map((item) => `${item.name} ${item.arguments || ""}`).join(" | ") || "لا أداة"}</p>
                      <p>الهندسة: {report.trace?.geometry ? JSON.stringify(report.trace.geometry) : "—"}</p>
                      <p>ما رأته العين: {report.trace?.eye ? JSON.stringify(report.trace.eye) : "—"}</p>
                      {(report.request?.images || []).map((image, index) => (
                        image.thumb ? <img key={index} alt="لقطة" src={`data:image/jpeg;base64,${image.thumb}`} /> : null
                      ))}
                    </div>
                  ) : null}
                </article>
              );
            })}
          </section>

          <section className="card">
            <h2>توليد مفتاح جديد</h2>
            <p>استخدم هذا فقط إذا أردت إبطال المفتاح الحالي.</p>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => {
                const dialog = document.getElementById("rotate-dialog") as HTMLDialogElement | null;
                dialog?.showModal();
              }}
            >
              توليد مفتاح جديد
            </button>
          </section>

          <section className="card">
            <h2>الإضافة في Nexus</h2>
            <ol>
              <li>افتح Nexus وأضف مزودًا مخصصًا متوافقًا مع OpenAI.</li>
              <li>الصق الرابط الأساسي في خانة Base URL، ويجب أن ينتهي بـ /v1.</li>
              <li>الصق مفتاح API. التطبيق يرسله كـ Authorization: Bearer.</li>
              <li>حدّث قائمة النماذج ثم اختر catmorc-1.0.</li>
              <li>اختبر الاتصال. الرد الحالي ثابت لأن النموذج فارغ.</li>
            </ol>
          </section>
        </>
      )}

      {message ? <p className="msg">{message}</p> : null}
      {unlocked && error ? <p className="err">{error}</p> : null}

      <dialog id="rotate-dialog">
        <h2>تأكيد توليد مفتاح جديد</h2>
        <p>
          تحذير: المفتاح القديم سيتوقف فورًا عن العمل في Nexus. يجب استبداله بالمفتاح الجديد بعد
          التوليد. هل تريد المتابعة؟
        </p>
        <div className="row">
          <button type="button" className="danger" onClick={() => void rotate()}>
            نعم، ولّد مفتاحًا جديدًا
          </button>
          <button
            type="button"
            onClick={() => {
              const dialog = document.getElementById("rotate-dialog") as HTMLDialogElement | null;
              dialog?.close();
            }}
          >
            إلغاء
          </button>
        </div>
      </dialog>
    </main>
  );
}
