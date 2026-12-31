import {
  batchNeedsRecalibrate,
  batchResultFailed,
  CONTROL_SYSTEM,
  extractNeedsRetry,
  isZoomViewStep,
  normalizeDone,
  parseGridSpec,
  parseReply,
  parseUiElements,
  puzzleKindFromMessages,
  replyFromPuzzleExtract,
  sudokuInvalidZoomReply,
} from "@/lib/android-app";
import {
  OWNER_SUDOKU,
  PUZZLE_EXTRACT_SCHEMA,
  solveSudoku,
  type SudokuExtract,
} from "@/lib/game-solvers";
import { takeLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Live smoke (no Gemini):
 * - owner sudoku batch
 * - GRID-driven element taps
 * - invalid board → zoom GRID
 * - zoom action parse + ZOOM VIEW prompt markers
 */
export async function POST() {
  if (!takeLimit("smoke-android-solvers", 6, 60 * 60_000)) {
    return Response.json({ error: "smoke rate limited" }, { status: 429 });
  }

  const pad: SudokuExtract["pad"] = {};
  for (let d = 1; d <= 9; d++) {
    pad[String(d)] = [80 + (d - 1) * 100, 920];
  }
  const extract: SudokuExtract = {
    game: "sudoku",
    grid_bounds: [50, 80, 950, 800],
    cells: OWNER_SUDOKU,
    pad,
  };

  const solution = solveSudoku(OWNER_SUDOKU);
  const reply = replyFromPuzzleExtract(extract);
  const kind = puzzleKindFromMessages([
    { role: "user", content: "goal=solve this sudoku / حل السودوكو" },
  ]);
  const failedSkip = batchResultFailed([
    {
      role: "user",
      content: 'BATCH RESULT: executed 2/40; failed: [{"i":2,"type":"tap"}]',
    },
  ]);
  const okBatch = batchResultFailed([
    { role: "user", content: "BATCH RESULT: executed 40/40; failed: []" },
  ]);
  const probeAbort = batchNeedsRecalibrate([
    {
      role: "user",
      content: "BATCH RESULT: executed 1/80; failed: []; aborted after probe: no visible change at (120,340); no_change: [0,2]",
    },
  ]);

  const digits: number[] = [];
  if (reply) {
    for (let i = 0; i < reply.actions.length; i += 2) {
      const padTap = reply.actions[i + 1];
      if (!padTap || typeof padTap.x !== "number") continue;
      digits.push(Math.round((padTap.x - 80) / 100) + 1);
    }
  }

  let empty = 0;
  const expectedDigits: number[] = [];
  if (solution) {
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        if (OWNER_SUDOKU[r][c] !== 0) continue;
        empty += 1;
        expectedDigits.push(solution[r][c]);
      }
    }
  }
  const maxPairs = Math.min(empty, 40);
  const expectedBatch = expectedDigits.slice(0, maxPairs);
  const pairOk =
    Boolean(reply) &&
    reply!.done === false &&
    reply!.actions.length === maxPairs * 2 &&
    digits.length === expectedBatch.length &&
    digits.every((d, i) => d === expectedBatch[i]);

  // GRID + Visual cell/pad elements → element-index taps
  const gridMessages = [
    {
      role: "user",
      content: `goal=solve sudoku
UI ELEMENTS (0..1000):
[1] View "Game view|id:unitySurfaceView" [0,0,1000,1000] click
[2] Visual "cell 1,1" [50,80,150,180] visual
[3] Visual "cell 1,2" [150,80,250,180] visual
[4] Visual "1" [80,900,160,980] visual
[5] Visual "4" [380,900,460,980] visual
GRID [50,80,950,800] rows=9 cols=9`,
    },
  ];
  const grid = parseGridSpec(gridMessages);
  const elements = parseUiElements(gridMessages);
  // Pad only digits we care about for first empty cell (0,0)→4; use element pad for 4.
  const gridExtract: SudokuExtract = {
    game: "sudoku",
    grid_bounds: [0, 0, 100, 100], // wrong on purpose — GRID must override
    cells: OWNER_SUDOKU,
    pad: {
      "1": 4,
      "2": [200, 920],
      "3": [300, 920],
      "4": [400, 920],
      "5": [500, 920],
      "6": [600, 920],
      "7": [700, 920],
      "8": [800, 920],
      "9": [900, 920],
    },
  };
  const gridReply = replyFromPuzzleExtract(gridExtract, elements, grid);
  const firstCell = gridReply?.actions[0];
  const firstPad = gridReply?.actions[1];
  const gridOk =
    grid?.rows === 9 &&
    grid.cols === 9 &&
    Boolean(gridReply) &&
    firstCell?.type === "tap" &&
    firstCell.element === 2 && // cell 1,1
    firstPad?.type === "tap" &&
    firstPad.element === 5 && // visual "4" after mergePadFromVisuals
    /GRID/i.test(gridReply?.thought || "");

  // Invalid board → zoom GRID (programmatic helper)
  const badCells = OWNER_SUDOKU.map((row) => row.slice());
  badCells[0][0] = 1; // conflicts with given 1 at [0][3]
  const invalidHint = extractNeedsRetry("sudoku", {
    game: "sudoku",
    grid_bounds: [50, 80, 950, 800],
    cells: badCells,
    pad,
  });
  const zoomReply = sudokuInvalidZoomReply(grid!);
  const zoomNorm = normalizeDone({ ...zoomReply, done: true });
  const invalidOk =
    Boolean(invalidHint) &&
    zoomReply.actions[0]?.type === "zoom" &&
    zoomReply.actions[0].x1 === 50 &&
    zoomReply.actions[0].y1 === 80 &&
    zoomReply.actions[0].x2 === 950 &&
    zoomReply.actions[0].y2 === 800 &&
    zoomNorm.done === false;

  // Zoom mapping prompt + parse
  const zoomParsed = parseReply(
    JSON.stringify({
      thought: "zoom small target",
      expect: "ZOOM VIEW crop",
      done: true,
      answer: "",
      actions: [{ type: "zoom", x1: 100, y1: 200, x2: 400, y2: 500 }],
    }),
  );
  const zoomParsedNorm = zoomParsed ? normalizeDone(zoomParsed) : null;
  const zoomView = isZoomViewStep([
    {
      role: "user",
      content: "ZOOM VIEW: crop of screen [100,200,400,500]; reply coordinates in 0..1000 of THIS crop",
    },
  ]);
  const zoomPromptOk =
    /zoom/i.test(CONTROL_SYSTEM) &&
    /ZOOM VIEW|crop/i.test(CONTROL_SYSTEM) &&
    zoomParsedNorm?.actions[0]?.type === "zoom" &&
    zoomParsedNorm.actions[0].x1 === 100 &&
    zoomParsedNorm.done === false &&
    zoomView === true;

  const many = Array.from({ length: 12 }, (_, i) => ({ type: "tap", x: 10 + i, y: 20 }));
  const parsedRaw = parseReply(
    JSON.stringify({
      thought: "batch",
      expect: "",
      done: true,
      answer: "",
      actions: many,
      batch_gap_ms: 70,
    }),
  );
  const parsed = parsedRaw ? normalizeDone(parsedRaw) : null;

  const ok =
    pairOk &&
    kind === "sudoku" &&
    failedSkip === true &&
    okBatch === false &&
    probeAbort === true &&
    gridOk &&
    invalidOk &&
    zoomPromptOk &&
    parsed?.done === false &&
    parsed.actions.length === 12 &&
    parsed.batch_gap_ms === 70;

  return Response.json(
    {
      ok,
      schema: PUZZLE_EXTRACT_SCHEMA.sudoku,
      sudoku: {
        ok: pairOk,
        empty_cells: empty,
        actions: reply?.actions.length ?? 0,
        done: reply?.done ?? null,
        thought: reply?.thought ?? "",
        batch_gap_ms: reply?.batch_gap_ms ?? null,
        first_digit: digits[0] ?? null,
        digits_match: pairOk,
      },
      grid_batch: {
        ok: gridOk,
        grid,
        first_cell: firstCell || null,
        first_pad: firstPad || null,
        thought: gridReply?.thought ?? "",
      },
      invalid_reextract: {
        ok: invalidOk,
        hint: invalidHint,
        zoom: zoomReply.actions[0] || null,
        done: zoomNorm.done,
      },
      zoom: {
        ok: zoomPromptOk,
        action: zoomParsedNorm?.actions[0] || null,
        zoom_view: zoomView,
        prompt_mentions_zoom: /zoom/i.test(CONTROL_SYSTEM),
      },
      detect: {
        kind,
        batch_failed_skips_solver: failedSkip,
        clean_batch_ok: !okBatch,
        probe_abort_recalibrate: probeAbort,
      },
      batch_parse: {
        ok: parsed?.done === false && parsed.actions.length === 12,
        action_count: parsed?.actions.length ?? 0,
        batch_gap_ms: parsed?.batch_gap_ms ?? null,
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}
