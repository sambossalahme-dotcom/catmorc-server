import {
  normalizeDone,
  parseReply,
  parseUiElements,
  preferElementActions,
  type AndroidReply,
} from "@/lib/android-app";
import { takeLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Live smoke of the programmatic bots only (no Gemini call):
 * 1) playlist card element 7 kept despite shared words with search chip
 * 2) done:true with actions → done:false
 * 3) SeekBar→Search type contradiction still rewrites
 */
export async function POST() {
  if (!takeLimit("smoke-android-elements", 6, 60 * 60_000)) {
    return Response.json({ error: "smoke rate limited" }, { status: 429 });
  }

  const playlistMessages = [
    {
      role: "user",
      content: `goal=play fight music playlist
UI ELEMENTS (0..1000):
[1] ImageButton "id:back" [20,40,80,100] click
[2] Button "موسيقى قتالية|id:search_chip" [100,40,700,100] click
[3] EditText "id:search_edit_text" [100,110,860,170] click,edit
[7] FrameLayout "Copyright Free Fight Music|id:playlist_card" [40,520,960,720] click
[8] SeekBar "id:player_progress" [40,800,960,860] click`,
    },
  ];
  const playlistElements = parseUiElements(playlistMessages);
  const playlistRaw: AndroidReply = {
    thought: "سأقوم باختيار قائمة التشغيل الأولى لتشغيل الموسيقى",
    expect: "بدء تشغيل قائمة الموسيقى القتالية",
    done: true,
    answer: "",
    actions: [{ type: "tap", element: 7 }],
  };
  const playlistOut = preferElementActions(playlistRaw, playlistElements, playlistMessages);
  const playlistReply = normalizeDone(playlistOut.reply);
  const playlistOk =
    playlistReply.actions[0]?.type === "tap" &&
    playlistReply.actions[0]?.element === 7 &&
    playlistReply.done === false;

  const seekMessages = [
    {
      role: "user",
      content: `goal=tap Search / اضغط بحث
UI ELEMENTS (0..1000):
[1] SeekBar "id:player_progress" [40,800,960,860] click
[2] Button "بحث|Search|id:search_button" [40,40,120,110] click
[3] EditText "id:search_edit_text" [100,40,860,110] click,edit`,
    },
  ];
  const seekElements = parseUiElements(seekMessages);
  const seekRaw: AndroidReply = {
    thought: "Press the search button",
    expect: "search field focused",
    done: false,
    answer: "",
    actions: [{ type: "tap", element: 1 }],
  };
  const seekOut = preferElementActions(seekRaw, seekElements, seekMessages);
  const seekOk = seekOut.reply.actions[0]?.type === "tap" && seekOut.reply.actions[0]?.element === 2;

  // parseReply sanity for done normalization via exported path
  const parsed = parseReply(
    JSON.stringify({
      thought: "x",
      expect: "",
      done: true,
      answer: "",
      actions: [{ type: "tap", element: 7 }],
    }),
    playlistElements,
  );
  const parsedNorm = parsed ? normalizeDone(parsed) : null;

  return Response.json(
    {
      ok: playlistOk && seekOk && parsedNorm?.done === false,
      playlist: {
        ok: playlistOk,
        action: playlistReply.actions[0] || null,
        done: playlistReply.done,
      },
      seekbar: {
        ok: seekOk,
        action: seekOut.reply.actions[0] || null,
      },
      done_bot: {
        ok: parsedNorm?.done === false,
        done: parsedNorm?.done ?? null,
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}
