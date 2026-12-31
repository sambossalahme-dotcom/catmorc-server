import { readableText, safeFetch } from "./safe-fetch";
import { listTemp, readTemp, writeTemp } from "./workspace";

export const SERVER_TOOLS = new Set([
  "dept_files",
  "dept_web",
  "dept_monitor",
]);

export const DEPARTMENT_DECLARATIONS = [
  {
    name: "dept_files",
    description: "ملفات مؤقتة وتحويل وتنظيف وتحليل بسيط. الملفات ليست دائمة.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", description: "write|read|list|convert|clean|stats|extract" },
        name: { type: "string" },
        text: { type: "string" },
        to: { type: "string", description: "json|csv|base64|text" },
      },
      required: ["action"],
    },
  },
  {
    name: "dept_web",
    description: "جلب صفحة أو طلب HTTP آمن أو بحث ويكيبيديا. POST يحتاج موافقة.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", description: "fetch|get|post|search" },
        url: { type: "string" },
        query: { type: "string" },
        body: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "dept_monitor",
    description: "فحص حالة رابط وزمن الاستجابة فقط. بلا إجراءات حذف أو نشر.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
];

export const DEPARTMENT_GUIDE =
  "لديك أقسام برمجية لا تستهلك نموذجًا: dept_files وdept_web وdept_monitor. فضّل أدوات Nexus المضمّنة للهاتف والمتصفح وملفات الجهاز، وأعدها كاستدعاء أدوات للعميل. الملفات على الخادم مؤقتة. لا تنفّذ POST أو كتابة خارجية دون موافقة المستخدم.";

type Args = Record<string, unknown>;

function str(args: Args, key: string): string {
  return typeof args[key] === "string" ? (args[key] as string) : "";
}

function parseCsv(text: string): string[][] {
  return text.trim().split(/\r?\n/).slice(0, 200).map((line) => line.split(",").map((cell) => cell.trim()));
}

function convert(text: string, to: string): string {
  if (to === "base64") return Buffer.from(text, "utf8").toString("base64");
  if (to === "text") {
    try { return Buffer.from(text, "base64").toString("utf8"); } catch { return text; }
  }
  if (to === "json") {
    if (text.trim().startsWith("{") || text.trim().startsWith("[")) return JSON.stringify(JSON.parse(text), null, 2);
    const rows = parseCsv(text);
    const head = rows[0] ?? [];
    return JSON.stringify(rows.slice(1).map((row) => Object.fromEntries(head.map((key, i) => [key, row[i] ?? ""]))), null, 2);
  }
  if (to === "csv") {
    const data = JSON.parse(text) as unknown;
    if (!Array.isArray(data) || data.length === 0) return "";
    const keys = Object.keys(data[0] as object);
    return [keys.join(","), ...data.map((row) => keys.map((key) => String((row as Record<string, unknown>)[key] ?? "")).join(","))].join("\n");
  }
  throw new Error("صيغة التحويل غير مدعومة");
}

function stats(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const data = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(data) ? data : [data];
    return JSON.stringify({ rows: rows.length, keys: rows[0] && typeof rows[0] === "object" ? Object.keys(rows[0] as object).slice(0, 20) : [] });
  }
  const rows = parseCsv(trimmed);
  return JSON.stringify({ rows: Math.max(0, rows.length - 1), columns: rows[0]?.length ?? 0 });
}

export function approvalQuestion(name: string, args: Args): string | null {
  if (name === "dept_web" && str(args, "action") === "post") {
    return `هل توافق على إرسال طلب POST إلى ${str(args, "url") || "الرابط"}؟ لن أنفّذه قبل موافقتك.`;
  }
  return null;
}

export async function runDepartment(name: string, args: Args, workspace: string): Promise<string> {
  if (name === "dept_files") {
    const action = str(args, "action");
    const file = str(args, "name") || "note.txt";
    if (action === "write") return writeTemp(workspace, file, str(args, "text"));
    if (action === "read") return readTemp(workspace, file);
    if (action === "list") return JSON.stringify({ files: listTemp(workspace), temporary: true });
    const source = str(args, "text") || (str(args, "name") ? readTemp(workspace, file) : "");
    if (action === "convert") return convert(source, str(args, "to") || "json").slice(0, 6000);
    if (action === "extract") return readableText(source).slice(0, 6000);
    if (action === "clean") {
      const lines = [...new Set(source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
      return lines.join("\n").slice(0, 6000);
    }
    if (action === "stats") return stats(source);
    throw new Error("إجراء ملفات غير معروف");
  }
  if (name === "dept_web") {
    const action = str(args, "action");
    if (action === "search") {
      const query = str(args, "query");
      const url = `https://en.wikipedia.org/w/api.php?action=opensearch&limit=5&format=json&search=${encodeURIComponent(query)}`;
      const page = await safeFetch(url, { headers: { "user-agent": "catmorc/1.0" } });
      return `بحث ويكيبيديا فقط. البحث العام في الويب غير متاح الآن.\n${page.text.slice(0, 1500)}`;
    }
    const url = str(args, "url");
    if (action === "post") throw new Error("POST يحتاج موافقة");
    const page = await safeFetch(url, { headers: { "user-agent": "catmorc/1.0", accept: "text/html,application/json,text/plain" } });
    const text = page.contentType.includes("html") || page.text.includes("<html") ? readableText(page.text) : page.text.slice(0, 6000);
    return `status ${page.status} in ${page.ms}ms\n${text}`;
  }
  if (name === "dept_monitor") {
    const page = await safeFetch(str(args, "url"), { headers: { "user-agent": "catmorc/1.0" }, timeoutMs: 6000 });
    return JSON.stringify({ status: page.status, ms: page.ms, bytes: page.text.length });
  }
  throw new Error("قسم غير معروف");
}

export const BOT_CATALOG = [
  { department: "files", bots: ["organizer", "converter", "document", "cleaner", "analyst"] },
  { department: "web", bots: ["http", "reader", "wikipedia-search", "api"] },
  { department: "monitor", bots: ["health", "deploy-status"] },
  { department: "execution", bots: ["planner-mode", "loop", "recovery", "permissions"] },
  { department: "nexus", bots: ["client-tools-passthrough"] },
  { department: "browser", bots: ["eye", "report", "hands"] },
  { department: "phone", bots: ["eye", "report", "planner", "hands", "reaction", "done", "permissions"] },
];
