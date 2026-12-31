import { addLinksDetailed, listLinks } from "@/lib/bridge-store";
import { isHttpLink, type AddLinkResult } from "@/lib/bridge-links";
import { httpError, type BridgeLink } from "@/lib/bridge-storage-types";
import { json, readJson, requireTrain, trainError } from "@/lib/train-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const denied = requireTrain(request);
    if (denied) return denied;
    const links = (await listLinks("all"))
      .map((link, index) => ({ link, index }))
      .sort((a, b) => (Date.parse(b.link.created_at) - Date.parse(a.link.created_at)) || a.index - b.index)
      .map(({ link }) => link);
    const summary = { total: links.length, pending: 0, training: 0, done: 0, failed: 0 };
    for (const link of links) {
      if (link.status === "training") summary.training++;
      else if (link.status === "done") summary.done++;
      else if (link.status === "failed") summary.failed++;
      else summary.pending++;
    }
    return json({ links, summary });
  } catch (error) {
    return trainError(error);
  }
}

export async function POST(request: Request) {
  try {
    const denied = requireTrain(request, true);
    if (denied) return denied;
    const body = await readJson(request);
    if (!Array.isArray(body.urls) || body.urls.length === 0) {
      throw httpError("أدخل رابطاً واحداً على الأقل", 400);
    }
    if (body.urls.length > 100) throw httpError("يمكنك إضافة 100 رابط كحد أقصى في المرة الواحدة", 400);
    const urls = body.urls.map((item) => (typeof item === "string" ? item.trim() : ""));
    const valid = urls.filter(isHttpLink);
    const outcome = valid.length
      ? await addLinksDetailed(valid)
      : { links: [] as BridgeLink[], results: [] as AddLinkResult[] };
    let i = 0;
    const results: AddLinkResult[] = urls.map((url) =>
      isHttpLink(url)
        ? outcome.results[i++]
        : { url, added: false, duplicate: false, status: "invalid", message: "رابط غير صالح. أدخل رابطاً يبدأ بـ http:// أو https://" },
    );
    return json({ links: outcome.links, results });
  } catch (error) {
    return trainError(error);
  }
}
