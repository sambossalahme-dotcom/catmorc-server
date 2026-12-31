type Mode = { id: string; words: string[]; preset: string };

const MODES: Mode[] = [
  { id: "architect", words: ["معمار", "architect", "تصميم نظام", "architecture"], preset: "وضع المعماري: حدّد المكونات والحدود والمخاطر باختصار." },
  { id: "manager", words: ["خطة", "مدير", "project", "أولوية", "manage"], preset: "وضع المدير: رتّب الخطوات والأولويات دون ادّعاء التنفيذ." },
  { id: "analyst", words: ["حلل", "تحليل", "إحصاء", "analyze", "stats"], preset: "وضع المحلل: اعتمد على الأرقام المعطاة واذكر حدودها." },
  { id: "developer", words: ["كود", "برمج", "python", "javascript", "typescript", "kotlin", "android", "api", "debug", "كود"], preset: "وضع المطوّر: أعطِ كودًا قصيرًا وقابلًا للنسخ، واذكر اللغة." },
  { id: "researcher", words: ["ابحث", "بحث", "research", "مصدر"], preset: "وضع الباحث: ميّز بين ما هو مؤكد وما يحتاج تحققًا." },
  { id: "prompt", words: ["prompt", "rag", "تضمين", "llm"], preset: "وضع هندسة النماذج: حسّن التعليمات والسياق باختصار." },
  { id: "designer", words: ["واجهة", "تصميم", "ui", "ux", "design"], preset: "وضع المصمم: صف التخطيط والتباين والتسلسل بوضوح." },
  { id: "reviewer", words: ["راجع", "مراجعة", "review", "ثغرة", "security"], preset: "وضع المراجع: اذكر المشكلة والأثر والإصلاح المقترح." },
  { id: "qa", words: ["اختبار", "qa", "test", "جودة"], preset: "وضع الاختبار: اقترح حالات نجاح وفشل محددة." },
  { id: "docs", words: ["وثّق", "توثيق", "documentation", "readme"], preset: "وضع التوثيق: اكتب شرحًا قصيرًا مرتبًا." },
  { id: "decision", words: ["قرار", "اختر", "قارن", "decide"], preset: "وضع القرار: قارن خيارين أو ثلاثة ثم رجّح واحدًا مع السبب." },
];

export function pickModes(text: string): string {
  const lower = text.toLowerCase();
  const hits = MODES.filter((mode) => mode.words.some((word) => lower.includes(word))).slice(0, 2);
  return hits.map((mode) => mode.preset).join(" ");
}
